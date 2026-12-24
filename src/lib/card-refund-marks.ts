import { parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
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
