"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { formatCents } from "@/lib/utils";
import { MARK_BEFORE_RAISING, RAISE_NOTHING_WHILE_ONE_MAY_GO } from "@/lib/xero-supplementary-invoice-refusals";

/**
 * #3213: what to DO on a withheld-share row, in the order an officer does it. The standing paragraph says why nothing
 * was invoiced; this says what to check and what to raise, and names the amount rather than leaving them to carry the
 * figure down from the heading.
 *
 * THE MARK COMES BEFORE THE CHECK (ALP-1179): a Retry could otherwise still send the app's own invoice beside the
 * officer's. Another share settling after the mark is billed alone or left to an officer (ALP-1225), and the sentence
 * says to look in Xero for what the app sent.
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
        ? `${MARK_BEFORE_RAISING} Then open this booking's invoices in Xero and compare them against the settled total on the change. This item cannot say how much is missing — it was raised by the recovery pass, which knows the change's combined total but not which part the sent invoice already carried. If the invoices fall short, bill the difference by hand. Then close the item with a note saying what Xero showed and what you billed.`
        : `${MARK_BEFORE_RAISING} Then open this booking's invoices in Xero and check whether they already include ${formatCents(amountCents, format)}. If they do, nothing is owed. If they fall short, raise a supplementary invoice for that amount only — never for the change's full total, which the member has already been asked for. Then close the item with a note saying what Xero showed and what you billed.`}
    </p>
  );
}

/** What an officer does with the withheld-share rows, above the list. */
export function ManualRefundTaskWithheldShareIntro() {
  return (
    <p
      className="text-sm text-muted-foreground"
      data-testid="manual-refund-task-withheld-share-intro"
    >
      Some of these are amounts the club may not have asked for. A
      booking change was settled as money the member owes, but the Xero
      invoice for that change was already on its way, or may already be
      in Xero, so it could not be raised to include the extra. Nothing was
      invoiced automatically, on purpose: an invoice in that state can
      still come back and go out at the full amount, and a second one
      raised now could bill the member twice.{" "}
      {RAISE_NOTHING_WHILE_ONE_MAY_GO} {MARK_BEFORE_RAISING} Then check the
      booking&apos;s invoices in Xero. If they already come to the settled
      total, nothing is owed and you can close the item saying so. If
      they fall short, bill the difference by hand. Only once the full
      total for the booking change is billed, mark every failed
      operation for that change resolved in Xero Operations: a failed
      one retried later would bill the member again.
    </p>
  );
}
