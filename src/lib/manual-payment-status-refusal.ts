import { bookingStatusLabel } from "@/lib/status-colors";

/**
 * ALP-941: the refusal a booking gets when its status is not one a payment can
 * be recorded from. One sentence for the admin page's blocked reason
 * (`manual-booking-payment-state.ts`) and the server's refusal
 * (`payment-reconciliation.ts`), so an officer is told the same thing before
 * the click and after it. The status is named as the page's badge names it
 * (`bookingStatusLabel`), never as the stored value ("CANCELLED").
 */
export function manualPaymentStatusRefusal(bookingStatus: string): string {
  return `This booking cannot be paid while its status is ${bookingStatusLabel(bookingStatus)}.`;
}
