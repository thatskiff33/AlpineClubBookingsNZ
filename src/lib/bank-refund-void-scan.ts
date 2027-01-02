/**
 * #4162 (owner decision 17 Oct 2026, `INV-ADDPAY-042`): WHAT A VOIDED
 * BANK-TRANSFER REFUND NOTE CALLS FOR. A read-only classifier, shared by the
 * nightly writer (`bank-refund-void-follow-up.ts`, under its locks, on its
 * transaction), the report-only run, the Stuck States list of notes a person
 * must answer, and the owner's count script (`scripts/bank-refund-void-count.ts`).
 * One answer for all four, so the count the owner reads is the work the job
 * then does.
 *
 * THE POPULATION: refund-note links (`REFUND_NOTE_LINK_ROLES`: the payment's
 * own notes and, #4391, a refund request's; never an edit's or an
 * account-credit's) on `INTERNET_BANKING` payments whose recorded Xero status
 * is VOIDED or DELETED. Which notes may then WRITE is not this module's
 * question (`mayWriteBankRefundVoid`).
 *
 * THE ANSWERS, in the order they are asked:
 * - `awaiting-heal`: the payment's own mirror is still ACTIVE. #4161's nightly
 *   heal turns it off first; the job runs after it. Never a request's note: that
 *   heal does not touch one, so its recorded status alone is the evidence.
 * - `handled`: its nightly follow-up exists (the occurrence key is the
 *   claim); a marker on the link records it was a spare, answered by a person,
 *   or picked in full; or a person's picks already add up to its amount (one
 *   pick, when its amount cannot be read).
 * - `deferred`: a refund-note create on the payment could still mint
 *   (`findBlockingRefundCreditNoteOperationId`, ignoring a row whose note Xero
 *   voided), so coverage may yet move. Listed for a person after 7 days.
 * - `unmatched`: the note is linked under both roles on the payment (#4391), its amount cannot be read, the payment's ledger holds
 *   no single live hand-back line for it, its detail no longer holds it, or it
 *   recorded a card refund's record (a "Paid another way" close or shortfall,
 *   whose note the card refund pipeline re-raises), or it recorded a card
 *   refund itself (#4312: a note keyed on its `PaymentRefund`, `cardRefundId`),
 *   or a person has picked part of it. Nothing moves by itself: a person picks the bank refunds it recorded
 *   on Stuck States, one at a time until the picks add up to its amount, and
 *   the same undo runs for each (owner decision 18 Oct 2026, `resolvePickedUndo`).
 * - `spare`: the payment's live refund notes, plus notes resolved by hand in
 *   Xero (`INV-INT-025`, never one whose own note Xero voided), still cover all
 *   of its bank hand-backs and its eligible card refund cash
 *   (`resolveRefundNoteEligibleCash`), so the voided note was a duplicate and
 *   nothing moves.
 * - `undo`: the note recorded one hand-back's refund, which nothing else in
 *   Xero now records. The writer takes it back out of the allocation, reverses
 *   the line, recomputes the total and raises the follow-up.
 *
 * WHICH HAND-BACK A NOTE RECORDED: the task it names - a hand-made note's link
 * (`handBackTaskId`), else its raising row's payload (`handBackTaskId` on a
 * cancellation's note since #4162, `reviewTaskId` on a review's,
 * `paidAnotherWayTaskId` on a follow-up's fresh note) - and that task's live
 * `BANK_REFUND` line for exactly the note's amount. A note naming no task (one
 * raised before #4162) takes the one live hand-back line of its amount on the
 * payment, and only when no other live `BANK_REFUND` line on the booking has
 * that amount; otherwise it is ambiguous.
 *
 * A REFUND REQUEST'S OWN NOTE (#4391, `INV-PAY-118`, `classifyVoidedRequestNote`)
 * answers its request and nothing else, so nothing payment-wide is read for it
 * (#4265): only the request's own unfinished create defers it, only the
 * request's own other live note makes it a spare, and it is matched to the live
 * line of the hand-back that paid that request.
 *
 * No lock, no write, no provider call.
 */
import type { PaymentSource, Prisma } from "@prisma/client";
import { Prisma as PrismaRuntime } from "@prisma/client";
import { z } from "zod";

import { liveLines } from "@/lib/booking-ledger-modification-posting";
import { findPostedSettlementLines } from "@/lib/booking-ledger-read";
import type { PostedSettlementLine } from "@/lib/booking-ledger-settlement-posting";
import { isEditRefundHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { handBacksUndoneByVoid, refundRequestIdOfTask } from "@/lib/refund-request-hand-backs";
import { readRefundRequestIdFromOperation, readRefundRequestIdFromPayload, REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import { isCardRefundBankRecordTask } from "@/lib/card-refund-bank-record";
import {
  BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX,
  BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE,
  bankRefundVoidFollowUpOccurrenceKey,
  bankRefundVoidPickKeyPrefix,
  undoneFollowUpCreditNoteId,
} from "@/lib/bank-refund-void-follow-up-key";
import {
  BANK_REFUND_VOID_MARKER_KEY,
  readBankRefundVoidMarker,
  VOIDED_LINK_SELECT,
  type BankRefundVoidMarkerOutcome,
  type VoidedLink,
} from "@/lib/bank-refund-void-marker";
import { readPaidAnotherWayCash } from "@/lib/card-refund-paid-another-way-cash";
import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import { handBackNamedInPayload, NOTE_TASK_KEYS } from "@/lib/refund-note-hand-back-keys";
import { unwindableHandBackCents } from "@/lib/refund-allocation-unwind";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { accountCreditDispositionCents } from "@/lib/stripe-cash-refund-evidence";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { asRecord, readString } from "@/lib/xero-json";
import { rerunnableOperationWhere, XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";
import { findBlockingRefundCreditNoteOperationId } from "@/lib/xero-refund-note-link-repair";
import {
  CANCELLED_CREDIT_NOTE_STATUSES,
  isRefundCreditNoteLinkCancelledInXero,
  readRefundNoteRaisingRow,
  isRefundNoteLinkOf,
  isReRaiseAfterVoids,
  recordedRefundNoteAmountCents,
  REFUND_CREDIT_NOTE_LINK_WHERE,
  REFUND_NOTE_LINK_ROLES,
  refundNoteIdSets,
  refundRequestOwnNotes,
} from "@/lib/xero-refund-note-status";
import {
  paymentRefundNoteCreateRowsWhere,
  readResolvedRefundCreditNoteCoverage,
  sumRefundCreditNoteCoverageCents,
  sumRefundCreditNoteCoverageOfRowsCents,
} from "@/lib/xero-resolved-in-xero-fences";
import { sumCoveredRefundCreditNoteCents } from "@/lib/xero-sync";

type Reader = Prisma.TransactionClient;

const CANDIDATE_ROW = z.object({ id: z.string() });

/**
 * The ids of the refund-note links on payments of one source (bank transfers
 * unless `source` says card) whose recorded status is VOIDED or DELETED, read the way `readRefundCreditNoteLinkStatus`
 * reads it (trimmed, any case), oldest write first. One statement, so neither
 * a status stored in another case nor the card payments' many retired notes
 * are read row by row; each row is re-checked in code (`classify…`). On a bank
 * transfer both refund-note roles are read (#4391); a card payment's request
 * notes are no part of this rule, so there only the payment's own are.
 *
 * Handled notes - a follow-up raised under the note's key, or a marker on the
 * link - are left out in SQL unless `includeHandled` (the count reports them),
 * so the nightly run does not re-read every note it ever handled. A card
 * payment's "none needed" answer still holds refund money (`card-refund-void-hold.ts`),
 * so `includeNoneNeeded` keeps those in.
 */
export async function readVoidedBankRefundNoteLinkIds(
  db: Pick<Reader, "$queryRaw">,
  options?: { includeHandled?: boolean; source?: PaymentSource; includeNoneNeeded?: boolean },
): Promise<string[]> {
  const includeHandled = options?.includeHandled === true;
  const includeNoneNeeded = options?.includeNoneNeeded === true;
  const source: PaymentSource = options?.source ?? "INTERNET_BANKING";
  const roles = source === "INTERNET_BANKING" ? [...REFUND_NOTE_LINK_ROLES] : [REFUND_CREDIT_NOTE_LINK_WHERE.role];
  const rows = await db.$queryRaw`
    SELECT l."id"
    FROM "XeroObjectLink" l
    JOIN "Payment" p ON p."id" = l."localId"
    WHERE l."localModel" = 'Payment'
      AND l."xeroObjectType" = 'CREDIT_NOTE'
      AND l."role" IN (${PrismaRuntime.join(roles)})
      AND upper(btrim(l."metadata"->>'status')) IN (${PrismaRuntime.join([...CANCELLED_CREDIT_NOTE_STATUSES])})
      AND p."source"::text = ${source}
      AND (${includeHandled}::boolean OR (
        ((l."metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text) IS NULL
          OR (${includeNoneNeeded}::boolean AND l."metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = 'none-needed'))
        AND NOT EXISTS (
          SELECT 1 FROM "ManualRefundTask" t
          WHERE t."occurrenceKey" = ${BANK_REFUND_VOID_FOLLOW_UP_KEY_PREFIX}::text || p."id" || ':' || l."xeroObjectId"
        )
      ))
    ORDER BY l."updatedAt" ASC, l."id" ASC
  `;
  return decodeRawRows(rows, CANDIDATE_ROW, "voided refund notes").map((row) => row.id);
}

/**
 * Why a voided note goes to a person. `paid-another-way`: it recorded a card
 * refund the club paid back another way (or a card refund shortfall), whose
 * record and note stay with the card refund pipeline - never undone here.
 * `card-refund` (#4312, `INV-ADDPAY-047`): it recorded a card refund made
 * through Stripe, keyed on its refund - no bank refund to take back.
 * `coverage-unknown`: a note resolved by hand in Xero has no readable amount.
 * `partly-picked`: a person has picked some of the refunds it recorded, and
 * the rest of its amount is still to pick. `linked-twice` (#4391): the payment
 * records the one note both as its own and as a refund request's, so neither may
 * undo it by itself. `resolved-by-hand`: an officer resolved the request's note
 * by hand in Xero, so another note may already stand for the refund.
 */
export type BankRefundVoidUnmatchedReason =
  | "amount-unknown"
  | "no-line"
  | "ambiguous"
  | "detail-short"
  | "paid-another-way"
  | "card-refund"
  | "coverage-unknown"
  | "partly-picked"
  | "linked-twice"
  | "resolved-by-hand";

/** What the payment looks like beside the void, for the count and the job's log. */
export interface BankRefundVoidPaymentFigures {
  /** `Payment.refundedAmountCents`. */
  refundedCents: number;
  /** What its transactions record as refunded: the detail. */
  detailCents: number;
}

/** What an undo takes back: the refund, the hand-back it was recorded on, and that hand-back's live line. */
export interface BankRefundVoidUndo {
  amountCents: number;
  taskId: string;
  line: PostedSettlementLine;
  /** #4391: the refund request it paid, when the note was that request's own; null for the payment's own note. */
  refundRequestId: string | null;
}

export type BankRefundVoidClassification =
  | { kind: "not-in-scope" }
  | { kind: "awaiting-heal" }
  | { kind: "handled"; by: "follow-up" | BankRefundVoidMarkerOutcome; followUpTaskId: string | null }
  | { kind: "deferred"; blockingOperationId: string }
  | {
      kind: "unmatched";
      reason: BankRefundVoidUnmatchedReason;
      amountCents: number | null;
      /** What is left to pick: the amount less the refunds already picked; null when the amount cannot be read. */
      remainingCents: number | null;
    }
  | { kind: "spare"; amountCents: number; coverageCents: number; requiredCents: number }
  | ({ kind: "undo" } & BankRefundVoidUndo);

export interface ClassifiedVoidedNote {
  link: VoidedLink;
  paymentId: string;
  bookingId: string | null;
  lodgeId: string | null;
  figures: BankRefundVoidPaymentFigures | null;
  classification: BankRefundVoidClassification;
}

/** A completed refund task on a payment, and whether a `REFUND_CREDIT_NOTE` records its refund or a note of another role does. */
interface CompletedRefundTask {
  id: string;
  amountCents: number | null;
  notedAs: "refund-note" | "another-role";
  /** A review keeps no refund amount of its own: only its bank line says what it handed back. */
  review: boolean;
  cardRecord: boolean;
  /** #4391: the refund request it paid; its refund is then noted in another role. */
  refundRequestId: string | null;
  /** #4391: a void took its refund back out of the records, so its line is reversed and its amount no longer stands. */
  undone: boolean;
}

/**
 * The completed tasks on the payment, by the role of the note that records
 * their refund, each marked when it is a card refund's bank record (a "Paid
 * another way" close or a completed card refund shortfall,
 * `isCardRefundBankRecordTask`): those count as covered refunds in the spare
 * check, but are never undone or picked here - the refunded-total floor
 * trusts their cash (#4488, `INV-PAY-141`).
 */
async function completedRefundTasks(db: Reader, paymentId: string): Promise<CompletedRefundTask[]> {
  const read =
    (await db.manualRefundTask.findMany({
      // Every completed task on the payment, sorted by kind below: a hand-back's
      // that is no edit's or refund request's (their notes are another role),
      // and a review's whose refund a refund note recorded. Beside them the void
      // follow-ups in any status, which say whose refund was taken back (#4391).
      where: { paymentId, OR: [{ status: "COMPLETED" }, BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE] },
      select: { id: true, kind: true, status: true, occurrenceKey: true, amountCents: true, reviewContext: true },
    })) ?? [];
  const undone = handBacksUndoneByVoid(read);
  const tasks = read.filter((task) => task.status === "COMPLETED");
  const reviewIds = tasks.filter((task) => task.kind === "EDIT_FINANCIAL_REVIEW").map((task) => task.id);
  // A review's hand-back is recorded by a refund note only on a cancelled
  // booking (#3880); its note row names the review, which is the evidence.
  const notedReviewIds = new Set<string>();
  if (reviewIds.length > 0) {
    const rows =
      (await db.xeroSyncOperation.findMany({
        where: {
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localModel: "Payment",
          localId: paymentId,
          OR: reviewIds.map((id) => ({ requestPayload: { path: ["reviewTaskId"], equals: id } })),
        },
        select: { requestPayload: true },
      })) ?? [];
    for (const row of rows) {
      const id = readString(asRecord(row.requestPayload)?.reviewTaskId);
      if (id) notedReviewIds.add(id);
    }
  }
  return tasks.flatMap((task): CompletedRefundTask[] => {
    const review = task.kind === "EDIT_FINANCIAL_REVIEW";
    if (!review && task.kind !== "CANCELLED_BOOKING_HAND_BACK") return [];
    const refundRequestId = review ? null : refundRequestIdOfTask(task);
    const refundNote = review ? notedReviewIds.has(task.id) : !isEditRefundHandBackTask(task) && refundRequestId === null;
    return [{ id: task.id, amountCents: task.amountCents, notedAs: refundNote ? "refund-note" : "another-role", review, cardRecord: isCardRefundBankRecordTask(task), refundRequestId, undone: undone.has(task.id) }];
  });
}

/** The completed tasks whose refunds a `REFUND_CREDIT_NOTE` records (`completedRefundTasks`), by id. */
export async function refundNoteHandBackTasks(db: Reader, paymentId: string): Promise<Map<string, { cardRecord: boolean }>> {
  return new Map((await completedRefundTasks(db, paymentId)).filter((task) => task.notedAs === "refund-note").map((task) => [task.id, { cardRecord: task.cardRecord }]));
}

/**
 * #5678 (`INV-PAY-189`): what of a bank payment's refund detail NO `REFUND_CREDIT_NOTE` answers, positive cents: its
 * booking edits', refund requests' and reviews' refunds, whose notes have another role, card refunds of money Xero never
 * had (`resolveRefundNoteEligibleCash`), and what went back as account credit. Left in, they make false room for a refund note that was replaced. Account credit no refund record holds (some
 * paths write only the credit) was never in the detail, so no more is left out than bank lines and card refunds leave unexplained.
 */
export async function bankRefundsOfOtherNotesCents(db: Reader, payment: { id: string; bookingId: string; refundedAmountCents: number }, detailCents: number): Promise<number> {
  const bankLines = liveLines(await findPostedSettlementLines(db, payment.bookingId, { kind: "BANK_REFUND" }));
  const others = (await completedRefundTasks(db, payment.id)).filter((task) => task.notedAs === "another-role" && !task.undone);
  const reviews = new Set(others.filter((task) => task.review).map((task) => task.id));
  const reviewLines = bankLines.filter((line) => line.anchorKind === "REVIEW_TASK" && reviews.has(line.anchorId));
  const card = await resolveRefundNoteEligibleCash(payment, db);
  const unnotedCardCents = card.lateCaptureExcludedCents + card.neverReceivedExcludedCents;
  const notBankedCents = Math.max(0, detailCents - bankLines.reduce((sum, line) => sum + lineCents(line), 0) - (await cardRefundCashCents(db, payment)) - unnotedCardCents);
  return unnotedCardCents + others.filter((task) => !task.review).reduce((sum, task) => sum + Math.max(0, task.amountCents ?? 0), 0)
    + reviewLines.reduce((sum, line) => sum + lineCents(line), 0)
    + Math.min(notBankedCents, await accountCreditDispositionCents(db, payment.bookingId));
}

/** #5678: each refund the payment's own records hold, positive cents: its completed refund tasks' amounts and its booking's live bank refund lines'. */
export async function recordedBankRefundsCents(db: Reader, payment: { id: string; bookingId: string }): Promise<number[]> {
  const tasks = await completedRefundTasks(db, payment.id);
  const lines = liveLines(await findPostedSettlementLines(db, payment.bookingId, { kind: "BANK_REFUND" }));
  return [...tasks.flatMap((task) => (task.amountCents === null ? [] : [task.amountCents])), ...lines.map(lineCents)];
}

/** #4312: the reasons a voided note has no bank refund for a person to pick - it recorded card money. */
export function isCardMoneyVoidReason(reason: BankRefundVoidUnmatchedReason | "deferred"): boolean {
  return reason === "paid-another-way" || reason === "card-refund";
}

/** #4312: whether the note's raising row recorded a card refund of its own (`cardRefundIdOfNoteRow`). */
async function noteRecordsCardRefund(db: Reader, paymentId: string, link: VoidedLink): Promise<boolean> {
  const row = await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, db);
  return row !== null && cardRefundIdOfNoteRow(row) !== null;
}

/** The task a note names as the hand-back it records, or null (a note from before #4162). */
export async function noteHandBackTaskId(db: Reader, paymentId: string, link: Pick<VoidedLink, "xeroObjectId" | "metadata">): Promise<string | null> {
  const onLink = readString(asRecord(link.metadata)?.handBackTaskId);
  if (onLink) return onLink;
  return handBackNamedInPayload((await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, db))?.requestPayload);
}

/**
 * The card refund cash the payment's refund notes must also cover: the
 * canonical eligible cash (`resolveRefundNoteEligibleCash`, which leaves out
 * late-capture refunds Xero never received, `INV-PAY-110`) less the
 * paid-another-way cash it counts, which the hand-back lines already count.
 * Only on the provider ledger: with no refund rows the evidence is the
 * mirror, which on a bank transfer is the hand-backs themselves.
 */
async function cardRefundCashCents(db: Reader, payment: { id: string; bookingId: string; refundedAmountCents: number }): Promise<number> {
  const eligible = await resolveRefundNoteEligibleCash(payment, db);
  if (eligible.evidence.source !== "provider-ledger") return 0;
  const paidAnotherWay = await readPaidAnotherWayCash(db, payment.id);
  return Math.max(0, eligible.eligibleCashCents - paidAnotherWay.notedCents);
}

/** A live hand-back line a person may pick as the one a voided note recorded, with what the treasurer sees of it. */
export interface PickableHandBackLine {
  lineId: string;
  taskId: string;
  amountCents: number;
  /** Its refund is exactly what is left of the note's amount to pick: the likeliest one. */
  matchesNote: boolean;
}

interface PaymentHandBacks {
  /** Every live `BANK_REFUND` line on the booking. */
  bankRefundLines: PostedSettlementLine[];
  /** Those on the payment's refund-note hand-backs. */
  handBackLines: PostedSettlementLine[];
  /** Those an undo may take back: not a card refund's record. */
  undoableLines: PostedSettlementLine[];
}

async function readPaymentHandBacks(db: Reader, paymentId: string, bookingId: string): Promise<PaymentHandBacks> {
  const tasks = await refundNoteHandBackTasks(db, paymentId);
  const bankRefundLines = liveLines(await findPostedSettlementLines(db, bookingId, { kind: "BANK_REFUND" }));
  const handBackLines = bankRefundLines.filter((line) => line.anchorKind === "REVIEW_TASK" && tasks.has(line.anchorId));
  const undoableLines = handBackLines.filter((line) => tasks.get(line.anchorId)?.cardRecord === false);
  return { bankRefundLines, handBackLines, undoableLines };
}

/** A live hand-back line an undo may take back, and the refund request it paid: null where the payment's own note records it. */
interface UndoableHandBack {
  line: PostedSettlementLine;
  refundRequestId: string | null;
}

/** #4391: the live lines of the hand-backs that paid the payment's refund requests: one request's, or any's where the note names none. */
async function requestHandBacks(db: Reader, paymentId: string, bookingId: string, refundRequestId: string | null): Promise<UndoableHandBack[]> {
  const requestOf = new Map((await completedRefundTasks(db, paymentId)).flatMap((task) => (task.refundRequestId === null ? [] : [[task.id, task.refundRequestId] as const])));
  const lines = liveLines(await findPostedSettlementLines(db, bookingId, { kind: "BANK_REFUND" }));
  return lines.flatMap((line) => {
    const paid = line.anchorKind === "REVIEW_TASK" ? requestOf.get(line.anchorId) : undefined;
    return paid === undefined || (refundRequestId !== null && paid !== refundRequestId) ? [] : [{ line, refundRequestId: paid }];
  });
}

/** The live hand-backs a person may pick for a note, by the note's role. */
async function undoableHandBacksOf(db: Reader, note: Pick<ClassifiedVoidedNote, "link" | "paymentId">, bookingId: string): Promise<UndoableHandBack[]> {
  if (isRequestNote(note.link)) return requestHandBacks(db, note.paymentId, bookingId, await requestOfNote(db, note.paymentId, note.link));
  return (await readPaymentHandBacks(db, note.paymentId, bookingId)).undoableLines.map((line) => ({ line, refundRequestId: null }));
}

/** #4391: whether the link is a refund request's own note. */
function isRequestNote(link: Pick<VoidedLink, "localModel" | "xeroObjectType" | "role">): boolean {
  return isRefundNoteLinkOf(link, REFUND_REQUEST_CREDIT_NOTE_ROLE);
}

/** #4391: the refund request a request's own note answers: its link's, else its raising row's; null where neither names one. */
async function requestOfNote(db: Reader, paymentId: string, link: VoidedLink): Promise<string | null> {
  const onLink = readRefundRequestIdFromPayload(link.metadata);
  if (onLink !== null) return onLink;
  const row = await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, db);
  return row === null ? null : readRefundRequestIdFromOperation(row);
}

/** A line's refund, positive cents (a hand-back line is a credit to the member). */
export function lineCents(line: PostedSettlementLine): number {
  return -line.sign * line.unitCents * line.quantity;
}

/**
 * Classify one voided note link. Reads with `db`: the writer passes its
 * transaction after `lock(1)` and the Payment row; every other caller the
 * pooled client, as advice.
 */
export async function classifyVoidedBankRefundNote(db: Reader, linkId: string): Promise<ClassifiedVoidedNote | null> {
  const link = await db.xeroObjectLink.findUnique({ where: { id: linkId }, select: VOIDED_LINK_SELECT });
  if (!link || link.localModel !== "Payment") return null;
  const paymentId = link.localId;
  const result = (classification: BankRefundVoidClassification, extra?: Partial<ClassifiedVoidedNote>): ClassifiedVoidedNote => ({
    link,
    paymentId,
    bookingId: null,
    lodgeId: null,
    figures: null,
    classification,
    ...extra,
  });
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, source: true, refundedAmountCents: true, bookingId: true, booking: { select: { lodgeId: true } } },
  });
  if (
    !payment ||
    payment.source !== ("INTERNET_BANKING" satisfies PaymentSource) ||
    !REFUND_NOTE_LINK_ROLES.some((role) => isRefundNoteLinkOf(link, role)) ||
    !isRefundCreditNoteLinkCancelledInXero(link.metadata)
  ) {
    return result({ kind: "not-in-scope" });
  }
  const detail = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const base: Partial<ClassifiedVoidedNote> = {
    bookingId: payment.bookingId,
    lodgeId: payment.booking.lodgeId,
    figures: { refundedCents: payment.refundedAmountCents, detailCents: Math.max(0, detail._sum.refundedAmountCents ?? 0) },
  };
  const ofRequest = isRequestNote(link);
  if (link.active && !ofRequest) return result({ kind: "awaiting-heal" }, base);

  const followUp = await findFollowUpOfNote(db, paymentId, link.xeroObjectId);
  if (followUp) return result({ kind: "handled", by: "follow-up", followUpTaskId: followUp.id }, base);
  // #4391: one note linked under both roles on the payment is one question, whichever link an answer marked.
  const twin = await db.xeroObjectLink.findFirst({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, role: { in: REFUND_NOTE_LINK_ROLES.filter((role) => role !== link.role) }, localId: paymentId, xeroObjectId: link.xeroObjectId },
    select: { metadata: true },
  });
  const marker = readBankRefundVoidMarker(link.metadata) ?? readBankRefundVoidMarker(twin?.metadata);
  if (marker) return result({ kind: "handled", by: marker.outcome, followUpTaskId: null }, base);
  const picks = await readPicksOfNote(db, paymentId, link.xeroObjectId);

  const refundRequestId = ofRequest ? await requestOfNote(db, paymentId, link) : null;
  const blockingOperationId = ofRequest ? await unfinishedRequestNoteCreateId(db, paymentId, refundRequestId) : await blockingPaymentNoteCreateId(db, paymentId);
  if (blockingOperationId) return result({ kind: "deferred", blockingOperationId }, base);

  const recorded = await recordedRefundNoteAmountCents(paymentId, link, db);
  const amountCents = recorded !== null && Number.isSafeInteger(recorded) && recorded > 0 ? recorded : null;
  // An unreadable amount allows one pick only: nothing says how much is left (review, money A).
  if (amountCents === null) {
    if (picks.count > 0) return result({ kind: "handled", by: "picked", followUpTaskId: null }, base);
    return result({ kind: "unmatched", reason: "amount-unknown", amountCents: null, remainingCents: null }, base);
  }
  if (picks.cents >= amountCents) return result({ kind: "handled", by: "picked", followUpTaskId: null }, base);
  const remainingCents = amountCents - picks.cents;
  const unmatched = (reason: BankRefundVoidUnmatchedReason) => result({ kind: "unmatched", reason, amountCents, remainingCents }, base);

  if (twin) return unmatched("linked-twice");
  if (ofRequest) {
    const classified = await classifyVoidedRequestNote(db, { paymentId, bookingId: payment.bookingId, refundRequestId, amountCents, picked: picks.count > 0 });
    return "unmatched" in classified ? unmatched(classified.unmatched) : result(classified, base);
  }

  const { bankRefundLines, handBackLines, undoableLines } = await readPaymentHandBacks(db, paymentId, payment.bookingId);
  const handBackCents = handBackLines.reduce((sum, line) => sum + lineCents(line), 0);

  // The spare check: Xero still records every bank hand-back and card refund.
  // A note resolved by hand whose own note Xero voided covers nothing (review, money 1; the helper's rule, #4250).
  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  if (resolved.unreadableOperationIds.length > 0) return unmatched("coverage-unknown");
  const coverageCents = await sumRefundCreditNoteCoverageCents(paymentId, resolved, db);
  const requiredCents = handBackCents + (await cardRefundCashCents(db, payment));
  if (handBackCents > 0 && coverageCents >= requiredCents) {
    return result({ kind: "spare", amountCents, coverageCents, requiredCents }, base);
  }

  // #4312: a card refund's own note recorded no bank refund, so it is never matched to one by amount.
  if (await noteRecordsCardRefund(db, paymentId, link)) return unmatched("card-refund");
  const taskId = await noteHandBackTaskId(db, paymentId, link);
  // A card refund's record (a "Paid another way" close, a shortfall) is the
  // card refund pipeline's: its note is re-raised there, never undone here.
  const cardRecordLineIds = new Set(handBackLines.filter((line) => !undoableLines.includes(line)).map((line) => line.id));
  if (taskId !== null && handBackLines.some((line) => line.anchorId === taskId && cardRecordLineIds.has(line.id))) {
    return unmatched("paid-another-way");
  }
  // Part of it picked: the rest is a person's to pick, never matched by amount (review, money A).
  if (picks.count > 0) return unmatched("partly-picked");
  const sameAmount = (line: PostedSettlementLine) => lineCents(line) === amountCents;
  const candidates: PostedSettlementLine[] = [];
  for (const line of undoableLines) {
    // A line live notes still cover was not this note's to take back (money B).
    if (sameAmount(line) && (taskId === null || line.anchorId === taskId) && !(await isLineStillCovered(db, paymentId, line))) candidates.push(line);
  }
  // A named task's own line; an unnamed note's only when no other live
  // `BANK_REFUND` line on the booking has its amount.
  const unique = candidates.length === 1 && (taskId !== null || bankRefundLines.filter(sameAmount).length === 1);
  if (!unique) {
    return unmatched(candidates.length === 0 ? "no-line" : "ambiguous");
  }
  const line = candidates[0]!;
  if ((await unwindableHandBackCents(db, paymentId)) < amountCents) {
    return unmatched("detail-short");
  }
  return result({ kind: "undo", amountCents, taskId: line.anchorId, line, refundRequestId: null }, base);
}

/**
 * A create that could still raise one of the payment's refund notes. One whose note Xero voided can never mint again
 * (#4091's asserts refuse it), so it never holds a void back (#4162 review, money 4).
 */
async function blockingPaymentNoteCreateId(db: Reader, paymentId: string): Promise<string | null> {
  const cancelledNoteIds = [...(await refundNoteIdSets(paymentId, db)).cancelled];
  return findBlockingRefundCreditNoteOperationId(paymentId, db, { ignoreXeroObjectIds: cancelledNoteIds });
}

/**
 * #4391: this request's own note create that could yet raise a live note for it: one queued or running, or a FRESH note a
 * person asked for after a void that failed and may be retried (`isReRaiseAfterVoids`). Any other failed one holds nothing
 * back: no retry raises a note for a request whose own was voided (`isRetryOfVoidedRefundRequestNote`).
 */
async function unfinishedRequestNoteCreateId(db: Reader, paymentId: string, refundRequestId: string | null): Promise<string | null> {
  if (refundRequestId === null) return null;
  const rows = (await db.xeroSyncOperation.findMany({
    where: { AND: [paymentRefundNoteCreateRowsWhere(paymentId), rerunnableOperationWhere()] },
    orderBy: { createdAt: "asc" }, select: { id: true, status: true, requestPayload: true, correlationKey: true, idempotencyKey: true },
  })) ?? [];
  const own = rows.filter((row) => readRefundRequestIdFromOperation(row) === refundRequestId);
  if (own.length === 0) return null;
  // A retry raises its note on a row of its own, so once the request has a live note its failed row is history.
  const { live, cancelledIds } = await refundRequestOwnNotes(paymentId, refundRequestId, db);
  return own.find((row) => (XERO_ACTIVE_OPERATION_STATUSES as readonly string[]).includes(row.status) || (live === null && isReRaiseAfterVoids(row, cancelledIds)))?.id ?? null;
}

/** #4391: what a refund request's own voided note calls for, once nothing has handled it and its amount is known (see the module comment). */
async function classifyVoidedRequestNote(
  db: Reader,
  note: { paymentId: string; bookingId: string; refundRequestId: string | null; amountCents: number; picked: boolean },
): Promise<Extract<BankRefundVoidClassification, { kind: "spare" | "undo" }> | { unmatched: BankRefundVoidUnmatchedReason }> {
  const { paymentId, refundRequestId, amountCents } = note;
  // A note that names no request is a person's to match.
  if (refundRequestId === null) return { unmatched: note.picked ? "partly-picked" : "no-line" };
  const own = await refundRequestOwnNotes(paymentId, refundRequestId, db);
  if (own.live) return { kind: "spare", amountCents, coverageCents: amountCents, requiredCents: amountCents };
  const resolved = (await db.xeroSyncOperation.findMany({
    where: { ...paymentRefundNoteCreateRowsWhere(paymentId), manuallyResolvedAt: { not: null } },
    select: { requestPayload: true, correlationKey: true, idempotencyKey: true, xeroObjectId: true },
  })) ?? [];
  if (resolved.some((row) => readRefundRequestIdFromOperation(row) === refundRequestId && !(row.xeroObjectId && own.cancelledIds.includes(row.xeroObjectId)))) {
    return { unmatched: "resolved-by-hand" };
  }
  if (note.picked) return { unmatched: "partly-picked" };
  const candidates = (await requestHandBacks(db, paymentId, note.bookingId, refundRequestId)).filter(({ line }) => lineCents(line) === amountCents);
  if (candidates.length !== 1) return { unmatched: candidates.length === 0 ? "no-line" : "ambiguous" };
  const { line } = candidates[0]!;
  if ((await unwindableHandBackCents(db, paymentId)) < amountCents) return { unmatched: "detail-short" };
  return { kind: "undo", amountCents, taskId: line.anchorId, line, refundRequestId };
}

/**
 * The refunds people have picked for one voided note (review, money A): how
 * many picks, and the refund each raised, summed. A pick's follow-up is raised
 * for the picked line's refund (`raisedAmountCents`, never edited later).
 */
async function readPicksOfNote(db: Reader, paymentId: string, creditNoteId: string): Promise<{ count: number; cents: number }> {
  const tasks =
    (await db.manualRefundTask.findMany({
      where: { ...BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, occurrenceKey: exactPrefix(bankRefundVoidPickKeyPrefix(paymentId, creditNoteId)) },
      select: { amountCents: true, raisedAmountCents: true },
    })) ?? [];
  return { count: tasks.length, cents: tasks.reduce((sum, task) => sum + (task.raisedAmountCents ?? task.amountCents ?? 0), 0) };
}

/** The nightly follow-up raised for a voided note, if any. */
async function findFollowUpOfNote(db: Reader, paymentId: string, creditNoteId: string) {
  return db.manualRefundTask.findUnique({
    where: { occurrenceKey: bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId) },
    select: { id: true },
  });
}

/**
 * #4162 final review (money B): what Xero's LIVE notes still record of one
 * hand-back's refund - the notes whose create rows name its task, counted as
 * the payment's coverage counts them (`sumRefundCreditNoteCoverageOfRowsCents`,
 * never a row resolved by hand whose own note Xero voided, nor a row closed as
 * covered by another hand-back's note, `countsTowardRefundNoteCoverage`), plus a note made by
 * hand and linked to it (`handBackTaskId` on an active link whose create row,
 * if any, does not already name it), or named by the task's own freed key where
 * several undone follow-ups share one note (#5678, `undoneFollowUpCreditNoteId`).
 * A line those notes still cover was not the voided note's, so it is never picked.
 */
async function taskNoteCoverageCents(db: Reader, paymentId: string, taskId: string): Promise<number> {
  const namesTask: Prisma.XeroSyncOperationWhereInput = { OR: NOTE_TASK_KEYS.map((key) => ({ requestPayload: { path: [key], equals: taskId } })) };
  // A row closed as covered by another hand-back's note minted nothing: the shared sum leaves it out (#4265).
  const fromRows = await sumRefundCreditNoteCoverageOfRowsCents(paymentId, namesTask, db);
  const task = await db.manualRefundTask.findUnique({ where: { id: taskId }, select: { occurrenceKey: true } });
  const undoneNoteId = undoneFollowUpCreditNoteId(task?.occurrenceKey ?? null, paymentId);
  const handMade =
    (await db.xeroObjectLink.findMany({
      where: {
        localModel: "Payment",
        localId: paymentId,
        xeroObjectType: "CREDIT_NOTE",
        role: "REFUND_CREDIT_NOTE",
        active: true,
        OR: [{ metadata: { path: ["handBackTaskId"], equals: taskId } }, ...(undoneNoteId ? [{ xeroObjectId: undoneNoteId }] : [])],
      },
      select: { xeroObjectId: true },
    })) ?? [];
  const onlyOnLink: string[] = [];
  for (const link of handMade) {
    const payload = asRecord((await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, db))?.requestPayload);
    if (!NOTE_TASK_KEYS.some((key) => readString(payload?.[key]) === taskId)) onlyOnLink.push(link.xeroObjectId);
  }
  return fromRows + (await sumCoveredRefundCreditNoteCents(paymentId, db, onlyOnLink));
}

/** How much of this hand-back line's refund its own task's live notes still record, at most the line's refund (money B). */
async function lineOwnLiveCoverageCents(db: Reader, paymentId: string, line: PostedSettlementLine): Promise<number> {
  return Math.min(lineCents(line), await taskNoteCoverageCents(db, paymentId, line.anchorId));
}

/**
 * Whether live notes still record ANY of this line's refund (money B, final
 * re-check). Even in part, it is never offered, picked or matched: an undo
 * takes back the whole line, so it would take back what Xero still records,
 * and leave too little of the voided note to pick the refunds it did record.
 * Such a line goes to the answer path, its live share shown to the person.
 */
async function isLineStillCovered(db: Reader, paymentId: string, line: PostedSettlementLine, refundRequestId: string | null = null): Promise<boolean> {
  // #4391: a request's refund is covered by that request's own live note, and by nothing payment-wide.
  if (refundRequestId !== null) return (await refundRequestOwnNotes(paymentId, refundRequestId, db)).live !== null;
  return (await lineOwnLiveCoverageCents(db, paymentId, line)) > 0;
}

/** A live bank hand-back line its own live notes record in part: not offered, shown with its live share. */
export interface PartlyCoveredHandBackLine {
  lineId: string;
  taskId: string;
  amountCents: number;
  /** What its own live notes in Xero still record of it: more than 0, less than `amountCents`. */
  coveredCents: number;
}

/** The payment's live bank hand-backs (never a card refund's record) whose own live notes record part of them. None for a request's note, which answers its refund whole (#4391). */
export async function readPartlyCoveredHandBackLines(db: Reader, note: Pick<ClassifiedVoidedNote, "link" | "paymentId">, bookingId: string): Promise<PartlyCoveredHandBackLine[]> {
  if (isRequestNote(note.link)) return [];
  const { paymentId } = note;
  const { undoableLines } = await readPaymentHandBacks(db, paymentId, bookingId);
  const out: PartlyCoveredHandBackLine[] = [];
  for (const line of undoableLines) {
    const amountCents = lineCents(line);
    const coveredCents = await lineOwnLiveCoverageCents(db, paymentId, line);
    if (coveredCents > 0 && coveredCents < amountCents) out.push({ lineId: line.id, taskId: line.anchorId, amountCents, coveredCents });
  }
  return out;
}

/**
 * The live bank hand-backs a person may pick for an unmatched note: of its
 * payment, or (#4391) of its refund request; never a card refund's record, never one live notes still record
 * even in part (money B), and none larger than what is left of the note's amount to pick
 * (`remainingCents`; any size when the amount cannot be read). Each says
 * whether its refund is exactly what is left.
 */
export async function readPickableHandBackLines(
  db: Reader,
  note: Pick<ClassifiedVoidedNote, "link" | "paymentId">,
  bookingId: string,
  remainingCents: number | null,
): Promise<PickableHandBackLine[]> {
  const out: PickableHandBackLine[] = [];
  const candidates = await undoableHandBacksOf(db, note, bookingId);
  // #4391: nor one the payment's detail no longer holds, which no pick could take back: the row then takes an answer.
  const unwindableCents = candidates.length > 0 ? await unwindableHandBackCents(db, note.paymentId) : 0;
  for (const { line, refundRequestId } of candidates) {
    const amountCents = lineCents(line);
    if (amountCents > unwindableCents || (remainingCents !== null && amountCents > remainingCents)) continue;
    if (await isLineStillCovered(db, note.paymentId, line, refundRequestId)) continue;
    out.push({ lineId: line.id, taskId: line.anchorId, amountCents, matchesNote: amountCents === remainingCents });
  }
  return out;
}

/** Why a person's pick is refused, in the words the panel shows. */
export type PickRefusal = "not-unmatched" | "line-not-pickable" | "still-covered" | "too-large" | "detail-short";

/**
 * #4162 (owner decision 18 Oct 2026, comment 6247741127): the undo a person's
 * pick asks for, re-read under the caller's locks - the note still unmatched,
 * the line a live hand-back line of THIS payment that an undo may take back,
 * that no live note of its own still records even in part (money B), no larger than what is left of the
 * note's amount to pick (money A), and the payment's detail still holding its
 * refund. The undo takes back the picked line's refund.
 */
export async function resolvePickedUndo(
  db: Reader,
  note: ClassifiedVoidedNote,
  lineId: string,
): Promise<{ undo: BankRefundVoidUndo; remainingCents: number | null } | { refusal: PickRefusal }> {
  const c = note.classification;
  if (c.kind !== "unmatched" || isCardMoneyVoidReason(c.reason) || !note.bookingId) {
    return { refusal: "not-unmatched" };
  }
  const picked = (await undoableHandBacksOf(db, note, note.bookingId)).find((candidate) => candidate.line.id === lineId);
  if (!picked) return { refusal: "line-not-pickable" };
  const { line, refundRequestId } = picked;
  const amountCents = lineCents(line);
  if (await isLineStillCovered(db, note.paymentId, line, refundRequestId)) return { refusal: "still-covered" };
  if (c.remainingCents !== null && amountCents > c.remainingCents) return { refusal: "too-large" };
  if ((await unwindableHandBackCents(db, note.paymentId)) < amountCents) return { refusal: "detail-short" };
  return { undo: { amountCents, taskId: line.anchorId, line, refundRequestId }, remainingCents: c.remainingCents };
}

/**
 * #4162 review (security 12): whether the payment holds a voided refund note
 * the follow-up has not handled yet - the inbound floor then logs its
 * divergence at info instead of alerting, because the follow-up resolves it.
 * Either role's (#4391): both are undone by the same job.
 */
export async function hasVoidAwaitingFollowUp(db: Reader, paymentId: string): Promise<boolean> {
  const links =
    (await db.xeroObjectLink.findMany({
      where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, role: { in: [...REFUND_NOTE_LINK_ROLES] }, localId: paymentId },
      select: { xeroObjectId: true, metadata: true },
    })) ?? [];
  for (const link of links) {
    if (!isRefundCreditNoteLinkCancelledInXero(link.metadata) || readBankRefundVoidMarker(link.metadata)) continue;
    if (!(await findFollowUpOfNote(db, paymentId, link.xeroObjectId))) return true;
  }
  return false;
}

/** A void deferred this long is listed for a person, so a stuck create never hides it (review, money 4). */
export const BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS = 7;

/** One voided note a person answers on Stuck States. */
export interface BankRefundVoidForAPerson {
  linkId: string;
  /** The link's role: which notes may be acted on is asked of it (`mayWriteBankRefundVoid`). */
  role: string;
  paymentId: string;
  bookingId: string;
  creditNoteNumber: string | null;
  creditNoteId: string;
  /** The voided note's recorded amount, or null when it cannot be read. */
  amountCents: number | null;
  /** What is left of it to pick (money A): null when the amount cannot be read, or the note is deferred. */
  remainingCents: number | null;
  /** When the app found the note voided (the link's last write), as an ISO instant - not Xero's own void time. */
  foundVoidedAt: string;
  /** #5233: an operator retired the note because Xero does not hold it (`INV-PAY-172`); Xero never voided it. */
  retiredNotFoundInXero: boolean;
  /** Why it is here: unmatched (a person picks), or deferred too long (shown, nothing to pick yet). */
  reason: BankRefundVoidUnmatchedReason | "deferred";
  /** For an unmatched note, the payment's live bank refunds it may have recorded. Empty otherwise. */
  pickableLines: PickableHandBackLine[];
  /** For an unmatched note, the bank refunds not offered because their own live notes still record part of them. */
  partlyCoveredLines: PartlyCoveredHandBackLine[];
}

/**
 * Every voided bank-transfer refund note a person must look at, oldest first:
 * the `unmatched` ones (with the refunds a person may pick), and those
 * deferred for more than `BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS`. Read with the
 * pooled client, as advice: a pick re-classifies under the writer's locks.
 */
export async function listBankRefundVoidsForAPerson(db: Reader, now: Date = new Date()): Promise<BankRefundVoidForAPerson[]> {
  const items: BankRefundVoidForAPerson[] = [];
  const deferredBefore = now.getTime() - BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS * 24 * 60 * 60 * 1000;
  for (const linkId of await readVoidedBankRefundNoteLinkIds(db)) {
    const note = await classifyVoidedBankRefundNote(db, linkId);
    if (!note?.bookingId) continue;
    const c = note.classification;
    const unmatched = c.kind === "unmatched";
    if (!unmatched && !(c.kind === "deferred" && note.link.updatedAt.getTime() < deferredBefore)) continue;
    items.push({
      linkId,
      role: note.link.role,
      paymentId: note.paymentId,
      bookingId: note.bookingId,
      creditNoteNumber: note.link.xeroObjectNumber ?? null,
      creditNoteId: note.link.xeroObjectId,
      amountCents: c.kind === "unmatched" ? c.amountCents : null,
      remainingCents: c.kind === "unmatched" ? c.remainingCents : null,
      foundVoidedAt: note.link.updatedAt.toISOString(),
      retiredNotFoundInXero: isStandingRetirement(note.link),
      reason: c.kind === "unmatched" ? c.reason : "deferred",
      pickableLines:
        c.kind === "unmatched" && !isCardMoneyVoidReason(c.reason)
          ? await readPickableHandBackLines(db, note, note.bookingId, c.remainingCents)
          : [],
      partlyCoveredLines:
        c.kind === "unmatched" && !isCardMoneyVoidReason(c.reason) ? await readPartlyCoveredHandBackLines(db, note, note.bookingId) : [],
    });
  }
  return items;
}
