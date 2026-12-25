/**
 * ALP-1102 (`INV-INT-054`, `INV-INT-029`, `INV-PAY-151`): the reversal worker's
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
 *   that one was voided since, that this one may be the only one left;
 * - it records none: a "none was made" is taken back, so the row is listed
 *   and asked about again (`readUnstatedReversalRowIds`), and the officers are
 *   told the number to give there. Only a person's answer links it, since only
 *   that asks again about a voided note's returned money.
 *
 * Nor is an invoice an officer gave for another failed refund while this run
 * was out: one invoice reverses one refund. That run's record fails, and the
 * row and the officers are told this refund still needs its own.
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
  responsePayloadStating,
  type QueuedCardRefundReversalInvoiceOutboxPayload,
} from "@/lib/xero-card-refund-reversal-outbox";
import { traceLateXeroObject } from "@/lib/xero-late-note-trace";
import { describeUnrecordedObject, stalledAttemptCameBack } from "@/lib/xero-success-after-resolution-alert";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";

/** The audit action of a reversal invoice Xero made that the worker did not record. */
export const LATE_REVERSAL_INVOICE_NOT_RECORDED_ACTION = "xero.refund_reversal_invoice.late_invoice_not_recorded";

export interface CreatedReversalInvoice {
  operationId: string;
  reversal: Pick<QueuedCardRefundReversalInvoiceOutboxPayload, "bookingId" | "paymentId" | "closeTaskId" | "amountCents">;
  invoiceId: string;
  invoiceNumber: string | null;
  documentDate: string;
  /** The request as sent, kept on the row. */
  requestPayload: Record<string, unknown>;
}

/**
 * Why the run's invoice is not on record by this run. `same-invoice`: the
 * close already records it. `another-invoice`: the close records a different
 * one. `voided-invoice`: it does, and that one was voided or deleted in Xero.
 * `resolved-by-hand`: the row was resolved and no invoice is recorded.
 */
type NotRecordedOutcome = "same-invoice" | "another-invoice" | "voided-invoice" | "resolved-by-hand";

/**
 * Thrown after the invoice is traced, so the worker takes no payment on it and
 * never fails the officer's row, and the outbox never counts the run a success.
 */
export class ReversalInvoiceNotRecordedError extends Error {
  constructor(readonly outcome: NotRecordedOutcome, invoice: CreatedReversalInvoice) {
    super(`Xero answered with reversal invoice ${named(invoice)}, which Xero operation ${invoice.operationId} ${outcome === "same-invoice" ? "already has on record. Nothing more to do." : "did not record. Do not retry: check it in Xero."}`);
    this.name = "ReversalInvoiceNotRecordedError";
  }
}

function named(invoice: Pick<CreatedReversalInvoice, "invoiceId" | "invoiceNumber">): string {
  return `${invoice.invoiceNumber ?? invoice.invoiceId} (Xero id ${invoice.invoiceId})`;
}

/** What the close has on record, this invoice first: a voided or deleted one stays on record, its link inactive. */
async function readCloseRecord(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, { reversal, invoiceId }: CreatedReversalInvoice): Promise<"none" | "this-invoice" | "another-invoice" | "voided-invoice"> {
  const links = await db.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: reversal.paymentId, xeroObjectType: "INVOICE", role: CARD_REFUND_REVERSAL_INVOICE_ROLE, metadata: { path: ["closeTaskId"], equals: reversal.closeTaskId } },
    select: { xeroObjectId: true, active: true },
  });
  if (links.length === 0) return "none";
  if (links.some((link) => link.xeroObjectId === invoiceId)) return "this-invoice";
  return links.some((link) => link.active) ? "another-invoice" : "voided-invoice";
}

/** The invoice is on record as another failed refund's reversal, on this payment or any other. */
class AnotherRefundsInvoiceError extends Error {
  constructor(invoice: CreatedReversalInvoice) {
    super(`Reversal invoice ${named(invoice)} is already on record for another failed refund.`);
    this.name = "AnotherRefundsInvoiceError";
  }
}

async function refuseAnotherRefundsInvoice(tx: Prisma.TransactionClient, invoice: CreatedReversalInvoice): Promise<void> {
  const link = await tx.xeroObjectLink.findFirst({ where: { xeroObjectType: "INVOICE", xeroObjectId: invoice.invoiceId, role: CARD_REFUND_REVERSAL_INVOICE_ROLE }, select: { id: true } });
  if (link) throw new AnotherRefundsInvoiceError(invoice);
}

/**
 * Record the invoice, or trace it and throw {@link ReversalInvoiceNotRecordedError}.
 * A record that fails for any other reason (its locks were held too long, say)
 * is traced too, and throws a message telling the officer to resolve the row
 * with the number: a Retry could make a second invoice.
 */
export async function recordCreatedReversalInvoice(invoice: CreatedReversalInvoice): Promise<void> {
  let outcome: NotRecordedOutcome | "recorded" | "record-failed";
  let failure: unknown;
  try {
    outcome = await recordOrStandDown(invoice);
  } catch (error) {
    failure = error;
    outcome = await standAfterFailedRecord(invoice, failure);
  }
  if (outcome === "recorded") return;
  if (outcome !== "same-invoice") await traceInvoice(invoice, outcome, failure);
  if (outcome === "record-failed") throw new Error(notRecordedRowMessage(invoice, failure), { cause: failure });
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
 * nobody has resolved loses to this write. One write guarded on the row as it
 * was read, with no other lock; a row changed meanwhile is read again. Never
 * throws: a database that stays away leaves the alert to say what to check, or
 * only the log if it is still away then (`traceLateXeroObject`).
 */
async function standAfterFailedRecord(invoice: CreatedReversalInvoice, failure: unknown): Promise<NotRecordedOutcome | "recorded" | "record-failed"> {
  for (let attempt = 1; attempt <= STAND_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await lookAfterFailedRecord(invoice, failure);
      if (outcome) return outcome;
    } catch {
      if (attempt < STAND_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, FAILED_LOOK_PAUSE_MS));
    }
  }
  return "record-failed";
}

/** One look, and its write. Null when the row changed in between. */
async function lookAfterFailedRecord(invoice: CreatedReversalInvoice, failure: unknown): Promise<NotRecordedOutcome | "recorded" | "record-failed" | null> {
  const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: invoice.operationId }, select: { manuallyResolvedAt: true, responsePayload: true, updatedAt: true } });
  const resolved = row.manuallyResolvedAt !== null;
  const onRecord = await readCloseRecord(prisma, invoice);
  if (onRecord === "this-invoice") return resolved ? "same-invoice" : "recorded";
  if (onRecord !== "none") return onRecord;
  const { responsePayload, lastErrorMessage } = askedForItsNumber(row.responsePayload, invoice, failure);
  const named = await prisma.xeroSyncOperation.updateMany({ where: { id: invoice.operationId, manuallyResolvedAt: row.manuallyResolvedAt, updatedAt: row.updatedAt }, data: { lastErrorMessage, responsePayload: resolved ? responsePayload : undefined } });
  if (named.count !== 1) return null;
  return resolved ? "resolved-by-hand" : "record-failed";
}

async function recordOrStandDown(invoice: CreatedReversalInvoice): Promise<NotRecordedOutcome | "recorded"> {
  const { operationId, reversal } = invoice;
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, reversal.paymentId);
    const onRecord = await readCloseRecord(tx, invoice);
    if (onRecord === "another-invoice" || onRecord === "voided-invoice") return onRecord;
    if (onRecord === "none") await refuseAnotherRefundsInvoice(tx, invoice);
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: operationId, manuallyResolvedAt: null },
      data: { requestPayload: sanitizeForJson(invoice.requestPayload) },
    });
    if (onRecord === "this-invoice") return claimed.count === 1 ? "recorded" : "same-invoice";
    if (claimed.count === 1) {
      await upsertXeroObjectLink(cardRefundReversalInvoiceLink(reversal, invoice), { store: tx });
      return "recorded";
    }
    const row = await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId }, select: { responsePayload: true } });
    const { responsePayload, lastErrorMessage } = askedForItsNumber(row.responsePayload, invoice);
    await tx.xeroSyncOperation.update({ where: { id: operationId }, data: { responsePayload, lastErrorMessage } });
    return "resolved-by-hand";
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/** A row resolved by hand, asked about again: any "none was made" is taken back, and it names the invoice. */
const askedForItsNumber = (responsePayload: unknown, invoice: CreatedReversalInvoice, failure?: unknown) => ({
  responsePayload: responsePayloadStating(responsePayload, null),
  lastErrorMessage: notRecordedRowMessage(invoice, failure),
});

const NEEDS_ITS_OWN_INVOICE = "One invoice reverses one refund, so make another in Xero for this one and record its number on this operation, or say that none was made.";

/** What the officer reads on the row. */
function notRecordedRowMessage(invoice: CreatedReversalInvoice, failure?: unknown): string {
  if (failure instanceof AnotherRefundsInvoiceError) return `${failure.message} Do not retry. ${NEEDS_ITS_OWN_INVOICE}`;
  return `Xero made reversal invoice ${named(invoice)}, but the app has not recorded it. Do not retry. Record its number on this operation, or void it in Xero and say that none was made.`;
}

/** What the officers are told to do about the invoice. */
function nextSteps(reason: Exclude<NotRecordedOutcome, "same-invoice"> | "record-failed", failure: unknown): string {
  if (failure instanceof AnotherRefundsInvoiceError && (reason === "record-failed" || reason === "resolved-by-hand")) {
    return `An officer gave it as another failed refund's reversal, so the app did not record it here or a payment against it. Do not void it or retry the operation. ${NEEDS_ITS_OWN_INVOICE}`;
  }
  if (reason === "another-invoice") {
    return "This refund's reversal invoice was already on record, so Xero may now hold two. Check in Xero, and void this one: the one on record is the one the app counts. The app did not record this one or a payment against it.";
  }
  if (reason === "voided-invoice") {
    return "This refund's reversal invoice on record was voided in Xero, so this one may be the only one left, and the app counts neither. The app did not record it or a payment against it. Ask the treasurer what Xero needs before you void it.";
  }
  const byHand = reason === "record-failed" ? " Resolve the operation by hand to do so, marking it failed first if it still shows as running. If it already has this invoice on record, do nothing. If it has another that is live in Xero, void this one; if that one was voided, ask the treasurer first." : "";
  return `The app did not record it or a payment against it. Do not retry the operation. Open it under Xero operations and record this invoice's number, or void the invoice in Xero and say that none was made.${byHand}`;
}

/** Log, audit and alert the unrecorded invoice, each step caught (`traceLateXeroObject`). */
async function traceInvoice(invoice: CreatedReversalInvoice, reason: Exclude<NotRecordedOutcome, "same-invoice"> | "record-failed", error?: unknown): Promise<void> {
  const { operationId, reversal, invoiceId, invoiceNumber } = invoice;
  const trace = { operationId, ...reversal, invoiceId, invoiceNumber, reason };
  logger.warn({ ...trace, ...(error === undefined ? {} : { err: error }) }, "Failed card refund's reversal invoice made in Xero and not recorded (INV-INT-029, ALP-1102)");
  const next = nextSteps(reason, error);
  await traceLateXeroObject({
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
        details: `Xero made invoice ${named(invoice)}. ${next}`,
        metadata: { ...trace, rowFound: row !== null },
      });
    },
    lateObject: async () => ({
      xeroObjectType: "INVOICE",
      xeroObjectId: invoiceId,
      xeroObjectNumber: invoiceNumber,
      amount: await clubFormatValues().then((format) => formatCents(reversal.amountCents, format), () => null),
      bookingId: reversal.bookingId,
    }),
    alertMessage: (_row, late) =>
      `${reason === "record-failed" ? `The app could not record ${describeUnrecordedObject(late)}, made in Xero for a failed card refund.` : `On this Xero operation, ${stalledAttemptCameBack(late)}`} ${next}`,
    alertWarning: "Failed card refund's reversal invoice made in Xero is not recorded on its operation (INV-INT-029, ALP-1102)",
  });
}
