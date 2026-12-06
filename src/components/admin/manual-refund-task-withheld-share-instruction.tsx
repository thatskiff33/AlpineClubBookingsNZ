"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { formatCents } from "@/lib/utils";

/**
 * #3213: what to DO on a withheld-share row, in the order an officer does it. The standing paragraph says why nothing
 * was invoiced; this says what to check and what to raise, and names the amount rather than leaving them to carry the
 * figure down from the heading.
 *
 * THE CHECK COMES BEFORE THE BILL, deliberately. The whole hazard here runs one way - billing a member a second time
 * for money already asked for - so an instruction that led with "raise a supplementary invoice" would be the defect
 * wearing an interface. On the row whose amount is not knowable it cannot say a figure at all, and says so rather than
 * printing the settled total, which an officer could reasonably read as the thing to bill.
 */
export function ManualRefundTaskWithheldShareInstruction({ amountCents }: { amountCents: number | null }) {
  const format = useClubFormat();
  return (
    <p className="text-xs text-warning-11" data-testid="manual-refund-task-withheld-share-instruction">
      {amountCents === null
        ? "Open this booking's invoices in Xero and compare them against the settled total on the change. This item cannot say how much is missing — it was raised by the recovery pass, which knows the change's combined total but not which part the sent invoice already carried. If the invoices fall short, bill the difference by hand. Then close the item with a note saying what Xero showed and what you billed."
        : `Open this booking's invoices in Xero and check whether they already include ${formatCents(amountCents, format)}. If they do, nothing is owed. If they fall short, raise a supplementary invoice for that amount only — never for the change's full total, which the member has already been asked for. Then close the item with a note saying what Xero showed and what you billed.`}
    </p>
  );
}
