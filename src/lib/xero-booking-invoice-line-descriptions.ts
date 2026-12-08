/**
 * Descriptions on a booking invoice Xero already holds.
 *
 * An update copies Xero's lines — order, amounts and tax — and may rewrite a
 * guest line's words. It copies a guest's name by position only when the
 * guest lines bill the same cents in the same order. Otherwise each line
 * keeps the name Xero stored, so one guest's name is not written onto
 * another's amount. The stay dates are rewritten either way. A date change
 * is why the update runs, and a longer or shorter stay changes the amount,
 * so the names cannot be copied across.
 */
import type { LineItem } from "xero-node";
import { formatDateOnly } from "@/lib/date-only";
import { isPromoAdjustmentLineDescription } from "@/lib/xero-promo-adjustment-lines";
import { CHANGE_FEE_LINE_DESCRIPTION, invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";

function copyMutableLineItemFields(lineItem: LineItem): LineItem {
  const next: LineItem = {};

  if (lineItem.lineItemID) next.lineItemID = lineItem.lineItemID;
  if (lineItem.description) next.description = lineItem.description;
  if (typeof lineItem.quantity === "number") next.quantity = lineItem.quantity;
  if (typeof lineItem.unitAmount === "number") next.unitAmount = lineItem.unitAmount;
  if (lineItem.itemCode) next.itemCode = lineItem.itemCode;
  if (lineItem.accountCode) next.accountCode = lineItem.accountCode;
  if (lineItem.taxType) next.taxType = lineItem.taxType;
  if (typeof lineItem.taxAmount === "number") next.taxAmount = lineItem.taxAmount;
  if (typeof lineItem.lineAmount === "number") next.lineAmount = lineItem.lineAmount;
  if (lineItem.tracking) next.tracking = lineItem.tracking;
  if (typeof lineItem.discountRate === "number") next.discountRate = lineItem.discountRate;
  if (typeof lineItem.discountAmount === "number") next.discountAmount = lineItem.discountAmount;

  return next;
}

/**
 * A discount, a promotion or the change fee. Not a guest's line, so its words
 * are never taken from a guest. Relabelling the change fee would put a guest's
 * name on the fee and shift every guest after it (#3955 review X3).
 */
function keepsItsNarration(description: string): boolean {
  const normalizedDescription = description.trim().toLowerCase();
  return (
    normalizedDescription === "discount" ||
    normalizedDescription.startsWith("discount -") ||
    isPromoAdjustmentLineDescription(description) ||
    description === CHANGE_FEE_LINE_DESCRIPTION
  );
}

function guestLines(lines: readonly LineItem[]): LineItem[] {
  return lines.filter((line) => !keepsItsNarration(line.description ?? ""));
}

/**
 * The guest lines bill the same cents in the same positions. A discount, a
 * promotion and the change fee are not part of that sequence.
 */
function guestLineAmountsMatchInSequence(existing: readonly LineItem[], desired: readonly LineItem[]): boolean {
  const existingGuests = guestLines(existing);
  const desiredGuests = guestLines(desired);
  return (
    existingGuests.length === desiredGuests.length &&
    existingGuests.every(
      (line, index) => invoiceLineItemsTotalCents([line]) === invoiceLineItemsTotalCents([desiredGuests[index]!]),
    )
  );
}

const dateSuffixPattern = / - \d+ nights? - \d{4}-\d{2}-\d{2} - \d{4}-\d{2}-\d{2}$/;

function stayNarration(checkIn: Date, checkOut: Date, nights: number): string {
  return `${nights} night${nights !== 1 ? "s" : ""} - ${formatDateOnly(checkIn)} - ${formatDateOnly(checkOut)}`;
}

/** Keep the guest's name. Replace only the stay the description already ends with. */
function withRewrittenStayDates(description: string, narration: string): string {
  if (description && dateSuffixPattern.test(description)) {
    return description.replace(dateSuffixPattern, ` - ${narration}`);
  }
  return description;
}

export function mergeBookingInvoiceLineItemDescriptions(
  existingLineItems: LineItem[],
  desiredGuestLineItems: LineItem[],
  checkIn: Date,
  checkOut: Date,
  nights: number,
): LineItem[] {
  const narration = stayNarration(checkIn, checkOut, nights);
  // Same cents in the same positions: the guest now in that position may
  // rename the line. Otherwise keep the name Xero stored — another guest
  // order, or a stay whose price changed — and still rewrite the dates.
  const amountsMatch = guestLineAmountsMatchInSequence(existingLineItems, desiredGuestLineItems);
  let guestLineIndex = 0;

  return existingLineItems.map((existingLineItem) => {
    const nextLineItem = copyMutableLineItemFields(existingLineItem);
    const description = existingLineItem.description ?? "";

    if (keepsItsNarration(description)) {
      return nextLineItem;
    }

    if (amountsMatch) {
      const desiredLineItem = desiredGuestLineItems[guestLineIndex];
      guestLineIndex += 1;

      if (desiredLineItem?.description) {
        nextLineItem.description = desiredLineItem.description;
        return nextLineItem;
      }
    }

    const rewritten = withRewrittenStayDates(description, narration);
    if (rewritten !== description) nextLineItem.description = rewritten;

    return nextLineItem;
  });
}
