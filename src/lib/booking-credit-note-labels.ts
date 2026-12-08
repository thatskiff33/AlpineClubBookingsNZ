import type { BookingCreditNoteKind } from "@/lib/booking-invoice-access";

/**
 * What each kind of booking credit note is for, in the words the booking
 * page's Invoice and credits card and the booking statement PDF (#5292) both
 * use (`INV-SSOT`). Pure and client-safe.
 */
export const BOOKING_CREDIT_NOTE_KIND_LABEL: Readonly<Record<BookingCreditNoteKind, string>> = {
  CHANGE: "For a change to the booking",
  REFUND: "For a refund",
  ACCOUNT_CREDIT: "Moved to account credit",
  CREDIT_USED: "Account credit used on this booking",
};
