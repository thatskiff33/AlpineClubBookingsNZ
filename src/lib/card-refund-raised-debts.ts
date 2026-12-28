/**
 * ALP-1203 (`INV-PAY-190`): WHOSE DEBTS THE ROW RAISED FOR A FAILED REFUND OWES (`card_refund_failed_later_<refund>`, #4104).
 *
 * One hand-made refund can have paid several card refunds, and one row owes them all again. It keeps a slice for each slice that
 * refund was marked on, in the order of those marks (`failedAfterAnswer`), naming the row it came off (`madeByOperationId`). So the
 * first slice alone never says whose the row is: whoever follows a debt to it, or shows what one card refund still owes, asks here.
 * An answer can later cut a slice of the raised row too: its pieces are still that one debt. A part close of it can leave several
 * debts owed on a row of their own, as an Undo of a match there would, each slice naming the one it is (`carriedDebt`). Pure.
 */
import { raisedDebtKey, slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { attributeRecordedRefunds, failedLaterRefundMaker, parseRefundAllocationPlan, recordedAfterClose, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";

type PlanRow = { id: string; idempotencyKey: string; allocationPlan: unknown };
type RaisedRow = PlanRow & { amountCents: number; succeededAt: Date | null };

/**
 * Which slices of the raised row owe again what the failed refund had paid of this slice of its maker. A row that names no maker, or
 * another one, was raised before a refund could pay several debts: its first slice is the debt.
 */
export function slicesOwingAgain(raised: PlanRow, maker: PlanRow, refundId: string, sliceIndex: number): number[] {
  const debts = new Map<string, number[]>();
  (parseRefundAllocationPlan(raised.allocationPlan) ?? []).forEach((slice, index) => {
    if (slice.madeByOperationId !== maker.id) return;
    const debt = raisedDebtKey(raised.idempotencyKey, slice);
    debts.set(debt, [...(debts.get(debt) ?? []), index]);
  });
  const owing = [...debts.values()];
  return owing[slicesPaidBy(maker.allocationPlan, refundId).findIndex((paid) => paid.sliceIndex === sliceIndex)] ?? owing[0] ?? [0];
}

/** One debt on a row: its cents, and the rows it came through, nearest first; none where no row of the app's owed it. */
export interface RaisedDebt {
  amountCents: number;
  makers: string[];
  /** A refund has paid it since, and still does. */
  made?: true;
  /** That refund failed too: the row raised for it owes this debt now, and tells what became of it. */
  moved?: true;
}

/** What a payment's rows say of one another: `carriedFrom` is each still-owed row's link (`readCardRefundCarriedFrom`). */
export interface RaisedRowLinks {
  rows: readonly RaisedRow[];
  payment: CardRefundOwedPaymentRow | undefined;
  carriedFrom: ReadonlyMap<string, string>;
}

/** Whether this app first recorded a refund after the row closed. Where a bank payment closed it, the bank had paid that debt, whatever became of the refund. */
export const madeAfterClose = (payment: CardRefundOwedPaymentRow | undefined, row: Pick<RaisedRow, "succeededAt">, refundId: string): boolean =>
  recordedAfterClose(row, payment?.refunds.find((refund) => refund.stripeRefundId === refundId)?.createdAt ?? null);

/**
 * What the recorded refunds made of a row, by slice, as the owed figure reads them (`attributeRecordedRefunds`): a refund an officer is
 * still to be asked about counts by its amount, with no mark. Once a bank payment closed the row, one recorded after that is none of
 * what the close found, though the row may be marked with it since (`markOwnRefundsOnMovedDebts`).
 */
export function centsMadeBySlice(payment: CardRefundOwedPaymentRow | undefined, row: Pick<RaisedRow, "id" | "succeededAt">, closedByBank = false): Map<number, number> {
  const made = new Map<number, number>();
  if (payment) attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    if (operation.id !== row.id || cents <= 0 || (closedByBank && recordedAfterClose(row, refund.createdAt))) return;
    made.set(sliceIndex, (made.get(sliceIndex) ?? 0) + cents);
  });
  return made;
}

/**
 * The debts a row owes: those a refund has paid since, then those that moved on with a refund that failed too, then those still on it.
 * So what card refunds made of the row counts from its front, and a bank payment from behind both. What a part close or an
 * Undo left owed on a row of its own is read the same way, each slice following the debt it was carried as (`carriedDebt`). Any other
 * row is one debt that came through none. `made` says which are paid (`centsMadeBySlice`); a row closed by a bank payment is read as that
 * payment found it.
 */
export function debtsOfRaisedRow(row: RaisedRow, { rows, payment, carriedFrom }: RaisedRowLinks, made: ReadonlyMap<number, number>, closedByBank = false): RaisedDebt[] {
  const makersOf = (from: RaisedRow, sliceIndex: number, through: readonly string[]): string[] => {
    const slice = parseRefundAllocationPlan(from.allocationPlan)?.[sliceIndex];
    const parentId = carriedFrom.get(from.idempotencyKey);
    if (parentId !== undefined) {
      const parent = rows.find((each) => each.id === parentId);
      if (!parent || through.includes(parentId)) return [parentId];
      // A rest that names none of its row's debts came off a row that owed one.
      const cameOff = (parseRefundAllocationPlan(parent.allocationPlan) ?? []).findIndex((each) => raisedDebtKey(parent.idempotencyKey, each) === slice?.carriedDebt);
      return [parentId, ...makersOf(parent, Math.max(0, cameOff), [...through, parentId])];
    }
    const refundId = cardRefundFailedLaterRefundId(from.idempotencyKey);
    if (refundId === null) return [];
    const makerId = slice?.madeByOperationId !== undefined ? slice.madeByOperationId : failedLaterRefundMaker(payment, refundId, from.allocationPlan);
    const maker = rows.find((each) => each.id === makerId);
    if (makerId === null) return [];
    if (!maker || through.includes(makerId)) return [makerId];
    const cameOff = slicesPaidBy(maker.allocationPlan, refundId).find((paid) => slicesOwingAgain(from, maker, refundId, paid.sliceIndex).includes(sliceIndex));
    return [makerId, ...makersOf(maker, cameOff?.sliceIndex ?? 0, [...through, makerId])];
  };
  const isRaised = carriedFrom.has(row.idempotencyKey) || cardRefundFailedLaterRefundId(row.idempotencyKey) !== null;
  const plan = isRaised ? parseRefundAllocationPlan(row.allocationPlan) : null;
  const raisedFor = new Set(rows.map((each) => cardRefundFailedLaterRefundId(each.idempotencyKey)));
  const debts = (plan ?? [{ amountCents: row.amountCents, madeRefundId: undefined }]).map(({ amountCents, madeRefundId }, index): RaisedDebt => {
    const moved = madeRefundId !== undefined && raisedFor.has(madeRefundId) && !(closedByBank && madeAfterClose(payment, row, madeRefundId));
    return { amountCents, makers: makersOf(row, index, [row.id]), ...(moved ? { moved } : made.has(index) ? { made: true } : {}) };
  });
  return [...debts.filter((debt) => debt.made), ...debts.filter((debt) => debt.moved), ...debts.filter((debt) => !debt.made && !debt.moved)];
}

/** What of these debts moved on with a refund that failed too. */
export function centsMovedOn(debts: readonly RaisedDebt[]): number {
  return debts.reduce((cents, debt) => cents + (debt.moved ? debt.amountCents : 0), 0);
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
