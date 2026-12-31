import {
  CHANGE_REQUEST_UNNAMED_SUMMARY,
  linkedGuestChangeRequestSummary,
} from "@/lib/booking-change-request-guest-view";
import { reviewAwaitsOfficer } from "@/lib/booking-request-queue-where";
import { openReviewBlocksNewPayment, reviewReasonFor } from "@/lib/booking-review";
import { bookingHoldsCapacity } from "@/lib/booking-status";
import type { BookingDetailViewer } from "./booking-detail-viewer";
import type { BookingDetailRecord } from "./load-booking-detail";

type LoadedChangeRequest = BookingDetailRecord["changeRequests"][number];

/** One change request as the booking page lists it: what this viewer may read of it. */
export interface BookingChangeRequestNotice
  extends Pick<LoadedChangeRequest, "id" | "status" | "createdAt" | "reason" | "adminNotes"> {
  /** What was asked for, in one line. */
  summary: string;
}

/** The booking facts `BookingReviewNotices` draws, for one viewer. */
export interface BookingReviewNoticesData
  extends Pick<
    BookingDetailRecord,
    | "status"
    | "createdBy"
    | "requiresAdminReview"
    | "adminReviewStatus"
    | "adminReviewReason"
    | "adminReviewNotes"
    | "memberReviewJustification"
    | "draftExpiresAt"
  > {
  /** ALP-1356: an officer can still decide it: open, on a booking that has not ended. */
  reviewAwaitsOfficer: boolean;
  /** ALP-1276: an officer must decide before it can be paid, parked or not. */
  paymentWaitsForReview: boolean;
  /** ALP-1283: false when the lodge had no room for it, so approval alone does not make it payable. */
  holdsBeds: boolean;
  changeRequests: BookingChangeRequestNotice[];
}

/**
 * WHAT THIS VIEWER READS IN THE REVIEW NOTICES (ALP-1275, ALP-1318). The booking's owner
 * and admin-type viewers read everything. A member who is only a guest on the
 * booking reads that a change was asked for, what it was in
 * `linkedGuestChangeRequestSummary`'s words, and its status; not the request's
 * reason or the club's reply. The review reason goes with them, because an
 * approved request's own reason is saved into `memberReviewJustification`. Of
 * the review itself they read the decision and not the officer's note.
 *
 * Decided here, where the page's data is built, so the component is never
 * handed the withheld text. `canSeeOwnerCredit` is the page's one rule for who
 * is more than a linked guest (`INV-SSOT`).
 */
export function bookingReviewNoticesFor(
  booking: BookingDetailRecord,
  viewer: Pick<BookingDetailViewer, "canSeeOwnerCredit">,
): BookingReviewNoticesData {
  const readsAll = viewer.canSeeOwnerCredit;
  return {
    status: booking.status,
    createdBy: booking.createdBy,
    requiresAdminReview: booking.requiresAdminReview,
    adminReviewStatus: booking.adminReviewStatus,
    adminReviewReason: reviewReasonFor(booking, { readsNights: readsAll }),
    adminReviewNotes: readsAll ? booking.adminReviewNotes : null,
    memberReviewJustification: readsAll ? booking.memberReviewJustification : null,
    reviewAwaitsOfficer: reviewAwaitsOfficer(booking),
    paymentWaitsForReview:
      booking.status === "AWAITING_REVIEW" || openReviewBlocksNewPayment(booking),
    holdsBeds: bookingHoldsCapacity({
      status: booking.status,
      isRequestConverted: Boolean(booking.originBookingRequest),
      hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
    }),
    draftExpiresAt: booking.draftExpiresAt,
    changeRequests: booking.changeRequests.map((request) => ({
      id: request.id,
      status: request.status,
      createdAt: request.createdAt,
      reason: readsAll ? request.reason : null,
      adminNotes: readsAll ? request.adminNotes : null,
      summary: readsAll
        ? storedSummary(request.requestedChanges)
        : linkedGuestChangeRequestSummary(request.requestedChanges),
    })),
  };
}

function storedSummary(requestedChanges: LoadedChangeRequest["requestedChanges"]): string {
  const stored = requestedChanges as { requested?: { summary?: string | null } };
  return stored.requested?.summary ?? CHANGE_REQUEST_UNNAMED_SUMMARY;
}
