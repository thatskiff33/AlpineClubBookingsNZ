/**
 * Descriptions on a booking invoice Xero already holds.
 *
 * An update copies Xero's lines — order, amounts and tax — and may rewrite a
 * guest line's words. It does that by position. Guests are now read in
 * document order, so an invoice created earlier, in heap order, can have the
 * same amounts in another sequence. Writing the new names onto those lines
 * would put one guest's name on another's amount. When the amounts do not
 * match in sequence, the descriptions stay as Xero has them.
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

export function mergeBookingInvoiceLineItemDescriptions(
  existingLineItems: LineItem[],
  desiredGuestLineItems: LineItem[],
  checkIn: Date,
  checkOut: Date,
  nights: number,
): LineItem[] {
  // Another guest order (or a different party) bills other amounts in this
  // sequence. Leave every description as Xero stored it.
  if (!guestLineAmountsMatchInSequence(existingLineItems, desiredGuestLineItems)) {
    return existingLineItems.map(copyMutableLineItemFields);
  }

  const stayNarration = `${nights} night${nights !== 1 ? "s" : ""} - ${formatDateOnly(checkIn)} - ${formatDateOnly(checkOut)}`;
  let guestLineIndex = 0;

  return existingLineItems.map((existingLineItem) => {
    const nextLineItem = copyMutableLineItemFields(existingLineItem);
    const description = existingLineItem.description ?? "";

    if (keepsItsNarration(description)) {
      return nextLineItem;
    }

    const desiredLineItem = desiredGuestLineItems[guestLineIndex];
    guestLineIndex += 1;

    if (desiredLineItem?.description) {
      nextLineItem.description = desiredLineItem.description;
      return nextLineItem;
    }

    const dateSuffixPattern = / - \d+ nights? - \d{4}-\d{2}-\d{2} - \d{4}-\d{2}-\d{2}$/;
    if (description && dateSuffixPattern.test(description)) {
      nextLineItem.description = description.replace(dateSuffixPattern, ` - ${stayNarration}`);
    }

    return nextLineItem;
  });
}
