import type { Prisma } from "@prisma/client";

import { organiserExtraWaivedBeforeRaised, ORGANISER_EXTRA_WAIVED_UNRAISED_CODE } from "@/lib/organiser-extra-state";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isXeroCooldownRefusal } from "@/lib/xero-cooldown-refusal";
import { asRecord, responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } from "@/lib/xero-operation-error-codes";
import { outcomeWriteGuard, ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import {
  CREATE_SENDING_KEY,
  isSendingToXero,
  isStandingInvoiceLink,
  ownSendIsTooOld,
  readCreateSendingStamp,
  readSupplementaryInvoiceAttempts,
  sharesKey,
  unansweredSend,
  unansweredSendTimes,
  xeroStillKnowsKey,
  type AttemptRow,
  type CreateSendingStamp,
} from "@/lib/xero-supplementary-invoice-attempts";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { ALREADY_IN_XERO_REASON, ALREADY_ON_ITS_WAY_REASON, CLAIM_ENDED_REASON, GATE_NOT_PASSED_REASON, MAY_BE_IN_XERO_REASON, withCard, withOtherChanges } from "@/lib/xero-supplementary-invoice-refusals";
import { sanitizeForJson } from "@/lib/xero-sync";

/**
 * ALP-1125 (`INV-PAY-183`): why a supplementary invoice was stopped at the last
 * moment. Nothing was sent; the message is the officer's, on the failed row.
 */
export class SupplementaryInvoiceSendStoppedError extends Error {
  readonly code = XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE;
  constructor(message: string) {
    super(message);
    this.name = "SupplementaryInvoiceSendStoppedError";
  }
}

/**
 * What a create's row says as its body is stored: not sent under this claim.
 * An earlier claim's send that Xero never answered is carried over, so no later
 * answer can be read as Xero's answer to that one. A row made for this one
 * attempt has no claim to name yet.
 */
export function unsentStamp(
  earlierPayload: unknown,
  create: { claim: XeroOperationClaim | null; key: string; cents: number; billedChangeIds: string[] },
): CreateSendingStamp {
  const firstSentAt = readCreateSendingStamp(earlierPayload)?.firstSentAt ?? null;
  return {
    claimStartedAt: create.claim?.startedAt?.toISOString() ?? null,
    sentAt: null,
    firstSentAt,
    earlierSendUnanswered: firstSentAt !== null,
    key: create.key,
    cents: create.cents,
    billedChangeIds: create.billedChangeIds,
  };
}

type InvoiceSaid = Pick<SupplementaryInvoiceSend, "billedChangeIds" | "recordPayment">;

/** An officer's sentence, with what one invoice for several changes, or a card payment, adds to it. */
function officerReason(text: string, send: InvoiceSaid): string {
  const full = withOtherChanges(text, send.billedChangeIds);
  return send.recordPayment ? withCard(full) : full;
}

const mayBeInXero = (operationId: string, send: InvoiceSaid) => new SupplementaryInvoiceSendStoppedError(officerReason(MAY_BE_IN_XERO_REASON(operationId), send));

/**
 * ALP-1154: stops a queued row whose own earlier send Xero never answered, once
 * Xero may have forgotten its key. Asked of the request the claim read, BEFORE
 * this attempt writes anything over it: a body the previous version stored with
 * no send time on it is one, and a new stamp would hide that.
 */
export function stopIfOwnSendIsTooOld(operationId: string, claimedPayload: unknown, send: InvoiceSaid): void {
  if (ownSendIsTooOld(claimedPayload)) throw mayBeInXero(operationId, send);
}

/**
 * What stands against sending `claim`'s invoice now, in the officer's words, or
 * else when Xero first heard its key without answering (null where it never did).
 * `ownFirstSentAt` is the row's own earlier send, which no failed row shows.
 */
async function askBeforeSend(tx: Prisma.TransactionClient, send: SupplementaryInvoiceSend, own: AttemptRow): Promise<{ stop: string } | { keyFirstSentAt: string | null }> {
  const attempts = await readSupplementaryInvoiceAttempts(tx, { localModel: send.localModel, changeIds: send.billedChangeIds });
  const others = attempts.rows.filter((row) => row.id !== send.claim.id);
  const sending = others.find(isSendingToXero);
  if (sending) return { stop: ALREADY_ON_ITS_WAY_REASON(sending.id) };
  if (attempts.links.some(isStandingInvoiceLink)) return { stop: officerReason(ALREADY_IN_XERO_REASON, send) };
  const maybeSent = others.find((row) => {
    const answer = unansweredSend(row, attempts.rows);
    return answer === "unknown" || (answer === "replayable" && !sharesKey(own, row));
  });
  if (maybeSent) return { stop: officerReason(MAY_BE_IN_XERO_REASON(maybeSent.id), send) };
  const ownFirstSentAt = readCreateSendingStamp(own.requestPayload)?.firstSentAt ?? null;
  if (ownFirstSentAt !== null && !xeroStillKnowsKey(ownFirstSentAt)) return { stop: officerReason(MAY_BE_IN_XERO_REASON(own.id), send) };
  const heard = [ownFirstSentAt, ...unansweredSendTimes(own, attempts.rows)].filter((at) => at !== null);
  return { keyFirstSentAt: heard.sort()[0] ?? null };
}

/**
 * ALP-1154: one create may be tried several times inside `callXeroApi`, up to
 * minutes apart. Each try is asked first whether Xero still remembers the key:
 * from the send it was first left unanswered on (`keyFirstSentAt`), else from the
 * start of the first try here that failed without proof that nothing was raised.
 * A try Xero refused, a 429 most often, starts no clock: it raised nothing.
 */
export function onlyWhileXeroKnowsKey(keyFirstSentAt: string | null, tooOld: () => Error): <T>(attempt: () => Promise<T>) => Promise<T> {
  let firstSentAt = keyFirstSentAt;
  return async (attempt) => {
    if (firstSentAt !== null && !xeroStillKnowsKey(firstSentAt)) throw tooOld();
    const startedAt = new Date().toISOString();
    try {
      return await attempt();
    } catch (error) {
      if (!raisedNothing(error)) firstSentAt ??= startedAt;
      throw error;
    }
  };
}

/** Our own cooldown, or Xero itself, refused the create, so no invoice was raised by it. */
const raisedNothing = (error: unknown) => isXeroCooldownRefusal(error) || responseProvesXeroRefusedCreate(error);

interface SupplementaryInvoiceSend {
  claim: XeroOperationClaim;
  bookingId: string;
  localModel: XeroSupplementaryInvoiceAnchorModel;
  billedChangeIds: string[];
  recordPayment: boolean;
  /** The change of an organiser's extra, which a waiver may have retired whole (`INV-PAY-148`); null for any other invoice. */
  organiserExtraChangeId: string | null;
}

/**
 * THE LAST QUESTION BEFORE EVERY SEND of a supplementary invoice, in one short
 * transaction under the keys of every change it bills: is this claim still the
 * row's, and is no other invoice for the same money in Xero, on its way there,
 * or perhaps there? ALP-1154: one sent under this same key may be repeated while
 * Xero still remembers it, and the answer says since when. Then the send is
 * written on the row and committed, so any other run that asks finds it. A run
 * held up past the stale reset used to send beside the run that replaced it.
 *
 * `waived` closed the row SKIPPED (#4299 S1): nothing is owed. Every other stop
 * throws, so the row fails and the money stays on the failures list. So does a
 * failure before the commit, most often a wait for the keys that ran out. One
 * as it commits is thrown as it is, never as "not sent": the row may say it was.
 */
export async function passSupplementaryInvoiceSendGate(send: SupplementaryInvoiceSend): Promise<{ keyFirstSentAt: string | null } | "waived"> {
  const own = { id: send.claim.id, ...ownRunningClaim(send.claim) };
  // Set as the last thing before the commit: past it, a failure may have left the send written on the row.
  let decided = false;
  const decide = async (tx: Prisma.TransactionClient) => {
    const { lockSupplementaryInvoiceAnchors } = await import("@/lib/xero-supplementary-invoice-enqueue");
    await lockSupplementaryInvoiceAnchors(tx, { bookingId: send.bookingId, billedChangeIds: send.billedChangeIds, mayRecordUnnamedCapture: false });
    const row = await tx.xeroSyncOperation.findFirst({ where: own });
    if (!row) return { stop: CLAIM_ENDED_REASON };

    if (send.organiserExtraChangeId && (await organiserExtraWaivedBeforeRaised(tx, send.organiserExtraChangeId))) {
      await tx.xeroSyncOperation.updateMany({
        where: own,
        data: { status: "SKIPPED", lastErrorCode: ORGANISER_EXTRA_WAIVED_UNRAISED_CODE, completedAt: new Date(),
          lastErrorMessage: "Not raised: a cancellation or reduction waived the whole extra before it reached Xero." },
      });
      return "waived" as const;
    }

    const asked = await askBeforeSend(tx, send, row);
    if ("stop" in asked) return asked;

    const payload = asRecord(row.requestPayload) ?? {};
    const stamp = readCreateSendingStamp(payload);
    const sentAt = new Date().toISOString();
    const sending = { ...stamp, claimStartedAt: send.claim.startedAt?.toISOString() ?? null, sentAt, firstSentAt: stamp?.firstSentAt ?? sentAt };
    const sent = await tx.xeroSyncOperation.updateMany({ where: own, data: { requestPayload: sanitizeForJson({ ...payload, [CREATE_SENDING_KEY]: sending }) } });
    return sent.count === 1 ? asked : { stop: CLAIM_ENDED_REASON };
  };
  const answer = await prisma
    .$transaction(async (tx) => {
      const made = await decide(tx);
      decided = true;
      return made;
    })
    .catch((error: unknown) => {
      if (decided) throw error;
      logger.warn({ err: error, operationId: send.claim.id }, "The last check before a supplementary invoice's send failed, so it was not sent (INV-PAY-183)");
      return { stop: GATE_NOT_PASSED_REASON };
    });
  if (answer === "waived" || !("stop" in answer)) return answer;
  throw new SupplementaryInvoiceSendStoppedError(answer.stop);
}

/**
 * Writes what the row says of its sends once one has failed: what it said before
 * a send that was refused, or that this one was never answered. Under the
 * changes' keys again, and the stamp only: the rest of the payload is as the row
 * holds it now. A refusal can come back after the stale reset failed this claim's
 * row, so it lands there too, or that row would say for good that Xero never
 * answered. A stamp that cannot be written leaves the row saying it was sent, and
 * never hides Xero's own answer; the creator marks its error too, so no later
 * refusal reads as the answer to this send (`markXeroErrorAfterUnansweredTry`).
 */
async function storeStampAfterFailure(send: SupplementaryInvoiceSend, stamp: CreateSendingStamp): Promise<void> {
  const own = { id: send.claim.id, ...outcomeWriteGuard(send.claim, "FAILED", {}) };
  try {
    await prisma.$transaction(async (tx) => {
      const { lockSupplementaryInvoiceAnchors } = await import("@/lib/xero-supplementary-invoice-enqueue");
      await lockSupplementaryInvoiceAnchors(tx, { bookingId: send.bookingId, billedChangeIds: send.billedChangeIds, mayRecordUnnamedCapture: false });
      const row = await tx.xeroSyncOperation.findFirst({ where: own, select: { requestPayload: true } });
      if (!row) return;
      await tx.xeroSyncOperation.updateMany({ where: own, data: { requestPayload: sanitizeForJson({ ...asRecord(row.requestPayload), [CREATE_SENDING_KEY]: stamp }) } });
    });
  } catch (error) {
    logger.warn({ err: error, operationId: send.claim.id }, "What a failed supplementary invoice send left in Xero could not be recorded on its row (INV-PAY-183)");
  }
}

/**
 * One create, asked about first. `create` is the Xero call, outside the gate's
 * transaction, and puts every try of it through `eachTry` (`onlyWhileXeroKnowsKey`);
 * `unsent` is what the row said before this send, put back where our own cooldown
 * or Xero itself refused it, so it is not there. A send that got no answer is
 * written into `unsent` and on the row (ALP-1154): a repeat on a repaired contact
 * stores it again, and neither its refusal nor the repair's own says anything of
 * the first. Null where a waiver closed the row.
 */
export async function sendThroughSupplementaryInvoiceGate<T>(
  send: SupplementaryInvoiceSend,
  call: { create: (eachTry: ReturnType<typeof onlyWhileXeroKnowsKey>) => Promise<T>; unsent: CreateSendingStamp },
): Promise<T | null> {
  const sentAt = new Date().toISOString();
  const passed = await passSupplementaryInvoiceSendGate(send);
  if (passed === "waived") return null;
  try {
    return await call.create(onlyWhileXeroKnowsKey(passed.keyFirstSentAt, () => mayBeInXero(send.claim.id, send)));
  } catch (error) {
    if (!raisedNothing(error)) Object.assign(call.unsent, { sentAt, firstSentAt: call.unsent.firstSentAt ?? sentAt, earlierSendUnanswered: true } satisfies Partial<CreateSendingStamp>);
    await storeStampAfterFailure(send, call.unsent);
    throw error;
  }
}
