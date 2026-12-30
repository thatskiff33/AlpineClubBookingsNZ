/**
 * ALP-1294: what a cancelled booking's closed invoice operation says
 * (`xero-cancelled-booking-invoice.ts`), read back by Retry. A leaf: the retry
 * module loads the Xero writers only when it runs one.
 */
import { bookingInvoiceReference } from "@/lib/xero-booking-invoice-reference";

/** Stamped on the closed operation, so Retry says why nothing was raised. */
export const CANCELLED_BOOKING_NO_INVOICE_REFUSAL = "cancelled-booking-owes-no-invoice";

/** What the closed operation says. An earlier attempt may have reached Xero, so it says how to find that invoice. */
export function cancelledBookingNoInvoiceReason(bookingId: string): string {
  return `This booking was cancelled and the cancellation settled no money taken for it, so nothing is owed and no Xero invoice is raised. An earlier attempt may still have reached Xero: look there for an invoice with the reference "${bookingInvoiceReference(bookingId)}", and void it if there is one.`;
}
