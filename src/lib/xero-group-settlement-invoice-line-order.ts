import type { LineItem } from "xero-node";

/**
 * THE COMBINED GROUP INVOICE'S LINES IN ORDER (#5479). Pure.
 * Each child's stay lines, then its change-fee lines, child by child. The one
 * order the sender sends (`buildGroupSettlementInvoiceLines`) and the
 * manifest's plan, and its check against the billed lines, read
 * (`combined-group-invoice-plan.ts`): were they to differ, every combined
 * invoice would record a conflict.
 */
export function combinedGroupInvoiceLines(
  children: ReadonlyArray<{ stayLines: readonly LineItem[]; feeLines: readonly LineItem[] }>,
): LineItem[] {
  return children.flatMap((child) => [...child.stayLines, ...child.feeLines]);
}
