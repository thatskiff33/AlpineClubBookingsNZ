import { PaymentSource, type ManualRefundTaskStatus, type Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, bankRefundVoidFollowUpOccurrenceKey, bankRefundVoidPickKeyPrefix } from "@/lib/bank-refund-void-follow-up-key";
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
import { bankRefundsOfOtherNotesCents, noteHandBackTaskId } from "@/lib/bank-refund-void-scan";
import { formatBookingReference } from "@/lib/booking-reference";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { NOT_NON_CANCELLATION_HAND_BACK_WHERE, REFUND_REQUEST_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { readRefundRequestIdFromPayload, REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import { compareOrdinal } from "@/lib/ordinal-order";
import { rerunnableOperationWhere } from "@/lib/xero-active-operation-statuses";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { readRetiredNotFoundInXero, readRetirementUndone, RETIRED_NOT_FOUND_IN_XERO_KEY, RETIREMENT_UNDONE_KEY } from "@/lib/xero-missing-refund-note";
import { XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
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
import { paymentRefundNoteCreateRowsWhere, readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { linkReviewTaskId, queuedReviewTaskId } from "@/lib/xero-review-task-key";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * #5678 (`INV-PAY-186`): WHAT AN UNDO ASKS AND CLAIMS OF A RETIRED REFUND NOTE, INSIDE ITS CALLER'S TRANSACTION. Shared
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

const REFUNDED_PAYMENT_SELECT = { id: true, bookingId: true, refundedAmountCents: true, source: true } as const satisfies Prisma.PaymentSelect;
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
  const none = { same: [] as RetiredNoteFollowUp[], unproven: [] as Array<RetiredNoteFollowUp & { noteNumber: string | null }> };
  if (!isRefundNoteLinkOf(link)) return none;
  const paymentId = link.localId;
  const ownKey = bankRefundVoidFollowUpOccurrenceKey(paymentId, link.xeroObjectId);
  const tasks = (await db.manualRefundTask.findMany({
    where: { ...BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, paymentId, OR: [{ status: { in: ["OPEN", "DISMISSED"] } }, ...(completingTaskId ? [{ id: completingTaskId }] : [])] },
    orderBy: { id: "asc" }, select: { id: true, status: true, amountCents: true, occurrenceKey: true, reviewContext: true },
  })).filter((task) => task.occurrenceKey !== ownKey && !task.occurrenceKey?.startsWith(`${ownKey}:`));
  if (tasks.length === 0) return none;
  const [refundTaskId, noteCents] = [await noteHandBackTaskId(db, paymentId, link), await retiredLinkFigureCents(db, link)];
  for (const { id, status, amountCents, reviewContext } of tasks) {
    const context = readBankRefundVoidFollowUpContext(reviewContext);
    if (refundTaskId !== null && context?.originalTaskId === refundTaskId && amountCents !== null && amountCents === noteCents) none.same.push({ id, status, amountCents });
    else none.unproven.push({ id, status, amountCents, noteNumber: context?.voidedCreditNoteNumber ?? null });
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

/** The refusal where the records cannot hold this note's refund beside another note's item that may be the same refund. */
function maybeSameRefundMessage(name: string, number: string | null, other: { status: ManualRefundTaskStatus; noteNumber: string | null }): string {
  const item = `the "Refund to re-confirm" item raised for ${other.noteNumber ? `credit note ${other.noteNumber}` : "another credit note"}`;
  const [state, first] = other.status === "OPEN" ? ["is open", ""] : ["was answered that the club keeps the refund", "put that item back on the queue on the refund list, "];
  return `The app cannot tell whether ${item}, which ${state}, is for the same refund as ${name}, and the payment's records do not hold both, so nothing was changed. If it is the same refund, ${first}void ${number ?? "this credit note"} in Xero, then answer that item with a new credit note. If they are different refunds, have the payment's records checked before undoing.`;
}

/**
 * A hand-back worked out after the retirement, so without the refund the note records, and still open: paying it beside
 * the note would refund the member twice. A cancellation's own (a part-payment to check included) and a refund
 * request's are worked out from what is left to refund. An edit's is priced by the edit, and a bank refund to
 * re-confirm is the refund itself, so neither is asked about here.
 */
async function handBackRaisedSince(db: Db, paymentId: string, since: Date): Promise<boolean> {
  const cancellation = { kind: "CANCELLED_BOOKING_HAND_BACK", ...NOT_NON_CANCELLATION_HAND_BACK_WHERE } as const;
  return (await db.manualRefundTask.findFirst({
    where: {
      status: "OPEN", createdAt: { gte: since },
      AND: [{ OR: [{ paymentId, ...REFUND_REQUEST_HAND_BACK_WHERE }, { paymentId, ...cancellation }, { partPaymentReviewPaymentId: paymentId, ...cancellation }] }],
    },
    select: { id: true },
  })) !== null;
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
    select: { queueType: true, requestPayload: true },
  });
  // The change's account-credit note shares the anchor and records no refund.
  return creates.some((row) => row.queueType !== XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE && queuedReviewTaskId(row) === scope) ? "waiting" : null;
}

/** Whether a live note, or one an officer resolved by hand, was recorded on the payment since the retirement. */
async function newerPaymentNote(db: Db, paymentId: string, since: Date): Promise<boolean> {
  const live = (await refundNoteIdSets(paymentId, db)).live;
  const newerLink = await db.xeroObjectLink.findFirst({
    where: { id: { in: (await readRefundNoteLinks(paymentId, db)).filter((other) => live.has(other.xeroObjectId)).map((other) => other.id) }, createdAt: { gte: since } }, select: { id: true },
  });
  if (newerLink) return true;
  return (await db.xeroSyncOperation.findFirst({ where: { ...paymentRefundNoteCreateRowsWhere(paymentId), manuallyResolvedAt: { gte: since } }, select: { id: true } })) !== null;
}

/** Of a payment's refund detail, the refunds a `REFUND_CREDIT_NOTE` answers: never account credit, nor a refund whose note has another role. */
async function refundNoteCashCents(db: Db, payment: RefundedPayment, detailCents: number): Promise<number> {
  if (payment.source === PaymentSource.STRIPE) return (await resolveRefundNoteEligibleCash(payment, db)).eligibleCashCents;
  return Math.max(0, detailCents - (await bankRefundsOfOtherNotesCents(db, payment)));
}

/**
 * Refuses an undo of a note that was REPLACED since it was retired, or whose refund someone has settled another way:
 * counting it again would record one refund twice. Read by both writers under their locks, and unlocked beforehand so an
 * officer hears it before anything moves. `completingTaskId` is the follow-up the caller is closing in this transaction.
 */
export async function refuseReplacedRetiredNote(
  db: Db,
  input: { link: StoredRefundNoteLink; amountCents: number; completingTaskId?: string },
): Promise<void> {
  const { link } = input;
  const name = retiredNoteName(link.xeroObjectNumber);
  const replaced = (because: string) => refuse(`${name} was replaced after it was retired: ${because}. Counting it again would record one refund twice, so nothing was changed.`);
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
  const answer = readBankRefundVoidMarker(link.metadata)?.outcome;
  const answeredWith = answer && REPLACED_BY_ANSWER[answer];
  if (answeredWith) replaced(answeredWith);
  if (readCardRefundVoidSettledCents(link.metadata) > 0) replaced("an officer answered for part of its refund with another credit note");

  const others = await followUpsOfOtherNotes(db, link);
  const followUps = [...(await followUpsUnderOwnKey(db, paymentId, link.xeroObjectId)), ...others.same].filter((task) => task.id !== input.completingTaskId);
  if (followUps.some((task) => task.status === "DISMISSED")) {
    refuse(`An officer answered that the club keeps the refund ${name} recorded. Put that item back on the queue on the refund list first, then undo the retirement. Nothing was changed.`);
  }
  if (followUps.some((task) => task.status !== "OPEN")) replaced("its refund was re-confirmed with another credit note");

  // A create still queued, running or replayable could raise a second note for the refund. A cancelled note cannot be raised again.
  const cancelledNoteIds = [...new Set([link.xeroObjectId, ...(await refundNoteIdSets(paymentId, db)).cancelled])];
  if (await findBlockingRefundCreditNoteOperationId(paymentId, db, { ignoreXeroObjectIds: cancelledNoteIds })) {
    refuse(noteWaitingMessage("this payment", link.xeroObjectNumber));
  }

  if (await handBackRaisedSince(db, paymentId, since)) {
    refuse(`A hand-back for booking ${formatBookingReference(payment.bookingId)} was worked out after ${name} was retired, so without its refund, and is still open: counting the note again and paying both would refund the member twice. Dismiss that item on the refund list (if it asks why, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}"), undo the retirement, then put the item back on the queue if the member is still owed it. Nothing was changed.`);
  }

  if (link.role === REFUND_REQUEST_CREDIT_NOTE_ROLE) {
    const refundRequestId = readRefundRequestIdFromPayload(link.metadata);
    if (refundRequestId && (await refundRequestOwnNotes(paymentId, refundRequestId, db)).live) replaced("its refund request has another credit note");
    return;
  }

  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  if (resolved.unreadableOperationIds.length > 0) refuse("Refund-note coverage could not be read. Resolve the Xero operation before undoing. Nothing was changed.");
  const detail = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const detailCents = Math.max(0, detail._sum.refundedAmountCents ?? 0);
  // What the open follow-ups about this refund took back out of the records goes back with the undo.
  const comingBackCents = followUps.reduce((sum, task) => sum + Math.max(0, task.amountCents ?? 0), 0);
  const cashCents = detailCents + comingBackCents;
  const coveredElsewhereCents = await sumRefundCreditNoteCoverageCents(paymentId, resolved, db);
  const withThisCents = coveredElsewhereCents + input.amountCents;
  const maybeSame = others.unproven[0];
  if (maybeSame && withThisCents > cashCents) refuse(maybeSameRefundMessage(name, link.xeroObjectNumber, maybeSame));
  if (cashCents > 0) {
    if (withThisCents > cashCents) {
      replaced(answer === "spare" && coveredElsewhereCents >= cashCents
        ? "this payment's other credit notes already cover its refunds"
        : "with it, this payment's credit notes would come to more than was refunded");
    }
    // The detail also holds refunds no refund note answers: account credit, and a booking edit's or refund request's,
    // which have notes of their own. Above the rest, a note recorded since the retirement replaced this one; with none,
    // the cover stood that way before it.
    if (withThisCents <= (await refundNoteCashCents(db, payment, detailCents)) + comingBackCents) return;
  }
  // Or no refund on the payment's own records to measure against (one known only from its note): any later note replaced it.
  if (await newerPaymentNote(db, paymentId, since)) replaced("another credit note was recorded for this payment");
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

/** The undo whose recount is owed on a note's links: read before a recount, so it clears only what it recounted. */
export function undoMarksOwedRecount(links: readonly Pick<StoredRefundNoteLink, "metadata">[]): string[] {
  return links.map((link) => readRetirementUndone(link.metadata)).flatMap((undone) => (undone?.recountOwed ? [undone.undoneAt] : []));
}

/** Once that recount finished: nothing is owed on the links those undos brought back. A row undone again since keeps its own. */
export async function clearRecountOwed(db: Pick<Db, "$executeRaw">, creditNoteId: string, undoneAt: readonly string[]): Promise<void> {
  if (undoneAt.length === 0) return;
  await db.$executeRaw`
    UPDATE "XeroObjectLink"
    SET "metadata" = jsonb_set("metadata", ARRAY[${RETIREMENT_UNDONE_KEY}, 'recountOwed']::text[], 'false'::jsonb)
    WHERE "xeroObjectType" = 'CREDIT_NOTE' AND "xeroObjectId" = ${creditNoteId}
      AND "metadata" -> ${RETIREMENT_UNDONE_KEY}::text ->> 'undoneAt' = ANY(${[...undoneAt]}::text[])`;
}

/** Who undid a retirement, why, and in which organisation, recorded with the links it brings back. */
export interface RetirementUndoneBy { actorId: string; reason: string; bookingId: string | null; organisationName: string; tenantId: string }

/**
 * The undo's audit row, written in the transaction that lifts the markers, so neither commits without the other: the
 * markers name who retired the note, when and against which organisation, and go with the lift. The route adds a second
 * row once the recount gives the final figures.
 */
export async function recordRetirementUndoneBy(tx: Db, by: RetirementUndoneBy, note: LiveRefundNoteReading & { creditNoteId: string; amountCents: number }, lifted: readonly StoredRefundNoteLink[]): Promise<void> {
  await createAuditLog({
    action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: by.actorId,
    entityType: "Booking", entityId: by.bookingId ?? undefined, targetId: by.bookingId ?? undefined,
    summary: `Retirement of credit note ${note.creditNoteNumber} undone on ${lifted.length} ${lifted.length === 1 ? "record" : "records"}. The totals are checked next.`,
    metadata: {
      reason: by.reason, organisationName: by.organisationName, tenantId: by.tenantId,
      creditNoteId: note.creditNoteId, number: note.creditNoteNumber, amountCents: note.amountCents,
      retirements: lifted.map(({ id, localModel, localId, role, metadata }) => ({ linkId: id, localModel, localId, role, ...readRetiredNotFoundInXero(metadata) })),
    },
  }, tx);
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
  tx: Db, links: readonly StoredRefundNoteLink[], note: LiveRefundNoteReading & { amountCents: number }, completingTaskId?: string,
): Promise<void> {
  for (const link of links) await refuseReplacedRetiredNote(tx, { link, amountCents: note.amountCents, completingTaskId });
  for (const link of inRestoreOrder(links)) await restoreRetiredRefundNoteLink(tx, link, note);
}
