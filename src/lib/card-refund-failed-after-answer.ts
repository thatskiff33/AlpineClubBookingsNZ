/**
 * ALP-1203 (`INV-PAY-190`): A HAND-MADE STRIPE REFUND FAILS AFTER AN OFFICER SAID WHICH CARD REFUND IT REPAID, OR AFTER A BANK PAYMENT
 * CLOSED A CARD REFUND WITHOUT THE CENTS IT HAD COUNTED THAT REFUND AS PAYING.
 *
 * The app acted on that answer: it closed the card refund, or sent only the rest of it. So the cents the refund had paid are owed
 * again, once, on a row of their own that an officer settles and the app never sends (`raised-officer-answered`). The marks of what is
 * owed stay, and what the app sent, or still has queued, is not touched. An answer that waited for another one had paid nothing yet, and its
 * card refund still reads as owed in full: whoever was told to wait is told the refund failed (`tellOfHeldRows`).
 *
 * A card refund that had closed before the answer is marked with nothing. What the refund had paid of it is what nothing explains of that
 * row once the refund has failed (`centsClosedUnexplained`), less what other refunds an officer named the row for still pay there.
 *
 * A closed one it is marked on may have been repaid twice by hand: an officer named it for another refund too, whose cents had nothing
 * left to pay there. Those cents pay it now, so before anything is read as owed they take over the failed refund's marks
 * (`handMarksToOthersNamed`): only what they leave is owed again, and the rest is once that refund fails too. So does what one named for
 * another row has to spare, once nothing else needs it (`card-refund-failed-spare.ts`).
 *
 * ALP-1286: a bank close left the refund's cents out of what the bank paid, whether or not an officer has said what the refund was for, and
 * whatever they have said since. So those are owed again too, once, on that same row, less whatever still pays them (`closedCountingOn`,
 * `raised-counted-at-close`). Not for the app's own refund: the row that sent it says what it paid (`findOwner`).
 *
 * ALP-1347: what an answer, a mark and a close say of one refund need not be all its failure leaves unpaid: the close can have counted
 * another in its place, or the payment held too little to ask the bank for more. So once all of that is decided, whatever of a hand-made
 * refund the open rows do not owe again is listed for each closed card refund now short of it (`shortOfClosedRows`).
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { cardRefundFailureAlreadyOwed, dashboardAnswerDelegate, liveDashboardAnswersOf } from "@/lib/card-refund-dashboard-answer-release";
import { centsClosedUnexplained } from "@/lib/card-refund-debt-still-paid";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { answeredPaidNone, debtsNamedByAnswers, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { centsLeftFor, slicesCountedAtClose } from "@/lib/card-refund-marks";
import { planPaidBy, raisedDebtKey, slicesPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { closedRowsMadeFor, debtsOfShort, shortOnceFailed, shortSinceBankClose } from "@/lib/card-refund-short-since-close";
import { cardRefundCarriedTo, readCardRefundBankCloses } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY, RECORDED_CARD_REFUND_ORDER_BY } from "@/lib/card-refund-tie-order";
import { debtsUnpaidSinceClose } from "@/lib/card-refund-told-since-close";
import { cardRefundPaymentBeforeFailure, cardRefundSliceFilledBy, CARD_REFUND_OPERATION_WHERE, isCountedCardRefund, isOpenCardRefundOperationStatus, openRowsOwingMore, recordedAfterClose, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { compareOrdinal } from "@/lib/ordinal-order";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { isRowOfFailedCardRefund } from "@/lib/payment-recovery-keys";
import { isUnmadeSlice, parseRefundAllocationPlan, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";

type AnsweredDebtRow = { id: string; idempotencyKey: string; status: string; attempts: number; lastError: string | null; allocationPlan: unknown };

export type FailedAfterAnswer =
  /** Owed again on a row of its own: each debt's paid slices keep their charge, cents and originating row. `countedAtClose`: some of it is what a bank close counted the refund as paying. */
  | { owes: "own-row"; slices: RefundAllocationSlice[]; countedAtClose?: true }
  /** It had paid nothing yet: the open card refund it was named for still owes it all. */
  | { owes: "named-row"; operationId: string }
  /** Its money was needed nowhere. */
  | { owes: "nothing" }
  /**
   * On a row that stopped: decided as any marked slice of one is. `slices`: what other refunds may pay of it first, though the row still
   * waits for another answer: that one could not put their cents on a debt that re-sends a failed refund.
   */
  | { owes: "its-slice"; slices: RefundAllocationSlice[] };

/** The refund that failed, as Stripe made it. */
type FailedRefund = { stripeRefundId: string; paymentTransactionId: string; amountCents: number };

/**
 * What a closed card refund took from a refund that no longer pays it (`cents`), and which of its debts those can be, in order
 * (`debtsUnpaidSinceClose`).
 */
type ClosedShort = { rowId: string; cents: number; debts: ReadonlyArray<{ amountCents: number; carriedDebt?: string }> };

/** The debt an officer's answer names for this refund, by its row; null where none does. */
const debtNamedFor = (answersBefore: readonly CardRefundLiveAnswerRow[], stripeRefundId: string) =>
  answersBefore.find((each) => each.stripeRefundId === stripeRefundId && each.answered && each.source === "officer")?.paymentRecoveryOperationId ?? null;

/**
 * What the failure of a refund leaves owing, by the answer that was live before it and the bank closes that counted on it; null where no
 * officer named a debt for it and no close is short of it. Pure. `closedShort`: the row it was named for, once closed, and each row such a
 * close counted it on. What the officer's answer leaves owing is placed first, and all of it together is never more than the refund was. Each
 * part says whose debt it is, a marked one too, so it is not taken for another card refund's money (`mayBeSameMoney`).
 */
export function failedAfterAnswer(
  rows: readonly AnsweredDebtRow[],
  answersBefore: readonly CardRefundLiveAnswerRow[],
  { stripeRefundId, paymentTransactionId, amountCents }: FailedRefund,
  closedShort: readonly ClosedShort[] = [],
): FailedAfterAnswer | null {
  const debtId = debtNamedFor(answersBefore, stripeRefundId);
  const paid: { row: AnsweredDebtRow; slice: RefundAllocationSlice; debt?: { carriedDebt?: string } }[] = rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ slice }) => ({ row, slice, debt: { carriedDebt: raisedDebtKey(row.idempotencyKey, slice) } })));
  /** Adds what this closed row is short of, and says how many cents that was. */
  const addShort = ({ rowId, cents: shortCents, debts }: ClosedShort): number => {
    const row = rows.find((each) => each.id === rowId);
    const short = row ? Math.max(0, Math.min(shortCents, amountCents - refundSliceCents(paid.map(({ slice }) => slice)))) : 0;
    let left = short;
    if (row) for (const { amountCents: most, ...debt } of [...debts, { amountCents: left }]) {
      const cents = Math.min(left, most);
      const same = paid.find((each) => each.debt?.carriedDebt !== undefined && each.debt.carriedDebt === debt.carriedDebt);
      if (same) same.slice.amountCents += cents;
      else if (cents > 0) paid.push({ row, slice: { paymentTransactionId, amountCents: cents }, debt });
      left -= cents;
    }
    return short;
  };

  if (debtId !== null) {
    const named = rows.find((row) => row.id === debtId);
    for (const short of closedShort) if (short.rowId === debtId) addShort(short);
    const [first, ...others] = paid;
    if (!first && named && isOpenCardRefundOperationStatus(named.status)) return { owes: "named-row", operationId: named.id };
    const isHeld = first !== undefined && refundsToCheckIn(first.row.lastError).length > 0;
    if (first && others.length === 0 && isPaymentRecoveryOperationExhausted(first.row) && (isHeld || !first.slice.cutFrom)) return { owes: "its-slice", slices: owedAgainByDebt(paid) };
  }
  const countedCents = closedShort.reduce((cents, short) => (short.rowId === debtId ? cents : cents + addShort(short)), 0);
  if (debtId === null && countedCents === 0) return null;
  if (paid.length === 0) return { owes: "nothing" };
  return { owes: "own-row", slices: owedAgainByDebt(paid), ...(countedCents > 0 ? { countedAtClose: true as const } : {}) };
}

/** The slices a failed refund's own row owes again: one for each it had paid, in that order (`slicesOwingAgain`), each on a key of its own. */
export const owedAgainByDebt = (paid: readonly { row: Pick<AnsweredDebtRow, "id">; slice: RefundAllocationSlice; debt?: { carriedDebt?: string } }[]): RefundAllocationSlice[] =>
  onOwnKeys(paid.map(({ row, slice, debt }) => ({ paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, madeByOperationId: row.id, ...debt })));

/** What the payment's card refunds are marked with this refund for, as a row raised for it would owe it. */
export async function slicesMarkedWith(tx: Prisma.TransactionClient, paymentId: string, stripeRefundId: string): Promise<RefundAllocationSlice[]> {
  const rows = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  return owedAgainByDebt(rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ slice }) => ({ row, slice }))));
}

/** The payment's card refunds and recorded refunds as they stand now that this refund has failed. */
async function paymentSinceFailure<P extends { id: string }>(tx: Prisma.TransactionClient, payment: P, answersBefore: readonly CardRefundLiveAnswerRow[], recoveryOperations: PaymentRecoveryOperation[], stripeRefundId?: string) {
  const recorded = await tx.paymentRefund.findMany({
    where: { paymentId: payment.id },
    orderBy: RECORDED_CARD_REFUND_ORDER_BY,
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true, stripeCreatedAt: true },
  });
  return { ...payment, recoveryOperations, refunds: recorded.map((each) => (each.stripeRefundId === stripeRefundId ? { ...each, status: "failed" } : each)), dashboardRefundAnswers: answersBefore };
}

/** Stands on a slice for a refund that takes no mark, only while its plan is worked out. */
const LATE = "late";

/** The refunds an officer named the row for that still count, and the cents of each that pay nothing yet (`centsLeftFor`). */
function othersNamedFor(payment: CardRefundOwedPaymentRow, row: { id: string; allocationPlan: unknown }) {
  const debtsNamed = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  return payment.refunds.filter((each) => isCountedCardRefund(each) && debtsNamed.get(each.stripeRefundId) === row.id).map((refund) => ({ refund, cents: centsLeftFor(payment.recoveryOperations, row, refund) }));
}

/** A slice the failed refund paid, which another can pay instead. One the close counted another refund on is that one's to pay, whatever was marked there since. */
const isHandedOver = (slice: RefundAllocationSlice, failedRefundId: string) =>
  slice.madeRefundId === failedRefundId && !slice.owedAgain && (slice.countedAtClose ?? failedRefundId) === failedRefundId;

const unmarked = (slice: RefundAllocationSlice): RefundAllocationSlice => {
  const rest = { ...slice };
  delete rest.madeRefundId;
  return rest;
};

/**
 * A row's plan once these cents pay what the failed refund is marked as paying there, oldest first; what they do not reach keeps its mark.
 * Cut as an answer cuts it, and null where they pay none of it. Every other slice is as it was. Pure.
 */
export function planPaidInstead(row: PaymentRecoveryOperation, failedRefundId: string, paying: readonly RepaidCents[]): RefundAllocationSlice[] | null {
  const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
  if (paying.length === 0 || !plan.some((slice) => isHandedOver(slice, failedRefundId))) return null;
  // Every other slice, which these cents do not pay, is marked so that they pass it by.
  const paid = planPaidBy({ ...row, allocationPlan: plan.map((slice) => (isHandedOver(slice, failedRefundId) ? unmarked(slice) : { ...slice, madeRefundId: slice.madeRefundId ?? row.id })) }, paying) ?? [];
  return paid.map((slice, index) => {
    const before = plan[index];
    if (before && !isHandedOver(before, failedRefundId)) return before;
    return isUnmadeSlice(slice) ? { ...slice, madeRefundId: failedRefundId } : slice;
  });
}

/**
 * A closed row's plan once the cents those others have left pay what the failed refund is marked as paying there; null
 * where they have none for it. What nothing explains of the row takes them first. One recorded after a bank payment closed the row takes
 * no mark, which would read as the member paid twice (`markedSincePaidByBank`): what it pays becomes what that close counted the failed
 * refund on, which another refund named for the row pays without one (`centsClosedUnexplained`).
 */
function planHandedToOthers(payment: Parameters<typeof centsClosedUnexplained>[0], row: PaymentRecoveryOperation, stripeRefundId: string, closes: Parameters<typeof centsClosedUnexplained>[2]): RefundAllocationSlice[] | null {
  let unexplained = centsClosedUnexplained(payment, row, closes);
  const paying = othersNamedFor(payment, row).flatMap(({ refund, cents }) => {
    const left = Math.max(0, cents - unexplained);
    unexplained = Math.max(0, unexplained - cents);
    const isLate = closes.bankCloses.has(row.id) && recordedAfterClose(row, refund.createdAt);
    return left > 0 && refund.paymentTransactionId ? [{ stripeRefundId: isLate ? LATE : refund.stripeRefundId, paymentTransactionId: refund.paymentTransactionId, cents: left }] : [];
  });
  return planPaidInstead(row, stripeRefundId, paying)?.map((slice) => (slice.madeRefundId === LATE ? { ...unmarked(slice), countedAtClose: stripeRefundId } : slice)) ?? null;
}

/**
 * Writes that on each closed row the failed refund is marked on, before the caller reads what its failure owes, and puts each of those
 * answers on the slice it now pays, which the journal posts from. False where a row was written meanwhile: nothing is decided, and the
 * caller's transaction does not commit. Runs under its Payment row lock.
 */
export async function handMarksToOthersNamed(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: string; amountCents: number; refundedAmountCents: number },
  answersBefore: readonly CardRefundLiveAnswerRow[],
  { stripeRefundId }: Pick<FailedRefund, "stripeRefundId">,
): Promise<boolean> {
  const debtsNamed = debtsNamedByAnswers(answersBefore);
  if (debtNamedFor(answersBefore, stripeRefundId) === null || debtsNamed.size < 2) return true;
  const rows: PaymentRecoveryOperation[] = await tx.paymentRecoveryOperation.findMany({ where: { paymentId: payment.id, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  const others = new Set([...debtsNamed].flatMap(([refundId, debtId]) => (refundId === stripeRefundId ? [] : [debtId])));
  const marked = rows.filter((row) => others.has(row.id) && !isOpenCardRefundOperationStatus(row.status) && slicesPaidBy(row.allocationPlan, stripeRefundId).length > 0);
  if (marked.length === 0 || cardRefundFailureAlreadyOwed(rows, stripeRefundId)) return true;
  const since = await paymentSinceFailure(tx, payment, answersBefore, rows, stripeRefundId);
  const closes = { carriedTo: await cardRefundCarriedTo(tx, rows), ...(await readCardRefundBankCloses(tx, marked.map(({ id }) => id))) };
  for (const row of marked) {
    const plan = planHandedToOthers(since, row, stripeRefundId, closes);
    if (!plan) continue;
    if (!(await writeAnsweredPlan(tx, row, plan))) return false;
    for (const [refundId, debtId] of debtsNamed) {
      const [slice] = debtId === row.id && refundId !== stripeRefundId ? slicesPaidBy(plan, refundId) : [];
      if (slice) await dashboardAnswerDelegate(tx)?.updateMany({ where: { stripeRefundId: refundId, undoneAt: null, answered: true, paymentRecoveryOperationId: row.id, sliceIndex: null }, data: { sliceIndex: slice.sliceIndex } });
    }
  }
  return true;
}

/**
 * The rows a bank payment closed without the cents it counted this refund as paying (ALP-1286): those whose close named it on a slice
 * (`countedAtClose`), else, where the row keeps no plan or an earlier release closed it, the one its amount had filled before it failed.
 * That is read as though nobody had answered: whatever an officer has said of it since, the close had counted it by its amount.
 */
async function closedCountingOn(tx: Prisma.TransactionClient, rows: readonly PaymentRecoveryOperation[], before: CardRefundOwedPaymentRow, stripeRefundId: string): Promise<PaymentRecoveryOperation[]> {
  const closed = rows.filter((row) => !isOpenCardRefundOperationStatus(row.status));
  const said = closed.filter((row) => slicesCountedAtClose(row, stripeRefundId).length > 0);
  if (said.length > 0) return said;
  const unanswered = { ...before, dashboardRefundAnswers: before.dashboardRefundAnswers.filter((answer) => answer.stripeRefundId !== stripeRefundId) };
  const filledId = cardRefundSliceFilledBy(unanswered, stripeRefundId)?.operation.id;
  const filled = closed.filter((row) => row.id === filledId);
  if (filled.length === 0) return [];
  const { bankCloses } = await readCardRefundBankCloses(tx, filled.map(({ id }) => id));
  return filled.filter((row) => bankCloses.has(row.id));
}

const countedAtItsClose = (row: { allocationPlan: unknown }) => (parseRefundAllocationPlan(row.allocationPlan) ?? []).some((slice) => slice.countedAtClose);

/**
 * `INV-SSOT`: the cents a closed row is short of. A bank close that named what it counted says it all in cents. Otherwise it is what nothing
 * explains of the row, less what other refunds an officer named it for have left, which pay there first. `owesItsMarks`: a refund whose
 * marks there the caller owes again by themselves.
 */
function centsShortOf(payment: Parameters<typeof shortSinceBankClose>[0], row: PaymentRecoveryOperation, closes: Parameters<typeof shortSinceBankClose>[2], owesItsMarks?: string): number {
  const short = countedAtItsClose(row) ? shortSinceBankClose(payment, row, closes, owesItsMarks) : null;
  return Math.max(0, short?.cents ?? othersNamedFor(payment, row).reduce((left, other) => left - other.cents, centsClosedUnexplained(payment, row, closes)));
}

/** `failedAfterAnswer` as the failed-later writer asks it, in its transaction and under its Payment row lock; null too where a row owes the failure already. */
export async function readFailedAfterAnswer(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: string; amountCents: number; refundedAmountCents: number },
  answersBefore: readonly CardRefundLiveAnswerRow[],
  /** `isAppsOwn`: the app made it for this booking, so with no officer's answer nothing here is read: the row that sent it decides. */
  { isAppsOwn, ...refund }: FailedRefund & { isAppsOwn: boolean },
  /** The payment before any refund this delivery reports failed did (`debtsUnpaidSinceClose`). */
  before?: CardRefundOwedPaymentRow,
): Promise<FailedAfterAnswer | null> {
  const debtId = debtNamedFor(answersBefore, refund.stripeRefundId);
  if (isAppsOwn && debtId === null) return null;
  const recoveryOperations: PaymentRecoveryOperation[] = await tx.paymentRecoveryOperation.findMany({ where: { paymentId: payment.id, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  if (cardRefundFailureAlreadyOwed(recoveryOperations, refund.stripeRefundId)) return null;
  const named = recoveryOperations.find((row) => row.id === debtId);
  const isNamedOpen = named !== undefined && isOpenCardRefundOperationStatus(named.status);
  if (isNamedOpen) {
    const byAnswer = failedAfterAnswer(recoveryOperations, answersBefore, refund);
    if (byAnswer?.owes === "named-row" || byAnswer?.owes === "its-slice") return byAnswer;
  }
  const since = await paymentSinceFailure(tx, payment, answersBefore, recoveryOperations, refund.stripeRefundId);
  const counting = await closedCountingOn(tx, recoveryOperations, cardRefundPaymentBeforeFailure(before ?? since, refund.stripeRefundId), refund.stripeRefundId);
  const closed = [...(named && !isNamedOpen ? [named] : []), ...counting.filter((row) => row !== named)];
  if (closed.length === 0) return failedAfterAnswer(recoveryOperations, answersBefore, refund);
  const closes = { carriedTo: await cardRefundCarriedTo(tx, recoveryOperations), ...(await readCardRefundBankCloses(tx, closed.map(({ id }) => id))) };
  const closedShort = closed.map((row) => {
    return { rowId: row.id, cents: centsShortOf(since, row, closes, refund.stripeRefundId), debts: debtsUnpaidSinceClose(since, row, refund.stripeRefundId, before) };
  });
  return failedAfterAnswer(recoveryOperations, answersBefore, refund, closedShort);
}

/** The payment as its rows and recorded refunds stand now. `answers`: those live before the refund it is asked about failed. */
export async function paymentAsItStands(tx: Prisma.TransactionClient, paymentId: string, answers: readonly CardRefundLiveAnswerRow[]) {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, status: true, amountCents: true, refundedAmountCents: true } });
  const rows: PaymentRecoveryOperation[] = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  return paymentSinceFailure(tx, payment, answers, rows);
}
type PaymentAsItStands = Awaited<ReturnType<typeof paymentAsItStands>>;

/** The payment as it would stand had none of these refunds failed. */
const withRefundsCounted = (payment: PaymentAsItStands, stripeRefundIds: readonly string[]) => ({
  ...payment, ...stripeRefundIds.reduce<CardRefundOwedPaymentRow>(cardRefundPaymentBeforeFailure, payment), recoveryOperations: payment.recoveryOperations.filter((row) => !stripeRefundIds.some((id) => isRowOfFailedCardRefund(row, id))),
});

/** What the open rows owe more of in `since` than in `before`, had none of these refunds failed then. */
export const openRowsOwingMoreOnceFailed = (before: PaymentAsItStands, since: PaymentAsItStands, stripeRefundIds: readonly string[]) => openRowsOwingMore(withRefundsCounted(before, stripeRefundIds), since);

/**
 * What of a failed refund no open row owes again, of what the open rows owe more of since its decision (`owingMore`). `ofDelivery`: what each
 * owes more of for every refund that failed with it. Two refunds can each read as the one an open row counted, so its cents come off once
 * between them, and what this one takes is taken off the map. The refund's own row is not on it: that one owes only this refund.
 */
export function centsOnNoOpenRow({ amountCents }: Pick<FailedRefund, "amountCents">, owingMore: ReadonlyArray<{ operationId: string; cents: number }>, ofDelivery: Map<string, number>): number {
  return owingMore.reduce((left, { operationId, cents }) => {
    const unclaimed = ofDelivery.get(operationId) ?? cents;
    const takes = Math.min(left, cents, unclaimed);
    if (ofDelivery.has(operationId)) ofDelivery.set(operationId, unclaimed - takes);
    return left - takes;
  }, amountCents);
}

/** The debts of a row those cents can be: those its close names first, then what it never marked as paid, from the back, as a bank payment pays from the front (`stillOwedRestSlices`). */
function debtsLeftUnpaid(payment: PaymentAsItStands, row: PaymentRecoveryOperation, stripeRefundId: string) {
  const named = debtsUnpaidSinceClose(payment, row, stripeRefundId);
  const unmade = named.length > 0 ? [] : (parseRefundAllocationPlan(row.allocationPlan) ?? []).filter(isUnmadeSlice).reverse();
  return [...named, ...unmade.map((slice) => ({ amountCents: slice.amountCents, carriedDebt: raisedDebtKey(row.idempotencyKey, slice) }))];
}

/**
 * The payment without the answers that a refund paid none of the debts, for each that a closed row counted when it closed. An officer is told
 * to answer so where that row used the refund up (`paidClosedDebts`), so while it stands it pays there as it did: that row is not short of it,
 * and another refund's failure is not put down to it. One that has failed pays nowhere, whatever was said of it.
 */
function withPaidNoneWhereCounted(payment: PaymentAsItStands): PaymentAsItStands {
  const closed = payment.recoveryOperations.filter((row) => !isOpenCardRefundOperationStatus(row.status));
  const wasCounted = (id: string) => closed.some((row) => slicesCountedAtClose(row, id).length > 0);
  return { ...payment, dashboardRefundAnswers: payment.dashboardRefundAnswers.filter((answer) => !(answeredPaidNone(answer) && wasCounted(answer.stripeRefundId))) };
}

/**
 * ALP-1347: THE ONE RULE FOR WHAT A HAND-MADE REFUND'S FAILURE LEAVES ON NO LIST. Asked once every refund the delivery reports failed has been
 * decided. `mostCents` (`centsOnNoOpenRow`) is owed for each closed card refund short of it now, oldest first. A row a bank payment closed
 * is asked what it is short of, less `spareFor`: what refunds an officer named for other card refunds have over, which pays there. One that
 * nothing says a bank closed is asked only what the failure of `failedIds` took from it: nothing else says what was paid of it. Each slice
 * names its debt where the row keeps a plan, so it is not taken for another card refund's money (`mayBeSameMoney`).
 */
export async function shortOfClosedRows(
  tx: Prisma.TransactionClient,
  { paymentId, answers, refund, mostCents, failedIds, spareFor }: {
    paymentId: string; answers: readonly CardRefundLiveAnswerRow[]; refund: FailedRefund; mostCents: number; failedIds: readonly string[];
    /** By refund, the cents those have over were these slices owed again (`spareForFailedRefund`). */
    spareFor: (slices: readonly RefundAllocationSlice[]) => Promise<ReadonlyMap<string, number>>;
  },
): Promise<RefundAllocationSlice[]> {
  if (mostCents <= 0) return [];
  const since = withPaidNoneWhereCounted(await paymentAsItStands(tx, paymentId, answers));
  const closed = since.recoveryOperations.filter((row) => !isOpenCardRefundOperationStatus(row.status));
  if (closed.length === 0) return [];
  // Whatever an officer has said of it since, such a close can have counted the refund by its amount (`closedCountingOn`). So each is read both ways.
  const counted = withRefundsCounted(since, failedIds);
  const unanswered = { ...counted, dashboardRefundAnswers: counted.dashboardRefundAnswers.filter((answer) => !failedIds.includes(answer.stripeRefundId)) };
  const closes = { carriedTo: await cardRefundCarriedTo(tx, since.recoveryOperations), ...(await readCardRefundBankCloses(tx, closed.map(({ id }) => id))) };
  const short = closed.map((row) => ({ row, cents: Math.max(0, centsShortOf(since, row, closes) - (closes.bankCloses.has(row.id) ? 0 : Math.min(...[counted, unanswered].map((payment) => centsShortOf(payment, row, closes))))) })).filter(({ cents }) => cents > 0);
  const owed = (each: typeof short) =>
    owedAgainByDebt(each.flatMap(({ row, cents }) => debtsOfShort(cents, debtsLeftUnpaid(since, row, refund.stripeRefundId)).map(({ amountCents, debt }) => ({ row, slice: { paymentTransactionId: refund.paymentTransactionId, amountCents }, debt }))));
  const byBank = short.filter(({ row }) => closes.bankCloses.has(row.id));
  const spare = new Map(byBank.length > 0 ? await spareFor(owed(byBank)) : []);
  // The row whose close counted a refund has what that one has over first.
  for (const isCounted of [true, false]) for (const each of byBank) for (const [refundId, cents] of spare) {
    if (isCounted && slicesCountedAtClose(each.row, refundId).length === 0) continue;
    const pays = Math.min(cents, each.cents);
    each.cents -= pays;
    spare.set(refundId, cents - pays);
  }
  let left = mostCents;
  return owed(short.map(({ row, cents }) => {
    const takes = Math.min(left, cents);
    left -= takes;
    return { row, cents: takes };
  }));
}

/**
 * What a refund of the app's own that has failed leaves owing of a card refund a bank payment closed (`shortOnceFailed`), as the failed-later
 * writer raises it: a slice for each debt it is short of, held for a person; or, short of nothing, the open rows that owe some of it. Null
 * where the cents do not say. `filledId`: the row its amount had counted it on.
 */
export async function readShortOnceFailed(
  tx: Prisma.TransactionClient,
  payment: Parameters<typeof closedRowsMadeFor>[0],
  refund: Parameters<typeof closedRowsMadeFor>[2],
  { senderIds, filledId, carriedTo, alsoFailing }: { senderIds: readonly string[]; filledId: string | undefined; carriedTo: ReadonlyMap<string, PaymentRecoveryOperation[]>; alsoFailing: ReadonlySet<string> },
) {
  const madeFor = closedRowsMadeFor(payment, senderIds, refund);
  if (madeFor.length === 0) return null;
  const countedOn = payment.recoveryOperations.find((row) => row.id === filledId && !isOpenCardRefundOperationStatus(row.status));
  const closes = { carriedTo, ...(await readCardRefundBankCloses(tx, [...madeFor, ...(countedOn ? [countedOn] : [])].map(({ id }) => id))) };
  const now = shortOnceFailed(payment, refund, madeFor, countedOn, closes, alsoFailing);
  if (now === null) return null;
  const [first] = now.short;
  if (!first) return { madeBy: null, owedOn: now.owedOn, movedDebt: "still-owed" as const, isOwedInFull: true as const };
  const debts = now.short.flatMap(({ row, cents }) => debtsOfShort(cents, debtsUnpaidSinceClose(payment, row, refund.id)).map(({ amountCents, debt }) => ({ row, slice: { paymentTransactionId: refund.paymentTransactionId, amountCents }, debt })));
  return { madeBy: first.row.id, owedOn: [], movedDebt: "paid-another-way" as const, severalDebts: owedAgainByDebt(debts) };
}

type ReportedRefund = { id: string; metadata?: Record<string, string> | null };

/** Whether the app made this refund for this booking: one made by hand in the Stripe dashboard names no booking. */
export const isAppsOwnRefund = (refund: ReportedRefund, bookingId: string) => refund.metadata?.bookingId === bookingId;

/**
 * The refunds one delivery reports failed, in the order each is decided. One a bank close counted on owes only what no other failure here
 * owes of that debt, and one an officer named a debt for only what neither does (`readFailedAfterAnswer`). So the app's own come first,
 * then those made by hand, then those an officer named a debt for. Alike in that, by refund id, so the same failures always give the same rows.
 */
export async function inDecisionOrder<S extends { refund: ReportedRefund }>(tx: Prisma.TransactionClient, paymentId: string, seen: readonly S[]): Promise<S[]> {
  if (seen.length < 2) return [...seen];
  const named = debtsNamedByAnswers(await liveDashboardAnswersOf(tx, paymentId));
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } });
  const place = ({ refund }: S) => (named.has(refund.id) ? 2 : payment && isAppsOwnRefund(refund, payment.bookingId) ? 0 : 1);
  return [...seen].sort((left, right) => place(left) - place(right) || compareOrdinal(left.refund.id, right.refund.id));
}
