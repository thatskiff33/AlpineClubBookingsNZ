import { isDeepStrictEqual } from "node:util";

import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { organiserExtraWaivedBeforeRaised, ORGANISER_EXTRA_WAIVED_UNRAISED_CODE } from "@/lib/organiser-extra-state";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isXeroCooldownRefusal } from "@/lib/xero-cooldown-refusal";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { asRecord, createLeftNothingInXero, responseProvesXeroRefusedCreate, xeroConnectionNeverOpened } from "@/lib/xero-json";
import { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } from "@/lib/xero-operation-error-codes";
import { outcomeWriteGuard, ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import {
  CREATE_SENDING_KEY,
  isActiveAttempt,
  isSendingToXero,
  isStandingInvoiceLink,
  keyFirstUsedAt,
  markedMadeByHand,
  markedNonReplayable,
  ownSendIsTooOld,
  readCreateSendingStamp,
  readSupplementaryInvoiceAttempts,
  replayedRequestId,
  sentUnderAnotherKey,
  sharesKey,
  STORED_AS_SENT_KEY,
  storedSendToRepeat,
  unansweredSend,
  unansweredSendTimes,
  xeroStillKnowsKey,
  type CreateSendingStamp,
  type StoredSend,
} from "@/lib/xero-supplementary-invoice-attempts";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import { ALREADY_IN_XERO_REASON, ALREADY_ON_ITS_WAY_REASON, CLAIM_ENDED_REASON, GATE_NOT_PASSED_REASON, MADE_BY_HAND_REASON, MAY_BE_IN_XERO_REASON, RETRY_BESIDE_OFFICER_MARKED_REASON, WAITING_FOR_CARD_PAYMENT_REASON, WITHDRAWN_REASON, withCard, withOtherChanges } from "@/lib/xero-supplementary-invoice-refusals";
import { sanitizeForJson } from "@/lib/xero-sync";

/**
 * ALP-1125 (`INV-PAY-183`): why a supplementary invoice was stopped at the last
 * moment. This try sent nothing; the message is the officer's, on the failed row.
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
 * answer can be read as Xero's answer to that one, and it keeps the key it went
 * under: a send under any other is stopped (`ownSendIsTooOld`). So is when Xero
 * first heard this key. A row made for this one attempt has no claim to name yet.
 */
export function unsentStamp(
  earlierPayload: unknown,
  create: { claim: XeroOperationClaim | null; key: string; cents: number; billedChangeIds: string[] },
): CreateSendingStamp {
  const earlier = readCreateSendingStamp(earlierPayload);
  const firstSentAt = earlier?.firstSentAt ?? null;
  return {
    claimStartedAt: create.claim?.startedAt?.toISOString() ?? null,
    sentAt: null,
    firstSentAt,
    keyFirstUsedAt: earlier?.key === create.key ? earlier.keyFirstUsedAt : null,
    earlierSendUnanswered: firstSentAt !== null,
    key: firstSentAt !== null ? earlier!.key : create.key,
    cents: create.cents,
    billedChangeIds: create.billedChangeIds,
  };
}

/**
 * ALP-1179: a create's payload, saying whether the body it stores is word for word
 * the body that goes. Asked of the store's own output rather than of the marks it
 * leaves: text written like JSON ("Room [1.0]") is put another way with no mark.
 */
export function withInvoicesStoredAsSent<T extends { invoices: unknown }>(payload: T): T & { [STORED_AS_SENT_KEY]: boolean } {
  const stored = asRecord(sanitizeForJson(payload))?.invoices;
  return { ...payload, [STORED_AS_SENT_KEY]: isDeepStrictEqual(stored, JSON.parse(JSON.stringify(payload.invoices))) };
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
 * Xero may have forgotten its key, or where `key`, the one about to go, is not
 * the one that send went under. Asked of the request the claim read, BEFORE
 * this attempt writes anything over it: a body the previous version stored with
 * no send time on it is one, and a new stamp would hide that.
 */
export function stopIfOwnSendIsTooOld(operationId: string, claimedPayload: unknown, send: InvoiceSaid & { key: string }): void {
  if (ownSendIsTooOld(claimedPayload, send.key)) throw mayBeInXero(operationId, send);
}

/**
 * ALP-1179: the stored request a queued row's own re-run sends again, where Xero
 * never answered a send under its key, or null where there is none. Asked before
 * this attempt looks anything up or writes over what is stored.
 */
export async function storedSendOfQueuedRow(
  operationId: string,
  send: InvoiceSaid & { key: string; localModel: XeroSupplementaryInvoiceAnchorModel },
): Promise<StoredSend | null> {
  const { rows } = await readSupplementaryInvoiceAttempts(prisma, { localModel: send.localModel, changeIds: send.billedChangeIds });
  const own = rows.find((row) => row.id === operationId);
  const repeats = own ? storedSendToRepeat({ ...own, correlationKey: send.key }, rows) : null;
  if (repeats === "unrepeatable") throw mayBeInXero(operationId, send);
  return repeats;
}

/**
 * What Xero knows of the key about to go (ALP-1154). Xero keeps a key for 6
 * minutes from its FIRST call, a call it refused included as far as anyone here
 * knows. So once a send is `unanswered`, its age counts from `firstUsedAt`, and a
 * key only ever refused may go again however long ago that was.
 */
export interface KeyClock {
  firstUsedAt: string | null;
  unanswered: boolean;
  /** A try of THIS create went unanswered, rather than an earlier send's. */
  unansweredHere?: true;
}

/** Whether a send under this key now could still be told from a repeat: Xero never heard it, or has not had time to forget it. */
const xeroMayStillKnow = (clock: KeyClock) => clock.firstUsedAt === null || xeroStillKnowsKey(clock.firstUsedAt);
const forgotten = (clock: KeyClock) => clock.unanswered && !xeroStillKnowsKey(clock.firstUsedAt);

/**
 * What stands against sending `claim`'s invoice now, in the officer's words, or
 * else what Xero knows of its key. Every other row that may be in Xero stops it,
 * whatever its status, unless it went under this same key and Xero still
 * remembers that. One still queued or claimed is said to be on its way: it may
 * yet go again by itself, so nobody is sent to raise it by hand. An officer's mark
 * on this same request stops it as it does a Retry: a mark is written under these
 * same keys, so one that answered them before this send is found here. One on
 * another amount stops an officer's Retry only (ALP-1258), as its plan does: the
 * mark may have come after the Retry claimed its row. An invoice queued before
 * that mark still goes, and so does a Retry this check has already let through.
 */
async function askBeforeSend(tx: Prisma.TransactionClient, send: SupplementaryInvoiceSend, claimed: XeroSyncOperation): Promise<{ stop: string } | KeyClock> {
  // Asked of the key that goes, whatever the row's column says.
  const own = { ...claimed, correlationKey: send.key };
  const attempts = await readSupplementaryInvoiceAttempts(tx, { localModel: send.localModel, changeIds: send.billedChangeIds });
  const others = attempts.rows.filter((row) => row.id !== send.claim.id);
  const sending = others.find(isSendingToXero);
  if (sending) return { stop: ALREADY_ON_ITS_WAY_REASON(sending.id) };
  if (attempts.links.some(isStandingInvoiceLink)) return { stop: officerReason(ALREADY_IN_XERO_REASON, send) };
  const maybeSent = others.find((row) => {
    const answer = unansweredSend(row, attempts.rows);
    return answer === "unknown" || (answer === "replayable" && !sharesKey(own, row));
  });
  if (maybeSent?.status === "WAITING_PAYMENT") return { stop: WAITING_FOR_CARD_PAYMENT_REASON(maybeSent.id) };
  if (maybeSent) return { stop: isActiveAttempt(maybeSent) ? ALREADY_ON_ITS_WAY_REASON(maybeSent.id) : officerReason(MAY_BE_IN_XERO_REASON(maybeSent.id), send) };
  if (sentUnderAnotherKey(own.requestPayload, send.key)) return { stop: officerReason(MAY_BE_IN_XERO_REASON(own.id), send) };
  const unanswered = [readCreateSendingStamp(own.requestPayload)?.firstSentAt ?? null, ...unansweredSendTimes(own, attempts.rows)].filter((at) => at !== null);
  const clock = { firstUsedAt: [keyFirstUsedAt(send.key, attempts.rows), ...unanswered].filter((at) => at !== null).sort()[0] ?? null, unanswered: unanswered.length > 0 };
  if (forgotten(clock)) return { stop: officerReason(MAY_BE_IN_XERO_REASON(own.id), send) };

  // ALP-1179: an officer's mark a Retry's plan would have found, on a row that went back on the queue, or was queued, beside it.
  const queued = attempts.rows.find((row) => row.id === replayedRequestId(own.requestPayload)) ?? own;
  const byHand = markedMadeByHand(attempts.rows, queued.id, queued.createdAt);
  if (byHand) return { stop: officerReason(MADE_BY_HAND_REASON(byHand.id), send) };
  if (markedNonReplayable(own, attempts.rows.filter((row) => row.localId === own.localId))) {
    return { stop: officerReason(clock.unanswered ? MAY_BE_IN_XERO_REASON(own.id) : WITHDRAWN_REASON, send) };
  }
  // ALP-1258: a mark on another attempt of what an officer's Retry bills, made since that Retry claimed its row. A queued invoice is not asked.
  const marked = replayedRequestId(own.requestPayload) !== null ? await readOfficerMarkedMoney(tx, { localModel: send.localModel, changeIds: send.billedChangeIds }, attempts) : null;
  if (marked) return { stop: officerReason(clock.unanswered ? MAY_BE_IN_XERO_REASON(own.id) : RETRY_BESIDE_OFFICER_MARKED_REASON(marked.operationId), send) };
  return clock;
}

/**
 * Ends a create on the refusal Xero last gave it. Private to the gate, which
 * throws that refusal in its place: thrown as itself inside `callXeroApi`, one
 * 429 would be counted and waited on again with nothing sent. Its status is kept
 * out of sight (`#`) for the same reason.
 */
class CreateEndedOnRefusal extends Error {
  readonly #refusal: unknown;
  constructor(refusal: unknown) {
    const status = getXeroErrorStatusCode(refusal);
    super(`Not sent again: Xero may have forgotten this invoice's key since its last answer${status ? `, HTTP ${status}` : ""}`);
    this.#refusal = refusal;
  }
  static unwrap = (error: unknown) => (error instanceof CreateEndedOnRefusal ? error.#refusal : error);
}

/**
 * ALP-1154: one create may be tried several times inside `callXeroApi`, up to
 * minutes apart. Each try is asked first whether Xero still remembers the key,
 * and what its failure tells is written on `clock`: a try that reached Xero used
 * the key, and one that got no answer may have raised the invoice. Our own
 * cooldown and a connection that never opened did neither.
 *
 * A key Xero only ever refused may go again at any age, but not as a REPEAT in a
 * call that began while Xero still knew it: that call can outlast its claim, and
 * a run begun meanwhile may have raised the invoice under this same key. It ends
 * on its last refusal, so the row still reads as refused. A key already older
 * than that as the call began is let through for no run but this one.
 */
export function onlyWhileXeroKnowsKey(clock: KeyClock, tooOld: () => Error): <T>(attempt: () => Promise<T>) => Promise<T> {
  const knownAsItBegan = xeroMayStillKnow(clock);
  let refusal: unknown = null;
  return async (attempt) => {
    if (forgotten(clock)) throw tooOld();
    // Never where a try went unanswered: ended on a refusal, that would read as nothing sent.
    if (refusal && !clock.unanswered && knownAsItBegan && !xeroMayStillKnow(clock)) throw new CreateEndedOnRefusal(refusal);
    const startedAt = new Date().toISOString();
    try {
      return await attempt();
    } catch (error) {
      refusal = error;
      if (!isXeroCooldownRefusal(error) && !xeroConnectionNeverOpened(error)) {
        clock.firstUsedAt ??= startedAt;
        if (!responseProvesXeroRefusedCreate(error)) clock.unanswered = clock.unansweredHere = true;
      }
      throw error;
    }
  };
}

/**
 * ALP-1179: whether the run still owns its row, asked again before every try. A
 * try can wait minutes for our own rate limit after the gate let it through, and
 * an officer may by then have used Mark failed and a mark on the row. One
 * already on its way to Xero cannot be called back.
 */
async function stopIfClaimEnded(claim: XeroOperationClaim): Promise<void> {
  const reason = await prisma.xeroSyncOperation.findFirst({ where: { id: claim.id, ...ownRunningClaim(claim) }, select: { id: true } }).then(
    (own) => (own ? null : CLAIM_ENDED_REASON),
    (error: unknown) => {
      logger.warn({ err: error, operationId: claim.id }, "Whether a supplementary invoice's run still owns its row could not be read, so it was not sent (INV-PAY-183)");
      return GATE_NOT_PASSED_REASON;
    },
  );
  if (reason) throw new SupplementaryInvoiceSendStoppedError(reason);
}

/** Our own cooldown or Xero itself refused the create, or it never got a connection, so no invoice was raised by it. */
const raisedNothing = (error: unknown) => isXeroCooldownRefusal(error) || createLeftNothingInXero(error);

interface SupplementaryInvoiceSend {
  claim: XeroOperationClaim;
  /** The idempotency key the create goes to Xero under. */
  key: string;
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
 * Xero still remembers it, and the answer says what Xero knows of the key. Then the send is
 * written on the row and committed, so any other run that asks finds it. A run
 * held up past the stale reset used to send beside the run that replaced it.
 *
 * `waived` closed the row SKIPPED (#4299 S1): nothing is owed. Every other stop
 * throws, so the row fails and the money stays on the failures list. So does a
 * failure before the commit, most often a wait for the keys that ran out. One
 * as it commits is thrown as it is, never as "not sent": the row may say it was.
 */
export async function passSupplementaryInvoiceSendGate(send: SupplementaryInvoiceSend): Promise<KeyClock | "waived"> {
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
    // If this run dies now, the row says a send may be there, counted from when Xero first heard the key.
    const sending = { ...stamp, claimStartedAt: send.claim.startedAt?.toISOString() ?? null, sentAt, firstSentAt: stamp?.firstSentAt ?? asked.firstUsedAt ?? sentAt };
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
 * transaction, and puts every try of it through `eachTry` (`stopIfClaimEnded`, `onlyWhileXeroKnowsKey`);
 * `unsent` is what the row said before this send, put back where our own cooldown
 * or Xero itself refused it, or it never got a connection, so it is not there. A send that got no answer is
 * written into `unsent` and on the row (ALP-1154): a repeat on a repaired contact
 * stores it again, and neither its refusal nor the repair's own says anything of
 * the first. Null where a waiver closed the row.
 */
export async function sendThroughSupplementaryInvoiceGate<T>(
  send: SupplementaryInvoiceSend,
  call: { create: (eachTry: ReturnType<typeof onlyWhileXeroKnowsKey>) => Promise<T>; unsent: CreateSendingStamp },
): Promise<T | null> {
  const sentAt = new Date().toISOString();
  const clock = await passSupplementaryInvoiceSendGate(send);
  if (clock === "waived") return null;
  const whileKnown = onlyWhileXeroKnowsKey(clock, () => mayBeInXero(send.claim.id, send));
  let ended: unknown = null;
  const stillOwned = () => stopIfClaimEnded(send.claim).catch((stop: unknown) => { throw (ended = stop); });
  try {
    return await call.create(async (attempt) => {
      await stillOwned();
      return whileKnown(attempt);
    });
  } catch (caught) {
    const error = CreateEndedOnRefusal.unwrap(caught);
    // A refusal used the key too: the next send of it, from any row, counts from here once one goes unanswered.
    call.unsent.keyFirstUsedAt = clock.firstUsedAt;
    const nothingWent = error === ended && !clock.unansweredHere;
    if (!nothingWent && !raisedNothing(error)) Object.assign(call.unsent, { sentAt, firstSentAt: call.unsent.firstSentAt ?? clock.firstUsedAt ?? sentAt, earlierSendUnanswered: true } satisfies Partial<CreateSendingStamp>);
    await storeStampAfterFailure(send, call.unsent);
    throw error;
  }
}
