import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { IMMEDIATE_PAYMENT_BOOKING_STATUSES } from "@/lib/booking-status";
import { checkCardPaymentOffer } from "@/lib/payment-bed-check";
import { PaymentIntentCapacityError, PaymentIntentConflictError, PaymentIntentReviewPendingError } from "@/lib/payment-intent-route-errors";
import { prisma } from "@/lib/prisma";

/**
 * ALP-1378 (`INV-LOCKOUT-042`): the member's pay step (`create-payment-intent`)
 * asks this before it offers a card payment, new or already started, unless its
 * pay transaction has just counted this booking's beds itself. It throws the
 * route's own refusals. The payment link has its own in `payment-link-intent.ts`.
 * `earlierPaymentGoingBack`: a superseded capture is being returned (#4300), so
 * a refusal for beds says that too.
 */
export async function refuseUnlessMayPay(bookingId: string, earlierPaymentGoingBack = false): Promise<void> {
  const offer = await prisma.$transaction((tx) =>
    checkCardPaymentOffer(tx, bookingId, IMMEDIATE_PAYMENT_BOOKING_STATUSES, (freshBooking) => {
      if (openReviewBlocksNewPayment(freshBooking)) throw new PaymentIntentReviewPendingError();
    }));
  if (offer === "notPayable") throw new PaymentIntentConflictError();
  if (offer === "noBeds") throw new PaymentIntentCapacityError(earlierPaymentGoingBack);
}
