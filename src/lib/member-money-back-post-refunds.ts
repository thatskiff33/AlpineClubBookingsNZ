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
 */
import type { Prisma } from "@prisma/client";

import { figure } from "@/lib/booking-ledger-back-post-outcome";
import type { BackPostDisagreement } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { handBackKey } from "@/lib/booking-ledger-posting-keys";
import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { handBackWithdrawal, postsHandBackDebt } from "@/lib/manual-refund-task-hand-back-population";
import { closeKeysOf, isCardRefundPaidAnotherWayTask, isRefundRequestHandBackTask, paidAnotherWayUnpaidCents } from "@/lib/manual-refund-task-settlement-rules";
import { memberMoneyEventKeys, reconcileMadeRefundReservations } from "@/lib/member-money";
import {
  cardRefundObligationOfRecoveryKey,
  eventPosted,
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
  for (const { row, obligation } of provable) {
    const { senderKeyPrefix, slices } = recoveryRowSlices(row);
    for (const { slice, attemptKey } of slices) {
      const refund = slice.madeRefundId && recordedRefundIds.has(slice.madeRefundId) && !answered.has(slice.madeRefundId) ? refunds.get(slice.madeRefundId) : undefined;
      if (!refund) continue;
      await reserveCardRefundSlice(tx, on(stripeMadeAt(refund)), { paymentId: input.paymentId, obligation, attemptKey, senderKeyPrefix,
        paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, planAttemptKeys: slices.map((each) => each.attemptKey) });
    }
  }
  const [first] = refunds.values();
  if (!first) return;
  // Each refund takes its own record's day, and so does its answer: staff's for one made in Stripe, the refund's for ours.
  const answeredOn = new Map([...refunds].map(([id, refund]) => [id, stripeMadeAt(refund)]));
  for (const answer of answers) answeredOn.set(answer.stripeRefundId, answer.undoneAt ?? answer.createdAt);
  await reconcileMadeRefundReservations(tx, on(stripeMadeAt(first)), input.paymentId, { answeredOn });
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
}): Promise<{ byHandCents: number }> {
  const { bookingId } = input;
  /** Cents posted as paid from the bank by this run: the app did not keep which of its hand-backs were cash. */
  let byHandCents = 0;
  for (const task of input.tasks) {
    const amountCents = task.amountCents ?? 0;
    // What went back by hand is what the old ledger's own line for the task says; with no line it went another way.
    const paidCents = input.paidCentsOf.get(handBackKey(task.id)) ?? 0;
    const pay = async (at: Date) => {
      const posted = await postHandBackPayment(tx, on(at), { bookingId, taskId: task.id, cents: paidCents, account: "BANK",
      fundingTransactionIds: input.fundingTransactionIds, actorMemberId: task.completedByMemberId, debtorRead: "booking-row" });
      if (posted > 0) byHandCents += paidCents;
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
    const concession = isRefundRequestHandBackTask(task);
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

/** The payment's card refund rows, oldest raised first, and the booking's tasks on it with its "Paid another way" closes apart. */
async function readMoneyBackRecords(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }) {
  const rows = (await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: OPERATION_SELECT })).sort(compareCardRefundOperations);
  const all = await tx.manualRefundTask.findMany({ where: { bookingId, paymentId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: TASK_SELECT });
  return { rows, closes: all.filter(isCardRefundPaidAnotherWayTask), tasks: all.filter((task) => !isCardRefundPaidAnotherWayTask(task)) };
}

/** Post everything the booking gave back, once its charges and its receipts are in the journal. */
export async function postMoneyBackHistory(tx: Tx, journal: BookingJournalContext, input: { bookingId: string; paymentId: string }): Promise<{ byHandCents: number }> {
  const on = (at: Date) => journalOnDay(journal, at);
  const { bookingId, paymentId } = input;
  const { rows, closes, tasks } = await readMoneyBackRecords(tx, input);
  const bankLines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT", kind: "BANK_REFUND", reversesLineId: null, reversedBy: null }, select: { postingKey: true, amountCents: true } });
  // The money rows a hand-back's completion took it from: those that say some of theirs went back, oldest first as it took them.
  const funding = await tx.paymentTransaction.findMany({ where: { paymentId, refundedAmountCents: { gt: 0 } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true } });

  await postCardRefunds(tx, on, { bookingId, paymentId, rows, closes });
  await postCloses(tx, on, { bookingId, rows, closes });
  return postHandBacks(tx, on, { bookingId, paymentId, tasks,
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
    .flatMap((row) => recoveryRowSlices(row).slices.flatMap(({ slice, attemptKey }) => (slice.madeRefundId ? [] : [attemptKey]))));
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
    const kept = task.dismissalOutcome === "CLUB_KEEPS" && postsHandBackDebt(task) && !isRefundRequestHandBackTask(task);
    if (kept && !(await journalEventStands(tx, memberMoneyEventKeys.refundCloseOut(task.id)))) missing(`Hand-back the member declined, on task ${task.id}`, task.amountCents ?? 0);
  }
  for (const task of tasks.filter((each) => each.status === "OPEN" && postsHandBackDebt(each))) {
    if (!held?.debts.has(task.id)) missing(`Hand-back still to pay, on task ${task.id}`, task.amountCents ?? 0);
  }
  return gaps;
}
