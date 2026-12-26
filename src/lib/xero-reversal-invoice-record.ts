/**
 * ALP-1102 (`INV-INT-055`, `INV-INT-029`, `INV-PAY-151`): the reversal worker's
 * record of the invoice Xero just made, written before its Stripe receipt.
 *
 * A create can stall in Xero past the stale threshold. Mark failed then fails
 * its row, and an officer may resolve it by hand, giving the number of an
 * invoice they made or saying none was made. The stalled run is still alive:
 * when Xero answers, its invoice may be a second one for the same money, or
 * returns money an officer was told would stay covered. So its link, on which
 * cover rests, is written only while nobody has resolved the row and the close
 * has no other reversal invoice. Otherwise nothing is recorded or paid:
 *
 * - the close records THIS invoice already: nothing is wrong;
 * - it records another: the officers are told Xero may hold two, or, where
 *   every one it records was voided since, that this one may be the only one
 *   left and how to record it as the replacement;
 * - it records none: a "none was made" is taken back, so the row is listed
 *   and asked about again (`readUnstatedReversalRowIds`), and the officers are
 *   told the number to give there. Only a person's answer links it, since only
 *   that asks again about a voided note's returned money.
 *
 * Nor is an invoice an officer gave for another failed refund while this run
 * was out: one invoice reverses one refund. That run's record fails, and the
 * row and the officers are told this refund still needs its own.
 *
 * A row left with an invoice it could not record names it, under a code that
 * keeps Retry off it (`xero-unrecorded-reversal-invoice.ts`). Recording an
 * invoice clears that name and takes the failed row for the run that did, so that
 * its receipt's failure lands and Retry finishes it, and the late failure of
 * the run that named it does not.
 *
 * Lock order: the Payment row, the operation row, the link, as the resolve's
 * claim takes them (`claimResolveSayingReversal`). No provider call runs here.
 */
import type { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import {
  CARD_REFUND_REVERSAL_INVOICE_ROLE,
  cardRefundReversalInvoiceLink,
  isRecordedReversalInvoice,
  liveReversalLink,
  namedReversalInvoiceId,
  responsePayloadStating,
  reversalLinksOfCloseWhere,
  type QueuedCardRefundReversalInvoiceOutboxPayload,
} from "@/lib/xero-card-refund-reversal-outbox";
import { traceLateXeroObject } from "@/lib/xero-late-note-trace";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { stampedBy, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { REPLACE_REVERSAL_LABEL } from "@/lib/xero-resolve-reversal-copy";
import { describeUnrecordedObject, stalledAttemptCameBack } from "@/lib/xero-success-after-resolution-alert";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";
import {
  NEEDS_ITS_OWN_REVERSAL_INVOICE,
  nameReversalInvoice,
  RETRY_MAKES_NO_SECOND_INVOICE,
  ReversalInvoiceRecordFailedError,
  unrecordedReversalInvoiceMessage,
} from "@/lib/xero-unrecorded-reversal-invoice";

/** The audit action of a reversal invoice Xero made that the worker did not record. */
export const LATE_REVERSAL_INVOICE_NOT_RECORDED_ACTION = "xero.refund_reversal_invoice.late_invoice_not_recorded";

export interface CreatedReversalInvoice {
  /** This run's claim of its operation row. */
  claim: XeroOperationClaim;
  reversal: Pick<QueuedCardRefundReversalInvoiceOutboxPayload, "bookingId" | "paymentId" | "closeTaskId" | "amountCents">;
  invoiceId: string;
  /** Kept on the link, the log and the audit metadata; never in a text (`nameReversalInvoice`). */
  invoiceNumber: string | null;
  documentDate: string;
  /** The request as sent, kept on the row. */
  requestPayload: Record<string, unknown>;
}

/**
 * Why the run's invoice is not on record by this run. `same-invoice`: the
 * close already records it. `another-invoice`: the close records a different
 * one that is live. `voided-invoice`: every one it records was voided or deleted in Xero.
 * `resolved-by-hand`: the row was resolved and no invoice is recorded.
 */
type NotRecordedOutcome = "same-invoice" | "another-invoice" | "voided-invoice" | "resolved-by-hand";

/**
 * Thrown after the invoice is traced, so the worker takes no payment on it and
 * never fails the officer's row, and the outbox never counts the run a success.
 */
export class ReversalInvoiceNotRecordedError extends Error {
  readonly invoiceId: string;
  constructor(readonly outcome: NotRecordedOutcome, invoice: CreatedReversalInvoice) {
    super(`Xero answered with reversal invoice ${nameReversalInvoice(invoice.invoiceId)}, which Xero operation ${invoice.claim.id} ${outcome === "same-invoice" ? "already has on record. Nothing more to do." : "did not record. Do not retry: check it in Xero."}`);
    this.name = "ReversalInvoiceNotRecordedError";
    this.invoiceId = invoice.invoiceId;
  }

  /** The close has a different reversal on record, live or voided: a Retry makes no other, and finishes that one only while it is live. */
  get closeHasAnother(): boolean {
    return this.outcome === "another-invoice" || this.outcome === "voided-invoice";
  }
}

/** What the close has on record, this invoice first, then any other still live by its recorded status. A voided or deleted one stays on record. */
async function readCloseRecord(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, { reversal, invoiceId }: CreatedReversalInvoice): Promise<"none" | "this-invoice" | "another-invoice" | "voided-invoice"> {
  const links = await db.xeroObjectLink.findMany({
    where: reversalLinksOfCloseWhere(reversal.paymentId, reversal.closeTaskId, CARD_REFUND_REVERSAL_INVOICE_ROLE),
    select: { xeroObjectId: true, metadata: true },
  });
  if (links.length === 0) return "none";
  if (links.some((link) => link.xeroObjectId === invoiceId)) return "this-invoice";
  return liveReversalLink(links) ? "another-invoice" : "voided-invoice";
}

/** The invoice is on record as another failed refund's reversal, on this payment or any other. */
class AnotherRefundsInvoiceError extends Error {
  constructor(invoiceId: string) {
    super(`Reversal invoice ${invoiceId} is on record for another failed refund.`);
    this.name = "AnotherRefundsInvoiceError";
  }
}

/**
 * Record the invoice, or trace it and throw {@link ReversalInvoiceNotRecordedError}.
 * A record that fails for any other reason (its locks were held too long, say)
 * is traced too, and throws {@link ReversalInvoiceRecordFailedError}, whose
 * message tells the officer to resolve the row with the number: a Retry could
 * make a second invoice.
 *
 * Where no look could say how the row stands, the officers are told first, as
 * the database may stay away, and then the row is looked at once more. An
 * invoice that is on record after all goes on to its receipt; the worker's
 * failure would name it as unrecorded for good. Nobody is told twice, and a
 * report that could not even read the row told nobody: the look's own goes out.
 */
export async function recordCreatedReversalInvoice(invoice: CreatedReversalInvoice): Promise<void> {
  let decided: Decision;
  let failure: unknown;
  let told = false;
  try {
    decided = await recordOrStandDown(invoice);
  } catch (error) {
    failure = error;
    let stands = await standAfterFailedRecord(invoice, failure);
    if (stands === null) {
      told = await traceInvoice(invoice, "record-failed", failure instanceof AnotherRefundsInvoiceError, failure);
      stands = await lookAfterFailedRecord(invoice, failure).catch(() => null);
    }
    decided = stands ?? { outcome: "record-failed", replaced: null };
  }
  const { outcome, replaced, anotherRefunds = failure instanceof AnotherRefundsInvoiceError } = decided;
  if (replaced !== null) await traceReplacedInvoice(invoice, replaced);
  if (outcome === "recorded") return;
  if (outcome !== "same-invoice" && !told) await traceInvoice(invoice, outcome, anotherRefunds, failure);
  if (outcome === "record-failed") throw new ReversalInvoiceRecordFailedError(invoice.invoiceId, anotherRefunds, { cause: failure });
  throw new ReversalInvoiceNotRecordedError(outcome, invoice);
}

/** How often a record that failed looks at the row: again when it changes under it, as an officer's answer does, or when the look fails too. */
const STAND_ATTEMPTS = 3;

/** The pause after a look that failed: a refused connection fails at once, and three would be spent in one blip. */
const FAILED_LOOK_PAUSE_MS = 1_000;

/**
 * How the close and its row stand once the record failed. A commit whose answer
 * was lost still recorded the invoice. Otherwise the row names the invoice at
 * once, before anyone is told: the worker never fails a row an officer resolved,
 * so a "none was made" is taken back here, and an answer being given to a row
 * nobody has resolved loses to this write. That row is failed at once too, so
 * officers can answer it, and a claim another run holds on it is taken off: no
 * later failure, part-success or give-back of that run lands over the name.
 * One write guarded on the row as it was read, with no other lock; a row
 * changed meanwhile is read again. Never
 * throws: null when no look could say, which leaves the alert to say what to
 * check, or only the log if the database is still away then (`traceLateXeroObject`).
 */
async function standAfterFailedRecord(invoice: CreatedReversalInvoice, failure: unknown): Promise<Decision | null> {
  for (let attempt = 1; attempt <= STAND_ATTEMPTS; attempt += 1) {
    try {
      const decided = await lookAfterFailedRecord(invoice, failure);
      if (decided) return decided;
    } catch {
      if (attempt < STAND_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, FAILED_LOOK_PAUSE_MS));
    }
  }
  return null;
}

/** One look, and its write. Null when the row changed in between. */
async function lookAfterFailedRecord(invoice: CreatedReversalInvoice, failure: unknown): Promise<Decision | null> {
  const { claim } = invoice;
  const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: claim.id }, select: { status: true, startedAt: true, manuallyResolvedAt: true, responsePayload: true, updatedAt: true } });
  const { responsePayload, ...asRead } = row;
  const resolved = row.manuallyResolvedAt !== null;
  const onRecord = await readCloseRecord(prisma, invoice);
  if (onRecord === "this-invoice") return { outcome: resolved ? "same-invoice" : "recorded", replaced: null };
  if (onRecord !== "none") return { outcome: onRecord, replaced: null };
  const other = await replacedName(prisma, responsePayload, invoice);
  // Asked again here: a record that failed for want of a session, say, never got to ask.
  const anotherRefunds = failure instanceof AnotherRefundsInvoiceError || (await isRecordedReversalInvoice(prisma, invoice.invoiceId));
  // Another refund's invoice never takes the place of this refund's own: the row goes on naming that one, under no run's claim.
  const keeps = anotherRefunds ? other : null;
  const naming = keeps === null ? namingTheInvoice(responsePayload, invoice, anotherRefunds) : namingTheInvoice(responsePayload, { invoiceId: keeps });
  const named = await prisma.xeroSyncOperation.updateMany({
    where: { id: claim.id, ...asRead },
    data: {
      ...naming,
      ...(resolved ? {} : { status: "FAILED", completedAt: new Date(), startedAt: keeps === null && stampedBy(row, claim) ? undefined : null }),
    },
  });
  if (named.count !== 1) return null;
  return { outcome: resolved ? "resolved-by-hand" : "record-failed", replaced: keeps === null ? other : null, anotherRefunds };
}

/** What the record, or the look after one that failed, decided. `replaced`: another invoice the row named until this run's write. */
interface Decision {
  outcome: NotRecordedOutcome | "recorded" | "record-failed";
  replaced: string | null;
  /** The look found this run's invoice on record as another failed refund's reversal, or did not. */
  anotherRefunds?: boolean;
}

/** The invoice the row names, where it is not this one or another failed refund's: Xero forgot the key and made two, and once this run writes the row names only this one. */
async function replacedName(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, responsePayload: unknown, { invoiceId }: CreatedReversalInvoice): Promise<string | null> {
  const named = namedReversalInvoiceId(responsePayload);
  return named === null || named === invoiceId || (await isRecordedReversalInvoice(db, named)) ? null : named;
}

async function recordOrStandDown(invoice: CreatedReversalInvoice): Promise<Decision> {
  const { claim, reversal, invoiceId } = invoice;
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, reversal.paymentId);
    const onRecord = await readCloseRecord(tx, invoice);
    if (onRecord === "another-invoice" || onRecord === "voided-invoice") return { outcome: onRecord, replaced: null };
    if (onRecord === "none" && (await isRecordedReversalInvoice(tx, invoiceId))) throw new AnotherRefundsInvoiceError(invoiceId);
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: claim.id, manuallyResolvedAt: null },
      data: { requestPayload: sanitizeForJson(invoice.requestPayload), lastErrorCode: null, lastErrorMessage: null },
    });
    // Read under that write's row lock: a look (`lookAfterFailedRecord`) takes no other, and could name an invoice in between.
    const row = await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: claim.id }, select: { status: true, responsePayload: true } });
    const replaced = await replacedName(tx, row.responsePayload, invoice);
    if (claimed.count !== 1) {
      if (onRecord === "this-invoice") return { outcome: "same-invoice", replaced: null };
      await tx.xeroSyncOperation.update({ where: { id: claim.id }, data: { ...namingTheInvoice(row.responsePayload, invoice) } });
      return { outcome: "resolved-by-hand", replaced };
    }
    if (namedReversalInvoiceId(row.responsePayload) !== null) {
      await tx.xeroSyncOperation.update({
        where: { id: claim.id },
        data: { responsePayload: responsePayloadStating(row.responsePayload, null), startedAt: row.status === "FAILED" ? claim.startedAt : undefined },
      });
    }
    if (onRecord === "none") await upsertXeroObjectLink(cardRefundReversalInvoiceLink(reversal, invoice), { store: tx });
    return { outcome: "recorded", replaced };
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/** The row names the invoice, under the code that keeps Retry off it; any "none was made" is taken back, so a resolved row is asked about again. */
const namingTheInvoice = (responsePayload: unknown, { invoiceId }: Pick<CreatedReversalInvoice, "invoiceId">, anotherRefunds = false) => ({
  lastErrorCode: XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE,
  lastErrorMessage: unrecordedReversalInvoiceMessage(invoiceId, anotherRefunds),
  responsePayload: responsePayloadStating(responsePayload, { unrecordedInvoiceId: invoiceId }),
});

const RETRY_FINISHES_IT = `If the operation is failed and not resolved, press Retry to finish it: ${RETRY_MAKES_NO_SECOND_INVOICE}`;

/** What the officers are told to do about the invoice. */
function nextSteps(reason: Exclude<NotRecordedOutcome, "same-invoice"> | "record-failed", anotherRefunds: boolean): string {
  if (anotherRefunds && (reason === "record-failed" || reason === "resolved-by-hand")) {
    return `An officer gave it as another failed refund's reversal, so the app did not record it here or a payment against it. Do not void it or retry the operation. If the operation names a different invoice, that one is this refund's: record its number instead. Otherwise: ${NEEDS_ITS_OWN_REVERSAL_INVOICE}`;
  }
  if (reason === "another-invoice") {
    return `This refund's reversal invoice was already on record, so Xero may now hold two. Check in Xero, and void this one: the one on record is the one the app counts. The app did not record this one or a payment against it. ${RETRY_FINISHES_IT}`;
  }
  if (reason === "voided-invoice") {
    return `This refund's reversal invoice on record was voided in Xero, so this one may be the only one left, and the app counts neither. The app did not record it or a payment against it. Only one reversal invoice may stay live for one refund. Open the operation under Xero operations, press "${REPLACE_REVERSAL_LABEL}" and give the number of the one you are keeping: this one, or another you made in its place. Then void any other that is still live, or Xero ends short by that refund.`;
  }
  const byHand = reason === "record-failed" ? ` Resolve the operation by hand to do so, marking it failed first if it still shows as running. If it already has this invoice on record, do nothing. If it has another that is live in Xero, void this one; if that one was voided, press "${REPLACE_REVERSAL_LABEL}" and give the number of the one you are keeping, this one or another you made in its place, then void any other that is still live. If its message names a different invoice, or says this one is on record for another failed refund, ask the treasurer before you void this one.` : "";
  return `The app did not record it or a payment against it. Do not retry the operation. Open it under Xero operations and record this invoice's number, or void the invoice in Xero and say that none was made.${byHand}`;
}

/** Report the invoice the row named before this run's, by the same trace. Its own alert went out when it was named, so this one is keyed apart. */
async function traceReplacedInvoice(invoice: CreatedReversalInvoice, replaced: string): Promise<void> {
  const next = `Another run of the operation then got a second invoice from Xero, ${nameReversalInvoice(invoice.invoiceId)}, and the operation keeps only that one, so Xero may hold two for one refund. Open this one in Xero and void it if it is still live.`;
  await traceMadeInvoice({ ...invoice, invoiceId: replaced, invoiceNumber: null }, { reason: "replaced", next, alertLater: "replaced" });
}

/** Report an invoice this run made and did not record. False when only the log has it. */
async function traceInvoice(invoice: CreatedReversalInvoice, reason: Exclude<NotRecordedOutcome, "same-invoice"> | "record-failed", anotherRefunds: boolean, error: unknown): Promise<boolean> {
  return traceMadeInvoice(invoice, { reason, next: nextSteps(reason, anotherRefunds), error });
}

/** Log, audit and alert the invoice, each step caught (`traceLateXeroObject`). False when the row could not be read, so only the log has it. */
async function traceMadeInvoice(invoice: CreatedReversalInvoice, { reason, next, error, alertLater }: { reason: string; next: string; error?: unknown; alertLater?: string }): Promise<boolean> {
  const { claim: { id: operationId }, reversal, invoiceId, invoiceNumber } = invoice;
  const trace = { operationId, ...reversal, invoiceId, invoiceNumber, reason };
  logger.warn({ ...trace, ...(error === undefined ? {} : { err: error }) }, "Failed card refund's reversal invoice made in Xero and not recorded (INV-INT-029, ALP-1102)");
  return (await traceLateXeroObject({
    operationId,
    xeroObjectId: invoiceId,
    trace,
    notRecorded: "Reversal invoice from Xero not recorded",
    issue: "ALP-1102",
    sameObject: "The operation already records this reversal invoice: nothing to alert (ALP-1102)",
    audit: async (row) => {
      await createAuditLog({
        action: LATE_REVERSAL_INVOICE_NOT_RECORDED_ACTION,
        targetId: reversal.bookingId,
        entityType: "XeroSyncOperation",
        entityId: operationId,
        category: "xero",
        severity: "important",
        outcome: "blocked",
        summary: "Failed card refund's reversal invoice made in Xero, not recorded",
        details: `Xero made reversal invoice ${nameReversalInvoice(invoiceId)}. ${next}`,
        metadata: { ...trace, rowFound: row !== null },
      });
    },
    lateObject: async () => ({
      xeroObjectType: "INVOICE",
      xeroObjectId: invoiceId,
      xeroObjectNumber: null,
      amount: await clubFormatValues().then((format) => formatCents(reversal.amountCents, format), () => null),
      bookingId: reversal.bookingId,
    }),
    alertMessage: (_row, late) =>
      `${reason === "record-failed" ? `The app could not record ${describeUnrecordedObject(late)}, made in Xero for a failed card refund.` : `On this Xero operation, ${stalledAttemptCameBack(late)}`} Open it in Xero: ${buildXeroInvoiceUrl(invoiceId)}. ${next}`,
    alertWarning: "Failed card refund's reversal invoice made in Xero is not recorded on its operation (INV-INT-029, ALP-1102)",
    alertLater,
  })).kind !== "unread";
}
