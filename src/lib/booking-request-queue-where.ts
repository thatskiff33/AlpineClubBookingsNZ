import type {
  AdminReviewStatus,
  BookingChangeRequestStatus,
  BookingStatus,
  Prisma,
} from "@prisma/client";
import {
  ADDITIONAL_ASK_RETIRED_BOOKING_STATUSES,
  isAdditionalAskRetiredBookingStatus,
} from "@/lib/additional-payment-chase";

/**
 * The where-clause behind each Booking Requests queue, defined once (#4969,
 * `INV-SSOT`). The list a tab shows and the pending count that badges it
 * (`getBookingRequestPendingCounts`, read by the sidebar, the dashboard card and
 * the page's tab badges) both build their query here, so narrowing a list
 * narrows its count in the same edit. The public-request queue has the same
 * shape in `buildBookingRequestListWhere` (`booking-request.ts`).
 *
 * Pure and Prisma-client-free, so any route or service can import it.
 */

/**
 * ALP-1356 (`INV-MOD-057`): the bookings whose review waits for an officer. The
 * review is open and the booking has not ended: whoever or whatever ends it
 * (CANCELLED, BUMPED or deleted) ends the wait, without writing to the review.
 */
export function reviewAwaitsOfficerFilter() {
  return {
    deletedAt: null,
    adminReviewStatus: "PENDING",
    status: { notIn: [...ADDITIONAL_ASK_RETIRED_BOOKING_STATUSES] },
  } satisfies Prisma.BookingWhereInput;
}

/** `reviewAwaitsOfficerFilter`, for a booking already read. */
export function reviewAwaitsOfficer(booking: {
  status: BookingStatus;
  deletedAt: Date | null;
  adminReviewStatus: AdminReviewStatus | null;
}): boolean {
  return (
    !booking.deletedAt &&
    booking.adminReviewStatus === "PENDING" &&
    !isAdditionalAskRetiredBookingStatus(booking.status)
  );
}

/** Approvals: bookings waiting for an officer's review, or already decided. */
export function buildBookingReviewListWhere(
  status: "PENDING" | "APPROVED" | "REJECTED" | "ALL",
): Prisma.BookingWhereInput {
  if (status === "PENDING") return reviewAwaitsOfficerFilter();
  if (status !== "ALL") return { deletedAt: null, adminReviewStatus: status };
  return {
    OR: [
      reviewAwaitsOfficerFilter(),
      { deletedAt: null, adminReviewStatus: { in: ["APPROVED", "REJECTED"] } },
    ],
  };
}

/**
 * Changes: locked-period change requests only. A POLICY_EXCEPTION change
 * request shares the table but is listed and decided on the Policy Exceptions
 * tab (#2524), so it is excluded here and counted there.
 */
export function buildLockedPeriodChangeRequestListWhere(
  status: BookingChangeRequestStatus | "ALL",
): Prisma.BookingChangeRequestWhereInput {
  return status === "ALL"
    ? { kind: "LOCKED_PERIOD" }
    : { kind: "LOCKED_PERIOD", status };
}

/**
 * Policy Exceptions, source one of two: requests to make a NEW booking
 * (#2526). The tab merges this with the modification source below.
 */
export function buildNewBookingExceptionQueueWhere(
  status: BookingChangeRequestStatus | "ALL",
): Prisma.NewBookingPolicyExceptionRequestWhereInput {
  return status === "ALL" ? {} : { status };
}

/**
 * Policy Exceptions, source two of two: POLICY_EXCEPTION change requests, the
 * exception requests for an existing booking's modification (#2524).
 */
export function buildModificationExceptionQueueWhere(
  status: BookingChangeRequestStatus | "ALL",
): Prisma.BookingChangeRequestWhereInput {
  return status === "ALL"
    ? { kind: "POLICY_EXCEPTION" }
    : { kind: "POLICY_EXCEPTION", status };
}
