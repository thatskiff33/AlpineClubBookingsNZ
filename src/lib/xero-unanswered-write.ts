import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { XERO_OUTBOX_AGE_UP_CREDIT_TYPE } from "@/lib/age-up-credit-payload";
import { XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE } from "@/lib/own-money-overpayment-payload";
import { prisma } from "@/lib/prisma";
import { refundNoteRetryGroups } from "@/lib/refund-note-retry-group";
import { STRIPE_XERO_QUEUE_TYPES } from "@/lib/stripe-xero-posting-payload";
import { XeroRefundCreditNoteUnansweredError } from "@/lib/xero-applied-credit-operation-serialization";
import { groupSettlementInvoiceCreateRowsWhere } from "@/lib/xero-group-settlement-invoice-outbox";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { asRecord } from "@/lib/xero-json";
import { namesItsInvoice } from "@/lib/xero-booking-invoice-mark";
import { endedWithoutAnAnswer, ENDED_WITHOUT_AN_ANSWER_CODES } from "@/lib/xero-operation-error-codes";
import { holdsRecordedXeroSuccess } from "@/lib/xero-operation-outcome-guard";
import { XERO_OUTBOX_BOOKING_INVOICE_TYPE, XERO_OUTBOX_ENTRANCE_FEE_TYPE, XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE, XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { buildXeroOperationRequeueCorrelationKey, parseXeroOperationRequeueOriginalId } from "@/lib/xero-requeue-key";
import { isPaymentRefundNoteCreateRow } from "@/lib/xero-refund-note-in-flight";
import { paymentRefundNoteCreateRowsWhere, type resolvedSiblingCopySkippedPayload } from "@/lib/xero-resolved-in-xero-fences";
import { CREATING_OPERATION_TYPES, GROUP_INVOICE_EXIT, GROUP_INVOICE_RESOLVE_REFUSAL, GROUP_INVOICE_RETRY_AFTER_MINUTES, MEMBER_INVOICE_RESOLVE_REFUSAL, isGroupInvoiceCreate, isMemberInvoiceCreate } from "@/lib/xero-unanswered-exit";

/**
 * ALP-1198 (`INV-INT-058`): A CREATE THE APP ENDED WITHOUT AN ANSWER.
 *
 * A create may have been made where the app ended it at its time limit, the
 * connection dropped, Xero answered 5xx, or its worker died (ALP-1270). Its row is
 * FAILED under one of `ENDED_WITHOUT_AN_ANSWER_CODES`. A refusal, or a connection
 * that never opened, left nothing in Xero and carries neither code.
 * Xero forgets an idempotency key after minutes, so a copy the app queues later
 * would make a second document. Until somebody settles the row, nothing the app
 * does by itself sends that document again: an officer looks in Xero, then
 * retries the row or resolves it by hand.
 */

const endedAt = (row: Pick<XeroSyncOperation, "manuallyResolvedAt" | "completedAt" | "createdAt">) => (row.manuallyResolvedAt ?? row.completedAt ?? row.createdAt).getTime();

type OperationReader = Pick<Prisma.TransactionClient, "xeroSyncOperation">;

/**
 * Creates that are safe to run again after an unanswered one, so nothing holds
 * them: each looks in Xero for what the earlier send made before it sends, or
 * (the supplementary invoice) asks its own gate (`INV-PAY-183`).
 */
const LOOKS_IN_XERO_FIRST: readonly (string | null)[] = [
  XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE,
  XERO_OUTBOX_ENTRANCE_FEE_TYPE,
  XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
  XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
  XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE,
  XERO_OUTBOX_AGE_UP_CREDIT_TYPE,
  ...STRIPE_XERO_QUEUE_TYPES,
];

type WriteOutcome = Pick<XeroSyncOperation, "status" | "operationType" | "queueType" | "lastErrorCode" | "manuallyResolvedAt">;

/** Something this row sent to make in Xero was ended without an answer, and no officer has resolved it: the document (FAILED), or a step after one Xero made (PARTIAL). */
export function isUnansweredCreatingRow(row: Omit<WriteOutcome, "queueType">): boolean {
  return (
    (row.status === "FAILED" || row.status === "PARTIAL") &&
    endedWithoutAnAnswer(row.lastErrorCode) &&
    row.manuallyResolvedAt === null &&
    CREATING_OPERATION_TYPES.includes(row.operationType)
  );
}

/** This row's own create was ended without an answer, no officer has resolved it, and running it again would not look in Xero first. */
export function isUnansweredXeroCreate(row: WriteOutcome): boolean {
  return row.status === "FAILED" && mayRepeatAnUnansweredWrite(row);
}

/**
 * Whether sending this row again could do something in Xero twice: an unanswered
 * create, or a document that WAS made and whose payment or allocation after it
 * went unanswered (PARTIAL). The second holds no copy of the document back, but
 * nothing may repeat that step until somebody has looked.
 */
export function mayRepeatAnUnansweredWrite(row: WriteOutcome): boolean {
  return isUnansweredCreatingRow(row) && !LOOKS_IN_XERO_FIRST.includes(row.queueType);
}

/**
 * Why a group's combined invoice Xero never answered for cannot be resolved by
 * hand, or null. The settlement would point at no invoice, so the organiser's
 * payment to a kept one is never matched; and one a later attempt replaced would
 * let the replacement go while it is still owed.
 */
function unansweredGroupInvoiceResolveRefusal(
  row: WriteOutcome & { entityType: string; localModel: string | null; xeroObjectId: string | null; replayable?: boolean },
): string | null {
  return row.xeroObjectId === null && isUnansweredXeroCreate(row) && isGroupInvoiceCreate(row) ? GROUP_INVOICE_RESOLVE_REFUSAL : null;
}

/**
 * Why an invoice Xero never answered for cannot be resolved by hand, or null: a
 * group's, as above, or an entrance fee's or subscription's, whose member's
 * payment the app would then never match. Their Retry finds the one Xero made, paid or not.
 * Not one marked non-replayable: it has no Retry, so Resolve is its only way out (ALP-1270).
 */
export function unansweredInvoiceResolveRefusal(row: Parameters<typeof unansweredGroupInvoiceResolveRefusal>[0]): string | null {
  if (row.replayable === false) return null;
  if (row.status === "FAILED" && row.xeroObjectId === null && isUnansweredCreatingRow(row) && isMemberInvoiceCreate(row)) return MEMBER_INVOICE_RESOLVE_REFUSAL;
  return unansweredGroupInvoiceResolveRefusal(row);
}

/**
 * ALP-1270: a failed booking invoice that names the invoice Xero made. Nobody has
 * to look: whatever run comes next reads that invoice and links it
 * (`xero-named-invoice.ts`), so it holds no copy and may go with Retry all. Only a
 * booking's invoice is ever named so. A PARTIAL row is past that: its step is in doubt.
 */
const nextRunLinksItsInvoice = (row: Parameters<typeof namesItsInvoice>[0]): boolean => row.status === "FAILED" && namesItsInvoice(row);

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
    where: { AND: [rowsWhere, { status: "FAILED", lastErrorCode: { in: [...ENDED_WITHOUT_AN_ANSWER_CODES] }, manuallyResolvedAt: null }] },
    select: { id: true },
  });
  if (!found) return null;
  const rows = await db.xeroSyncOperation.findMany({
    where: rowsWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const groupOf = refundNoteRetryGroups(rows);
  for (const row of rows) {
    if (!isUnansweredXeroCreate(row) || nextRunLinksItsInvoice(row) || !counts(row)) continue;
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
        createdAt: { gte: row.createdAt }, // One pressed before this row was sent let an earlier one go.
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

/** Creates whose own enqueue, coverage read or first look in Xero already answers for one an officer resolved. */
const ASKS_ABOUT_RESOLVED_ITSELF: readonly (string | null)[] = [XERO_OUTBOX_BOOKING_INVOICE_TYPE, ...LOOKS_IN_XERO_FIRST];

/**
 * An earlier send of this same invoice or credit note that Xero never answered
 * and an officer has since resolved, or null. The document they found in Xero
 * stands for this copy, however much later it was queued. Refund notes are
 * counted by amount instead (`readResolvedRefundCreditNoteCoverage`).
 */
export async function findResolvedUnansweredCreate(operation: HeldOperation, db: OperationReader = prisma): Promise<{ id: string } | null> {
  const { correlationKey, entityType, operationType } = operation;
  if (!correlationKey || operationType !== "CREATE" || (entityType !== "INVOICE" && entityType !== "CREDIT_NOTE")) return null;
  if (ASKS_ABOUT_RESOLVED_ITSELF.includes(operation.queueType) || isPaymentRefundNoteCreateRow(operation)) return null;
  return db.xeroSyncOperation.findFirst({
    where: { id: { not: operation.id }, correlationKey, entityType, operationType, lastErrorCode: { in: [...ENDED_WITHOUT_AN_ANSWER_CODES] }, manuallyResolvedAt: { not: null } },
    select: { id: true },
  });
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
    reason: `Xero did not answer an earlier send of this document (operation ${unansweredOperationId}), so it may already be there. This copy was not sent. Follow the steps on that operation.`,
  } as const;
}

/**
 * Whether a CANCELLED row is a copy `closeCopyOfHeldDocument` closed. Nothing
 * retired its document: the row it was a copy of still speaks for that.
 */
export function isClosedCopyOfHeldDocument(row: { responsePayload: unknown }): boolean {
  const closedAs: ReturnType<typeof unansweredCopySkippedPayload | typeof resolvedSiblingCopySkippedPayload>["skipped"][] = ["earlier-send-unanswered", "resolved-in-xero"];
  return closedAs.some((skipped) => asRecord(row.responsePayload)?.skipped === skipped);
}

/**
 * Why a retry must not be queued now, or null. Nobody has looked in Xero for
 * this row when `unattended` (Retry all), so that never repeats an unanswered
 * create; an officer who retries the one row has been told to look. Neither may
 * raise a payment's refund note, or a group's invoice, while another is unanswered.
 */
export async function unansweredCreateRetryRefusal(
  operation: HeldOperation & Parameters<typeof unansweredGroupInvoiceResolveRefusal>[0] & Pick<XeroSyncOperation, "completedAt">,
  options: { unattended: boolean },
): Promise<string | null> {
  const holding = await findUnansweredCreateHolding(operation);
  if (holding && !holding.sameDocument && !holding.refundNoteOf) {
    return `Xero did not answer operation ${holding.id}, another invoice for this group, so that invoice may already be there. Settle that operation first. Check Xero. ${GROUP_INVOICE_EXIT}`;
  }
  if (holding && !holding.sameDocument) {
    return `Xero did not answer refund credit note operation ${holding.id} on this payment, so that note may already be there. Check Xero, then retry or resolve operation ${holding.id} first.`;
  }
  if (!holding && (!mayRepeatAnUnansweredWrite(operation) || nextRunLinksItsInvoice(operation))) return null;
  if (options.unattended) return "Xero did not answer this operation, so what it sent may already be there. Follow the steps on this operation: Retry all never sends it again.";
  // An officer voids this one before the retry, and Xero would answer a repeat too soon with the voided invoice.
  const tooSoon = unansweredGroupInvoiceResolveRefusal(operation) && Date.now() < endedAt(operation) + GROUP_INVOICE_RETRY_AFTER_MINUTES * 60_000;
  return tooSoon ? `It is too soon to retry this group invoice: Xero could hand back the one it already made, even a voided one. ${GROUP_INVOICE_EXIT}` : null;
}
