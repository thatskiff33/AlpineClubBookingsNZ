import { BookingStatus } from "@prisma/client";

import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { IMMEDIATE_PAYMENT_BOOKING_STATUSES } from "@/lib/booking-status";
import type { ClubDateFormat } from "@/lib/club-time";
import { openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { checkCardPaymentOffer } from "@/lib/payment-bed-check";
import { PaymentIntentCapacityError, PaymentIntentConflictError, PaymentIntentReviewPendingError, refuseUndecidedBooking } from "@/lib/payment-intent-route-errors";
import { prisma } from "@/lib/prisma";

/**
 * ALP-1378 (`INV-LOCKOUT-042`): the member's pay step (`create-payment-intent`)
 * asks this before it offers a card payment, new or already started, unless its
 * pay transaction has just counted this booking's beds itself. It throws the
 * route's own refusals. The payment link has its own in `payment-link-intent.ts`.
 * `earlierPaymentGoingBack`: a superseded capture is being returned (#4300), so
 * every refusal but a changed status says that too.
 *
 * `INV-HOST-058`: paying a hold confirms it, so one still PENDING here (its only
 * outsiders left, say) is judged for a child's night with no adult, as a draft is.
 */
export async function refuseUnlessMayPay(bookingId: string, format: ClubDateFormat, earlierPaymentGoingBack = false): Promise<void> {
  const offer = await prisma.$transaction((tx) =>
    checkCardPaymentOffer(tx, bookingId, IMMEDIATE_PAYMENT_BOOKING_STATUSES, async (freshBooking) => {
      if (freshBooking.status === BookingStatus.PENDING) await refuseUndecidedBooking(tx, freshBooking, format, earlierPaymentGoingBack);
      else if (openReviewBlocksNewPayment(freshBooking)) throw new PaymentIntentReviewPendingError(openReviewPaymentRefusal(null, earlierPaymentGoingBack));
    }));
  if (offer === "notPayable") throw new PaymentIntentConflictError();
  if (offer === "noBeds") throw new PaymentIntentCapacityError(earlierPaymentGoingBack);
}
