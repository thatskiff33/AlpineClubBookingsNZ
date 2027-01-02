import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { XERO_OUTBOX_AGE_UP_CREDIT_TYPE } from "@/lib/age-up-credit-payload";
import { XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE } from "@/lib/own-money-overpayment-payload";
import { prisma } from "@/lib/prisma";
import { namesWhatItWasRaisedFor, refundNoteRetryGroups } from "@/lib/refund-note-retry-group";
import { isRefundRequestNoteOperation } from "@/lib/refund-request-credit-note";
import { STRIPE_XERO_QUEUE_TYPES } from "@/lib/stripe-xero-posting-payload";
import { XeroRefundCreditNoteUnansweredError } from "@/lib/xero-applied-credit-operation-serialization";
import { groupSettlementInvoiceCreateRowsWhere } from "@/lib/xero-group-settlement-invoice-outbox";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { asRecord, storedInvoiceRequestLines, storedResponseLeavesDoubt } from "@/lib/xero-json";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { markedEditsAtBuild } from "@/lib/xero-primary-invoice-fee-at-link";
import { sanitizeForJson } from "@/lib/xero-sync";
import { namesItsInvoice } from "@/lib/xero-booking-invoice-mark";
import { CREATE_SENDING_KEY, earlierBookingSend } from "@/lib/xero-supplementary-invoice-attempts";
import { endedWithoutAnAnswer, ENDED_WITHOUT_AN_ANSWER_CODES, isDateLockedRefundNote } from "@/lib/xero-operation-error-codes";
import { holdsRecordedXeroSuccess } from "@/lib/xero-operation-outcome-guard";
import { documentKeys } from "@/lib/xero-operation-queue-type-hint";
import { XERO_OUTBOX_BOOKING_INVOICE_TYPE, XERO_OUTBOX_ENTRANCE_FEE_TYPE, XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE, XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { buildXeroOperationRequeueCorrelationKey, parseXeroOperationRequeueOriginalId } from "@/lib/xero-requeue-key";
import { isRefundCreditNoteLinkCancelledInXero } from "@/lib/xero-refund-note-status";
import { isRetryOfVoidedRefundRequestNote, VOIDED_REQUEST_NOTE_RETRY_REASON } from "@/lib/xero-voided-request-note";
import { isPaymentRefundNoteCreateRow } from "@/lib/xero-refund-note-in-flight";
import { paymentRefundNoteCreateRowsWhere, type resolvedSiblingCopySkippedPayload } from "@/lib/xero-resolved-in-xero-fences";
import { isStaleRunningXeroOperation, STALE_RUNNING_XERO_OPERATION_MINUTES } from "@/lib/xero-stale-operations";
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

type WriteOutcome = Pick<XeroSyncOperation, "status" | "operationType" | "queueType" | "lastErrorCode" | "manuallyResolvedAt"> & { requestPayload?: unknown; localModel?: string | null };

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
  const earlier = row.localModel === "Payment" && row.status === "FAILED" && row.operationType === "CREATE" && row.manuallyResolvedAt === null && earlierBookingSend(row.requestPayload) !== null;
  return (isUnansweredCreatingRow(row) || earlier) && !LOOKS_IN_XERO_FIRST.includes(row.queueType);
}

/**
 * ALP-1270: a create that was sent and failed with no clear answer BEFORE this
 * release gave such an ending a code: its request is the executed one, and its
 * stored response leaves it open. It can also be a row whose latest run failed on
 * a look in Xero after an earlier send: that one too is worth a look. A member's
 * invoice is judged by its response alone, since a subscription's row never stores
 * the request it sent; its Retry looks in Xero first, so doubting one too many is safe.
 */
export function endedInDoubtBeforeCodes(row: Omit<WriteOutcome, "queueType"> & Parameters<typeof isMemberInvoiceCreate>[0] & { xeroObjectId: string | null; requestPayload?: unknown; responsePayload?: unknown }): boolean {
  if (row.status !== "FAILED" || row.operationType !== "CREATE" || row.xeroObjectId !== null || row.manuallyResolvedAt !== null) return false;
  const request = asRecord(row.requestPayload);
  const wasSent = isMemberInvoiceCreate(row) || Array.isArray(request?.invoices) || Array.isArray(request?.creditNotes);
  return wasSent && storedResponseLeavesDoubt(row.responsePayload);
}

/**
 * THE QUESTION "MAY XERO HAVE WHAT THIS FAILED CREATE SENT?" (`INV-SSOT-001`):
 * an unanswered send, even before codes or a later failed Retry. False where
 * Xero refused it, it never left the app, or the row names what Xero made.
 * Resolve asks it: of a group's invoice, and to decide whether an officer may
 * say that a booking has no invoice (ALP-1295).
 */
export const createMayBeInXero = (row: WriteOutcome & Parameters<typeof endedInDoubtBeforeCodes>[0]): boolean =>
  (row.xeroObjectId === null && isUnansweredXeroCreate(row)) || endedInDoubtBeforeCodes(row);

/** Every send of this failed booking invoice that Xero may have made, oldest first: those a Retry kept, then the row's latest where that had no answer either (ALP-1295). */
export function unansweredBookingSends(row: Parameters<typeof createMayBeInXero>[0]): Array<{ cents: number | null; billedChangeIds: string[] }> {
  if (!createMayBeInXero(row)) return [];
  const kept = earlierBookingSend(row.requestPayload);
  const sends = kept ? [{ cents: kept.cents, billedChangeIds: kept.billedChangeIds }, ...kept.laterUnansweredSends] : [];
  if (!isUnansweredCreatingRow(row) && !endedInDoubtBeforeCodes(row)) return sends;
  const { storedLines } = storedInvoiceRequestLines(row.requestPayload);
  const cents = storedLines && invoiceLineItemsTotalCents(storedLines);
  return sends.some((send) => send.cents === cents) ? sends : [...sends, { cents, billedChangeIds: [...(markedEditsAtBuild(row.requestPayload) ?? [])] }];
}

/** What a Retry of a booking's invoice, or the naming of one, claims its row with: the row as read, and its unanswered sends, which the run's own outcome would otherwise replace (ALP-1295). */
export function bookingInvoiceRetryClaim(operation: XeroSyncOperation) {
  const [first, ...laterUnansweredSends] = unansweredBookingSends(operation);
  const createSending = first && { earlierSendUnanswered: true, ...first, laterUnansweredSends };
  return {
    updatedAt: operation.updatedAt,
    requestPayload: createSending && sanitizeForJson({ ...asRecord(operation.requestPayload), [CREATE_SENDING_KEY]: createSending }),
    createSending,
  };
}

/**
 * Why a group's combined invoice Xero never answered for cannot be resolved by
 * hand, or null. The settlement would point at no invoice, so the organiser's
 * payment to a kept one is never matched; and one a later attempt replaced would
 * let the replacement go while it is still owed.
 */
function unansweredGroupInvoiceResolveRefusal(
  row: WriteOutcome & { entityType: string; localModel: string | null; xeroObjectId: string | null; replayable?: boolean; requestPayload?: unknown; responsePayload?: unknown },
): string | null {
  return isGroupInvoiceCreate(row) && createMayBeInXero(row) ? GROUP_INVOICE_RESOLVE_REFUSAL : null;
}

/**
 * Why an invoice Xero never answered for cannot be resolved by hand, or null: a
 * group's, as above, or an entrance fee's or subscription's, whose member's
 * payment the app would then never match. Their Retry finds the one Xero made, paid or not.
 * Not one marked non-replayable: it has no Retry, so Resolve is its only way out (ALP-1270).
 * One that failed so before the ending had a code is refused the same.
 */
export function unansweredInvoiceResolveRefusal(row: Parameters<typeof unansweredGroupInvoiceResolveRefusal>[0]): string | null {
  if (row.replayable === false) return null;
  if (isMemberInvoiceCreate(row) && ((row.status === "FAILED" && row.xeroObjectId === null && isUnansweredCreatingRow(row)) || endedInDoubtBeforeCodes(row))) return MEMBER_INVOICE_RESOLVE_REFUSAL;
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
 * An unanswered create among `rowsWhere` that nothing has settled: of the oldest
 * such document, the LAST send. An officer's Retry can send a document again on
 * a row of its own, so several of its rows may be unanswered; what Xero may hold
 * is what went last, and settling that row settles the ones before it (ALP-1270).
 * Settled: a later run of the same document (`refundNoteRetryGroups`: the same
 * key, or a retry that names its original) raised it or was resolved by hand,
 * or an officer's retry of it succeeded.
 */
export async function firstUnsettledUnansweredCreate(
  rowsWhere: Prisma.XeroSyncOperationWhereInput,
  db: OperationReader,
  counts: (row: XeroSyncOperation) => boolean = () => true,
  /** Only the document this row is a send of. */
  sentAs?: { id: string; correlationKey: string | null },
): Promise<{ id: string; group: ReadonlySet<string> } | null> {
  const found = await db.xeroSyncOperation.findFirst({
    where: { AND: [rowsWhere, { status: "FAILED", manuallyResolvedAt: null, OR: [
      { lastErrorCode: { in: [...ENDED_WITHOUT_AN_ANSWER_CODES] } },
      { requestPayload: { path: [CREATE_SENDING_KEY, "earlierSendUnanswered"], equals: true } },
    ] }] },
    select: { id: true },
  });
  if (!found) return null;
  const rows = await db.xeroSyncOperation.findMany({
    where: rowsWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const groupOf = refundNoteRetryGroups(rows);
  const wanted = sentAs && sameDocument(rows, sentAs);
  for (const row of rows) {
    if ((wanted && !wanted.has(row.id)) || !isUnansweredXeroCreate(row) || nextRunLinksItsInvoice(row) || !counts(row)) continue;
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
    if (retried) continue;
    const unanswered = document.filter((other) => isUnansweredXeroCreate(other) && !nextRunLinksItsInvoice(other) && counts(other));
    const last = unanswered.reduce((latest, other) => (endedAt(other) >= endedAt(latest) ? other : latest), row);
    return { id: last.id, group: new Set(document.map((other) => other.id)) };
  }
  return null;
}

/** The rows among `rows` that are sends of the same document as `operation`, itself included where it is one of them. */
function sameDocument(rows: readonly XeroSyncOperation[], operation: { id: string; correlationKey: string | null }): ReadonlySet<string> {
  const groupOf = refundNoteRetryGroups(rows);
  // Its key says which only where it is not among them: a retry can share a key with another document (ALP-1270).
  const own = groupOf.get(operation.id);
  const keys = operation.correlationKey ? documentKeys(operation.correlationKey) : [];
  const groups = new Set(own ? [own] : rows.filter((row) => row.correlationKey !== null && keys.includes(row.correlationKey)).map((row) => groupOf.get(row.id)));
  return new Set(rows.filter((row) => groups.has(groupOf.get(row.id))).map((row) => row.id));
}

/**
 * The rows that can be sends of this one's document, or null where nothing says.
 * A credit note's Retry can go under a key of its own, naming the row it repeats,
 * so its record's other notes are read and `sameDocument` picks (ALP-1270).
 */
function documentRowsWhere({ entityType, operationType, localModel, localId, correlationKey }: HeldOperation): Prisma.XeroSyncOperationWhereInput | null {
  if (entityType === "CREDIT_NOTE" && localModel && localId) return { entityType, operationType, localModel, localId };
  return correlationKey ? { correlationKey, entityType, operationType } : null;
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
  const rowsWhere = documentRowsWhere(operation);
  const copy = rowsWhere && (await firstUnsettledUnansweredCreate(rowsWhere, db, undefined, operation));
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
    where: { id: { not: operation.id }, correlationKey: { in: documentKeys(correlationKey) }, entityType, operationType, lastErrorCode: { in: [...ENDED_WITHOUT_AN_ANSWER_CODES] }, manuallyResolvedAt: { not: null } },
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

/** The payment's oldest refund note Xero never answered for and nobody has settled, by its last send, or null. */
export async function findUnansweredRefundNote(paymentId: string, db: OperationReader = prisma) {
  // A row that names its note is a note Xero made: what went unanswered came after it.
  return firstUnsettledUnansweredCreate(paymentRefundNoteCreateRowsWhere(paymentId), db, (row) => row.xeroObjectId === null && isPaymentRefundNoteCreateRow(row));
}

/**
 * Asked by a refund-note create that sizes itself from the payment, once no
 * other note is in flight: one whose time limit passed after the outbox asked
 * `findUnansweredCreateHolding` is found here, before this note is sized. An
 * officer's retry (its REQUEUE row) of that very row goes on; one of another send
 * of the same note does not (ALP-1270).
 */
export async function assertNoUnansweredRefundNote(paymentId: string, requeueOperationId?: string): Promise<void> {
  const note = await findUnansweredRefundNote(paymentId);
  if (!note) return;
  const requeue = requeueOperationId
    ? await prisma.xeroSyncOperation.findUnique({ where: { id: requeueOperationId }, select: { correlationKey: true } })
    : null;
  const retried = parseXeroOperationRequeueOriginalId(requeue?.correlationKey);
  if (retried !== note.id) throw new XeroRefundCreditNoteUnansweredError(paymentId, note.id);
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
 * ALP-1270: why this row's Retry must not run because of ANOTHER send of the same
 * document, or null. An officer's Retry sends a refund or credit note again on a
 * row of its own, and leaves the row it was pressed on failed. So while a send is
 * unanswered, only the last one may be retried, once somebody has looked for what
 * it made; while one is still running, or stuck so, none may; and once an officer has resolved it, no other row is retried at all.
 * Asked as the Retry is queued and again as it runs, since the send can happen
 * between the two. An allocation's Retry looks in Xero first, so none is refused;
 * nor is that of a PARTIAL row, whose note is made: it only finishes the steps after it.
 * Where nobody has looked in Xero (`unattended`, Retry all), a send that ended in
 * doubt before such an ending had a code stops it too, whatever this row shows.
 */
export async function otherSendRetryRefusal(operation: HeldOperation & Parameters<typeof nextRunLinksItsInvoice>[0], { unattended = false } = {}): Promise<string | null> {
  if (operation.operationType !== "CREATE" || operation.status === "PARTIAL" || nextRunLinksItsInvoice(operation)) return null;
  const others = await otherCreditNoteSends(operation);
  // First: its worker may have died with the note made, and until its row is marked failed nothing else says so.
  // A refund note's Retry already waits, unrefused, for a live one (`xero-refund-note-in-flight.ts`).
  const running = others.find((row) => (isPaymentRefundNoteCreateRow(operation) ? isStaleRunningXeroOperation(row) : row.status === "RUNNING"));
  if (running) return anotherSendRunning(running.id);
  const holding = await findUnansweredCreateHolding(operation);
  if (holding) return holding.sameDocument && holding.id !== operation.id ? anotherSendUnanswered(holding.id) : null;
  const { settles } = await readNoteSettlement(others);
  const settled = findSettledSend(operation, others, settles);
  if (!settled) {
    const inDoubt = unattended && others.find((row) => endedInDoubtBeforeCodes(row) && !others.some((send) => send.id !== row.id && settles(send, row)));
    if (inDoubt) return anotherSendInDoubt(inDoubt.id);
    // #4391: its officer was told to raise this note by hand on that other row, and may have.
    const dateLocked = unattended && others.find((row) => isDateLockedRefundNote(row) && !others.some((send) => send.id !== row.id && settles(send, row)));
    return dateLocked ? anotherSendDateLocked(dateLocked.id) : null;
  }
  return `${settled.manuallyResolvedAt ? "An officer has resolved the last send of this same document" : "This document is already in Xero, made by another send"}, operation ${settled.id}, so there is nothing to retry here.${sharesItsKeyWithAnyRefund(operation) ? ANOTHER_REFUND_IS_RAISED : ""}`;
}

/**
 * Two card refunds of one payment queued with no refund of their own, at the same
 * running total, are alike in every field a repeat of one note is, so settling
 * either settles both. The nightly check goes by the money no note covers, and
 * raises the other's.
 */
const sharesItsKeyWithAnyRefund = (operation: Parameters<typeof isSizedFromWhatIsUncovered>[0]) => isSizedFromWhatIsUncovered(operation) && !namesWhatItWasRaisedFor(operation.requestPayload);
const ANOTHER_REFUND_IS_RAISED = " If this payment had another refund that still has no credit note, the nightly check raises it.";

/** Asked as a Retry runs: what happened to its document since it was queued may leave nothing to send again. */
export async function settledNoteRetryRefusal(operation: Parameters<typeof otherSendRetryRefusal>[0] & Parameters<typeof isRetryOfVoidedRefundRequestNote>[0]): Promise<string | null> {
  return (await isRetryOfVoidedRefundRequestNote(operation, prisma)) ? VOIDED_REQUEST_NOTE_RETRY_REASON : otherSendRetryRefusal(operation);
}

const anotherSendUnanswered = (id: string) =>
  `This document was also sent by operation ${id}, and Xero did not answer that one, so it may already be there. Look in Xero for what operation ${id} sent, then resolve or retry that operation, not this one.`;

const anotherSendInDoubt = (id: string) =>
  `This document was also sent by operation ${id}, which failed with an error of Xero's own or a dropped connection, so it may already be in Xero. Look there first. If it is there, resolve operation ${id}; if not, retry this one on its own: Retry all does not send it again.`;

const anotherSendDateLocked = (id: string) =>
  `This document was also sent by operation ${id}, which Xero refused because its date is in a locked period, so someone may have raised it by hand. Look in Xero first, then mark operation ${id} resolved or retry it on its own: Retry all does not send it again.`;

const anotherSendRunning = (id: string) =>
  `Operation ${id} is sending this same document, or its worker stopped before it heard from Xero, so it may already be there. If operation ${id} is still running after ${STALE_RUNNING_XERO_OPERATION_MINUTES} minutes, mark it failed and follow the steps on that operation, not this one.`;

/** The other sends of this credit note, the only kind whose Retry goes on a row of its own; none for any other. */
async function otherCreditNoteSends(operation: HeldOperation): Promise<XeroSyncOperation[]> {
  if (operation.entityType !== "CREDIT_NOTE" || LOOKS_IN_XERO_FIRST.includes(operation.queueType)) return [];
  const rowsWhere = isPaymentRefundNoteCreateRow(operation) ? paymentRefundNoteCreateRowsWhere(operation.localId) : documentRowsWhere(operation);
  if (!rowsWhere) return [];
  const rows = await prisma.xeroSyncOperation.findMany({ where: rowsWhere, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const document = sameDocument(rows, operation);
  return rows.filter((row) => row.id !== operation.id && document.has(row.id));
}

/**
 * Another send of the same credit note that settled it (`readNoteSettlement`). A note sized from what is uncovered is not asked
 * whether one of them made it: a note already there leaves it nothing to raise,
 * and one that only shares its key may be another refund's.
 */
function findSettledSend(operation: Parameters<typeof isSizedFromWhatIsUncovered>[0] & Pick<XeroSyncOperation, "createdAt">, others: readonly XeroSyncOperation[], settles: Awaited<ReturnType<typeof readNoteSettlement>>["settles"]): XeroSyncOperation | null {
  const sends = isSizedFromWhatIsUncovered(operation) ? others.filter((row) => row.manuallyResolvedAt !== null) : others;
  return sends.find((send) => settles(send, operation)) ?? null;
}

/** A refund note sized, as it runs, from what the payment's or its own refund's notes leave uncovered: one an officer resolved, with its number, is counted there. A refund request's own note is not (`INV-PAY-118`). */
const isSizedFromWhatIsUncovered = (row: Parameters<typeof isPaymentRefundNoteCreateRow>[0] & Parameters<typeof isRefundRequestNoteOperation>[0]): boolean =>
  isPaymentRefundNoteCreateRow(row) && !isRefundRequestNoteOperation(row);

/**
 * THE rule for when one of `sends` settled another send of the same credit note
 * (`INV-SSOT-001`): the Retry's refusal and the failure list both ask it.
 * - `noteStands`: it made the note, whether or not the steps after it are done, and Xero has not voided or deleted it since.
 * - `settles`: its note stands, whenever it finished: a stalled send can come back
 *   with its note just before or after its Retry's row is made. Or an officer
 *   resolved it after the other was made. A note sized from what is uncovered counts
 *   that second only where Xero never answered: sized again, it finds the resolved one.
 * - `mayOnlyShareAKey`, the one exception: it finished before the other was made, and its
 *   key is a running total another refund can reach again, so it says nothing of the other.
 */
export async function readNoteSettlement(sends: readonly XeroSyncOperation[]) {
  const noteIds = sends.flatMap((send) => (holdsRecordedXeroSuccess(send.status) && send.xeroObjectId !== null ? [send.xeroObjectId] : []));
  const links = noteIds.length === 0 ? [] : await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: { in: noteIds }, active: true },
    select: { xeroObjectId: true, metadata: true },
  });
  const standing = new Set(links.filter((link) => !isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.xeroObjectId));
  const noteStands = (send: Pick<XeroSyncOperation, "status" | "xeroObjectId">) => holdsRecordedXeroSuccess(send.status) && send.xeroObjectId !== null && standing.has(send.xeroObjectId);
  const mayOnlyShareAKey = (send: XeroSyncOperation, other: Pick<XeroSyncOperation, "createdAt">): boolean =>
    isSizedFromWhatIsUncovered(send) && (send.completedAt ?? send.createdAt) < other.createdAt;
  const settles = (send: XeroSyncOperation, other: Pick<XeroSyncOperation, "createdAt">): boolean =>
    (send.manuallyResolvedAt !== null && send.manuallyResolvedAt >= other.createdAt && (endedWithoutAnAnswer(send.lastErrorCode) || !isSizedFromWhatIsUncovered(send))) ||
    (noteStands(send) && !mayOnlyShareAKey(send, other));
  return { noteStands, settles, mayOnlyShareAKey };
}

/**
 * Why a retry must not be queued now, or null. Nobody has looked in Xero for
 * this row when `unattended` (Retry all), so that never repeats an unanswered
 * create; an officer who retries the one row has been told to look. Neither may
 * raise a payment's refund note, or a group's invoice, while another is unanswered.
 */
export async function unansweredCreateRetryRefusal(
  operation: HeldOperation & Parameters<typeof unansweredGroupInvoiceResolveRefusal>[0] & Pick<XeroSyncOperation, "completedAt" | "responsePayload">,
  options: { unattended: boolean },
): Promise<string | null> {
  const holding = await findUnansweredCreateHolding(operation);
  if (holding && !holding.sameDocument && !holding.refundNoteOf) {
    return `Xero did not answer operation ${holding.id}, another invoice for this group, so that invoice may already be there. Settle that operation first. Check Xero. ${GROUP_INVOICE_EXIT}`;
  }
  if (holding && !holding.sameDocument) {
    return `Xero did not answer refund credit note operation ${holding.id} on this payment, so that note may already be there. Check Xero, then retry or resolve operation ${holding.id} first.`;
  }
  const otherSend = await otherSendRetryRefusal(operation, options);
  if (otherSend) return otherSend;
  if (!holding && options.unattended && !LOOKS_IN_XERO_FIRST.includes(operation.queueType) && endedInDoubtBeforeCodes(operation)) {
    return "This was sent, and failed with an error of Xero's own or a dropped connection, so it may already be in Xero. Look there first, then resolve it or retry it on its own: Retry all does not send it again.";
  }
  const mayRepeat = holding !== null || (mayRepeatAnUnansweredWrite(operation) && !nextRunLinksItsInvoice(operation));
  if (options.unattended && mayRepeat) return "Xero did not answer this operation, so what it sent may already be there. Follow the steps on this operation: Retry all never sends it again.";
  // An officer voids this one before the retry, and Xero would answer a repeat too soon with the voided invoice.
  const tooSoon = unansweredGroupInvoiceResolveRefusal(operation) && Date.now() < endedAt(operation) + GROUP_INVOICE_RETRY_AFTER_MINUTES * 60_000;
  return tooSoon ? `It is too soon to retry this group invoice: Xero could hand back the one it already made, even a voided one. ${GROUP_INVOICE_EXIT}` : null;
}
