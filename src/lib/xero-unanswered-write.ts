import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE } from "@/lib/own-money-overpayment-payload";
import { prisma } from "@/lib/prisma";
import { refundNoteRetryGroups } from "@/lib/refund-note-retry-group";
import { STRIPE_XERO_QUEUE_TYPES } from "@/lib/stripe-xero-posting-payload";
import { XeroRefundCreditNoteUnansweredError } from "@/lib/xero-applied-credit-operation-serialization";
import { groupSettlementInvoiceCreateRowsWhere } from "@/lib/xero-group-settlement-invoice-outbox";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { holdsRecordedXeroSuccess } from "@/lib/xero-operation-outcome-guard";
import { XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE, XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { buildXeroOperationRequeueCorrelationKey, parseXeroOperationRequeueOriginalId } from "@/lib/xero-requeue-key";
import { isPaymentRefundNoteCreateRow } from "@/lib/xero-refund-note-in-flight";
import { paymentRefundNoteCreateRowsWhere } from "@/lib/xero-resolved-in-xero-fences";

/**
 * ALP-1198 (`INV-INT-058`): A CREATE THE APP ENDED WITHOUT AN ANSWER.
 *
 * Every Xero request is ended at a time limit, and a create ended that way may
 * have been made. Its row is FAILED under `XERO_WRITE_UNANSWERED_ERROR_CODE`.
 * Xero forgets an idempotency key after minutes, so a copy the app queues later
 * would make a second document. Until somebody settles the row, nothing the app
 * does by itself sends that document again: an officer looks in Xero, then
 * retries the row or resolves it by hand.
 */

type OperationReader = Pick<Prisma.TransactionClient, "xeroSyncOperation">;

/** Operations that make something new in Xero. Repeating an update, a void or a removal makes nothing. */
const CREATING_OPERATION_TYPES: readonly string[] = ["CREATE", "ALLOCATE"];

/**
 * Creates that are safe to run again after an unanswered one, so nothing holds
 * them: each looks in Xero for what the earlier send made before it sends, or
 * (the supplementary invoice) asks its own gate (`INV-PAY-183`).
 */
const LOOKS_IN_XERO_FIRST: readonly (string | null)[] = [
  XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE,
  XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
  XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
  XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE,
  ...STRIPE_XERO_QUEUE_TYPES,
];

/** This row's own create was ended without an answer, and no officer has resolved it. */
export function isUnansweredXeroCreate(row: {
  status: string;
  operationType: string;
  queueType: string | null;
  lastErrorCode: string | null;
  manuallyResolvedAt: Date | null;
}): boolean {
  return (
    row.status === "FAILED" &&
    row.lastErrorCode === XERO_WRITE_UNANSWERED_ERROR_CODE &&
    row.manuallyResolvedAt === null &&
    CREATING_OPERATION_TYPES.includes(row.operationType) &&
    !LOOKS_IN_XERO_FIRST.includes(row.queueType)
  );
}

/**
 * The oldest unanswered create among `rowsWhere` that nothing has settled.
 * Settled: a later run of the same document (`refundNoteRetryGroups`: the same
 * key, or a retry that names its original) raised it or was resolved by hand,
 * or an officer's retry of it succeeded.
 */
export async function firstUnsettledUnansweredCreate(
  rowsWhere: Prisma.XeroSyncOperationWhereInput,
  db: OperationReader,
  counts: (row: XeroSyncOperation) => boolean = () => true,
): Promise<{ id: string; group: ReadonlySet<string> } | null> {
  const found = await db.xeroSyncOperation.findFirst({
    where: { AND: [rowsWhere, { status: "FAILED", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE, manuallyResolvedAt: null }] },
    select: { id: true },
  });
  if (!found) return null;
  const rows = await db.xeroSyncOperation.findMany({
    where: rowsWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const groupOf = refundNoteRetryGroups(rows);
  const endedAt = (row: XeroSyncOperation) => (row.manuallyResolvedAt ?? row.completedAt ?? row.createdAt).getTime();
  for (const row of rows) {
    if (!isUnansweredXeroCreate(row) || !counts(row)) continue;
    const document = rows.filter((other) => groupOf.get(other.id) === groupOf.get(row.id));
    const settled = document.some(
      (other) =>
        other.id !== row.id &&
        endedAt(other) >= endedAt(row) &&
        (other.manuallyResolvedAt !== null || holdsRecordedXeroSuccess(other.status)),
    );
    if (settled) continue;
    const retried = await db.xeroSyncOperation.findFirst({
      where: {
        operationType: XERO_REQUEUE_OPERATION_TYPE,
        status: "SUCCEEDED",
        correlationKey: { in: document.map((other) => buildXeroOperationRequeueCorrelationKey(other.id)) },
        completedAt: { gte: new Date(endedAt(row)) },
      },
      select: { id: true },
    });
    if (!retried) return { id: row.id, group: new Set(document.map((other) => other.id)) };
  }
  return null;
}

type HeldOperation = Parameters<typeof isPaymentRefundNoteCreateRow>[0] & { id: string; correlationKey: string | null; createdAt: Date };

/**
 * The unanswered create that holds `operation` back, or null. The same document
 * holds a copy of itself. A payment's refund notes hold each other, because one
 * note may be sized from what the others leave uncovered. So do a group
 * settlement's invoices: each replaces the one before under a key of its own, and
 * one the app never recorded is never voided. `sameDocument` says which it is.
 */
export async function findUnansweredCreateHolding(
  operation: HeldOperation,
  db: OperationReader = prisma,
): Promise<{ id: string; sameDocument: boolean; refundNoteOf: string | null } | null> {
  if (!CREATING_OPERATION_TYPES.includes(operation.operationType) || LOOKS_IN_XERO_FIRST.includes(operation.queueType)) return null;
  if (isPaymentRefundNoteCreateRow(operation)) {
    const note = await findUnansweredRefundNote(operation.localId, db);
    return note && { id: note.id, sameDocument: note.group.has(operation.id), refundNoteOf: operation.localId };
  }
  if (isGroupInvoice(operation)) {
    const invoice = await firstUnsettledUnansweredCreate(groupSettlementInvoiceCreateRowsWhere(operation.localId), db, (row) => row.xeroObjectId === null);
    return invoice && { id: invoice.id, sameDocument: invoice.group.has(operation.id), refundNoteOf: null };
  }
  if (!operation.correlationKey) return null;
  const { correlationKey, entityType, operationType } = operation;
  const copy = await firstUnsettledUnansweredCreate({ correlationKey, entityType, operationType }, db);
  return copy && { id: copy.id, sameDocument: true, refundNoteOf: null };
}

function isGroupInvoice<Row extends Pick<HeldOperation, "queueType" | "localId">>(operation: Row): operation is Row & { localId: string } {
  return operation.queueType === XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE && operation.localId !== null;
}

/**
 * An earlier invoice of the same group settlement that is being sent now, or
 * null. It may yet go unanswered, so the next one waits to learn. The earlier one
 * asks nothing: one still queued finds itself superseded and raises nothing.
 */
export async function findEarlierGroupInvoiceSending(operation: HeldOperation, db: OperationReader = prisma): Promise<{ id: string } | null> {
  if (!isGroupInvoice(operation)) return null;
  return db.xeroSyncOperation.findFirst({
    where: { ...groupSettlementInvoiceCreateRowsWhere(operation.localId), id: { not: operation.id }, status: "RUNNING", createdAt: { lt: operation.createdAt } },
    select: { id: true },
  });
}

/** The payment's oldest refund note Xero never answered for and nobody has settled, or null. */
export async function findUnansweredRefundNote(paymentId: string, db: OperationReader = prisma) {
  // A row that names its note is a note Xero made: what went unanswered came after it.
  return firstUnsettledUnansweredCreate(paymentRefundNoteCreateRowsWhere(paymentId), db, (row) => row.xeroObjectId === null && isPaymentRefundNoteCreateRow(row));
}

/**
 * Asked by a refund-note create that sizes itself from the payment, once no
 * other note is in flight: one whose time limit passed after the outbox asked
 * `findUnansweredCreateHolding` is found here, before this note is sized. An
 * officer's retry (its REQUEUE row) of the unanswered note itself goes on.
 */
export async function assertNoUnansweredRefundNote(paymentId: string, requeueOperationId?: string): Promise<void> {
  const note = await findUnansweredRefundNote(paymentId);
  if (!note) return;
  const requeue = requeueOperationId
    ? await prisma.xeroSyncOperation.findUnique({ where: { id: requeueOperationId }, select: { correlationKey: true } })
    : null;
  const retried = parseXeroOperationRequeueOriginalId(requeue?.correlationKey);
  if (!retried || !note.group.has(retried)) throw new XeroRefundCreditNoteUnansweredError(paymentId, note.id);
}

/** The response of a queued copy closed CANCELLED because an earlier send of its document has no answer yet. */
export function unansweredCopySkippedPayload(unansweredOperationId: string) {
  return {
    skipped: "earlier-send-unanswered",
    unansweredOperationId,
    reason: `Xero did not answer an earlier send of this document (operation ${unansweredOperationId}), so it may already be there. This copy was not sent. Check Xero, then retry or resolve that operation.`,
  } as const;
}

/**
 * Why a retry must not be queued now, or null. Nobody has looked in Xero for
 * this row when `unattended` (Retry all), so that never repeats an unanswered
 * create; an officer who retries the one row has been told to look. Neither may
 * raise a payment's refund note, or a group's invoice, while another is unanswered.
 */
export async function unansweredCreateRetryRefusal(
  operation: HeldOperation & Parameters<typeof isUnansweredXeroCreate>[0],
  options: { unattended: boolean },
): Promise<string | null> {
  const holding = await findUnansweredCreateHolding(operation);
  if (holding && !holding.sameDocument && !holding.refundNoteOf) {
    return `Xero did not answer operation ${holding.id}, another invoice for this group, so that invoice may already be there. Check Xero and void it if it is there, then retry or resolve operation ${holding.id} first.`;
  }
  if (holding && !holding.sameDocument) {
    return `Xero did not answer refund credit note operation ${holding.id} on this payment, so that note may already be there. Check Xero, then retry or resolve operation ${holding.id} first.`;
  }
  return options.unattended && (holding || isUnansweredXeroCreate(operation))
    ? "Xero did not answer this operation, so what it sent may already be there. Check Xero first. If it is not there, retry this operation by itself; if it is, resolve it by hand."
    : null;
}
