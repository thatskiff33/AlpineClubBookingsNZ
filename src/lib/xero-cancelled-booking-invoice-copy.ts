/**
 * ALP-1294: what a cancelled booking's closed invoice operation says
 * (`xero-cancelled-booking-invoice.ts`), read back by Retry. A leaf: the retry
 * module loads the Xero writers only when it runs one.
 */
import { bookingInvoiceReference } from "@/lib/xero-booking-invoice-reference";

/** Stamped on the closed operation, so Retry says why nothing was raised: nothing had been paid, or it was all account credit and the member has it back. */
const WHY_NOTHING_IS_OWED = {
  "cancelled-booking-owes-no-invoice": "This booking was cancelled and the cancellation settled no money taken for it",
  "cancelled-booking-credit-given-back": "This booking was paid with account credit, and its cancellation gave the member all of it back",
} as const;
export type CancelledBookingNoInvoiceRefusal = keyof typeof WHY_NOTHING_IS_OWED;

export function isCancelledBookingNoInvoiceRefusal(refusal: unknown): refusal is CancelledBookingNoInvoiceRefusal {
  return typeof refusal === "string" && Object.hasOwn(WHY_NOTHING_IS_OWED, refusal);
}

/** What the closed operation says. An earlier attempt may have reached Xero, so it says how to find that invoice. */
export function cancelledBookingNoInvoiceReason(bookingId: string, refusal: CancelledBookingNoInvoiceRefusal): string {
  return `${WHY_NOTHING_IS_OWED[refusal]}, so nothing is owed and no Xero invoice is raised. An earlier attempt may still have reached Xero: look there for an invoice with the reference "${bookingInvoiceReference(bookingId)}", and void it if there is one.`;
}
