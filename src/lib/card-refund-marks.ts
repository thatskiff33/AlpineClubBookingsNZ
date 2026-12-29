import { parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";

/**
 * `INV-SSOT`: every Stripe refund the plans of these card refund rows are marked
 * with, open rows and closed. A refund marked on a row paid that row's debt, so
 * it can pay no other (`INV-PAY-147`, `INV-PAY-176`). Pure: a caller that decides
 * on it reads the payment's rows under the Payment row lock, which every writer
 * that marks a dashboard refund holds.
 */
export function refundIdsMarkedOnRows(rows: ReadonlyArray<{ allocationPlan?: unknown }>): Set<string> {
  return new Set(rows.flatMap((row) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan))));
}

/**
 * `INV-SSOT` (ALP-1203): the slices of a row that its bank close counted this refund on (`planAtBankClose`). The refund paid them there and
 * the bank did not, whatever other refund is marked on one since; one marked with this refund itself is that mark's.
 */
export function slicesCountedAtClose(row: { allocationPlan?: unknown }, refundId: string): RefundAllocationSlice[] {
  return (parseRefundAllocationPlan(row.allocationPlan) ?? []).filter((slice) => slice.countedAtClose === refundId && slice.madeRefundId !== refundId);
}

/** The cents of a refund's own marks, on every row. */
const centsMarkedWith = (rows: ReadonlyArray<{ allocationPlan?: unknown }>, refundId: string) =>
  rows.flatMap((row) => parseRefundAllocationPlan(row.allocationPlan) ?? []).reduce((cents, slice) => cents + (slice.madeRefundId === refundId ? slice.amountCents : 0), 0);

/** What a refund an officer named a closed row for has left, once its marks and what that row's close counted it as paying are taken off. */
export const centsLeftFor = (rows: ReadonlyArray<{ allocationPlan?: unknown }>, named: { allocationPlan?: unknown }, { stripeRefundId: id, amountCents }: { stripeRefundId: string; amountCents: number }) =>
  Math.max(0, amountCents - centsMarkedWith(rows, id) - refundSliceCents(slicesCountedAtClose(named, id)));
