import { BookingStatus, type Booking } from "@prisma/client";
import { ApiError } from "@/lib/api-error";
import { ADULT_SUPERVISION_NIGHTS_COVERED } from "@/lib/adult-supervision-question";
import { canCreateImmediatePaymentIntent } from "@/lib/booking-payment-flow";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";

/** #4738: the free confirm writes PAID with a $0 payment, so never for a priced draft. */
export function pricedDraftRefusal(booking: Pick<Booking, "finalPriceCents">): ApiError | null {
  return booking.finalPriceCents === 0
    ? null
    : new ApiError("Use the payment flow to complete non-zero bookings", 400);
}

/**
 * A member's reason that arrives once every child's night has an adult: there is
 * nothing to send, and sending never confirms, so they carry on from the page.
 */
export class NightsNowCoveredError extends ApiError {
  readonly code = ADULT_SUPERVISION_NIGHTS_COVERED;
  constructor(booking: Pick<Booking, "finalPriceCents">) {
    super(
      `Every night now has an adult, so no officer needs to look at this booking. Nothing was sent. ${booking.finalPriceCents === 0 ? "Press Confirm Booking to confirm it." : "You can go on to pay for it."}`,
      409,
    );
  }
}

/**
 * Why a draft cannot be confirmed or sent to an officer, or `null` when it can.
 * The price is `pricedDraftRefusal`, asked apart: a priced draft can still go to an
 * officer (`INV-HOST-058`).
 * `POST /api/bookings/[id]/confirm-draft` asks before it takes its locks and
 * again under them, because an edit can land in between. One definition means
 * the member is told the same thing either way (ALP-1087).
 *
 * `memberSends`: the owner is sending it to an officer with a reason. The card pay
 * step asks the same question of a hold it could take payment for now, so that hold
 * can be sent the same way; it is never confirmed here.
 */
export function draftConfirmationRefusal(
  booking: Pick<Booking, "status" | "requiresAdminReview" | "adminReviewStatus" | "hasNonMembers">,
  memberSends = false,
): ApiError | null {
  const paysNow = memberSends && booking.status === BookingStatus.PENDING && canCreateImmediatePaymentIntent(booking);
  if (booking.status !== BookingStatus.DRAFT && !paysNow) {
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
