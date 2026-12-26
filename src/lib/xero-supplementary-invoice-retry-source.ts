import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { GAP_COVERED_INTENTS_KEY, isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import type { ClubFormat } from "@/lib/club-format";
import { isLateCaptureApprovalChangeInvoice, linkedChangeInvoiceRetryRefusal } from "@/lib/late-capture-change-invoice-retry";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";
import {
  readQueuedOutboxPayload,
  supplementaryInvoiceBilledCents,
  XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
  type QueuedSupplementaryInvoiceOutboxPayload,
} from "@/lib/xero-operation-outbox-payload";
import {
  hasStampedUnansweredSend,
  isActiveAttempt,
  isStandingInvoiceLink,
  isSupplementaryInvoiceCreate,
  mayHaveBeenSentSlowly,
  reachedXero,
  readSupplementaryInvoiceAttempts,
} from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey, isXeroSupplementaryInvoiceKeyForAnchor, type XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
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

export interface SupplementaryRetrySource {
  /** The queued row: the retried row itself, or the one its key leads back to. */
  row: XeroSyncOperation;
  payload: QueuedSupplementaryInvoiceOutboxPayload;
  /** False once ANY queued row sharing the key was set unpaid. */
  recordPayment: boolean;
}

export type SupplementaryRetryPlan =
  | { kind: "replay"; source: SupplementaryRetrySource }
  /** No queued request survives, and the key is the booking change's own figures: rebuilt from the change (#1356). */
  | { kind: "rebuild" }
  | { kind: "refused"; reason: string; source: SupplementaryRetrySource | null; alreadyInXero: boolean };

export const ALREADY_ON_ITS_WAY_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is already on its way (operation ${operationId}), so retrying this one could bill the member twice. Wait for it to finish. If it has been running for a long time, use Mark failed on it first.`;
const WAITING_FOR_CARD_PAYMENT_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is waiting for the member's card payment (operation ${operationId}), so retrying this one could bill the member twice. It can go to Xero only once that payment is made.`;
const MADE_BY_HAND_REASON = (operationId: string) =>
  `An invoice for this booking change was already marked as made by hand in Xero (operation ${operationId}), so retrying this one could bill the member twice. Check it in Xero. If it covers this charge, mark this operation resolved too. If it does not, invoice the rest by hand in Xero and then mark this operation resolved.`;
// Never to void a PAID invoice: the retry records the card payment itself, so it could be recorded twice.
export const ALREADY_IN_XERO_REASON =
  "An invoice for this booking change is already in Xero, so retrying this operation could bill the member twice. Check it in Xero. If it bills the full amount, mark this operation resolved. If it bills less and a payment is recorded on it, leave it, invoice the rest by hand in Xero and then mark this operation resolved. If it bills less and no payment is recorded on it, you can instead void it in Xero and retry this operation once the app has recorded the void.";
const SENT_BEFORE_REASON = (operationId: string) =>
  `This same invoice already reached Xero on an earlier attempt (operation ${operationId}), so it is not sent again. If that invoice has since been voided and the member still owes the money, raise it by hand in Xero and then mark this operation resolved.`;
const WITHDRAWN_REASON =
  "The request this invoice was first queued with was withdrawn or marked non-replayable, so there is nothing to retry. If the member still owes money for this booking change, raise the invoice by hand in Xero and then mark this operation resolved.";
/** ALP-1125: no retry can settle it, so the way out is by hand, for every failed operation of the change. */
export const MAY_BE_IN_XERO_REASON = (operationId: string) =>
  `Xero never answered an earlier attempt to send an invoice for this booking change (operation ${operationId}), so that invoice may already be in Xero and retrying this one could bill the member twice. The app will not send another invoice for this booking change. Check Xero for that one. Raise by hand only what is missing there, and then mark every failed operation for this booking change resolved.`;
/** Added where one invoice bills several changes: what was found may be only one change's, so it says nothing of the rest. */
const BILLS_SEVERAL_CHANGES =
  "This operation bills more than one booking change on one invoice, so the invoice you find may cover only part of it. Compare the two amounts before you raise anything by hand.";
export const withOtherChanges = (reason: string, billedChangeIds: readonly string[]) => (new Set(billedChangeIds).size > 1 ? `${reason} ${BILLS_SEVERAL_CHANGES}` : reason);
const LARGER_SENT_REASON = (operationId: string) =>
  `A larger Xero invoice for this booking change was already sent (operation ${operationId}), so retrying this one could bill the wrong amount. Check that invoice in Xero. If it was voided and the member still owes money for this change, check that no other invoice there bills it, raise one by hand for what they owe, and then mark this operation resolved. If they owe nothing more, mark this operation resolved.`;
const CLOSED_WITHOUT_INVOICE_REASON = (operationId: string) =>
  `A larger request for this booking change (operation ${operationId}) finished without raising an invoice, so retrying this smaller one could leave part of the money unbilled. Check what the member still owes, raise one invoice by hand in Xero for that amount if needed, and then mark this operation resolved.`;
/** How the other request compares with this one: known to bill more, or only known to be the one still stored. */
const OTHER_REQUEST = {
  larger: { why: "This attempt bills less than another request for this booking change, so retrying it could leave part of the money unbilled.", which: "bills more" },
  stored: { why: "No queued request for this attempt's own amount is stored, so retrying it could bill the wrong amount.", which: "bills an amount that is still stored" },
} as const;
type OtherRequest = keyof typeof OTHER_REQUEST;
const RETRY_THE_OTHER_REASON = (operationId: string, other: OtherRequest) =>
  `${OTHER_REQUEST[other].why} Retry operation ${operationId} instead, which ${OTHER_REQUEST[other].which}. Do not mark this one resolved first: that means the invoice was made by hand, and it would stop the other operation.`;
const OTHER_NOT_REPLAYABLE_REASON = (operationId: string, other: OtherRequest) =>
  `${OTHER_REQUEST[other].why} Operation ${operationId}, which ${OTHER_REQUEST[other].which}, was marked non-replayable, so nothing here can be retried. Check what the member owes, raise the invoice by hand in Xero, and then mark both operations resolved.`;
const AMOUNT_LOST_REASON =
  "This invoice was first queued for a different amount from the booking change it is recorded against, and that amount is no longer stored, so retrying it could bill the wrong amount. Check what the member owes, raise the invoice by hand in Xero, and then mark this operation resolved.";
/** Added wherever an officer is sent to raise an invoice by hand: no card payment receipt follows an invoice the app did not raise. */
const CARD_ALREADY_TAKEN =
  "If the member has already paid this charge by card and has not been refunded, do not ask them to pay it again. Check Xero for that payment, and Xero Operations for a card payment receipt still on its way. Unless a receipt is on its way, record only the part Xero does not show, each part against the invoice that bills it.";
export const withCard = (reason: string) => `${reason} ${CARD_ALREADY_TAKEN}`;
/** The card sentences, unless every request concerned survives and records no payment. */
const withCardUnlessUnpaid = (reason: string, requests: Array<SupplementaryRetrySource | null>) =>
  requests.every((request) => request !== null && !request.recordPayment) ? reason : withCard(reason);
export const SUPPLEMENTARY_INVOICE_ALREADY_SENDING_REASON =
  "This invoice is already queued or being sent again, so marking this attempt would not stop it. Wait for that to finish, then check Xero.";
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

/** An invoice create of a booking change or of a review share's second ask; a booking's own is not retried from here. */
const isRetriedCreate = (operation: RetriedRow) => operation.localModel !== "Booking" && isSupplementaryInvoiceCreate(operation);

const newestFirst = (left: XeroSyncOperation, right: XeroSyncOperation) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1);

/** Every supplementary invoice create on the retried row's anchor, newest first. */
async function readAnchorCreates(operation: RetriedRow, db: Prisma.TransactionClient): Promise<XeroSyncOperation[]> {
  const rows = await db.xeroSyncOperation.findMany({
    where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, localModel: operation.localModel, localId: operation.localId },
  });
  return rows.filter(isRetriedCreate).sort(newestFirst);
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
  if (!isRetriedCreate(operation)) return null;
  return pickSource(operation, await readAnchorCreates(operation, prisma)).source;
}

/** The other booking changes a combined invoice bills beside its anchor; none for any other invoice. */
function otherBilledChangeIds(operation: RetriedRow, source: SupplementaryRetrySource | null): string[] {
  const queued = asRecord(source?.row.requestPayload);
  if (!queued || !isPrimaryInvoiceGapPayload(queued)) return [];
  return (readGapBilledChangeIds(queued) ?? []).filter((id) => id !== operation.localId);
}

/** Every booking change a retry of `operation` bills, by the queued row it replays. */
export const retriedChangeIds = (operation: RetriedRow, source: SupplementaryRetrySource | null) => [operation.localId!, ...otherBilledChangeIds(operation, source)];

/**
 * What a rebuild from the booking change would bill, or null where the row's key
 * was minted for another amount. A legacy row with no key, and a change that is
 * gone (no amount to read), are left to the rebuild.
 */
async function readRebuild(operation: RetriedRow, db: Prisma.TransactionClient): Promise<{ billsCents: number | null } | null> {
  const change = await db.bookingModification.findUnique({ where: { id: operation.localId! }, select: { priceDiffCents: true, changeFeeCents: true } });
  if (!change) return { billsCents: null };
  if (operation.correlationKey && operation.correlationKey !== buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: operation.localId!, ...change })) return null;
  return { billsCents: change.priceDiffCents + change.changeFeeCents };
}

/** The row that says the invoice queued at `queuedAt` was made by hand: the queued row itself, or any marked since. */
function markedMadeByHand(rows: XeroSyncOperation[], queuedId: string | undefined, queuedAt: Date | undefined): XeroSyncOperation | undefined {
  return rows.find((row) => row.manuallyResolvedAt && (row.id === queuedId || (queuedAt && row.manuallyResolvedAt > queuedAt)));
}

const billedCents = (row: XeroSyncOperation) => supplementaryInvoiceBilledCents(row.requestPayload) ?? Number.NEGATIVE_INFINITY;

/** The surviving queued request behind any create on the anchor. */
const requestOf = (row: XeroSyncOperation, rows: XeroSyncOperation[]) => pickSource(row, rows).source;

/**
 * The rows of the largest request on the anchor that bills STRICTLY more than
 * `retryCents`; none where every other request bills no more, was withdrawn
 * whole, or cannot be read. One request is its queued row and every retry of it,
 * by the key they share; its amount is read from the queued row, never from the
 * key. Which row is newest decides nothing: a stale smaller request can fail
 * after the larger one. An equal total under another price and fee split bills
 * the same money and stops nothing.
 */
function largestRequestAbove(retryCents: number, others: XeroSyncOperation[]): XeroSyncOperation[] {
  const requests = new Map<string, XeroSyncOperation[]>();
  for (const row of others) requests.set(row.correlationKey ?? row.id, [...(requests.get(row.correlationKey ?? row.id) ?? []), row]);
  const larger = [...requests.values()]
    .filter((attempts) => attempts.some((row) => row.status !== "CANCELLED" && row.status !== "SKIPPED"))
    .map((attempts) => ({ attempts, cents: Math.max(...attempts.map(billedCents)) }))
    .filter(({ cents }) => cents > retryCents);
  const largest = Math.max(...larger.map(({ cents }) => cents));
  return larger.flatMap(({ attempts, cents }) => (cents === largest ? attempts : []));
}

/** Why the larger request in `largest` stops this retry: it was made by hand, sent, can be retried itself, or raised nothing. */
function largerRequestReason(source: SupplementaryRetrySource | null, largest: XeroSyncOperation[], rows: XeroSyncOperation[]): string {
  const say = (reason: (id: string) => string, row: XeroSyncOperation) => withCardUnlessUnpaid(reason(row.id), [source, requestOf(row, rows)]);
  const byHand = largest.find((row) => row.manuallyResolvedAt);
  if (byHand) return say(MADE_BY_HAND_REASON, byHand);
  const sent = largest.find(reachedXero);
  if (sent) return say(LARGER_SENT_REASON, sent);
  const failed = largest.filter((row) => row.status === "FAILED");
  if (failed.length > 0) return retryTheOtherReason(source, failed.find((row) => readSupplementaryPayload(row.requestPayload)) ?? failed[0]!, rows, "larger");
  return say(CLOSED_WITHOUT_INVOICE_REASON, largest.find((row) => row.status === "SUCCEEDED") ?? largest[0]!);
}

/**
 * Sends the officer to the retry of the other request they are offered: the
 * failures list shows the newest attempt of one key only, so where that one or the
 * queued row is marked non-replayable, none is. Nor is one where that money was
 * marked as made by hand, which its own retry would refuse.
 */
function retryTheOtherReason(source: SupplementaryRetrySource | null, queued: XeroSyncOperation, rows: XeroSyncOperation[], other: OtherRequest): string {
  const byHand = markedMadeByHand(rows, queued.id, queued.createdAt);
  if (byHand) return withCardUnlessUnpaid(MADE_BY_HAND_REASON(byHand.id), [source, requestOf(byHand, rows)]);
  const offered = rows.find((row) => row.status === "FAILED" && !row.manuallyResolvedAt && queued.correlationKey && row.correlationKey === queued.correlationKey) ?? queued;
  const setAside = [offered, queued].find((row) => row.replayable === false);
  if (!setAside) return RETRY_THE_OTHER_REASON(offered.id, other);
  return withCardUnlessUnpaid(OTHER_NOT_REPLAYABLE_REASON(setAside.id, other), [source, requestOf(setAside, rows)]);
}

/**
 * What retrying `operation` does: replay the queued row, rebuild from the
 * booking change, or refuse and say why. Null for a row that is not a
 * supplementary invoice create. Asked when the retry is queued, so Retry and
 * Retry all answer the officer at once, again when it runs, and once more on
 * `db` under the changes' keys as its own row is claimed (ALP-1125). Reads only.
 *
 * It refuses wherever a second invoice for the same money could follow: another
 * create for the change is on its way or was made by hand since, this same
 * invoice already reached Xero, or a live invoice stands on the change or on
 * any change a combined invoice bills (`billedChangeIds`; none had one when the
 * combined invoice was queued, `queuePrimaryInvoiceWorthGap`). Then it refuses
 * wherever a larger request for the change stands, whatever became of it
 * (`largestRequestAbove`): this one would bill part of that money. ALP-1125: and
 * wherever a send Xero never answered may have raised its invoice - this one's
 * own where Xero has forgotten its key since, or any other request's.
 */
export async function planSupplementaryInvoiceRetry(operation: RetriedRow, db: Prisma.TransactionClient = prisma): Promise<SupplementaryRetryPlan | null> {
  if (!isRetriedCreate(operation)) return null;
  const { source, withdrawn } = pickSource(operation, await readAnchorCreates(operation, db));
  const refused = (reason: string, alreadyInXero = false): SupplementaryRetryPlan => ({ kind: "refused", reason, source, alreadyInXero });

  const changeIds = retriedChangeIds(operation, source);
  const attempts = await readSupplementaryInvoiceAttempts(db, { localModel: operation.localModel as XeroSupplementaryInvoiceAnchorModel, changeIds });
  const rows = attempts.rows.filter((row) => row.localId === operation.localId).sort(newestFirst);
  const others = rows.filter((row) => row.id !== operation.id);
  const onItsWay = attempts.rows.find((row) => row.id !== operation.id && isActiveAttempt(row));
  if (onItsWay) return refused((onItsWay.status === "WAITING_PAYMENT" ? WAITING_FOR_CARD_PAYMENT_REASON : ALREADY_ON_ITS_WAY_REASON)(onItsWay.id));

  const byHand = markedMadeByHand(others, source?.row.id, source?.row.createdAt ?? operation.createdAt);
  if (byHand) return refused(withCardUnlessUnpaid(MADE_BY_HAND_REASON(byHand.id), [source, requestOf(byHand, rows)]));

  if (attempts.links.some(isStandingInvoiceLink)) return refused(withCardUnlessUnpaid(withOtherChanges(ALREADY_IN_XERO_REASON, changeIds), [source]), true);

  const sharesKey = (row: XeroSyncOperation) => Boolean(operation.correlationKey) && row.correlationKey === operation.correlationKey;
  const sentBefore = others.find((row) => sharesKey(row) && reachedXero(row));
  if (sentBefore) return refused(withCardUnlessUnpaid(SENT_BEFORE_REASON(sentBefore.id), [source]));

  const mayBeInXero = (row: XeroSyncOperation) => refused(withCardUnlessUnpaid(withOtherChanges(MAY_BE_IN_XERO_REASON(row.id), changeIds), [source, requestOf(row, attempts.rows)]));
  const isOwnRequest = (row: XeroSyncOperation) => row.id === operation.id || sharesKey(row);
  const unanswered = attempts.rows.filter((row) => hasStampedUnansweredSend(row, attempts.rows));
  const maybeSent = attempts.rows.find((row) => mayHaveBeenSentSlowly(row, attempts.rows)) ?? unanswered.find((row) => !isOwnRequest(row));
  if (maybeSent) return mayBeInXero(maybeSent);
  // Where a larger request stands, its own retry would only send the officer back here.
  const refusedForLarger = (reason: string) => (unanswered[0] ? mayBeInXero(unanswered[0]) : refused(reason));

  const largerThan = (retryCents: number | null) => (retryCents === null ? [] : largestRequestAbove(retryCents, others));

  if (source) {
    if (source.row.id !== operation.id && (source.row.status !== "FAILED" || source.row.replayable === false)) return refused(withCard(WITHDRAWN_REASON));
    const larger = largerThan(supplementaryInvoiceBilledCents(source.row.requestPayload));
    if (larger.length > 0) return refusedForLarger(largerRequestReason(source, larger, rows));
    if (operation.localModel === "ManualRefundTask" && !isSecondAskPayload(source.payload)) return refused(SECOND_ASK_AMOUNTS_LOST_REASON);
    return { kind: "replay", source };
  }
  if (withdrawn) return refused(withCard(WITHDRAWN_REASON));
  if (operation.localModel === "ManualRefundTask") return refused(SECOND_ASK_AMOUNTS_LOST_REASON);

  // No queued request leads here, so only a rebuild could bill it, and any failed request that is stored comes first.
  const rebuild = await readRebuild(operation, db);
  const larger = largerThan(rebuild?.billsCents ?? null);
  if (larger.length > 0) return refusedForLarger(largerRequestReason(null, larger, rows));
  const queuedOtherwise = others.filter((row) => !sharesKey(row) && readSupplementaryPayload(row.requestPayload));
  const [stored] = queuedOtherwise.filter((row) => row.status === "FAILED").sort((left, right) => billedCents(right) - billedCents(left));
  if (stored) return refusedForLarger(retryTheOtherReason(null, stored, rows, "stored"));
  if (queuedOtherwise.some((row) => isPrimaryInvoiceGapPayload(asRecord(row.requestPayload)))) return refused(withCard(WITHDRAWN_REASON));
  return rebuild ? { kind: "rebuild" } : refused(withCard(AMOUNT_LOST_REASON));
}

/**
 * Whether a send of this same invoice is queued or running, so marking the
 * attempt non-replayable would not stop it (the mark route's question, in its
 * own transaction). Not one waiting for a card payment: that wait can last 14 days.
 */
export async function supplementaryInvoiceIsSending(db: Prisma.TransactionClient, operation: RetriedRow): Promise<boolean> {
  if (!isRetriedCreate(operation) || !operation.correlationKey) return false;
  const sending = await db.xeroSyncOperation.findFirst({
    where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, id: { not: operation.id }, correlationKey: operation.correlationKey, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  return sending !== null;
}

/** Whether the queued request names a card payment that its rows say the invoice must not record; never a bank transfer's request. */
export function sourceLeavesCardPaymentOut(source: SupplementaryRetrySource): boolean {
  const covered = asRecord(source.row.requestPayload)?.[GAP_COVERED_INTENTS_KEY];
  return !source.recordPayment && (Boolean(source.payload.paymentIntentId) || (Array.isArray(covered) && covered.length > 0));
}

/** What the history row of a replayed invoice says: a card payment its request names and the invoice does not record is said to be left out. */
export function replayedSupplementaryInvoiceMessage(source: SupplementaryRetrySource | null): string {
  const unpaid = source && sourceLeavesCardPaymentOut(source) ? " The invoice was raised unpaid, because a request queued for it records no card payment." : "";
  return `Retried Xero supplementary invoice creation.${unpaid}`;
}

/**
 * Why a late capture's released change invoice (`releasedRow`, the row `operation`
 * leads back to) is not sent again: its invoice is already in Xero, which says
 * what to record by hand, or any refusal the inline replay makes.
 */
export async function releasedChangeInvoiceRetryRefusal(operation: RetriedRow, releasedRow: XeroSyncOperation, payload: Record<string, unknown>, format: ClubFormat): Promise<string | null> {
  const linked = await linkedChangeInvoiceRetryRefusal(releasedRow, payload, format);
  if (linked) return linked;
  const plan = await planSupplementaryInvoiceRetry(operation);
  return plan?.kind === "refused" ? plan.reason : null;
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
  if (!plan.alreadyInXero) return plan.reason;
  const queued = plan.source ? asRecord(plan.source.row.requestPayload) : null;
  return queued && (await isLateCaptureApprovalChangeInvoice(queued)) ? null : plan.reason;
}
