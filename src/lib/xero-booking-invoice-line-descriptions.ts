/**
 * Descriptions on a booking invoice Xero already holds.
 *
 * An update copies Xero's lines — order, amounts and tax — and may rewrite a
 * guest line's words. When each guest line is still that guest (the name and
 * tier before the night count match, in order), the line takes the description
 * built for that stay run, which carries the run's own dates. A guest who
 * stays only part of the booking, or whose price changes mid-stay, has one
 * line per run. Otherwise each line keeps the name Xero stored, so one
 * guest's name is not written onto another's amount, and only the stay
 * dates are rewritten, using the booking's nights and range.
 */
import type { LineItem } from "xero-node";
import { formatDateOnly } from "@/lib/date-only";
import { isPromoAdjustmentLineDescription } from "@/lib/xero-promo-adjustment-lines";
import { CHANGE_FEE_LINE_DESCRIPTION } from "@/lib/xero-modification-line-items";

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
 * The name and tier, the text before " - N night(s) - ". That is who the line
 * bills. The nights and dates after it belong to one stay run, not the booking.
 */
const nameAndTierPattern = /^(.*) - \d+ nights? - /;

function nameAndTier(description: string): string | null {
  const match = nameAndTierPattern.exec(description);
  return match?.[1] ?? null;
}

/**
 * The same guests, in the same positions. A discount, a promotion and the
 * change fee are not part of that sequence. Amounts are not: a longer stay
 * changes the cents and must still keep each run's own dates.
 */
function guestLinesAreTheSameGuests(existing: readonly LineItem[], desired: readonly LineItem[]): boolean {
  const existingGuests = guestLines(existing);
  const desiredGuests = guestLines(desired);
  return (
    existingGuests.length === desiredGuests.length &&
    existingGuests.every((line, index) => {
      const existingName = nameAndTier(line.description ?? "");
      const desiredName = nameAndTier(desiredGuests[index]?.description ?? "");
      return existingName !== null && existingName === desiredName;
    })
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
  // Same guest on each line: take the description built for that run, so a
  // guest billed in two parts keeps each part's dates. Otherwise keep the
  // name Xero stored and rewrite the dates to the booking's nights and range.
  const desiredGuests = guestLines(desiredGuestLineItems);
  const sameGuests = guestLinesAreTheSameGuests(existingLineItems, desiredGuestLineItems);
  let guestLineIndex = 0;

  return existingLineItems.map((existingLineItem) => {
    const nextLineItem = copyMutableLineItemFields(existingLineItem);
    const description = existingLineItem.description ?? "";

    if (keepsItsNarration(description)) {
      return nextLineItem;
    }

    if (sameGuests) {
      const desiredLineItem = desiredGuests[guestLineIndex];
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
