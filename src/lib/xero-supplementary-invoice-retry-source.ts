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
  isActiveAttempt,
  isStandingInvoiceLink,
  markedMadeByHand,
  markedNonReplayable,
  reachedXero,
  readSupplementaryInvoiceAttempts,
  sharesKey,
  storedSendToRepeat,
  unansweredSend,
  type StoredSend,
} from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey, isXeroSupplementaryInvoiceKeyForAnchor, type XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { changeOfShareTask, readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import {
  ALREADY_ON_ITS_WAY_REASON,
  WAITING_FOR_CARD_PAYMENT_REASON,
  MADE_BY_HAND_REASON,
  ALREADY_IN_XERO_REASON,
  SENT_BEFORE_REASON,
  WITHDRAWN_REASON,
  MAY_BE_IN_XERO_REASON,
  withOtherChanges,
  LARGER_SENT_REASON,
  CLOSED_WITHOUT_INVOICE_REASON,
  type OtherRequest,
  RETRY_THE_OTHER_REASON,
  RETRY_BESIDE_OFFICER_MARKED_REASON,
  OTHER_NOT_REPLAYABLE_REASON,
  OTHER_BESIDE_OFFICER_MARKED_REASON,
  AMOUNT_LOST_REASON,
  withCard,
  SECOND_ASK_AMOUNTS_LOST_REASON,
} from "@/lib/xero-supplementary-invoice-refusals";
import { isSupplementaryInvoiceCreate, SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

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

/** `repeats` (ALP-1154): an earlier send of this same request that Xero never answered, which goes again as it was stored (ALP-1179); null where none did. */
export type SupplementaryRetryPlan =
  | { kind: "replay"; source: SupplementaryRetrySource; repeats: StoredSend | null }
  /** No queued request survives, and the key is the booking change's own figures: rebuilt from the change (#1356). */
  | { kind: "rebuild"; repeats: StoredSend | null }
  | { kind: "refused"; reason: string; source: SupplementaryRetrySource | null; alreadyInXero: boolean };

/** The card sentences, unless every request concerned survives and records no payment. */
const withCardUnlessUnpaid = (reason: string, requests: Array<SupplementaryRetrySource | null>) =>
  requests.every((request) => request !== null && !request.recordPayment) ? reason : withCard(reason);
export function readSupplementaryPayload(requestPayload: unknown): QueuedSupplementaryInvoiceOutboxPayload | null {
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
export const isRetriedCreate = (operation: RetriedRow) => operation.localModel !== "Booking" && isSupplementaryInvoiceCreate(operation);

/** The order in which attempts are looked at: the latest one, then by id. */
export const newestFirst = (left: Pick<XeroSyncOperation, "id" | "createdAt">, right: Pick<XeroSyncOperation, "id" | "createdAt">) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1);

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

/** What a mark on another attempt says of the request an officer would be sent on to, where its own Retry would be refused for it (ALP-1258). */
type OtherBesideMark = (offered: XeroSyncOperation, other: OtherRequest) => Promise<string | null>;

/** Why the larger request in `largest` stops this retry: it was made by hand, sent, can be retried itself (unless `besideMark` stops that too), or raised nothing. */
async function largerRequestReason(source: SupplementaryRetrySource | null, largest: XeroSyncOperation[], rows: XeroSyncOperation[], besideMark: OtherBesideMark): Promise<string> {
  const say = (reason: (id: string) => string, row: XeroSyncOperation) => withCardUnlessUnpaid(reason(row.id), [source, requestOf(row, rows)]);
  const byHand = largest.find((row) => row.manuallyResolvedAt);
  if (byHand) return say(MADE_BY_HAND_REASON, byHand);
  const sent = largest.find(reachedXero);
  if (sent) return say(LARGER_SENT_REASON, sent);
  const failed = largest.filter((row) => row.status === "FAILED");
  if (failed.length > 0) return retryTheOtherReason(source, failed.find((row) => readSupplementaryPayload(row.requestPayload)) ?? failed[0]!, rows, "larger", besideMark);
  return say(CLOSED_WITHOUT_INVOICE_REASON, largest.find((row) => row.status === "SUCCEEDED") ?? largest[0]!);
}

/**
 * Sends the officer to the retry of the other request they are offered: the
 * failures list shows the newest attempt of one key only, so where that one or the
 * queued row is marked non-replayable, none is. Nor is one where that money was
 * marked as made by hand, which its own retry would refuse, nor beside a mark on
 * any other attempt (`besideMark`, ALP-1258), which would stop it the same way.
 */
async function retryTheOtherReason(source: SupplementaryRetrySource | null, queued: XeroSyncOperation, rows: XeroSyncOperation[], other: OtherRequest, besideMark: OtherBesideMark): Promise<string> {
  const byHand = markedMadeByHand(rows, queued.id, queued.createdAt);
  if (byHand) return withCardUnlessUnpaid(MADE_BY_HAND_REASON(byHand.id), [source, requestOf(byHand, rows)]);
  const offered = rows.find((row) => row.status === "FAILED" && !row.manuallyResolvedAt && queued.correlationKey && row.correlationKey === queued.correlationKey) ?? queued;
  const setAside = [offered, queued].find((row) => row.replayable === false);
  if (!setAside) return (await besideMark(offered, other)) ?? RETRY_THE_OTHER_REASON(offered.id, other);
  return withCardUnlessUnpaid(OTHER_NOT_REPLAYABLE_REASON(setAside.id, other), [source, requestOf(setAside, rows)]);
}

/**
 * ALP-1225: the attempt on a share's OWN booking change that an officer resolved
 * since the share was queued, which says the change's full amount is billed. The
 * $90.00 was marked, the $30.00 alone was refused, and the officer raised $120.00
 * by hand: a Retry of the $30.00 would bill $150.00. A resolve from before the
 * share was queued is one it was billed beside, and stops nothing.
 */
async function changeMadeByHandSince(operation: RetriedRow, source: SupplementaryRetrySource | null, db: Prisma.TransactionClient): Promise<{ byHand: XeroSyncOperation; request: SupplementaryRetrySource | null } | null> {
  const changeId = operation.localModel === "ManualRefundTask" ? await changeOfShareTask(db, operation.localId!) : null;
  if (!changeId) return null;
  const { rows } = await readSupplementaryInvoiceAttempts(db, { localModel: "BookingModification", changeIds: [changeId] });
  const byHand = markedMadeByHand(rows, undefined, source?.row.createdAt ?? operation.createdAt);
  return byHand ? { byHand, request: requestOf(byHand, rows) } : null;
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
 * wherever a send Xero never answered may have raised its invoice: any other
 * request's, or this one's own once Xero may have forgotten its key (ALP-1154,
 * `unansweredSend`). ALP-1179: this one's own goes again only as it was stored, and
 * no attempt goes once any attempt under its key is marked non-replayable. ALP-1225:
 * nor one share's own once its change was made by hand since (`changeMadeByHandSince`);
 * the retry's claim holds the change's key too, and a resolve is refused beside it.
 * ALP-1258: nor a change's own beside another attempt an officer marked, whatever its
 * amount: the $90.00 was raised by hand, and the later $120.00 holds it. A share's own
 * holds only its share, so a mark on its change does not stop it (`readOfficerMarkedMoney`).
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

  // On any change this one bills: a combined invoice and one of its changes' own bill the same money (ALP-1179).
  const byHand = markedMadeByHand(attempts.rows.filter((row) => row.id !== operation.id).sort(newestFirst), source?.row.id, source?.row.createdAt ?? operation.createdAt);
  if (byHand) return refused(withCardUnlessUnpaid(withOtherChanges(MADE_BY_HAND_REASON(byHand.id), changeIds), [source, requestOf(byHand, attempts.rows)]));
  const changeByHand = await changeMadeByHandSince(operation, source, db);
  if (changeByHand) return refused(withCardUnlessUnpaid(MADE_BY_HAND_REASON(changeByHand.byHand.id), [source, changeByHand.request]));

  if (attempts.links.some(isStandingInvoiceLink)) return refused(withCardUnlessUnpaid(withOtherChanges(ALREADY_IN_XERO_REASON, changeIds), [source]), true);

  const sentBefore = others.find((row) => sharesKey(operation, row) && reachedXero(row));
  if (sentBefore) return refused(withCardUnlessUnpaid(SENT_BEFORE_REASON(sentBefore.id), [source]));

  const mayBeInXero = (row: XeroSyncOperation) => refused(withCardUnlessUnpaid(withOtherChanges(MAY_BE_IN_XERO_REASON(row.id), changeIds), [source, requestOf(row, attempts.rows)]));
  const unanswered = attempts.rows.filter((row) => unansweredSend(row, attempts.rows) !== "none");
  const maybeSent = unanswered.find((row) => !sharesKey(operation, row) || unansweredSend(row, attempts.rows) === "unknown");
  if (maybeSent) return mayBeInXero(maybeSent);
  const repeats = unanswered[0] ? storedSendToRepeat(unanswered[0], attempts.rows) : null;
  if (repeats === "unrepeatable") return mayBeInXero(unanswered[0]!);
  // Where a larger request stands, its own retry would only send the officer back here; and what may be in Xero is said before any way out by hand.
  const refusedUnlessSent = (reason: string) => (unanswered[0] ? mayBeInXero(unanswered[0]) : refused(reason));

  // ALP-1179: a mark on any attempt under this key says no more of it goes out, whichever one was clicked. A row with no key may be another's first try.
  if (markedNonReplayable(operation, rows)) return refusedUnlessSent(withCard(WITHDRAWN_REASON));

  const marked = await readOfficerMarkedMoney(db, { localModel: operation.localModel as XeroSupplementaryInvoiceAnchorModel, changeIds }, attempts);
  const markedRow = attempts.rows.find((row) => row.id === marked?.operationId);
  const besideMark = marked && withCardUnlessUnpaid(withOtherChanges(RETRY_BESIDE_OFFICER_MARKED_REASON(marked.operationId), changeIds), [source, markedRow ? requestOf(markedRow, attempts.rows) : null]);

  // The other request may bill a change this one does not, and be stopped by a mark on that.
  const otherBesideMark: OtherBesideMark = async (offered, other) => {
    const billed = attempts.billedChangeIds(offered);
    if (besideMark || billed.every((id) => changeIds.includes(id))) return besideMark;
    const markedOther = await readOfficerMarkedMoney(db, { localModel: operation.localModel as XeroSupplementaryInvoiceAnchorModel, changeIds: billed });
    return markedOther && withCardUnlessUnpaid(OTHER_BESIDE_OFFICER_MARKED_REASON(offered.id, other, markedOther.operationId), [source, requestOf(offered, attempts.rows)]);
  };

  const largerThan = (retryCents: number | null) => (retryCents === null ? [] : largestRequestAbove(retryCents, others));

  if (source) {
    if (source.row.id !== operation.id && source.row.status !== "FAILED") return refused(withCard(WITHDRAWN_REASON));
    const larger = largerThan(supplementaryInvoiceBilledCents(source.row.requestPayload));
    if (larger.length > 0) return refusedUnlessSent(await largerRequestReason(source, larger, rows, otherBesideMark));
    if (operation.localModel === "ManualRefundTask" && !isSecondAskPayload(source.payload)) return refused(SECOND_ASK_AMOUNTS_LOST_REASON);
    if (besideMark) return refusedUnlessSent(besideMark);
    return { kind: "replay", source, repeats };
  }
  if (withdrawn) return refused(withCard(WITHDRAWN_REASON));
  if (operation.localModel === "ManualRefundTask") return refused(SECOND_ASK_AMOUNTS_LOST_REASON);

  // No queued request leads here, so only a rebuild could bill it, and any failed request that is stored comes first.
  const rebuild = await readRebuild(operation, db);
  const larger = largerThan(rebuild?.billsCents ?? null);
  if (larger.length > 0) return refusedUnlessSent(await largerRequestReason(null, larger, rows, otherBesideMark));
  const queuedOtherwise = others.filter((row) => !sharesKey(operation, row) && readSupplementaryPayload(row.requestPayload));
  const [stored] = queuedOtherwise.filter((row) => row.status === "FAILED").sort((left, right) => billedCents(right) - billedCents(left));
  if (stored) return refusedUnlessSent(await retryTheOtherReason(null, stored, rows, "stored", otherBesideMark));
  if (queuedOtherwise.some((row) => isPrimaryInvoiceGapPayload(asRecord(row.requestPayload)))) return refused(withCard(WITHDRAWN_REASON));
  if (besideMark) return refusedUnlessSent(besideMark);
  return rebuild ? { kind: "rebuild", repeats } : refused(withCard(AMOUNT_LOST_REASON));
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
