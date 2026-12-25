import type { XeroSyncOperation } from "@prisma/client";

import { isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import { isLateCaptureApprovalChangeInvoice } from "@/lib/late-capture-change-invoice-retry";
import { prisma } from "@/lib/prisma";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { asRecord } from "@/lib/xero-json";
import {
  readQueuedOutboxPayload,
  readQueueType,
  XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
  type QueuedSupplementaryInvoiceOutboxPayload,
} from "@/lib/xero-operation-outbox-payload";
import { buildXeroSupplementaryInvoiceKey, isXeroSupplementaryInvoiceKeyForAnchor } from "@/lib/xero-supplementary-invoice-key";
import { SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

/**
 * ALP-1119 (`INV-PAY-183`): WHAT AN OFFICER'S RETRY OF A
 * SUPPLEMENTARY INVOICE BILLS, however many times it has failed.
 *
 * A Retry replays the invoice on a NEW row, which holds only the Xero body: the
 * figures, the captures and `recordPayment` stay on the row that was QUEUED.
 * Retrying that new row in turn used to fall back to the one booking change the
 * row is anchored on, so an invoice for two changes ($50 and $40) went out for
 * $50 and nothing ever asked for the $40. The queued row is found again by the
 * anchor and the correlation key the two rows share, and the invoice is replayed
 * from it. Every retry path - the create replay, a second ask, a late capture's
 * released change invoice and the PARTIAL repair - reads it here (`INV-SSOT`).
 */

/** The row an officer retries, as far as this module reads it. */
type RetriedRow = Pick<XeroSyncOperation, "id" | "direction" | "entityType" | "operationType" | "localModel" | "localId" | "requestPayload"> &
  Partial<Pick<XeroSyncOperation, "correlationKey" | "queueType" | "createdAt">>;

interface SupplementaryRetrySource {
  /** The queued row: the retried row itself, or the one its key leads back to. */
  row: XeroSyncOperation;
  payload: QueuedSupplementaryInvoiceOutboxPayload;
  /** False once ANY queued row sharing the key was set unpaid. */
  recordPayment: boolean;
}

type SupplementaryRetryPlan =
  | { kind: "replay"; source: SupplementaryRetrySource }
  /** No queued request survives, and the key is the booking change's own figures: rebuilt from the change (#1356). */
  | { kind: "rebuild" }
  | { kind: "refused"; reason: string; source: SupplementaryRetrySource | null };

const ALREADY_ON_ITS_WAY_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is already on its way (operation ${operationId}), so retrying this one could bill the member twice. Wait for it to finish. If it has been running for a long time, use Mark failed on it first.`;
const MADE_BY_HAND_REASON = (operationId: string) =>
  `An invoice for this booking change was already marked as made by hand in Xero (operation ${operationId}), so retrying this one could bill the member twice. Check it in Xero. If it covers this charge, mark this operation resolved too. If it does not, invoice the rest by hand in Xero and then mark this operation resolved.`;
const ALREADY_IN_XERO_REASON =
  "An invoice for this booking change is already in Xero, so retrying this operation could bill the member twice. Check it in Xero. If it bills the full amount, mark this operation resolved. If it bills less, either void it in Xero and retry this operation once the app has recorded the void, or invoice the rest by hand in Xero and then mark this operation resolved.";
const SENT_BEFORE_REASON = (operationId: string) =>
  `This same invoice already reached Xero on an earlier attempt (operation ${operationId}), so it is not sent again. If that invoice has since been voided and the member still owes the money, raise it by hand in Xero and then mark this operation resolved.`;
const WITHDRAWN_REASON =
  "The request this invoice was first queued with was withdrawn or marked non-replayable, so there is nothing to retry. If the member still owes money for this booking change, raise the invoice by hand in Xero and then mark this operation resolved.";
const RETRY_THE_OTHER_REASON = (operationId: string) =>
  `This attempt does not bill what this booking change's invoice was last queued to bill, so retrying it could leave part of the money unbilled. Retry operation ${operationId} instead, which bills the full amount. Do not mark this one resolved first: that means the invoice was made by hand, and it would stop the other operation.`;
const OTHER_NOT_REPLAYABLE_REASON = (operationId: string) =>
  `This attempt does not bill what this booking change's invoice was last queued to bill, and operation ${operationId}, which does, was marked non-replayable, so nothing here can be retried. Check what the member owes, raise the invoice by hand in Xero, and then mark both operations resolved.`;
const AMOUNT_LOST_REASON =
  "This invoice was first queued for a different amount from the booking change it is recorded against, and that amount is no longer stored, so retrying it could bill the wrong amount. Check what the member owes, raise the invoice by hand in Xero, and then mark this operation resolved.";
export const SECOND_ASK_AMOUNTS_LOST_REASON =
  "This second supplementary invoice cannot be replayed from this screen: the amounts it was queued with were overwritten by an earlier attempt. Check Xero for an invoice against this booking review before raising one by hand.";

function readSupplementaryPayload(requestPayload: unknown): QueuedSupplementaryInvoiceOutboxPayload | null {
  const payload = readQueuedOutboxPayload(requestPayload);
  return payload?.queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE ? payload : null;
}

/** A second ask's queued payload names its share's task and its booking change; without both it cannot be replayed. */
export function isSecondAskPayload(
  payload: QueuedSupplementaryInvoiceOutboxPayload,
): payload is QueuedSupplementaryInvoiceOutboxPayload & { shortfallReviewTaskId: string; bookingModificationId: string } {
  return Boolean(payload.shortfallReviewTaskId && payload.bookingModificationId);
}

/**
 * Whether a second ask's row can be offered for retry, from the row alone: it
 * holds its queued payload, or its key names its review share, by which the
 * queued row is found when the retry is asked for. A row with neither is refused.
 */
export function secondAskMayBeRetried(operation: Pick<RetriedRow, "requestPayload" | "localModel" | "localId" | "correlationKey">): boolean {
  const own = readSupplementaryPayload(operation.requestPayload);
  if (own) return isSecondAskPayload(own);
  return isXeroSupplementaryInvoiceKeyForAnchor(operation.correlationKey ?? null, operation.localModel, operation.localId);
}

/** An invoice create of a booking change or of a review share's second ask; never the kept late capture's own invoice. */
function isSupplementaryInvoiceCreate(operation: RetriedRow): boolean {
  if (operation.direction !== "OUTBOUND" || operation.entityType !== "INVOICE" || operation.operationType !== "CREATE" || !operation.localId) return false;
  if (operation.localModel !== "BookingModification" && operation.localModel !== "ManualRefundTask") return false;
  const queueType = operation.queueType ?? readQueueType(operation.requestPayload);
  return !queueType || queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE;
}

const newestFirst = (left: XeroSyncOperation, right: XeroSyncOperation) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1);

/** Every supplementary invoice create on the retried row's anchor, newest first. */
async function readAnchorCreates(operation: RetriedRow): Promise<XeroSyncOperation[]> {
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, localModel: operation.localModel, localId: operation.localId },
  });
  return rows.filter(isSupplementaryInvoiceCreate).sort(newestFirst);
}

/**
 * The queued row a retry replays: the retried row where it still holds its
 * queued payload, else the newest queued row sharing its anchor and key.
 * `withdrawn` is a key whose every other queued row was cancelled.
 */
function pickSource(operation: RetriedRow, rows: XeroSyncOperation[]): { source: SupplementaryRetrySource | null; withdrawn: boolean } {
  const queued = rows.flatMap((row) => {
    const payload = readSupplementaryPayload(row.requestPayload);
    return payload && row.id !== operation.id && operation.correlationKey && row.correlationKey === operation.correlationKey ? [{ row, payload }] : [];
  });
  const standing = queued.filter(({ row }) => row.status !== "CANCELLED");
  const own = readSupplementaryPayload(operation.requestPayload);
  const picked = own ? { row: operation as XeroSyncOperation, payload: own } : standing[0];
  if (!picked) return { source: null, withdrawn: queued.length > 0 };
  // Any of them set unpaid means another recorder holds the payment: a second Xero payment is worse than one an officer records.
  const recordPayment = [picked, ...standing].every(({ payload }) => payload.recordPayment !== false);
  return { source: { ...picked, recordPayment }, withdrawn: false };
}

/** The queued row behind a supplementary invoice create, or null: not such a row, or none survives. Asks nothing else. */
export async function findSupplementaryRetrySource(operation: RetriedRow): Promise<SupplementaryRetrySource | null> {
  if (!isSupplementaryInvoiceCreate(operation)) return null;
  return pickSource(operation, await readAnchorCreates(operation)).source;
}

/** The other booking changes a combined invoice bills beside its anchor; none for any other invoice. */
function otherBilledChangeIds(operation: RetriedRow, source: SupplementaryRetrySource | null): string[] {
  const queued = asRecord(source?.row.requestPayload);
  if (!queued || !isPrimaryInvoiceGapPayload(queued)) return [];
  return (readGapBilledChangeIds(queued) ?? []).filter((id) => id !== operation.localId);
}

async function readActiveCreatesOfChanges(changeIds: string[]): Promise<XeroSyncOperation[]> {
  if (changeIds.length === 0) return [];
  return prisma.xeroSyncOperation.findMany({
    where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, localModel: "BookingModification", localId: { in: changeIds }, status: { in: [...XERO_ACTIVE_OPERATION_STATUSES] } },
  });
}

/** Whether the row's key was minted from the booking change's own figures; a legacy row with no key, and a change that is gone, are left to the rebuild. */
async function keyBillsTheChangeItself(operation: RetriedRow): Promise<boolean> {
  if (!operation.correlationKey) return true;
  const change = await prisma.bookingModification.findUnique({ where: { id: operation.localId! }, select: { priceDiffCents: true, changeFeeCents: true } });
  return !change || operation.correlationKey === buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: operation.localId!, ...change });
}

/** The row that says the invoice queued at `queuedAt` was made by hand: the queued row itself, or any marked since. */
function markedMadeByHand(rows: XeroSyncOperation[], queuedId: string | undefined, queuedAt: Date | undefined): XeroSyncOperation | undefined {
  return rows.find((row) => row.manuallyResolvedAt && (row.id === queuedId || (queuedAt && row.manuallyResolvedAt > queuedAt)));
}

/**
 * Sends the officer to the retry of the queued row's money they are offered: the
 * failures list shows the newest attempt of one key only, so where that one or the
 * queued row is marked non-replayable, none is. Nor is one where that money was
 * marked as made by hand, which its own retry would refuse.
 */
function retryTheOtherReason(queued: XeroSyncOperation, rows: XeroSyncOperation[]): string {
  const byHand = markedMadeByHand(rows, queued.id, queued.createdAt);
  if (byHand) return MADE_BY_HAND_REASON(byHand.id);
  const offered = rows.find((row) => row.status === "FAILED" && !row.manuallyResolvedAt && queued.correlationKey && row.correlationKey === queued.correlationKey) ?? queued;
  const setAside = [offered, queued].find((row) => row.replayable === false);
  return setAside ? OTHER_NOT_REPLAYABLE_REASON(setAside.id) : RETRY_THE_OTHER_REASON(offered.id);
}

/**
 * What retrying `operation` does: replay the queued row, rebuild from the
 * booking change, or refuse and say why. Null for a row that is not a
 * supplementary invoice create. Asked when the retry is queued, so Retry and
 * Retry all answer the officer at once, and again when it runs. Reads only.
 *
 * It refuses wherever a second invoice for the same money could follow: another
 * create for the change is on its way or was made by hand since, this same
 * invoice already reached Xero, or a live invoice stands on the change or on
 * any change a combined invoice bills (`billedChangeIds`; none had one when the
 * combined invoice was queued, `queuePrimaryInvoiceWorthGap`).
 */
export async function planSupplementaryInvoiceRetry(operation: RetriedRow): Promise<SupplementaryRetryPlan | null> {
  if (!isSupplementaryInvoiceCreate(operation)) return null;
  const rows = await readAnchorCreates(operation);
  const { source, withdrawn } = pickSource(operation, rows);
  const refused = (reason: string): SupplementaryRetryPlan => ({ kind: "refused", reason, source });

  const alsoBilled = otherBilledChangeIds(operation, source);
  const others = rows.filter((row) => row.id !== operation.id);
  const onItsWay = [...others, ...(await readActiveCreatesOfChanges(alsoBilled))].find((row) => XERO_ACTIVE_OPERATION_STATUSES.some((status) => status === row.status));
  if (onItsWay) return refused(ALREADY_ON_ITS_WAY_REASON(onItsWay.id));

  const byHand = markedMadeByHand(others, source?.row.id, source?.row.createdAt ?? operation.createdAt);
  if (byHand) return refused(MADE_BY_HAND_REASON(byHand.id));

  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: operation.localModel!, localId: { in: [operation.localId!, ...alsoBilled] }, xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true },
    select: { metadata: true },
  });
  if (links.some((link) => !isInvoiceLinkCancelledInXero(link.metadata))) return refused(ALREADY_IN_XERO_REASON);

  const sentBefore = others.find((row) => operation.correlationKey && row.correlationKey === operation.correlationKey && (row.status === "PARTIAL" || (row.status === "SUCCEEDED" && row.xeroObjectId)));
  if (sentBefore) return refused(SENT_BEFORE_REASON(sentBefore.id));

  // Requests of another amount. A failed one still owes its money: a newer one replaced the
  // request this row leads back to, at the change's new total (#4274).
  const queuedOtherwise = others.filter((row) => !(operation.correlationKey && row.correlationKey === operation.correlationKey) && readSupplementaryPayload(row.requestPayload));
  const stillOwed = queuedOtherwise.find((row) => row.status === "FAILED" && (!source || row.createdAt > source.row.createdAt));

  if (source) {
    if (source.row.id !== operation.id && (source.row.status !== "FAILED" || source.row.replayable === false)) return refused(WITHDRAWN_REASON);
    if (stillOwed) return refused(retryTheOtherReason(stillOwed, rows));
    if (operation.localModel === "ManualRefundTask" && !isSecondAskPayload(source.payload)) return refused(SECOND_ASK_AMOUNTS_LOST_REASON);
    return { kind: "replay", source };
  }
  if (withdrawn) return refused(WITHDRAWN_REASON);
  if (operation.localModel === "ManualRefundTask") return refused(SECOND_ASK_AMOUNTS_LOST_REASON);

  if (stillOwed) return refused(retryTheOtherReason(stillOwed, rows));
  if (queuedOtherwise.some((row) => isPrimaryInvoiceGapPayload(asRecord(row.requestPayload)))) return refused(WITHDRAWN_REASON);
  return (await keyBillsTheChangeItself(operation)) ? { kind: "rebuild" } : refused(AMOUNT_LOST_REASON);
}

/**
 * The refusal a click on Retry or Retry all answers with, or null to queue it.
 * A PARTIAL row only records its invoice's payment. A late capture's change
 * invoice already in Xero keeps its own refusal, which says what to record by
 * hand (`linkedChangeInvoiceRetryRefusal`), given when the retry runs.
 */
export async function supplementaryInvoiceRetryRefusal(operation: RetriedRow & Pick<XeroSyncOperation, "status">): Promise<string | null> {
  if (operation.status === "PARTIAL") return null;
  const plan = await planSupplementaryInvoiceRetry(operation);
  if (plan?.kind !== "refused") return null;
  if (plan.reason !== ALREADY_IN_XERO_REASON) return plan.reason;
  const queued = plan.source ? asRecord(plan.source.row.requestPayload) : null;
  return queued && (await isLateCaptureApprovalChangeInvoice(queued)) ? null : plan.reason;
}
