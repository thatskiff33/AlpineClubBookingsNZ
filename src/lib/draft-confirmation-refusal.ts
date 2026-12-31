import { BookingStatus, type Booking } from "@prisma/client";
import { ApiError } from "@/lib/api-error";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";

/** #4738: the free confirm writes PAID with a $0 payment, so never for a priced draft. */
export function pricedDraftRefusal(booking: Pick<Booking, "finalPriceCents">): ApiError | null {
  return booking.finalPriceCents === 0
    ? null
    : new ApiError("Use the payment flow to complete non-zero bookings", 400);
}

/**
 * Why a draft cannot be confirmed or sent to an officer, or `null` when it can.
 * The price is `pricedDraftRefusal`, asked apart: a priced draft can still go to an
 * officer (`INV-HOST-058`).
 * `POST /api/bookings/[id]/confirm-draft` asks before it takes its locks and
 * again under them, because an edit can land in between. One definition means
 * the member is told the same thing either way (ALP-1087).
 */
export function draftConfirmationRefusal(
  booking: Pick<Booking, "status" | "requiresAdminReview" | "adminReviewStatus">,
): ApiError | null {
  if (booking.status !== BookingStatus.DRAFT) {
    return new ApiError("Booking is not a draft", 400);
  }

  // Defence in depth (#2266): a booking with an unresolved admin review must
  // never confirm. The writers park review-flagged drafts to AWAITING_REVIEW
  // (booking-create and the modify path alike) only when the lodge has room: a
  // new draft (ALP-1283), and one a guest leaves (ALP-1276), otherwise keep
  // DRAFT with the review open. The
  // invariant is a child-safety gate, so this door checks it rather than
  // trusting every writer. Fail closed on any non-APPROVED review state.
  if (openReviewBlocksNewPayment(booking)) {
    return new ApiError("This booking needs admin review before it can be confirmed", 409);
  }

  return null;
}
