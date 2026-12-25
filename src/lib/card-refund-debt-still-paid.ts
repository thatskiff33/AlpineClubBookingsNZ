import type { PaymentRecoveryOperation } from "@prisma/client";

import { refundsPlacedByMarkOnly } from "@/lib/card-refund-live-answers";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import {
  attributeRecordedRefunds,
  cardRefundPaymentBeforeFailure,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  operationWindowTakes,
  parseRefundAllocationPlan,
  recordedAfterClose,
  SUPERSEDED_REFUND_OPERATION_TYPE,
  type CardRefundOwedPaymentRow,
} from "@/lib/open-card-refund-owed";
import { buildCardRefundFailedLaterRecoveryKey, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

/**
 * #5535 (`INV-PAY-176`): ONE CARD DEBT, TWO REFUNDS, AND ONE OF THEM FAILS.
 *
 * Stripe can make the app's own refund and lose its reply. An officer refunds the same amount in the Stripe dashboard,
 * and the debt closes on that one. The debt has then been paid twice, and it is owed again only once both have failed.
 * These readings say who else pays, or already owes, the debt a failed refund was made for, by the marks on the rows
 * and the attribution the owed figure runs. Pure: the failed-later writer (`card-refund-failed-later.ts`) decides.
 */
type Row = PaymentRecoveryOperation;
type Payment = Omit<CardRefundOwedPaymentRow, "recoveryOperations"> & { recoveryOperations: Row[] };
type Debt = { paymentTransactionId: string; amountCents: number };

const isOpen = (row: { status: string }) => isOpenCardRefundOperationStatus(row.status);
const sameDebt = (a: Debt, b: Debt) => a.paymentTransactionId === b.paymentTransactionId && a.amountCents === b.amountCents;
const at = (operationId: string, sliceIndex: number) => `${operationId}/${sliceIndex}`;

/** Whether Stripe made it no earlier than the row was raised, whenever the row closed. */
const madeSinceRaised = (row: Row, refund: Payment["refunds"][number]) => operationWindowTakes({ createdAt: row.createdAt, status: "PENDING", succeededAt: null }, refund);

/** The refund that fills each slice, by the owed figure's attribution. */
function refundBySlice(payment: Payment): Map<string, string> {
  const filled = new Map<string, string>();
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    if (cents > 0) filled.set(at(operation.id, sliceIndex), refund.stripeRefundId);
  });
  return filled;
}

/** A slice's debt: `paid` by another refund that counts, or owed already on a row of its own; `owed` by nothing here; or the marks do not say. */
type Standing = "paid" | "owed" | "unclear";

/**
 * Whether the debt a failed refund was made for is still paid, or owed, without it, where no closed row is marked with that
 * refund and no Undo or part close has moved the debt (`whereMovedDebtIs` answers first).
 *
 * - `"paid"`: every slice it could have been made for is on an open row, which owes what is still owed on it by itself; or
 *   is marked with another refund that counts, or one that failed and is owed by the row raised for it.
 * - `"unclear"`: only the amounts say another refund paid it, or two debts could each have made it and one is not paid: an
 *   officer checks, nothing is sent.
 * - null: nothing else pays it, so its failure is owed.
 */
export function failedRefundDebtStillPaid({
  payment,
  senderIds,
  refund,
  alsoFailing,
}: {
  /** As it stands now, this refund failed. */
  payment: Payment;
  /** The rows whose runner metadata the refund carries exactly. */
  senderIds: readonly string[];
  refund: Debt & { id: string; sliceKey: string | undefined; recordedAt: Date | null };
  /** The other refunds the same delivery reports failed: each marked one is owed by its own decision, not yet made. */
  alsoFailing: ReadonlySet<string>;
}): "paid" | "unclear" | null {
  const rows = payment.recoveryOperations;
  const made = payment.refunds.find((each) => each.stripeRefundId === refund.id);
  // Two edits' refunds can carry the same metadata: a row raised after Stripe made this one did not send it.
  const raisedBefore = (row: Row) => made === undefined || madeSinceRaised(row, made);
  const fits = rows
    .filter((row) => senderIds.includes(row.id) && raisedBefore(row))
    .flatMap((row): Array<{ row: Row; slice: RefundAllocationSlice | null; sliceIndex: number; keyed: boolean }> => {
      const plan = parseRefundAllocationPlan(row.allocationPlan);
      // A superseded intent's row keeps no plan: whatever its charge gave back paid it.
      if (plan === null) return row.type === SUPERSEDED_REFUND_OPERATION_TYPE && row.paymentTransactionId === refund.paymentTransactionId ? [{ row, slice: null, sliceIndex: 0, keyed: false }] : [];
      const { senderKeyPrefix } = recoveryRowSlices(row);
      return plan.flatMap((slice, sliceIndex) =>
        sameDebt(slice, refund) ? [{ row, slice, sliceIndex, keyed: refund.sliceKey !== undefined && isRefundSliceKeyOfAnyGeneration(refund.sliceKey, senderKeyPrefix, slice) }] : [],
      );
    });
  if (fits.length === 0) return null;
  const keyed = fits.filter((fit) => fit.keyed);

  const was = refundBySlice(cardRefundPaymentBeforeFailure(payment, refund.id) as Payment);
  const now = refundBySlice(payment);
  const closedPaid = (filled: ReadonlyMap<string, string>) =>
    rows.filter((row) => !isOpen(row)).reduce((count, row) => count + (parseRefundAllocationPlan(row.allocationPlan) ?? [null]).filter((_slice, index) => filled.has(at(row.id, index))).length, 0);
  // It had counted on a row that closed on it. That debt is owed again, unless a refund that had paid nothing takes its place.
  const countedOn = rows.find((row) => !isOpen(row) && !recordedAfterClose(row, refund.recordedAt) && (parseRefundAllocationPlan(row.allocationPlan) ?? [null]).some((_slice, index) => was.get(at(row.id, index)) === refund.id));
  if (countedOn) return closedPaid(now) < closedPaid(was) ? null : "unclear";

  const counts = new Set(payment.refunds.filter(isCountedCardRefund).map((each) => each.stripeRefundId));
  const standing = (row: Row, slice: RefundAllocationSlice | null, sliceIndex: number, through: readonly string[]): Standing => {
    const by = slice?.madeRefundId;
    if (by !== undefined && by !== refund.id) {
      if (counts.has(by)) return "paid";
      const raised = rows.find((each) => each.idempotencyKey === buildCardRefundFailedLaterRecoveryKey(by));
      if (raised && !through.includes(raised.id)) {
        const [owing] = parseRefundAllocationPlan(raised.allocationPlan) ?? [];
        return owing && standing(raised, owing, 0, [...through, raised.id]) === "paid" ? "paid" : "unclear";
      }
      return alsoFailing.has(by) ? "paid" : "unclear";
    }
    if (isOpen(row)) return "paid";
    return now.has(at(row.id, sliceIndex)) ? "unclear" : "owed";
  };
  const standings = new Set((keyed.length > 0 ? keyed : fits).map(({ row, slice, sliceIndex }) => standing(row, slice, sliceIndex, [])));
  if (standings.size > 1 || standings.has("unclear")) return "unclear";
  return standings.has("paid") ? "paid" : null;
}

/**
 * An open row's slice, once the refund marked on it has failed and the mark is off (`replanned`): the refund that would then
 * pay it by its amount or its note, when that refund may already have been used. It had been recorded and paid nothing here
 * (`spareSince`, the caller asks whether anything was sized since), or it had paid a debt that closed on it (`spent`). Null
 * where the slice reads as owed, or where that refund had counted on another open row, which owes the amount instead.
 */
export function refundTakingFreedSlice(
  payment: Payment,
  { failedRefundId, operationId, sliceIndex, replanned }: { failedRefundId: string; operationId: string; sliceIndex: number; replanned: readonly RefundAllocationSlice[] },
): { stripeRefundId: string; spent: boolean; spareSince: Date } | null {
  const recoveryOperations = payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan: replanned as unknown as Row["allocationPlan"] } : row));
  const takes = refundBySlice({ ...payment, recoveryOperations }).get(at(operationId, sliceIndex));
  const refund = payment.refunds.find((each) => each.stripeRefundId === takes);
  if (takes === undefined || !refund) return null;
  let paid: { status: string; succeededAt: Date | null } | null = null;
  attributeRecordedRefunds(cardRefundPaymentBeforeFailure(payment, failedRefundId), (each, operation) => {
    if (each.stripeRefundId === takes) paid = operation;
  });
  const was = paid as { status: string; succeededAt: Date | null } | null;
  if (was !== null && isOpen(was)) return null;
  return { stripeRefundId: takes, spent: was !== null && !recordedAfterClose(was, refund.createdAt), spareSince: refund.createdAt };
}

/**
 * The mirror of a debt closed on a dashboard refund: it closed on the app's own, whose reply was lost, and an officer had
 * refunded the same amount in the dashboard, which is marked on no row. Whether a refund of this charge and amount that still
 * counts, made since one of these rows was raised, pays nothing the app knows of. It may have paid this debt, or have been
 * for something else, so an officer checks. One an officer said paid none of the debts here is not one of them.
 */
export function equalRefundPaysNothingKnown(payment: Payment, { rowIds, debt, alsoFailing }: { rowIds: readonly string[]; debt: Debt; alsoFailing: ReadonlySet<string> }): boolean {
  const raised = payment.recoveryOperations.filter((row) => rowIds.includes(row.id));
  const placed = new Set([...refundBySlice(payment).values(), ...refundIdsMarkedOnRows(payment.recoveryOperations), ...refundsPlacedByMarkOnly(payment.dashboardRefundAnswers ?? []), ...alsoFailing]);
  return payment.refunds.some(
    (refund) =>
      isCountedCardRefund(refund) &&
      !placed.has(refund.stripeRefundId) &&
      refund.paymentTransactionId === debt.paymentTransactionId &&
      refund.amountCents === debt.amountCents &&
      raised.some((row) => madeSinceRaised(row, refund)),
  );
}

/** Whether one of these rows was raised for the same debt, by its charge and amount: another refund that paid it failed first. */
export function raisedForSameDebt(rows: readonly Row[], raisedIds: readonly string[], debt: Debt): boolean {
  return rows.some((row) => raisedIds.includes(row.id) && (parseRefundAllocationPlan(row.allocationPlan) ?? []).some((slice) => sameDebt(slice, debt)));
}
