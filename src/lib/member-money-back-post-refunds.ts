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
 * report says. Nothing is matched by amount or by time.
 *
 * EXAMPLE. A cancelled booking's row says $60.00 is owed to the card, and marks
 * refund `re_1` as the one that sent it: a $60.00 debt, paid by `re_1`. Had the
 * row marked no refund, `re_1` would post as $60.00 back to the card with no
 * debt named.
 */
import type { Prisma } from "@prisma/client";

import { handBackKey } from "@/lib/booking-ledger-posting-keys";
import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { postsHandBackDebt } from "@/lib/manual-refund-task-hand-back-population";
import { closeKeysOf, isCardRefundPaidAnotherWayTask, isRefundRequestHandBackTask, paidAnotherWayUnpaidCents } from "@/lib/manual-refund-task-settlement-rules";
import { reconcileMadeRefundReservations } from "@/lib/member-money";
import {
  cardRefundObligationOfRecoveryKey,
  isBookingJournalInactive,
  postHandBackCloseOut,
  postHandBackObligation,
  postHandBackPayment,
  postPaidAnotherWayClose,
  postRefundObligation,
  receiptFactContext,
  recoveryRowSlices,
  refundDebtEverPosted,
  reserveCardRefundSlice,
  resolveCardRefundObligation,
  withdrawRefundObligation,
  type BookingJournalContext,
  type CardRefundObligationRef,
} from "@/lib/member-money/doors";
import { CARD_REFUND_OPERATION_WHERE, cardRefundOperationUnmadeCents, isOpenCardRefundOperationStatus, stripeMadeAt } from "@/lib/open-card-refund-owed";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";

type Tx = Prisma.TransactionClient;

const OPERATION_SELECT = {
  id: true, type: true, status: true, idempotencyKey: true, bookingId: true, paymentId: true, paymentIntentId: true,
  amountCents: true, stripeKeyPrefix: true, allocationPlan: true, createdAt: true,
} as const satisfies Prisma.PaymentRecoveryOperationSelect;
export type HistoryRefundRow = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof OPERATION_SELECT }>;

const TASK_SELECT = {
  id: true, kind: true, status: true, occurrenceKey: true, amountCents: true, raisedAmountCents: true, reason: true, paymentId: true,
  partPaymentReviewPaymentId: true, dismissalOutcome: true, settledAsCreditId: true, createdAt: true, completedAt: true, completedByMemberId: true,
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

/** Why a booking's money given back cannot be dated, so the booking is left out. */
export class HistoryDateUnknown extends Error {}

const completedAt = (task: HistoryTask, what: string): Date => {
  if (!task.completedAt) throw new HistoryDateUnknown(`nothing stored says when ${what} ${task.id} was completed`);
  return task.completedAt;
};

/** Card refunds: each provable debt, then the refunds Stripe made of it, then every other refund with no debt named. */
async function postCardRefunds(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; paymentId: string; rows: readonly HistoryRefundRow[]; closes: readonly HistoryClose[];
}): Promise<void> {
  const refunds = new Map((await tx.paymentRefund.findMany({ where: { paymentId: input.paymentId },
    select: { stripeRefundId: true, status: true, stripeCreatedAt: true, createdAt: true } })).map((refund) => [refund.stripeRefundId, refund]));
  const recordedRefundIds = new Set([...refunds.values()].filter((refund) => isRecordedRefundStatus(refund.status)).map((refund) => refund.stripeRefundId));
  // A refund staff made in Stripe is applied by its own answer (`postCardRefundCash`), never by a reservation of ours.
  const answers = await tx.cardRefundDashboardAnswer.findMany({ where: { paymentId: input.paymentId, answered: true }, select: { stripeRefundId: true, createdAt: true } });
  const answered = new Set(answers.map((answer) => answer.stripeRefundId));

  const provable: Array<{ row: HistoryRefundRow; obligation: CardRefundObligationRef }> = [];
  for (const row of input.rows) {
    const named = cardRefundObligationOfRecoveryKey(row);
    if (named?.kind !== "door" || accountedDebtCents(row, { rows: input.rows, closes: input.closes, recordedRefundIds }) !== row.amountCents) continue;
    const { scope, id } = named.ref;
    // A debt a door posted, live or withdrawn since, is that door's: history adds nothing to it.
    if (!(await refundDebtEverPosted(tx, scope, id))) {
      // An approved appeal's debt carries its concession, as its door posts it (`refund-requests/[id]/route.ts`).
      await postRefundObligation(tx, on(row.createdAt), { bookingId: input.bookingId, scope, id, amountCents: row.amountCents, origin: "APP", debtorRead: "booking-row",
        ...(scope === "refund-request" ? { concession: true } : {}) });
    }
    let owing: HistoryRefundRow | undefined = row;
    while (owing) {
      provable.push({ row: owing, obligation: { scope, id } });
      const close: HistoryClose | undefined = closeOf(owing, input.closes);
      owing = close ? carriedRowOf(close, input.rows) : undefined;
    }
  }
  for (const { row, obligation } of provable) {
    const { senderKeyPrefix, slices } = recoveryRowSlices(row);
    for (const { slice, attemptKey } of slices) {
      const refund = slice.madeRefundId && recordedRefundIds.has(slice.madeRefundId) && !answered.has(slice.madeRefundId) ? refunds.get(slice.madeRefundId) : undefined;
      if (!refund) continue;
      await reserveCardRefundSlice(tx, on(stripeMadeAt(refund)), { paymentId: input.paymentId, obligation, attemptKey, senderKeyPrefix,
        paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, planAttemptKeys: slices.map((each) => each.attemptKey) });
    }
  }
  // Each refund is dated by its own record; the context's day is only for the answer to one made in Stripe.
  const lastAnswer = answers.reduce<Date | null>((latest, { createdAt }) => (latest === null || createdAt > latest ? createdAt : latest), null);
  const anyRefund = [...refunds.values()][0];
  const day = lastAnswer ?? (anyRefund ? stripeMadeAt(anyRefund) : null);
  if (day) await reconcileMadeRefundReservations(tx, on(day), input.paymentId);
}

/** "Paid another way" closes: what the treasurer paid by bank, against the closed row's debt where that is in the journal. */
async function postCloses(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; rows: readonly HistoryRefundRow[]; closes: readonly HistoryTask[];
}): Promise<void> {
  for (const row of input.rows) {
    const close = closeOf(row, input.closes);
    if (!close?.amountCents || !close.completedByMemberId) continue; // the refund census then lists a close with no event
    const at = completedAt(close, "refund closed as paid another way");
    const keptCents = paidAnotherWayUnpaidCents(close);
    const carriedCents = carriedRowOf(close, input.rows)?.amountCents ?? 0;
    const { slices } = recoveryRowSlices(row);
    const unmade = slices.filter(({ slice }) => !slice.madeRefundId);
    await postPaidAnotherWayClose(tx, on(at), {
      bookingId: input.bookingId,
      debts: [{ obligation: await resolveCardRefundObligation(tx, row), amountCents: close.amountCents, restCents: keptCents + carriedCents }],
      recordId: close.id, amountCents: close.amountCents, restCents: keptCents + carriedCents,
      rest: carriedCents > 0 ? "still-owed" : keptCents > 0 ? "club-keeps" : null,
      attemptKeys: [row.idempotencyKey, ...unmade.map(({ attemptKey }) => attemptKey)],
      transactionIds: [...new Set(unmade.map(({ slice }) => slice.paymentTransactionId))],
      closedAt: at, actorMemberId: close.completedByMemberId,
    });
  }
}

/** Bank and cash hand-backs: the debt when it was raised, then how it ended. */
async function postHandBacks(tx: Tx, on: (at: Date) => BookingJournalContext, input: {
  bookingId: string; paymentId: string; tasks: readonly HistoryTask[]; paidCentsOf: ReadonlyMap<string, number>; fundingTransactionIds: readonly string[];
}): Promise<void> {
  const { bookingId } = input;
  for (const task of input.tasks) {
    const amountCents = task.amountCents ?? 0;
    // What went back by hand is what the old ledger's own line for the task says; with no line it went another way.
    const paidCents = input.paidCentsOf.get(handBackKey(task.id)) ?? 0;
    const pay = async (at: Date) => postHandBackPayment(tx, on(at), { bookingId, taskId: task.id, cents: paidCents, account: "BANK",
      fundingTransactionIds: input.fundingTransactionIds, actorMemberId: task.completedByMemberId, debtorRead: "booking-row" });
    if (task.kind === "EDIT_FINANCIAL_REVIEW") {
      if (task.status !== "COMPLETED" || paidCents <= 0) continue;
      const at = completedAt(task, "review");
      if (!(await refundDebtEverPosted(tx, "review", task.id))) {
        await postRefundObligation(tx, on(at), { bookingId, scope: "review", id: task.id, amountCents: paidCents, origin: "OFFICER",
          actorMemberId: task.completedByMemberId, debtorRead: "booking-row", reason: "Refund owed, paid back by hand" });
      }
      await pay(at);
      continue;
    }
    if (!postsHandBackDebt(task) || amountCents <= 0) continue;
    const asCredit = task.settledAsCreditId !== null;
    if (task.status === "COMPLETED" && !asCredit && paidCents <= 0) continue;
    const concession = isRefundRequestHandBackTask(task);
    if (!(await refundDebtEverPosted(tx, "hand-back", task.id))) {
      await postHandBackObligation(tx, on(task.createdAt), { bookingId, taskId: task.id, amountCents, origin: "APP", debtorRead: "booking-row", ...(concession ? { concession } : {}) });
      const dismissed = task.status === "DISMISSED";
      if (dismissed && task.dismissalOutcome === "CLUB_KEEPS" && !concession && task.completedByMemberId) {
        await postHandBackCloseOut(tx, on(completedAt(task, "hand-back")), { bookingId, taskId: task.id, paymentId: input.paymentId, amountCents, actorMemberId: task.completedByMemberId });
      } else if (dismissed || asCredit) {
        await withdrawRefundObligation(tx, on(completedAt(task, "hand-back")), { bookingId, scope: "hand-back", id: task.id, actorMemberId: task.completedByMemberId,
          reason: asCredit ? "Hand-back given as account credit instead" : "Hand-back dismissed: nothing is owed", senderKeyPrefix: `hand-back-dismiss:${task.id}` });
      }
    }
    if (task.status === "COMPLETED" && !asCredit) await pay(completedAt(task, "hand-back"));
  }
}

/** Post everything the booking gave back, once its charges and its receipts are in the journal. */
export async function postMoneyBackHistory(tx: Tx, journal: BookingJournalContext, input: { bookingId: string; paymentId: string }): Promise<void> {
  const on = (at: Date): BookingJournalContext => (isBookingJournalInactive(journal) ? journal : receiptFactContext(journal, at));
  const { bookingId, paymentId } = input;
  const rows = (await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: OPERATION_SELECT })).sort(compareCardRefundOperations);
  const tasks = (await tx.manualRefundTask.findMany({ where: { bookingId, paymentId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: TASK_SELECT }));
  const closes = tasks.filter(isCardRefundPaidAnotherWayTask);
  const bankLines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT", kind: "BANK_REFUND", reversesLineId: null, reversedBy: null }, select: { postingKey: true, amountCents: true } });
  // The money rows a hand-back's completion took it from: those that say some of theirs went back, oldest first as it took them.
  const funding = await tx.paymentTransaction.findMany({ where: { paymentId, refundedAmountCents: { gt: 0 } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } });

  await postCardRefunds(tx, on, { bookingId, paymentId, rows, closes });
  await postCloses(tx, on, { bookingId, rows, closes });
  await postHandBacks(tx, on, { bookingId, paymentId, tasks: tasks.filter((task) => !isCardRefundPaidAnotherWayTask(task)),
    paidCentsOf: new Map(bankLines.flatMap((line) => (line.postingKey ? [[line.postingKey, -line.amountCents] as const] : []))),
    fundingTransactionIds: funding.map((row) => row.id) });
}
