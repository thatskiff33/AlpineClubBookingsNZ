import { PaymentSource, type ManualRefundTaskStatus, type Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, bankRefundVoidFollowUpOccurrenceKey, bankRefundVoidPickKeyPrefix, isBankRefundVoidKeyOfNote } from "@/lib/bank-refund-void-follow-up-key";
import {
  BANK_REFUND_VOID_MARKER_KEY,
  CARD_REFUND_VOID_ASKED_AGAIN_KEY,
  CARD_REFUND_VOID_SETTLED_KEY,
  CARD_REFUND_VOID_SHARE_KEY,
  readBankRefundVoidMarker,
  readCardRefundVoidSettledCents,
  readRefundNoteLinkRecordedCents,
  type BankRefundVoidMarkerOutcome,
} from "@/lib/bank-refund-void-marker";
import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { bankRefundsOfOtherNotesCents, lineCents, noteHandBackTaskId, recordedBankRefundsCents } from "@/lib/bank-refund-void-scan";
import { liveLines } from "@/lib/booking-ledger-modification-posting";
import { findPostedSettlementLines } from "@/lib/booking-ledger-read";
import type { ClubFormat } from "@/lib/club-format";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { readRefundRequestIdFromPayload, REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import { compareOrdinal } from "@/lib/ordinal-order";
import { rerunnableOperationWhere } from "@/lib/xero-active-operation-statuses";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { isStandingRetirement, readRetiredNotFoundInXero, readRetirementUndone, RETIRED_NOT_FOUND_IN_XERO_KEY, RETIREMENT_UNDONE_KEY } from "@/lib/xero-missing-refund-note";
import { XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { getOperationQueueTypeHint } from "@/lib/xero-operation-queue-type-hint";
import { findBlockingRefundCreditNoteOperationId } from "@/lib/xero-refund-note-link-repair";
import {
  isRefundCreditNoteLinkCancelledInXero,
  isRefundNoteLinkOf,
  judgedRefundNoteReading,
  readRefundNoteLinks,
  recordedRefundNoteAmountCents,
  REFUND_NOTE_SNAPSHOT_AT_KEY,
  refundNoteIdSets,
  refundRequestOwnNotes,
  xeroCreditNoteSnapshotMetadata,
} from "@/lib/xero-refund-note-status";
import { paymentRefundNoteCreateRowsWhere, readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents, type ResolvedRefundCreditNoteCoverage } from "@/lib/xero-resolved-in-xero-fences";
import { openHandBackRefusal } from "@/lib/xero-refund-note-undo-hand-backs";
import { linkReviewTaskId, queuedReviewTaskId } from "@/lib/xero-review-task-key";
import { namesNoHandBack } from "@/lib/xero-inbound/note-only-refunds";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * #5678 (`INV-PAY-189`): WHAT AN UNDO ASKS AND CLAIMS OF A RETIRED REFUND NOTE, INSIDE ITS CALLER'S TRANSACTION. Shared
 * by its two writers, so neither can drift: the completion that closes a "Refund to re-confirm"
 * (`recordBankRefundVoidAnswerInTransaction`) and the restore of the links no follow-up holds
 * (`undoRefundNoteRetirement`). Both hold `lock(1)`, then the Payment row; the link row is taken last, by the claim.
 */

/** A note's link as the retirement and its undo read it. */
const STORED_REFUND_NOTE_LINK_SELECT = {
  id: true, localModel: true, localId: true, xeroObjectType: true, xeroObjectId: true, xeroObjectNumber: true,
  role: true, active: true, metadata: true, createdAt: true,
} as const satisfies Prisma.XeroObjectLinkSelect;

export type StoredRefundNoteLink = Prisma.XeroObjectLinkGetPayload<{ select: typeof STORED_REFUND_NOTE_LINK_SELECT }>;

type Db = Prisma.TransactionClient;

const REFUNDED_PAYMENT_SELECT = { id: true, bookingId: true, amountCents: true, refundedAmountCents: true, source: true, manuallyMarkedPaidAt: true } as const satisfies Prisma.PaymentSelect;
type RefundedPayment = Prisma.PaymentGetPayload<{ select: typeof REFUNDED_PAYMENT_SELECT }>;

/** Every row of the note bar account-credit ones (#4347), active or not, as stored now. */
export async function storedRefundNoteLinks(creditNoteId: string, db: Pick<Db, "xeroObjectLink">): Promise<StoredRefundNoteLink[]> {
  return db.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: { not: ACCOUNT_CREDIT_NOTE_ROLE } },
    orderBy: { id: "asc" }, select: STORED_REFUND_NOTE_LINK_SELECT,
  });
}

/** How a sentence names a retired note: by its number, never its id. */
export function retiredNoteName(number: string | null): string {
  return number ? `Credit note ${number}` : "This credit note";
}

/** The refusal of an undo whose retirement no longer stands: undone already, or overtaken by a void Xero recorded. */
export function retirementNotStandingMessage(link: { xeroObjectNumber: string | null; metadata: unknown } | null): string {
  if (link && readRetiredNotFoundInXero(link.metadata)) {
    return `${retiredNoteName(link.xeroObjectNumber)} has since been voided in Xero, so its retirement cannot be undone. Nothing was changed.`;
  }
  return `${retiredNoteName(link?.xeroObjectNumber ?? null)} is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.`;
}

/** What a retirement hears when another officer's retirement of the same note got there first: that one finishes the work. */
export function retiredByAnotherOfficerMessage(number: string | null): string {
  return `${retiredNoteName(number)} has been retired by another officer as well, so this attempt stopped before changing anything more. Refresh the page.`;
}

/** The refusal of an undo that lost a link to another writer. */
export function changedWhileUndoingMessage(number: string | null): string {
  return `${retiredNoteName(number)} changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.`;
}

/** The refusal while a create queued, running or failed and retryable could make a second note for the refund. */
function noteWaitingMessage(where: string, number: string | null): string {
  return `Another credit note for ${where} is waiting to be made in Xero, or its attempt failed and can be retried. Let it finish, or settle it on the Xero operations page, then undo the retirement of ${number ?? "this credit note"}. Nothing was changed.`;
}

/** What each answer already recorded on a retired note's link says replaced it; an answer absent here replaced nothing. */
const REPLACED_BY_ANSWER: Partial<Record<BankRefundVoidMarkerOutcome, string>> = {
  "fresh-note": "an officer had a new credit note made for its refund",
  "recorded-in-xero": "an officer recorded another credit note for its refund",
};

function refuse(message: string): never {
  throw new ManualBookingPaymentError(message, 409);
}

type RetiredNoteFollowUp = { id: string; status: ManualRefundTaskStatus; amountCents: number | null };
/** A follow-up another note's void raised, which the app cannot tie to this note's refund, and the note it asks about. */
type UnprovenFollowUp = RetiredNoteFollowUp & { creditNoteId: string | null; noteNumber: string | null };

/** The follow-ups a note's retirement (or void) raised on one payment that no undo has closed, picks included. */
async function followUpsUnderOwnKey(db: Db, paymentId: string, creditNoteId: string): Promise<RetiredNoteFollowUp[]> {
  return db.manualRefundTask.findMany({
    where: {
      paymentId, kind: BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE.kind,
      OR: [
        { occurrenceKey: bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId) },
        { occurrenceKey: exactPrefix(bankRefundVoidPickKeyPrefix(paymentId, creditNoteId)) },
      ],
    },
    orderBy: { id: "asc" }, select: { id: true, status: true, amountCents: true },
  });
}

/**
 * The follow-ups ANOTHER note's void raised on the payment that an officer has not settled with a note: still open, or
 * answered that the club keeps the refund. One is about THIS note's refund (`same`) where both notes name one
 * hand-back and the amounts agree: a duplicate note, say, voided before this one was retired. A match by amount alone
 * proves nothing, so any other is `unproven`. The item the caller is completing in this transaction is asked about too.
 */
async function followUpsOfOtherNotes(db: Db, link: StoredRefundNoteLink, completingTaskId?: string) {
  const none = { same: [] as RetiredNoteFollowUp[], unproven: [] as UnprovenFollowUp[] };
  // #4391: a refund request pays one refund, so an item about ANY of that request's notes is about this one's.
  const ofRequest = isRefundNoteLinkOf(link, REFUND_REQUEST_CREDIT_NOTE_ROLE);
  const refundRequestId = ofRequest ? readRefundRequestIdFromPayload(link.metadata) : null;
  if (ofRequest ? refundRequestId === null : !isRefundNoteLinkOf(link)) return none;
  const paymentId = link.localId;
  const tasks = (await db.manualRefundTask.findMany({
    where: { ...BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, paymentId, OR: [{ status: { in: ["OPEN", "DISMISSED"] } }, ...(completingTaskId ? [{ id: completingTaskId }] : [])] },
    orderBy: { id: "asc" }, select: { id: true, status: true, amountCents: true, occurrenceKey: true, reviewContext: true },
  })).filter((task) => !isBankRefundVoidKeyOfNote(task.occurrenceKey, paymentId, link.xeroObjectId));
  if (tasks.length === 0) return none;
  if (ofRequest) {
    for (const { id, status, amountCents, reviewContext } of tasks) {
      if (readBankRefundVoidFollowUpContext(reviewContext)?.refundRequestId === refundRequestId) none.same.push({ id, status, amountCents });
    }
    return none;
  }
  const [refundTaskId, noteCents] = [await noteHandBackTaskId(db, paymentId, link), await retiredLinkFigureCents(db, link)];
  for (const { id, status, amountCents, reviewContext } of tasks) {
    const context = readBankRefundVoidFollowUpContext(reviewContext);
    // #4391: a refund request's item is never about one of the payment's own notes.
    if (context?.refundRequestId) continue;
    if (refundTaskId !== null && context?.originalTaskId === refundTaskId && amountCents !== null && amountCents === noteCents) none.same.push({ id, status, amountCents });
    else none.unproven.push({ id, status, amountCents, creditNoteId: context?.voidedCreditNoteId ?? null, noteNumber: context?.voidedCreditNoteNumber ?? null });
  }
  return none;
}

/** Every follow-up about a retired note's refund on its payment: its own, and those another note's void raised for the same refund. */
export async function followUpsOfRetiredNote(db: Db, link: StoredRefundNoteLink, completingTaskId?: string): Promise<RetiredNoteFollowUp[]> {
  return [...(await followUpsUnderOwnKey(db, link.localId, link.xeroObjectId)), ...(await followUpsOfOtherNotes(db, link, completingTaskId)).same];
}

/** The open follow-ups of every retired link that is a payment's, in id order: the ones an undo closes. */
export async function openFollowUpsOf(db: Db, retired: readonly StoredRefundNoteLink[]): Promise<RetiredNoteFollowUp[]> {
  const open = new Map<string, RetiredNoteFollowUp>();
  for (const link of retired) {
    if (link.localModel !== "Payment") continue;
    for (const task of await followUpsOfRetiredNote(db, link)) if (task.status === "OPEN") open.set(task.id, task);
  }
  return [...open.values()].sort((a, b) => compareOrdinal(a.id, b.id));
}

/** How a sentence names another note's follow-up. */
const itemOf = (other: UnprovenFollowUp) => `"Refund to re-confirm" item raised for ${other.noteNumber ? `credit note ${other.noteNumber}` : "another credit note"}`;

/**
 * What to do where another note's item is about the same refund. While that other note is itself only retired here, Xero
 * still holds it, so undoing ITS retirement closes the item; a new credit note would be one too many.
 */
async function sameRefundRoute(db: Db, link: StoredRefundNoteLink, other: UnprovenFollowUp): Promise<string> {
  const number = link.xeroObjectNumber ?? "this credit note";
  const otherRetired = other.creditNoteId !== null && (await storedRefundNoteLinks(other.creditNoteId, db)).some((row) => row.localId === link.localId && isStandingRetirement(row));
  return otherRetired
    ? `undo the retirement of ${other.noteNumber ?? "that credit note"} instead, and void ${number} in Xero if it is a duplicate`
    : `void ${number} in Xero, then answer that item with a new credit note`;
}

/** The refusal where the records cannot hold this note's refund beside another note's item that may be the same refund. */
async function maybeSameRefundMessage(db: Db, link: StoredRefundNoteLink, other: UnprovenFollowUp): Promise<string> {
  const [state, first] = other.status === "OPEN" ? ["is open", ""] : ["was answered that the club keeps the refund", "put that item back on the queue on the refund list, "];
  const route = `${first}${await sameRefundRoute(db, link, other)}`;
  return `The app cannot tell whether the ${itemOf(other)}, which ${state}, is for the same refund as ${retiredNoteName(link.xeroObjectNumber)}, and the payment's records do not hold both, so nothing was changed. If it is the same refund, ${route}. If they are different refunds, have the payment's records checked before undoing.`;
}

/** The refund a link records for its note: the row that raised it included for a payment's own note, else its stored total. */
export async function retiredLinkFigureCents(
  db: Pick<Db, "xeroSyncOperation">, link: Pick<StoredRefundNoteLink, "localModel" | "localId" | "xeroObjectType" | "xeroObjectId" | "role" | "metadata">,
): Promise<number | null> {
  const recorded = isRefundNoteLinkOf(link) ? await recordedRefundNoteAmountCents(link.localId, link, db) : readRefundNoteLinkRecordedCents(link.metadata);
  return recorded ?? providerAmountToCents(asRecord(link.metadata)?.total as number | null | undefined);
}

/**
 * What a booking change's note was replaced by, if anything: `"recorded"`, a newer note on the change, or `"waiting"`, a
 * create that could still make one. An edit's own note and a review task's share stand side by side on one change
 * (#3791), so only a note of the SAME scope replaces it. A queued retry needs no look of its own: the create it retries
 * is still failed and retryable, so it is found here, and that row is the one that names the scope.
 */
async function bookingChangeNoteReplacement(db: Db, link: StoredRefundNoteLink, since: Date): Promise<"recorded" | "waiting" | null> {
  const { localModel, localId, xeroObjectType, xeroObjectId, role } = link;
  const scope = linkReviewTaskId(link);
  const newer = await db.xeroObjectLink.findMany({
    where: { localModel, localId, xeroObjectType, role, active: true, xeroObjectId: { not: xeroObjectId }, createdAt: { gte: since } },
    select: { metadata: true },
  });
  if (newer.some((other) => linkReviewTaskId(other) === scope)) return "recorded";
  const creates = await db.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel, localId,
      AND: [rerunnableOperationWhere(), { OR: [{ xeroObjectId: null }, { xeroObjectId: { not: xeroObjectId } }] }],
    },
    select: { queueType: true, requestPayload: true, correlationKey: true },
  });
  // The change's account-credit note shares the anchor and records no refund.
  return creates.some((row) => getOperationQueueTypeHint(row) !== XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE && queuedReviewTaskId(row) === scope) ? "waiting" : null;
}

/**
 * Whether a live note, or one an officer resolved by hand, was recorded on the payment since the retirement. Given
 * `ownRefundsOf`, a note that names the hand-back it answers is passed over: it is for that refund, not this one.
 */
async function newerPaymentNote(db: Db, paymentId: string, since: Date, ownRefundsOf?: ResolvedRefundCreditNoteCoverage): Promise<boolean> {
  const live = (await refundNoteIdSets(paymentId, db)).live;
  const ids: string[] = [];
  for (const other of await readRefundNoteLinks(paymentId, db)) {
    if (live.has(other.xeroObjectId) && (!ownRefundsOf || (await noteHandBackTaskId(db, paymentId, other)) === null)) ids.push(other.id);
  }
  if (await db.xeroObjectLink.findFirst({ where: { id: { in: ids }, createdAt: { gte: since } }, select: { id: true } })) return true;
  const unnamed = ownRefundsOf && { id: { in: ownRefundsOf.countedRows.filter((row) => row.handBackTaskId === null).map((row) => row.operationId) } };
  return (await db.xeroSyncOperation.findFirst({ where: { ...paymentRefundNoteCreateRowsWhere(paymentId), manuallyResolvedAt: { gte: since }, ...unnamed }, select: { id: true } })) !== null;
}

/** Of a payment's refund detail, the refunds a `REFUND_CREDIT_NOTE` answers: never account credit, nor a refund whose note has another role. */
async function refundNoteCashCents(db: Db, payment: RefundedPayment, detailCents: number): Promise<number> {
  if (payment.source === PaymentSource.STRIPE) return (await resolveRefundNoteEligibleCash(payment, db)).eligibleCashCents;
  return Math.max(0, detailCents - (await bankRefundsOfOtherNotesCents(db, payment, detailCents)));
}

/** What a hand-back paid: its live bank line where it has one, since netting can leave a review's below the amount confirmed. */
async function handBackPaidCents(db: Db, bookingId: string, taskId: string): Promise<number | null> {
  const line = liveLines(await findPostedSettlementLines(db, bookingId, { kind: "BANK_REFUND" })).find((one) => one.anchorKind === "REVIEW_TASK" && one.anchorId === taskId);
  if (line) return lineCents(line);
  return (await db.manualRefundTask.findUnique({ where: { id: taskId }, select: { amountCents: true } }))?.amountCents ?? null;
}

/**
 * The note that already records this one's refund, if any: a live one, or one an officer resolved by hand, naming the
 * same hand-back, where the two come to more than that hand-back paid. Notes sharing one hand-back between them fit it.
 */
async function noteOfSameHandBack(db: Db, link: StoredRefundNoteLink, bookingId: string, amountCents: number, resolved: ResolvedRefundCreditNoteCoverage): Promise<{ number: string | null } | null> {
  const paymentId = link.localId;
  const taskId = await noteHandBackTaskId(db, paymentId, link);
  const paidCents = taskId === null ? null : await handBackPaidCents(db, bookingId, taskId);
  if (paidCents === null) return null;
  const same = resolved.countedRows.filter((row) => row.handBackTaskId === taskId).map((row) => ({ number: row.xeroObjectNumber, cents: row.amountCents ?? 0 }));
  const live = (await refundNoteIdSets(paymentId, db)).live;
  for (const other of await readRefundNoteLinks(paymentId, db)) {
    if (!live.has(other.xeroObjectId) || (await noteHandBackTaskId(db, paymentId, other)) !== taskId) continue;
    same.push({ number: other.xeroObjectNumber, cents: (await recordedRefundNoteAmountCents(paymentId, other, db)) ?? 0 });
  }
  return same.length > 0 && same.reduce((sum, other) => sum + other.cents, amountCents) > paidCents ? (same[0] ?? null) : null;
}

/**
 * Whether a bank payment's note records a refund the app knew only from that note, beside refunds of its own: it names
 * no hand-back, and no refund, live note, item or total on the payment is for its amount (a live note whose amount cannot
 * be read might be), so nothing there can be the same refund. A refund made up of several others is not looked for.
 */
async function knownOnlyFromThisNote(db: Db, payment: RefundedPayment, link: StoredRefundNoteLink, amountCents: number, totalsCents: readonly number[]): Promise<boolean> {
  if (payment.source === PaymentSource.STRIPE || totalsCents.includes(amountCents) || !(await namesNoHandBack(db, payment.id, link))) return false;
  if ((await recordedBankRefundsCents(db, payment)).includes(amountCents)) return false;
  const live = (await refundNoteIdSets(payment.id, db)).live;
  for (const other of await readRefundNoteLinks(payment.id, db)) {
    if (live.has(other.xeroObjectId) && ((await recordedRefundNoteAmountCents(payment.id, other, db)) ?? amountCents) === amountCents) return false;
  }
  return true;
}

/**
 * Whether a bank payment's notes come to more than its refunds only by what OTHER notes record alone, as they did before
 * this one was retired. This note names a hand-back that paid its whole amount, on record beside those the other notes
 * name. A note that names none might still be a second copy of it: one for this note's amount, for that amount with
 * refunds on record that no note names, or for an amount that cannot be read. Several that add up to it are not looked for.
 */
async function answersItsOwnRefund(db: Db, payment: RefundedPayment, link: StoredRefundNoteLink, amountCents: number, resolved: ResolvedRefundCreditNoteCoverage, noteCashCents: number): Promise<boolean> {
  if (payment.source === PaymentSource.STRIPE) return false;
  const taskId = await noteHandBackTaskId(db, payment.id, link);
  if (taskId === null || ((await handBackPaidCents(db, payment.bookingId, taskId)) ?? 0) < amountCents) return false;
  const others = resolved.countedRows.map((row) => ({ named: row.handBackTaskId !== null, cents: row.amountCents }));
  const live = (await refundNoteIdSets(payment.id, db)).live;
  for (const other of await readRefundNoteLinks(payment.id, db)) {
    if (!live.has(other.xeroObjectId)) continue;
    others.push({ named: (await noteHandBackTaskId(db, payment.id, other)) !== null, cents: await recordedRefundNoteAmountCents(payment.id, other, db) });
  }
  const unnamedRefundsCents = noteCashCents - others.reduce((sum, other) => sum + (other.named ? (other.cents ?? 0) : 0), amountCents);
  const maybeACopy = (cents: number) => cents >= amountCents && cents <= amountCents + unnamedRefundsCents;
  return unnamedRefundsCents >= 0 && !others.some((other) => !other.named && maybeACopy(other.cents ?? amountCents));
}

/**
 * Refuses an undo of a note that was REPLACED since it was retired, or whose refund someone has settled another way:
 * counting it again would record one refund twice. Read by both writers under their locks, and unlocked beforehand so an
 * officer hears it before anything moves. `completingTaskId` is the follow-up the caller is closing in this transaction.
 */
export async function refuseReplacedRetiredNote(
  db: Db,
  input: { link: StoredRefundNoteLink; amountCents: number; completingTaskId?: string; format: ClubFormat },
): Promise<void> {
  const { link } = input;
  const name = retiredNoteName(link.xeroObjectNumber);
  const replaced = (because: string, route = "") => refuse(`${name} was replaced after it was retired: ${because}. Counting it again would record one refund twice, so nothing was changed.${route}`);
  const retiredAt = readRetiredNotFoundInXero(link.metadata)?.retiredAt;
  // A retirement moves the payment's pointer to an OLDER live note, so only a note recorded since it replaced this one.
  const since = retiredAt ? new Date(retiredAt) : link.createdAt;

  if (link.localModel !== "Payment") {
    const replacement = await bookingChangeNoteReplacement(db, link, since);
    if (replacement === "recorded") replaced("another credit note was recorded for the same booking change");
    if (replacement === "waiting") refuse(noteWaitingMessage("this booking change", link.xeroObjectNumber));
    return;
  }

  const paymentId = link.localId;
  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: REFUNDED_PAYMENT_SELECT });
  const others = await followUpsOfOtherNotes(db, link);
  const maybeSame = others.unproven.find((task) => task.status === "OPEN") ?? others.unproven[0];
  // The note that answered for this one may since have been voided too, its own item open: both notes' ways on meet there.
  const route = maybeSame?.status === "OPEN" ? ` The ${itemOf(maybeSame)} is open. If it is for the same refund, ${await sameRefundRoute(db, link, maybeSame)}.` : "";
  const answer = readBankRefundVoidMarker(link.metadata)?.outcome;
  const answeredWith = answer && REPLACED_BY_ANSWER[answer];
  if (answeredWith) replaced(answeredWith, route);
  if (readCardRefundVoidSettledCents(link.metadata) > 0) replaced("an officer answered for part of its refund with another credit note");

  const followUps = [...(await followUpsUnderOwnKey(db, paymentId, link.xeroObjectId)), ...others.same].filter((task) => task.id !== input.completingTaskId);
  if (followUps.some((task) => task.status === "DISMISSED")) {
    refuse(`An officer answered that the club keeps the refund ${name} recorded. Put that item back on the queue on the refund list first, then undo the retirement. Nothing was changed.`);
  }
  if (followUps.some((task) => task.status !== "OPEN")) replaced("its refund was re-confirmed with another credit note", route);

  // A create still queued, running or replayable could raise a second note for the refund. A cancelled note cannot be raised again.
  const cancelledNoteIds = [...new Set([link.xeroObjectId, ...(await refundNoteIdSets(paymentId, db)).cancelled])];
  if (await findBlockingRefundCreditNoteOperationId(paymentId, db, { ignoreXeroObjectIds: cancelledNoteIds })) {
    refuse(noteWaitingMessage("this payment", link.xeroObjectNumber));
  }

  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  const detail = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const detailCents = Math.max(0, detail._sum.refundedAmountCents ?? 0);
  // What the open follow-ups about this refund took back out of the records goes back with the undo.
  const comingBackCents = followUps.reduce((sum, task) => sum + Math.max(0, task.amountCents ?? 0), 0);
  const cashCents = detailCents + comingBackCents;
  // Less the refunds no refund note answers: account credit, and a booking edit's or refund request's, which have notes of their own.
  // #4391: a request's own follow-up brings its refund back as the request's, which no payment note answers either.
  const ofRequest = link.role === REFUND_REQUEST_CREDIT_NOTE_ROLE;
  const noteCashCents = (await refundNoteCashCents(db, payment, detailCents)) + (ofRequest ? 0 : comingBackCents);
  const coveredElsewhereCents = await sumRefundCreditNoteCoverageCents(paymentId, resolved, db);

  // Asked last, of an undo that would otherwise go through. A card payment's total is what Stripe refunded, with the note
  // or without it (`INV-PAY-126`), so no hand-back leaves it out.
  const refuseBesideHandBacks = async (noteCents: number, inTheRecords: boolean) => {
    if (payment.source === PaymentSource.STRIPE) return;
    // The open follow-ups are left out of these refunds: they are open hand-backs, which `openHandBackRefusal` adds.
    const refundedCents = detailCents + Math.max(0, coveredElsewhereCents + noteCents - noteCashCents);
    const retired = inTheRecords ? null : { at: since, certain: Boolean(retiredAt) };
    const refusal = await openHandBackRefusal(db, { name, payment, refundedCents, retired, format: input.format });
    if (refusal) refuse(refusal);
  };

  if (ofRequest) {
    // Its refund is on record as the request's own, or (#4391) waits on the open follow-up that puts it back, which
    // `openHandBackRefusal` counts; so the note adds nothing to the total.
    await refuseBesideHandBacks(0, false);
    const refundRequestId = readRefundRequestIdFromPayload(link.metadata);
    if (refundRequestId && (await refundRequestOwnNotes(paymentId, refundRequestId, db)).live) replaced("its refund request has another credit note");
    return;
  }

  if (resolved.unreadableOperationIds.length > 0) refuse("Refund-note coverage could not be read. Resolve the Xero operation before undoing. Nothing was changed.");
  const cannotCount = (because: string, next: string) => refuse(`${name} cannot be counted again: ${because}. Nothing was changed. ${next}`);
  const haveChecked = "If it records a refund of its own, have the payment's records checked first.";
  const twin = await noteOfSameHandBack(db, link, payment.bookingId, input.amountCents, resolved);
  if (twin?.number) cannotCount(`credit note ${twin.number} already records the same refund`, `Void whichever of the two is the duplicate in Xero. If that is ${twin.number}, then undo the retirement of ${link.xeroObjectNumber ?? "this credit note"} again.`);
  // One recorded by hand with no number cannot be named or voided from here.
  if (twin) cannotCount("another credit note already records the same refund", haveChecked);
  const withThisCents = coveredElsewhereCents + input.amountCents;
  // The records hold a refund for this note beside every other one's.
  if (withThisCents <= noteCashCents) return refuseBesideHandBacks(input.amountCents, true);

  // They do not: the refund is noted twice, or was known only from this note.
  const knownFromNote = followUps.length === 0 && coveredElsewhereCents >= noteCashCents
    && (await knownOnlyFromThisNote(db, payment, link, input.amountCents, [
      cashCents, noteCashCents, coveredElsewhereCents, ...resolved.countedRows.flatMap((row) => row.amountCents ?? []),
      // Another note's item with no amount could be for this one's.
      ...others.unproven.map((task) => task.amountCents ?? input.amountCents),
    ]));
  // Or this note's refund is on record, and what passes the records is other notes' that stood beside it all along.
  const isItsOwn = knownFromNote || (await answersItsOwnRefund(db, payment, link, input.amountCents, resolved, noteCashCents));
  // Known only from this note, beside notes that each answer a refund on record: none of them, nor their items, is about
  // it. Where the others come to more than that, only a newer note that names the refund it answers is passed over.
  if (!knownFromNote || coveredElsewhereCents > noteCashCents) {
    if (maybeSame) refuse(await maybeSameRefundMessage(db, link, maybeSame));
    if (await newerPaymentNote(db, paymentId, since, isItsOwn ? resolved : undefined)) replaced("another credit note was recorded for this payment", ` ${haveChecked}`);
  }
  const twice = (because: string) => cannotCount(`${because}, so it could record one refund twice`, haveChecked);
  if (isItsOwn) {
    // The refunds on record, this one, and those another note's open item is still asking about.
    const askedCents = others.unproven.reduce((sum, task) => sum + (task.status === "OPEN" ? Math.max(0, task.amountCents ?? 0) : 0), 0);
    if (cashCents - noteCashCents + withThisCents + askedCents > payment.amountCents) twice("with it, this payment would show more refunded than was paid");
  } else if (cashCents > 0 && withThisCents > cashCents) {
    // Above the cash its notes answer but within the whole detail, with nothing recorded since, the cover stood that way before the retirement.
    twice(coveredElsewhereCents >= cashCents
      ? "this payment's other credit notes already cover the refunds its records show"
      : "with it, this payment's credit notes would come to more than was refunded");
  }
  await refuseBesideHandBacks(input.amountCents, false);
}

/** What the retirement, and the void follow-ups that read it as one, wrote on a link: all of it goes with the retirement. */
const RETIREMENT_KEYS = [
  RETIRED_NOT_FOUND_IN_XERO_KEY, "status", REFUND_NOTE_SNAPSHOT_AT_KEY,
  BANK_REFUND_VOID_MARKER_KEY, CARD_REFUND_VOID_SHARE_KEY, CARD_REFUND_VOID_SETTLED_KEY, CARD_REFUND_VOID_ASKED_AGAIN_KEY,
];

/**
 * THE CLAIM of an undo on one link, and the only statement that lifts a retirement. One guarded update takes off the
 * marker and the stored DELETED, so a second undo, or one a real void overtook, finds no row and refuses. It leaves a
 * trace of the retirement it lifted (`RetirementUndone`): which one, so Finish recount never retires the note again,
 * and that the note's recount is owed, so an undo stopped before it can be finished. The caller
 * writes the live reading through `upsertXeroObjectLink` next, in the same transaction, so no reader ever sees the row
 * with no status.
 */
export async function claimRetiredRefundNoteLink(tx: Pick<Db, "$executeRaw">, link: StoredRefundNoteLink): Promise<void> {
  const claimed = await tx.$executeRaw`
    UPDATE "XeroObjectLink"
    SET "metadata" = ("metadata" - ${RETIREMENT_KEYS}::text[]) || jsonb_build_object(${RETIREMENT_UNDONE_KEY}::text, jsonb_build_object(
      'retiredAt', "metadata" -> ${RETIRED_NOT_FOUND_IN_XERO_KEY}::text -> 'retiredAt', 'undoneAt', clock_timestamp()::text, 'recountOwed', true))
    WHERE "id" = ${link.id} AND upper(btrim("metadata" ->> 'status')) = 'DELETED'
      AND jsonb_typeof("metadata" -> ${RETIRED_NOT_FOUND_IN_XERO_KEY}::text) = 'object'`;
  if (claimed !== 1) refuse(changedWhileUndoingMessage(link.xeroObjectNumber));
}

/**
 * A pick of a note several refunds share was just undone, and others are still open: take off the note's "picked in
 * full" (or "answered") marker, which stopped being true when that pick's key was freed. Should the undo go no further
 * (a crash, a void in Xero, another answer to the refunds left), the freed refund is offered to pick again on Stuck
 * States, never counted with no note and no way to ask about it. Caller holds `lock(1)` and the Payment row.
 */
export async function reopenRetiredNoteForPicks(tx: Pick<Db, "$executeRaw">, link: StoredRefundNoteLink): Promise<void> {
  await tx.$executeRaw`
    UPDATE "XeroObjectLink" SET "metadata" = "metadata" - ${BANK_REFUND_VOID_MARKER_KEY}::text WHERE "id" = ${link.id}`;
}

/**
 * Once a recount finished: nothing is owed on the links whose undo it followed, as `links` read them before it. A row
 * undone again since keeps its own. One statement for each link, so it never holds one while it waits for another: an
 * undo takes them in an order of its own (`INV-LOCK-002`).
 */
export async function clearRecountOwed(db: Pick<Db, "$executeRaw">, links: readonly Pick<StoredRefundNoteLink, "id" | "metadata">[]): Promise<void> {
  for (const link of links) {
    const undone = readRetirementUndone(link.metadata);
    if (!undone?.recountOwed) continue;
    await db.$executeRaw`
      UPDATE "XeroObjectLink"
      SET "metadata" = jsonb_set("metadata", ARRAY[${RETIREMENT_UNDONE_KEY}, 'recountOwed']::text[], 'false'::jsonb)
      WHERE "id" = ${link.id} AND "metadata" -> ${RETIREMENT_UNDONE_KEY}::text ->> 'undoneAt' = ${undone.undoneAt}`;
  }
}

/** Who undid a retirement, why, and in which organisation, recorded with the links it brings back. */
export interface RetirementUndoneBy { actorId: string; reason: string; bookingId: string | null; organisationName: string; tenantId: string }

/** The booking each lifted link belongs to, by link id: a payment's, or a booking change's. */
async function bookingsOfLinks(tx: Db, links: readonly StoredRefundNoteLink[]): Promise<Map<string, string>> {
  const idsOf = (localModel: string) => links.filter((link) => link.localModel === localModel).map((link) => link.localId);
  const rows = [
    ...(await tx.payment.findMany({ where: { id: { in: idsOf("Payment") } }, select: { id: true, bookingId: true } })),
    ...(await tx.bookingModification.findMany({ where: { id: { in: idsOf("BookingModification") } }, select: { id: true, bookingId: true } })),
  ];
  const bookingOf = new Map(rows.map((row) => [row.id, row.bookingId]));
  return new Map(links.flatMap((link) => (bookingOf.has(link.localId) ? [[link.id, bookingOf.get(link.localId)!] as const] : [])));
}

/**
 * The undo's audit row, one on each booking whose record it lifts, written in the transaction that lifts the markers, so
 * neither commits without the other: the markers name who retired the note, when and against which organisation, and go
 * with the lift. The route adds another row once the recount gives the final figures.
 */
export async function recordRetirementUndoneBy(tx: Db, by: RetirementUndoneBy, note: LiveRefundNoteReading & { creditNoteId: string; amountCents: number }, lifted: readonly StoredRefundNoteLink[]): Promise<void> {
  const bookingOf = await bookingsOfLinks(tx, lifted);
  const bookings = [...new Set(lifted.map((link) => bookingOf.get(link.id) ?? by.bookingId))];
  for (const bookingId of bookings) {
    const own = lifted.filter((link) => (bookingOf.get(link.id) ?? by.bookingId) === bookingId);
    await createAuditLog({
      action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: by.actorId,
      entityType: "Booking", entityId: bookingId ?? undefined, targetId: bookingId ?? undefined,
      summary: `Retirement of credit note ${note.creditNoteNumber} undone on ${own.length} ${own.length === 1 ? "record" : "records"}. The totals are checked next.`,
      metadata: {
        reason: by.reason, organisationName: by.organisationName, tenantId: by.tenantId,
        creditNoteId: note.creditNoteId, number: note.creditNoteNumber, amountCents: note.amountCents,
        retirements: own.map(({ id, localModel, localId, role, metadata }) => ({ linkId: id, localModel, localId, role, ...readRetiredNotFoundInXero(metadata) })),
      },
    }, tx);
  }
}

/** The live reading an undo writes back on a link: what the checks passed (`VerifiedHandMadeRefundNote`). */
export interface LiveRefundNoteReading { creditNoteNumber: string; status: string; total: number; updatedDateUTC: string | null }

/** The retired links an undo writes in one transaction, in one fixed order: a payment's own first, then the rest (`INV-LOCK-002`). */
export function inRestoreOrder(links: readonly StoredRefundNoteLink[]): StoredRefundNoteLink[] {
  const rank = (link: StoredRefundNoteLink) => (link.localModel === "Payment" ? 0 : 1);
  return [...links].sort((a, b) => rank(a) - rank(b) || compareOrdinal(a.localModel, b.localModel) || compareOrdinal(a.localId, b.localId) || compareOrdinal(a.role, b.role));
}

/**
 * Restore one retired link no follow-up is named on: claim it, then write the live reading through the funnel. It keeps
 * the figures and owner it was recorded with. Where the retirement moved a bank payment's pointer to another note, this
 * one stands beside that as a note per refund, so neither turns the other off.
 */
export async function restoreRetiredRefundNoteLink(tx: Db, link: StoredRefundNoteLink, note: LiveRefundNoteReading): Promise<void> {
  await claimRetiredRefundNoteLink(tx, link);
  const payment = isRefundNoteLinkOf(link) ? await tx.payment.findUnique({ where: { id: link.localId }, select: { source: true, xeroRefundCreditNoteId: true } }) : null;
  const pointsElsewhere = payment !== null && payment.source !== "STRIPE" && payment.xeroRefundCreditNoteId !== null && payment.xeroRefundCreditNoteId !== link.xeroObjectId;
  const metadata = {
    ...xeroCreditNoteSnapshotMetadata({ status: note.status, total: note.total, updatedDateUTC: note.updatedDateUTC }),
    ...(pointsElsewhere ? { perDelta: true } : {}),
  };
  const written = await upsertXeroObjectLink({
    localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, xeroObjectNumber: note.creditNoteNumber,
    role: link.role, active: true, metadata, mergeMetadata: true,
  }, { store: tx });
  if (!written.active || isRefundCreditNoteLinkCancelledInXero(written.metadata) || judgedRefundNoteReading(metadata, written).stale) {
    refuse(changedWhileUndoingMessage(link.xeroObjectNumber));
  }
}

/**
 * Restore the retired links no follow-up is named on, together: every one is asked whether it was replaced before any is
 * written. `completingTaskId` is the follow-up the caller is closing beside them, which replaced nothing.
 */
export async function restoreRetiredRefundNoteLinks(
  tx: Db, links: readonly StoredRefundNoteLink[], note: LiveRefundNoteReading & { amountCents: number }, format: ClubFormat, completingTaskId?: string,
): Promise<void> {
  for (const link of links) await refuseReplacedRetiredNote(tx, { link, amountCents: note.amountCents, completingTaskId, format });
  for (const link of inRestoreOrder(links)) await restoreRetiredRefundNoteLink(tx, link, note);
}
