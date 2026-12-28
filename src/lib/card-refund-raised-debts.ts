/**
 * ALP-1203 (`INV-PAY-190`): WHOSE DEBTS THE ROW RAISED FOR A FAILED REFUND OWES (`card_refund_failed_later_<refund>`, #4104).
 *
 * One hand-made refund can have paid several card refunds, and one row owes them all again. It keeps a slice for each slice that
 * refund was marked on, in the order of those marks (`failedAfterAnswer`), naming the row it came off (`madeByOperationId`). So the
 * first slice alone never says whose the row is: whoever follows a debt to it, or shows what one card refund still owes, asks here.
 * An answer can later cut a slice of the raised row too: its pieces are still that one debt. Pure.
 */
import { slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { failedLaterRefundMaker, parseRefundAllocationPlan, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";

type PlanRow = { id: string; allocationPlan: unknown };
type RaisedRow = PlanRow & { idempotencyKey: string; amountCents: number };

/**
 * Which slices of the raised row owe again what the failed refund had paid of this slice of its maker. A row that names no maker, or
 * another one, was raised before a refund could pay several debts: its first slice is the debt.
 */
export function slicesOwingAgain(raised: PlanRow, maker: PlanRow, refundId: string, sliceIndex: number): number[] {
  const debts = new Map<string, number[]>();
  (parseRefundAllocationPlan(raised.allocationPlan) ?? []).forEach((slice, index) => {
    if (slice.madeByOperationId !== maker.id) return;
    const debt = slice.cutFrom?.[0]?.stripeKey ?? `slice ${index}`;
    debts.set(debt, [...(debts.get(debt) ?? []), index]);
  });
  const owing = [...debts.values()];
  return owing[slicesPaidBy(maker.allocationPlan, refundId).findIndex((paid) => paid.sliceIndex === sliceIndex)] ?? owing[0] ?? [0];
}

/** One debt on a row: its cents, and the rows it came through, nearest first; none where no row of the app's owed it. */
export interface RaisedDebt {
  amountCents: number;
  makers: string[];
  /** The refund marked as paying it since. */
  madeRefundId?: string;
  /** That refund failed too: the row raised for it owes this debt now, and tells what became of it. */
  moved?: true;
}

/**
 * The debts a row owes: those a refund has paid since, then those that moved on with a refund that failed too, then those still on it.
 * So what card refunds made of the row counts from its front, and a bank payment from behind both (`centsMade`). A row no failed
 * refund raised is one debt that came through none.
 */
export function debtsOfRaisedRow(row: RaisedRow, { rows, payment }: { rows: readonly RaisedRow[]; payment: CardRefundOwedPaymentRow | undefined }): RaisedDebt[] {
  const makersOf = (from: RaisedRow, sliceIndex: number, through: readonly string[]): string[] => {
    const refundId = cardRefundFailedLaterRefundId(from.idempotencyKey);
    if (refundId === null) return [];
    const recorded = parseRefundAllocationPlan(from.allocationPlan)?.[sliceIndex]?.madeByOperationId;
    const makerId = recorded !== undefined ? recorded : failedLaterRefundMaker(payment, refundId, from.allocationPlan);
    const maker = rows.find((each) => each.id === makerId);
    if (makerId === null) return [];
    if (!maker || through.includes(makerId)) return [makerId];
    const cameOff = slicesPaidBy(maker.allocationPlan, refundId).find((paid) => slicesOwingAgain(from, maker, refundId, paid.sliceIndex).includes(sliceIndex));
    return [makerId, ...makersOf(maker, cameOff?.sliceIndex ?? 0, [...through, makerId])];
  };
  const plan = cardRefundFailedLaterRefundId(row.idempotencyKey) === null ? null : parseRefundAllocationPlan(row.allocationPlan);
  const raisedFor = new Set(rows.map((each) => cardRefundFailedLaterRefundId(each.idempotencyKey)));
  const debts = (plan ?? [{ amountCents: row.amountCents, madeRefundId: undefined }]).map(({ amountCents, madeRefundId }, index): RaisedDebt =>
    ({ amountCents, makers: makersOf(row, index, [row.id]), ...(madeRefundId ? { madeRefundId, ...(raisedFor.has(madeRefundId) ? { moved: true } : {}) } : {}) }));
  return [...debts.filter((debt) => debt.madeRefundId && !debt.moved), ...debts.filter((debt) => debt.moved), ...debts.filter((debt) => !debt.madeRefundId)];
}

/** What of these debts a refund paid since and still pays, and what moved on with one that failed too. */
export function centsMade(debts: readonly RaisedDebt[]): { paidCents: number; movedCents: number } {
  const sum = (of: readonly RaisedDebt[]) => of.reduce((cents, debt) => cents + debt.amountCents, 0);
  return { paidCents: sum(debts.filter((debt) => debt.madeRefundId && !debt.moved)), movedCents: sum(debts.filter((debt) => debt.moved)) };
}

/**
 * How much of `cents` of a row falls on the debts asked about, its debts taken in order and the cents starting `from` cents in. What was
 * paid counts from the front and what is unpaid from the back, so the parts of the debts always come to the row's own figure.
 */
export function centsOnDebts<T extends RaisedDebt>(debts: readonly T[], ours: (debt: T) => boolean, from: number, cents: number): number {
  if (debts.every(ours)) return cents;
  let start = 0;
  let sum = 0;
  for (const debt of debts) {
    const end = start + debt.amountCents;
    if (ours(debt)) sum += Math.max(0, Math.min(end, from + cents) - Math.max(start, from));
    start = end;
  }
  return sum;
}

/** The debts still on what a part close left owed of a row, on a row of its own: the last of its cents (`stillOwedRestSlices`). */
export function debtsLeft(debts: readonly RaisedDebt[], restCents: number): RaisedDebt[] {
  let skip = debts.reduce((sum, debt) => sum + debt.amountCents, 0) - restCents;
  return debts.flatMap(({ amountCents, makers }) => {
    const skipped = Math.min(Math.max(0, skip), amountCents);
    skip -= skipped;
    return amountCents > skipped ? [{ amountCents: amountCents - skipped, makers }] : [];
  });
}
