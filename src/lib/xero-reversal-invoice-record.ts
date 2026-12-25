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
 * - it records another: the officers are told Xero may hold two;
 * - it records none: a "none was made" is taken back, so the row is listed
 *   and asked about again (`readUnstatedReversalRowIds`), and the officers are
 *   told the number to give there. Only a person's answer links it, since only
 *   that asks again about a voided note's returned money.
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
 * one. `resolved-by-hand`: the row was resolved and no invoice is recorded.
 */
type NotRecordedOutcome = "same-invoice" | "another-invoice" | "resolved-by-hand";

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

/** The invoices on record for this close, live, voided or deleted. */
async function readCloseInvoiceIds(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, reversal: CreatedReversalInvoice["reversal"]): Promise<string[]> {
  const links = await db.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: reversal.paymentId, xeroObjectType: "INVOICE", role: CARD_REFUND_REVERSAL_INVOICE_ROLE, metadata: { path: ["closeTaskId"], equals: reversal.closeTaskId } },
    select: { xeroObjectId: true },
  });
  return links.map((link) => link.xeroObjectId);
}

/**
 * Record the invoice, or trace it and throw {@link ReversalInvoiceNotRecordedError}.
 * A record that fails for any other reason (its locks were held too long, say)
 * is traced too, and throws a message telling the officer to resolve the row
 * with the number: a Retry could make a second invoice.
 */
export async function recordCreatedReversalInvoice(invoice: CreatedReversalInvoice): Promise<void> {
  let outcome: NotRecordedOutcome | "recorded";
  try {
    outcome = await recordOrStandDown(invoice);
  } catch (error) {
    // A commit whose answer was lost still recorded it.
    if ((await readCloseInvoiceIds(prisma, invoice.reversal).catch((): string[] => [])).includes(invoice.invoiceId)) return;
    await traceInvoice(invoice, "record-failed", error);
    throw new Error(notRecordedRowMessage(invoice), { cause: error });
  }
  if (outcome === "recorded") return;
  if (outcome !== "same-invoice") await traceInvoice(invoice, outcome);
  throw new ReversalInvoiceNotRecordedError(outcome, invoice);
}

async function recordOrStandDown(invoice: CreatedReversalInvoice): Promise<NotRecordedOutcome | "recorded"> {
  const { operationId, reversal } = invoice;
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, reversal.paymentId);
    const onRecord = await readCloseInvoiceIds(tx, reversal);
    if (onRecord.length > 0 && !onRecord.includes(invoice.invoiceId)) return "another-invoice";
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: operationId, manuallyResolvedAt: null },
      data: { requestPayload: sanitizeForJson(invoice.requestPayload) },
    });
    if (onRecord.length > 0) return claimed.count === 1 ? "recorded" : "same-invoice";
    if (claimed.count === 1) {
      await upsertXeroObjectLink(cardRefundReversalInvoiceLink(reversal, invoice), { store: tx });
      return "recorded";
    }
    const row = await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId }, select: { responsePayload: true } });
    await tx.xeroSyncOperation.update({
      where: { id: operationId },
      data: { responsePayload: responsePayloadStating(row.responsePayload, null), lastErrorMessage: notRecordedRowMessage(invoice) },
    });
    return "resolved-by-hand";
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/** What the officer reads on the row. */
function notRecordedRowMessage(invoice: CreatedReversalInvoice): string {
  return `Xero made reversal invoice ${named(invoice)}, but the app has not recorded it. Do not retry. Record its number on this operation, or void it in Xero and say that none was made.`;
}

/** Log, audit and alert the unrecorded invoice, each step caught (`traceLateXeroObject`). */
async function traceInvoice(invoice: CreatedReversalInvoice, reason: Exclude<NotRecordedOutcome, "same-invoice"> | "record-failed", error?: unknown): Promise<void> {
  const { operationId, reversal, invoiceId, invoiceNumber } = invoice;
  const trace = { operationId, ...reversal, invoiceId, invoiceNumber, reason };
  logger.warn({ ...trace, ...(error === undefined ? {} : { err: error }) }, "Failed card refund's reversal invoice made in Xero and not recorded (INV-INT-029, ALP-1102)");
  const next =
    reason === "another-invoice"
      ? "This refund's reversal invoice was already on record, so Xero may now hold two. Check both in Xero and void the one that is not needed. The app did not record this one or a payment against it."
      : `The app did not record it or a payment against it. Do not retry the operation. Open it under Xero operations and record this invoice's number, or void the invoice in Xero and say that none was made.${reason === "record-failed" ? " Resolve the operation by hand to do so, marking it failed first if it still shows as running." : ""}`;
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
