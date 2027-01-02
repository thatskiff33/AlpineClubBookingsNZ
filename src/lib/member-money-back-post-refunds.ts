import "server-only";

/**
 * AN OLD BOOKING'S MONEY GIVEN BACK, INTO THE JOURNAL (#4521, Ledger M9): card
 * refunds, bank and cash hand-backs and "Paid another way" closes, each through
 * the live door that posts it today, on the day its own record says.
 *
 * A DEBT IS POSTED ONLY WHERE A STORED ROW NAMES IT and that row accounts for
 * every cent of it (`accountedDebtCents`): what Stripe made of it, what a close
 * paid or kept, and what is still to send. A row that does not (one closed
 * before its refunds were marked on it) leaves its refund unapplied, which the
 * report says. Nothing is matched by amount or by time. What the app's records
 * say is owed or kept and the journal would then lack, `readRecordsNotInJournal`
 * finds, and the booking is left out.
 *
 * EXAMPLE. A cancelled booking's row says $60.00 is owed to the card, and marks
 * refund `re_1` as the one that sent it: a $60.00 debt, paid by `re_1`. Had the
 * row marked no refund, `re_1` would post as $60.00 back to the card with no
 * debt named.
 *
 * A GROUP JOINER'S DEBT MARKS NO REFUND (#4521). Each is one refund out of the
 * organiser's card payment, which the app stored with no key. So a joiner's
 * closed debts and their recorded refunds, on one card payment, are paired only
 * where that pairs every one of them and no two amounts are equal
 * (`joinerRefundsMade`). Anything else leaves the whole group out.
 */
import type { Prisma } from "@prisma/client";

import { figure } from "@/lib/booking-ledger-back-post-outcome";
import type { BackPostDisagreement } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { handBackKey } from "@/lib/booking-ledger-posting-keys";
import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { handBackWithdrawal, postsHandBackDebt } from "@/lib/manual-refund-task-hand-back-population";
import { closeKeysOf, isCardRefundPaidAnotherWayTask, isAppealHandBackTask, paidAnotherWayUnpaidCents } from "@/lib/manual-refund-task-settlement-rules";
import { groupOrganiserHandBackTasksWhere, readGroupOrganiserHandBackShares } from "@/lib/group-organiser-hand-back-rules";
import { groupSettlementIdOfChild } from "@/lib/group-organiser-paid";
import { memberMoneyEventKeys, reconcileMadeRefundReservations } from "@/lib/member-money";
import {
  cardRefundObligationOfRecoveryKey,
  eventPosted,
  groupHandBackShareId,
  journalEventStands,
  journalOnDay,
  postHandBackCloseOut,
  postHandBackObligation,
  postHandBackPayment,
  postPaidAnotherWayClose,
  postRefundObligation,
  recoveryRowSlices,
  reserveCardRefundSlice,
  resolveCardRefundObligation,
  withdrawRefundObligation,
  type BookingJournalContext,
  type CardRefundObligationRef,
} from "@/lib/member-money/doors";
import { CARD_REFUND_OPERATION_WHERE, cardRefundOperationUnmadeCents, isOpenCardRefundOperationStatus, isOwedCardRefundOperation, stripeMadeAt } from "@/lib/open-card-refund-owed";
import { HistoryDateUnknown } from "@/lib/member-money-back-post-dates";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isOrganiserChildRefundKey } from "@/lib/payment-recovery-keys";
import { compareOrdinal } from "@/lib/ordinal-order";
import { ORGANISER_CHILD_REFUND_ROW_WHERE } from "@/lib/organiser-child-refund-row";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";

type Tx = Prisma.TransactionClient;
type EventKey = Parameters<typeof eventPosted>[1];

const OPERATION_SELECT = {
  id: true, type: true, status: true, idempotencyKey: true, bookingId: true, paymentId: true, paymentIntentId: true,
  amountCents: true, stripeKeyPrefix: true, allocationPlan: true, createdAt: true,
} as const satisfies Prisma.PaymentRecoveryOperationSelect;
export type HistoryRefundRow = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof OPERATION_SELECT }>;

const TASK_SELECT = {
  id: true, kind: true, status: true, occurrenceKey: true, amountCents: true, raisedAmountCents: true, reason: true, paymentId: true,
  partPaymentReviewPaymentId: true, dismissalOutcome: true, settledAsCreditId: true, lateCaptureApprovalIntentId: true, createdAt: true, completedAt: true, completedByMemberId: true,
} as const satisfies Prisma.ManualRefundTaskSelect;
type HistoryTask = Prisma.ManualRefundTaskGetPayload<{ select: typeof TASK_SELECT }>;

type HistoryClose = Pick<HistoryTask, "id" | "occurrenceKey" | "amountCents" | "raisedAmountCents">;

/** The "Paid another way" record that closed this row, found by the row it names. */
const closeOf = <Close extends HistoryClose>(row: { id: string }, closes: readonly Close[]) => {
  const keys = closeKeysOf(row.id);
  return closes.find((close) => close.occurrenceKey !== null && keys.includes(close.occurrenceKey));
};
const carriedRowOf = (close: HistoryClose, rows: readonly HistoryRefundRow[]) => rows.find((row) => row.idempotencyKey === buildCardRefundStillOwedRecoveryKey(close.id));

/**
 * How much of a card refund row's debt its own records account for: each slice
 * a recorded refund made, what a close paid, kept or carried to a row of its
 * own (which must account for itself), and, on an open row, what is still to
 * send. Pure. The debt is provable only where this is the row's whole amount.
 */
export function accountedDebtCents(row: HistoryRefundRow, facts: {
  rows: readonly HistoryRefundRow[];
  closes: readonly HistoryClose[];
  /** The Stripe refunds on record that count: one that failed gave nothing back. */
  recordedRefundIds: ReadonlySet<string>;
}): number {
  const made = recoveryRowSlices(row).slices.reduce((sum, { slice }) => sum + (slice.madeRefundId && facts.recordedRefundIds.has(slice.madeRefundId) ? slice.amountCents : 0), 0);
  if (isOpenCardRefundOperationStatus(row.status)) return made + cardRefundOperationUnmadeCents(row);
  const close = closeOf(row, facts.closes);
  if (!close) return made;
  const carried = carriedRowOf(close, facts.rows);
  const carriedCents = carried && accountedDebtCents(carried, facts) === carried.amountCents ? carried.amountCents : 0;
  return made + (close.amountCents ?? 0) + paidAnotherWayUnpaidCents(close) + carriedCents;
}

const completedAt = (task: HistoryTask, what: string): Date => {
  if (!task.completedAt) throw new HistoryDateUnknown(`nothing stored says when ${what} ${task.id} was completed`);
  return task.completedAt;
};

/**
 * Whether a live door has already dealt with this debt, so history adds nothing to it: its debt was ever posted,
 * withdrawn since or not, or its payment or close-out stands with no debt to answer. One taken back since (a declined
 * hand-back put back on the queue) leaves the money owed again, so that debt is history's to post.
 */
async function dealtWithLive(tx: Tx, debt: EventKey, ends: readonly EventKey[]): Promise<boolean> {
  if (await eventPosted(tx, debt)) return true;
  for (const end of ends) if (await journalEventStands(tx, end)) return true;
  return false;
}

/** The parts of a row as its sender asked Stripe for them. A group joiner's is one refund, under the row's own key (`organiser-child-refund-send.ts`). */
function slicesSent(row: HistoryRefundRow) {
  if (!isOrganiserChildRefundKey(row.idempotencyKey)) {
    const { senderKeyPrefix, slices } = recoveryRowSlices(row);
    return { senderKeyPrefix, slices: slices.map(({ slice, attemptKey }) => ({ slice, attemptKey, paymentTransactionId: slice.paymentTransactionId as string | null })) };
  }
  return { senderKeyPrefix: row.idempotencyKey, slices: recoveryRowSlices(row).slices.map(({ slice }) => ({ slice, attemptKey: row.idempotencyKey, paymentTransactionId: null })) };
}

/** The row, then each one a close carried the rest of its debt to. */
function rowsOwing(row: HistoryRefundRow, facts: { rows: readonly HistoryRefundRow[]; closes: readonly HistoryClose[] }): HistoryRefundRow[] {
  const close = closeOf(row, facts.closes);
  const carried = close ? carriedRowOf(close, facts.rows) : undefined;
  return carried ? [row, ...rowsOwing(carried, facts)] : [row];
}

/** Card refunds: each provable debt, then the refunds Stripe made of it, then every other refund with no debt named. */
async function postCardRefunds(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; paymentId: string; rows: readonly HistoryRefundRow[]; closes: readonly HistoryClose[];
}): Promise<void> {
  const refunds = new Map((await tx.paymentRefund.findMany({ where: { paymentId: input.paymentId }, orderBy: { stripeRefundId: "asc" },
    select: { stripeRefundId: true, status: true, stripeCreatedAt: true, createdAt: true } })).map((refund) => [refund.stripeRefundId, refund]));
  const recordedRefundIds = new Set([...refunds.values()].filter((refund) => isRecordedRefundStatus(refund.status)).map((refund) => refund.stripeRefundId));
  // A refund staff made in Stripe is applied by its own answer (`postCardRefundCash`), never by a reservation of ours.
  const answers = await tx.cardRefundDashboardAnswer.findMany({ where: { paymentId: input.paymentId, answered: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { stripeRefundId: true, createdAt: true, undoneAt: true } });
  const answered = new Set(answers.map((answer) => answer.stripeRefundId));

  const provable: Array<{ row: HistoryRefundRow; obligation: CardRefundObligationRef }> = [];
  for (const row of input.rows) {
    const named = cardRefundObligationOfRecoveryKey(row);
    if (named?.kind !== "door" || accountedDebtCents(row, { rows: input.rows, closes: input.closes, recordedRefundIds }) !== row.amountCents) continue;
    const { scope, id } = named.ref;
    const chain = rowsOwing(row, input);
    const debtKey = memberMoneyEventKeys.refundObligation(scope, id);
    if (!(await eventPosted(tx, debtKey))) {
      // A close its door posted with no debt to answer stays so: a debt raised now would never be paid.
      const closed = chain.flatMap((each) => closeOf(each, input.closes) ?? []);
      if (await dealtWithLive(tx, debtKey, closed.map((close) => memberMoneyEventKeys.paidAnotherWay(close.id)))) continue;
      // An approved appeal's debt carries its concession, as its door posts it (`refund-requests/[id]/route.ts`).
      await postRefundObligation(tx, on(row.createdAt), { bookingId: input.bookingId, scope, id, amountCents: row.amountCents, origin: "APP", debtorRead: "booking-row",
        ...(scope === "refund-request" ? { concession: true } : {}) });
    }
    provable.push(...chain.map((each) => ({ row: each, obligation: { scope, id } })));
  }
  /** What answers each of a group joiner's refunds: no stored row marks it, so the reconcile below is told. */
  const joinerRefundKeys = new Map<string, string>();
  for (const { row, obligation } of provable) {
    const { senderKeyPrefix, slices } = slicesSent(row);
    for (const { slice, attemptKey, paymentTransactionId } of slices) {
      const refund = slice.madeRefundId && recordedRefundIds.has(slice.madeRefundId) && !answered.has(slice.madeRefundId) ? refunds.get(slice.madeRefundId) : undefined;
      if (!refund) continue;
      await reserveCardRefundSlice(tx, on(stripeMadeAt(refund)), { paymentId: input.paymentId, obligation, attemptKey, senderKeyPrefix,
        paymentTransactionId, ...(paymentTransactionId === null ? { heldByIntent: row.paymentIntentId } : {}), amountCents: slice.amountCents, planAttemptKeys: slices.map((each) => each.attemptKey) });
      if (paymentTransactionId === null) joinerRefundKeys.set(slice.madeRefundId!, attemptKey);
    }
  }
  const [first] = refunds.values();
  if (!first) return;
  // Each refund takes its own record's day, and so does its answer: staff's for one made in Stripe, the refund's for ours.
  const answeredOn = new Map([...refunds].map(([id, refund]) => [id, stripeMadeAt(refund)]));
  for (const answer of answers) answeredOn.set(answer.stripeRefundId, answer.undoneAt ?? answer.createdAt);
  await reconcileMadeRefundReservations(tx, on(stripeMadeAt(first)), input.paymentId, { answeredOn, attemptKeys: joinerRefundKeys });
}

/** "Paid another way" closes: what the treasurer paid by bank, against the closed row's debt where that is in the journal. */
async function postCloses(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; rows: readonly HistoryRefundRow[]; closes: readonly HistoryTask[]; groupSettlementId: string | null;
}): Promise<void> {
  for (const row of input.rows) {
    const close = closeOf(row, input.closes);
    if (!close?.amountCents || !close.completedByMemberId) continue; // the refund census then lists a close with no event
    const at = completedAt(close, "refund closed as paid another way");
    const keptCents = paidAnotherWayUnpaidCents(close);
    const carriedCents = carriedRowOf(close, input.rows)?.amountCents ?? 0;
    const { slices } = slicesSent(row);
    const unmade = slices.filter(({ slice }) => !slice.madeRefundId);
    await postPaidAnotherWayClose(tx, on(at), {
      bookingId: input.bookingId,
      debts: [{ obligation: await resolveCardRefundObligation(tx, row), amountCents: close.amountCents, restCents: keptCents + carriedCents }],
      recordId: close.id, amountCents: close.amountCents, restCents: keptCents + carriedCents,
      rest: carriedCents > 0 ? "still-owed" : keptCents > 0 ? "club-keeps" : null,
      attemptKeys: [row.idempotencyKey, ...unmade.map(({ attemptKey }) => attemptKey)],
      transactionIds: [...new Set(unmade.flatMap(({ paymentTransactionId }) => paymentTransactionId ?? []))],
      ...(isOrganiserChildRefundKey(row.idempotencyKey) ? { groupSettlementId: input.groupSettlementId } : {}),
      closedAt: at, actorMemberId: close.completedByMemberId,
    });
  }
}

/** Bank and cash hand-backs: the debt when it was raised, then how it ended. */
async function postHandBacks(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; paymentId: string; tasks: readonly HistoryTask[]; paidCentsOf: ReadonlyMap<string, number>; fundingTransactionIds: readonly string[]; groupSettlementId: string | null;
}): Promise<{ byHandCents: number }> {
  const { bookingId } = input;
  // A joiner whose payment holds no money row of its own is paid back out of the organiser's one payment, by bank always (#3949).
  const fromGroup = input.groupSettlementId !== null && input.fundingTransactionIds.length === 0 ? input.groupSettlementId : null;
  /** Cents posted as paid from the bank by this run: the app did not keep which of its hand-backs were cash. */
  let byHandCents = 0;
  for (const task of input.tasks) {
    const amountCents = task.amountCents ?? 0;
    // What went back by hand is what the old ledger's own line for the task says; with no line it went another way.
    const paidCents = input.paidCentsOf.get(handBackKey(task.id)) ?? 0;
    const pay = async (at: Date) => {
      const posted = await postHandBackPayment(tx, on(at), { bookingId, taskId: task.id, cents: paidCents, account: "BANK",
        fundingTransactionIds: input.fundingTransactionIds, groupSettlementId: fromGroup, actorMemberId: task.completedByMemberId, debtorRead: "booking-row" });
      if (posted > 0 && !fromGroup) byHandCents += paidCents;
    };
    if (task.kind === "EDIT_FINANCIAL_REVIEW") {
      if (task.status !== "COMPLETED" || paidCents <= 0) continue;
      const at = completedAt(task, "review");
      if (!(await dealtWithLive(tx, memberMoneyEventKeys.refundObligation("review", task.id), [memberMoneyEventKeys.handBackPaid(task.id)]))) {
        await postRefundObligation(tx, on(at), { bookingId, scope: "review", id: task.id, amountCents: paidCents, origin: "OFFICER",
          actorMemberId: task.completedByMemberId, debtorRead: "booking-row", reason: "Refund owed, paid back by hand" });
      }
      await pay(at);
      continue;
    }
    if (!postsHandBackDebt(task) || amountCents <= 0) continue;
    const asCredit = task.settledAsCreditId !== null;
    if (task.status === "COMPLETED" && !asCredit && paidCents <= 0) continue;
    const concession = isAppealHandBackTask(task);
    // One its door paid or closed out with no debt to answer stays so, as the live ledger holds it.
    if (!(await dealtWithLive(tx, memberMoneyEventKeys.refundObligation("hand-back", task.id), [memberMoneyEventKeys.handBackPaid(task.id), memberMoneyEventKeys.refundCloseOut(task.id)]))) {
      await postHandBackObligation(tx, on(task.createdAt), { bookingId, taskId: task.id, amountCents, origin: "APP", debtorRead: "booking-row", ...(concession ? { concession } : {}) });
      const dismissed = task.status === "DISMISSED";
      if (dismissed && task.dismissalOutcome === "CLUB_KEEPS" && !concession && task.completedByMemberId) {
        await postHandBackCloseOut(tx, on(completedAt(task, "hand-back")), { bookingId, taskId: task.id, paymentId: input.paymentId, amountCents, actorMemberId: task.completedByMemberId });
      } else if (dismissed || asCredit) {
        await withdrawRefundObligation(tx, on(completedAt(task, "hand-back")), { bookingId, actorMemberId: task.completedByMemberId,
          ...handBackWithdrawal(task.id, asCredit ? "given-as-credit" : task.dismissalOutcome === "RAISED_IN_ERROR" ? "raised-in-error" : concession && task.dismissalOutcome === "CLUB_KEEPS" ? "declined-appeal" : "no-reason-kept") });
      }
    }
    if (task.status === "COMPLETED" && !asCredit) await pay(completedAt(task, "hand-back"));
  }
  return { byHandCents };
}

/** A joiner's money that went back to the organiser's card, and no record says which refund paid which debt (#4521). `inJournalCents` are the refunds the journal already holds. */
export class JoinerRefundNotRecorded extends Error {
  constructor(readonly paymentIntentId: string, readonly closedDebtCents: readonly number[], readonly refundCents: readonly number[], readonly inJournalCents: readonly number[]) {
    super("a joiner's card refunds cannot be paired with their debts");
    this.name = "JoinerRefundNotRecorded";
  }
}

/**
 * Which recorded refund made each of a group joiner's closed debts, by row id. On one card payment the debts and the
 * refunds must pair one to one by their cents, with no two cents equal; otherwise this throws. What the journal
 * already holds is left alone: a live debt and its refund were paired by the refund's own key.
 *
 * EXAMPLE. $15.00 and $30.00 owed and closed, refunds of $30.00 and $15.00 made: paired. Two of $15.00 each: which paid
 * which is not stored, and they can be a month apart.
 */
async function joinerRefundsMade(tx: Tx, paymentId: string, rows: readonly HistoryRefundRow[], closes: readonly HistoryClose[]): Promise<Map<string, string>> {
  const made = new Map<string, string>();
  if (!rows.some((row) => isOrganiserChildRefundKey(row.idempotencyKey))) return made;
  const closed: HistoryRefundRow[] = [];
  for (const row of rows) {
    if (!isOrganiserChildRefundKey(row.idempotencyKey) || row.status !== "SUCCEEDED" || closeOf(row, closes)) continue;
    const named = cardRefundObligationOfRecoveryKey(row);
    if (named?.kind === "door" && !(await eventPosted(tx, memberMoneyEventKeys.refundObligation(named.ref.scope, named.ref.id)))) closed.push(row);
  }
  const refunds: Array<{ stripeRefundId: string; stripePaymentIntentId: string | null; amountCents: number }> = [];
  const inJournal: typeof refunds = [];
  for (const refund of await tx.paymentRefund.findMany({ where: { paymentId, ...ORGANISER_CHILD_REFUND_ROW_WHERE }, orderBy: { stripeRefundId: "asc" }, select: { stripeRefundId: true, stripePaymentIntentId: true, amountCents: true, status: true } })) {
    if (isRecordedRefundStatus(refund.status)) (await eventPosted(tx, memberMoneyEventKeys.refund(refund.stripeRefundId)) ? inJournal : refunds).push(refund);
  }
  for (const intent of new Set([...closed.map((row) => row.paymentIntentId), ...refunds.map((refund) => refund.stripePaymentIntentId ?? "")])) {
    const debts = closed.filter((row) => row.paymentIntentId === intent);
    const outOf = (list: typeof refunds) => list.filter((refund) => (refund.stripePaymentIntentId ?? "") === intent);
    const back = outOf(refunds);
    const byCents = new Map(back.map((refund) => [refund.amountCents, refund.stripeRefundId]));
    const paired = debts.length === back.length && byCents.size === back.length && new Set(debts.map((row) => row.amountCents)).size === debts.length && debts.every((row) => byCents.has(row.amountCents));
    if (!paired) throw new JoinerRefundNotRecorded(intent, debts.map((row) => row.amountCents), back.map((refund) => refund.amountCents), outOf(inJournal).map((refund) => refund.amountCents));
    for (const row of debts) made.set(row.id, byCents.get(row.amountCents)!);
  }
  return made;
}

/** What a group's bank hand-backs to its organiser say of its joiners, and the old ledger's own refund lines do not agree (#4521). */
export class GroupHandBackNotRecorded extends Error {
  constructor(readonly refundedCents: number, readonly recordedCents: number) {
    super("a group's refunds by bank transfer do not agree with its hand-back records");
    this.name = "GroupHandBackNotRecorded";
  }
}

/**
 * What a group paid by bank transfer gave back when its organiser cancelled it: each joiner's share of the organiser's one
 * hand-back, a debt on the day it was raised and paid only if an officer completed it, through the doors the live cancel
 * and completion use. Returns what is still to hand back, by joiner. The old ledger called every share refunded on the day
 * of the cancel, so each must have its record, for the same cents: a group cancelled before the hand-back record existed
 * (#4042) has none, and nothing says whether the organiser was ever repaid.
 */
export async function postGroupHandBackHistory(tx: Tx, journal: BookingJournalContext, settlementId: string): Promise<ReadonlyMap<string, number>> {
  const tasks = await tx.manualRefundTask.findMany({ where: groupOrganiserHandBackTasksWhere(settlementId), orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, amountCents: true, reviewContext: true, createdAt: true, completedAt: true, completedByMemberId: true } });
  const sumBy = (rows: ReadonlyArray<readonly [string, number]>) => rows.reduce((sums, [id, cents]) => sums.set(id, (sums.get(id) ?? 0) + cents), new Map<string, number>());
  const recorded = sumBy(tasks.flatMap((task) => (readGroupOrganiserHandBackShares(task.reviewContext)?.shares ?? []).map((share) => [share.bookingId, share.cents] as const)));
  const refunded = sumBy((await tx.bookingLedgerLine.findMany({ where: { anchorKind: "GROUP_SETTLEMENT", anchorId: settlementId, side: "SETTLEMENT", kind: "BANK_REFUND", reversesLineId: null }, orderBy: { id: "asc" },
    select: { bookingId: true, amountCents: true } })).map((line) => [line.bookingId, -line.amountCents] as const));
  const total = (sums: ReadonlyMap<string, number>) => [...sums.values()].reduce((sum, cents) => sum + cents, 0);
  const agree = recorded.size === refunded.size && [...refunded].every(([id, cents]) => recorded.get(id) === cents) && total(recorded) === tasks.reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
  if (!agree) throw new GroupHandBackNotRecorded(total(refunded), total(recorded));

  const stillToPay: Array<readonly [string, number]> = [];
  for (const task of tasks) {
    const shares = [...readGroupOrganiserHandBackShares(task.reviewContext)!.shares].sort((left, right) => compareOrdinal(left.bookingId, right.bookingId));
    for (const { bookingId, cents, funding } of shares) {
      const taskId = groupHandBackShareId(task.id, bookingId);
      if (!(await dealtWithLive(tx, memberMoneyEventKeys.refundObligation("hand-back", taskId), [memberMoneyEventKeys.handBackPaid(taskId)]))) {
        await postHandBackObligation(tx, journalOnDay(journal, task.createdAt), { bookingId, taskId, amountCents: cents, origin: "APP", debtorRead: "booking-row" });
      }
      if (task.status !== "COMPLETED") {
        stillToPay.push([bookingId, cents]);
        continue;
      }
      if (!task.completedAt) throw new HistoryDateUnknown(`nothing stored says when hand-back ${task.id} was completed`);
      await postHandBackPayment(tx, journalOnDay(journal, task.completedAt), { bookingId, taskId, cents, account: "BANK", fundingTransactionIds: [], allocation: funding,
        groupSettlementId: funding ? null : settlementId, actorMemberId: task.completedByMemberId, debtorRead: "booking-row" });
    }
  }
  return sumBy(stillToPay);
}

/** The payment's card refund rows, oldest raised first, and the booking's tasks on it with its "Paid another way" closes apart. */
async function readMoneyBackRecords(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }) {
  const rows = (await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: OPERATION_SELECT })).sort(compareCardRefundOperations);
  const all = await tx.manualRefundTask.findMany({ where: { bookingId, paymentId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: TASK_SELECT });
  return { rows, closes: all.filter(isCardRefundPaidAnotherWayTask), tasks: all.filter((task) => !isCardRefundPaidAnotherWayTask(task)) };
}

/** The rows with a group joiner's marked with the refund that made each, which no stored row does. */
async function withJoinerRefundsMarked(tx: Tx, paymentId: string, rows: readonly HistoryRefundRow[], closes: readonly HistoryClose[]): Promise<HistoryRefundRow[]> {
  const made = await joinerRefundsMade(tx, paymentId, rows, closes);
  return rows.map((row) => (made.has(row.id) ? { ...row, allocationPlan: recoveryRowSlices(row).slices.map(({ slice }) => ({ ...slice, madeRefundId: made.get(row.id)! })) as unknown as Prisma.JsonValue } : row));
}

/** Post everything the booking gave back, once its charges and its receipts are in the journal. */
export async function postMoneyBackHistory(tx: Tx, journal: BookingJournalContext, input: { bookingId: string; paymentId: string }): Promise<{ byHandCents: number }> {
  const on = (at: Date) => journalOnDay(journal, at);
  const { bookingId, paymentId } = input;
  const { rows: stored, closes, tasks } = await readMoneyBackRecords(tx, input);
  const rows = await withJoinerRefundsMarked(tx, paymentId, stored, closes);
  const bankLines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT", kind: "BANK_REFUND", reversesLineId: null, reversedBy: null }, select: { postingKey: true, amountCents: true } });
  // The money rows a hand-back's completion took it from: those that say some of theirs went back, oldest first as it took them.
  const funding = await tx.paymentTransaction.findMany({ where: { paymentId, refundedAmountCents: { gt: 0 } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } });

  await postCardRefunds(tx, on, { bookingId, paymentId, rows, closes });
  const groupSettlementId = await groupSettlementIdOfChild(tx, bookingId);
  await postCloses(tx, on, { bookingId, rows, closes, groupSettlementId });
  return postHandBacks(tx, on, { bookingId, paymentId, tasks, groupSettlementId,
    paidCentsOf: new Map(bankLines.flatMap((line) => (line.postingKey ? [[line.postingKey, -line.amountCents] as const] : []))),
    fundingTransactionIds: funding.map((row) => row.id) });
}

/**
 * The Stripe key of each part of a card refund that is still to send: its row is open, and no refund is marked on it. A
 * reservation under one of these is a refund in hand, as the live site holds it, not one left behind.
 */
export async function readRefundKeysStillToSend(tx: Tx, paymentId: string): Promise<Set<string>> {
  const rows = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: OPERATION_SELECT });
  return new Set(rows.filter((row) => isOpenCardRefundOperationStatus(row.status))
    .flatMap((row) => slicesSent(row).slices.flatMap(({ slice, attemptKey }) => (slice.madeRefundId ? [] : [attemptKey]))));
}

/**
 * WHAT THE APP'S RECORDS SAY AND THE JOURNAL, WITH ALL OF THIS POSTED, DOES NOT. The refund censuses compare only the
 * debts the journal holds, so one it never took on is on neither side of them and agrees at nothing. Each is a gap:
 *
 * - a card refund still to send whose debt is not in the journal: one raised again after Stripe failed the first, say;
 * - the part of a card refund, or the whole hand-back, the club kept, with no revenue posted for it;
 * - a late card payment the club kept, with no keep posted;
 * - a hand-back still to pay, with no debt posted for it;
 * - an approved appeal's card refund whose debt is not provable. Any other refund posts with no debt named and the
 *   booking still balances; an appeal's debt carries the goodwill the club gave, so without it the member would read as
 *   owing the money back.
 *
 * EXAMPLE. $60.00 went back to the card, Stripe failed it later, and a new row owes it again: $60.00 on the row, $0.00
 * in the journal. Without this the booking would read as ready, with the club "holding $60.00 more".
 */
export async function readRecordsNotInJournal(tx: Tx, input: { bookingId: string; paymentId: string }, held: BookingLedgerCensusRow["handBacks"]): Promise<BackPostDisagreement[]> {
  const { rows, closes, tasks } = await readMoneyBackRecords(tx, input);
  const gaps: BackPostDisagreement[] = [];
  const missing = (what: string, cents: number) => { if (cents > 0) gaps.push(figure(what, cents, 0)); };
  for (const row of rows.filter((each) => isOwedCardRefundOperation(each) && isOpenCardRefundOperationStatus(each.status))) {
    if (!held?.journalCardRefundKeys.has(row.idempotencyKey)) missing(`Card refund still to send on row ${row.id}`, cardRefundOperationUnmadeCents(row));
  }
  for (const row of rows.filter((each) => !isOpenCardRefundOperationStatus(each.status))) {
    const named = cardRefundObligationOfRecoveryKey(row);
    if (named?.kind !== "door" || named.ref.scope !== "refund-request") continue;
    if (!(await eventPosted(tx, memberMoneyEventKeys.refundObligation(named.ref.scope, named.ref.id)))) missing(`Goodwill refund of an approved appeal, on row ${row.id}`, row.amountCents);
  }
  for (const close of closes) {
    const keptCents = paidAnotherWayUnpaidCents(close);
    if (keptCents > 0 && !(await journalEventStands(tx, memberMoneyEventKeys.refundCloseOut(close.id)))) missing(`Part of a card refund the club kept, on record ${close.id}`, keptCents);
  }
  for (const task of tasks.filter((each) => each.status === "DISMISSED")) {
    if (task.lateCaptureApprovalIntentId && held?.keeps.get(task.lateCaptureApprovalIntentId) === false) missing(`Late card payment the club kept, on task ${task.id}`, task.amountCents ?? 0);
    const kept = task.dismissalOutcome === "CLUB_KEEPS" && postsHandBackDebt(task) && !isAppealHandBackTask(task);
    if (kept && !(await journalEventStands(tx, memberMoneyEventKeys.refundCloseOut(task.id)))) missing(`Hand-back the member declined, on task ${task.id}`, task.amountCents ?? 0);
  }
  for (const task of tasks.filter((each) => each.status === "OPEN" && postsHandBackDebt(each))) {
    if (!held?.debts.has(task.id)) missing(`Hand-back still to pay, on task ${task.id}`, task.amountCents ?? 0);
  }
  return gaps;
}
