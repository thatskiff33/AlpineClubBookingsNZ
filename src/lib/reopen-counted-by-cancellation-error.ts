import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";

/**
 * #3827 (`INV-PAY-117`): the after-cancel reopen refusal, its own class so a late win (#5197) can tell the alert that
 * the cancellation counted the money, rather than that an officer should reopen it.
 */
export class ReopenCountedByCancellationError extends ManualBookingPaymentError {
  constructor(message: string) {
    super(message, 409);
    this.name = "ReopenCountedByCancellationError";
  }
}
