/**
 * What an edit writes to a booking's no-adult review (`INV-MOD-013`), in one
 * place for the batch edit and the guest-add route.
 */
import { AdminReviewStatus, type Role } from "@prisma/client";

import { ApiError } from "@/lib/api-error";
import type { GuestPlan } from "@/lib/booking-modify-plan";
import {
  BookingModifyReviewJustificationRequiredError,
  type LoadedBookingForModify,
} from "@/lib/booking-modify-validation";
import { ADULT_SUPERVISION_REVIEW_REASON, openReviewBlocksNewPayment } from "@/lib/booking-review";
import { clampAppliedCreditToBookingPrice } from "@/lib/member-credit";

/** What an edit records about the no-adult review: the batch edit's answer, and through `resolveGuestAddReviewFields` the guest-add route's. */
export function resolveModifyReviewUpdate({
  booking,
  role,
  actorId,
  nowFlagged,
  memberReviewJustification,
}: {
  booking: Pick<
    LoadedBookingForModify,
    | "requiresAdminReview"
    | "memberReviewJustification"
    | "adminReviewStatus"
    | "adminReviewNotes"
    | "adminReviewedById"
    | "adminReviewedAt"
  >;
  role: Role;
  actorId: string;
  nowFlagged: boolean;
  memberReviewJustification: string | undefined;
}): GuestPlan["reviewUpdate"] {
  const wasFlagged = booking.requiresAdminReview;
  const existingStatus = booking.adminReviewStatus;
  const justification = memberReviewJustification?.trim();

  if (!nowFlagged) {
    // Rule cleared. Wipe review state so the booking returns to the normal
    // lifecycle, in place: the status is untouched (#3500).
    return {
      requiresAdminReview: false,
      adminReviewReason: null,
      memberReviewJustification: null,
      adminReviewStatus: null,
      adminReviewNotes: null,
      adminReviewedById: null,
      adminReviewedAt: null,
      parkForReview: false,
    };
  }

  // Still flagged after modification. If review already happened (or is
  // pending), preserve it — admins should not be re-prompted for the same
  // booking just because the guest list shuffled.
  if (wasFlagged && existingStatus !== null) {
    return {
      requiresAdminReview: true,
      adminReviewReason: ADULT_SUPERVISION_REVIEW_REASON,
      memberReviewJustification:
        justification ?? booking.memberReviewJustification ?? null,
      adminReviewStatus: existingStatus,
      adminReviewNotes: booking.adminReviewNotes,
      adminReviewedById: booking.adminReviewedById,
      adminReviewedAt: booking.adminReviewedAt,
      parkForReview: existingStatus === AdminReviewStatus.PENDING,
    };
  }

  // First time the rule has tripped on this booking.
  if (role === "ADMIN") {
    return {
      requiresAdminReview: true,
      adminReviewReason: ADULT_SUPERVISION_REVIEW_REASON,
      memberReviewJustification: justification ?? null,
      adminReviewStatus: AdminReviewStatus.APPROVED,
      adminReviewNotes: "Approved at modification by admin.",
      adminReviewedById: actorId,
      adminReviewedAt: new Date(),
      parkForReview: false,
    };
  }

  if (!justification) {
    throw new BookingModifyReviewJustificationRequiredError();
  }

  return {
    requiresAdminReview: true,
    adminReviewReason: ADULT_SUPERVISION_REVIEW_REASON,
    memberReviewJustification: justification,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewNotes: null,
    adminReviewedById: null,
    adminReviewedAt: null,
    parkForReview: true,
  };
}

/**
 * The date change's credit clamp (ALP-1276, `INV-MOD-013`). While the booking's
 * review is open its credit is only read, and the caller settles nothing at $0.
 */
export async function clampAppliedCreditOutsideReview(
  booking: Parameters<typeof openReviewBlocksNewPayment>[0],
  appliedBeforeClampCents: number,
  ...clamp: Parameters<typeof clampAppliedCreditToBookingPrice>
): Promise<{ appliedCreditCents: number; reviewOpen: boolean }> {
  if (openReviewBlocksNewPayment(booking)) return { appliedCreditCents: appliedBeforeClampCents, reviewOpen: true };
  return { appliedCreditCents: (await clampAppliedCreditToBookingPrice(...clamp)).appliedCreditCents, reviewOpen: false };
}

const GUEST_ADD_NEEDS_REVIEW_REASON_MESSAGE =
  "With these guests added, the booking would have no adult who has agreed to come, so an officer needs to look at it. Open Edit Booking, add the guests there and say why. Nothing was changed.";

/**
 * The review columns a guest add writes, decided before it writes anything
 * (ALP-1276). An add trips the rule when the booking's only adult has not agreed
 * to come yet. A member's written reason is what opens a review, and the add has
 * no field for one, so a member is refused and pointed at Edit Booking. An
 * officer's own add is recorded approved. The booking keeps its status.
 */
export function resolveGuestAddReviewFields(
  input: Omit<Parameters<typeof resolveModifyReviewUpdate>[0], "memberReviewJustification">,
): Omit<GuestPlan["reviewUpdate"], "parkForReview"> {
  try {
    const { parkForReview: _neverParksHere, ...fields } = resolveModifyReviewUpdate({
      ...input,
      memberReviewJustification: undefined,
    });
    return fields;
  } catch (err) {
    if (err instanceof BookingModifyReviewJustificationRequiredError) {
      throw new ApiError(GUEST_ADD_NEEDS_REVIEW_REASON_MESSAGE, 400);
    }
    throw err;
  }
}
