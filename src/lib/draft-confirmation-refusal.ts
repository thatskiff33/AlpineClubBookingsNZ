import { BookingStatus, type Booking } from "@prisma/client";
import { ApiError } from "@/lib/api-error";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";

/**
 * Why a draft cannot be confirmed for free, or `null` when it can.
 * `POST /api/bookings/[id]/confirm-draft` asks before it takes its locks and
 * again under them, because an edit can land in between. One definition means
 * the member is told the same thing either way (ALP-1087).
 */
export function draftConfirmationRefusal(
  booking: Pick<Booking, "status" | "requiresAdminReview" | "adminReviewStatus" | "finalPriceCents">,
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

  // #4738: this door writes PAID with a $0 payment, so never for a priced draft.
  if (booking.finalPriceCents !== 0) {
    return new ApiError("Use the payment flow to complete non-zero bookings", 400);
  }

  return null;
}
