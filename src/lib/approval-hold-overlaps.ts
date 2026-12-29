import { findOverlappingCapacityHoldingBookings, type HoldConflictBooking } from "@/lib/capacity";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/**
 * The existing bookings a school or member whole-lodge approval's new hold
 * overlaps (ADR-001 decision 1, #119), for the officer to sort out: read-only,
 * ADMIN-ONLY, and never a refusal. Run AFTER the approval's commit and outside
 * its locks. It leaves out the approval's own booking. Null when the check
 * failed, which must not undo a saved approval and is not the same as none
 * (ALP-1143).
 */
export async function readApprovalHoldOverlaps(
  held: { lodgeId: string; bookingId: string },
  stay: { checkIn: Date; checkOut: Date },
): Promise<HoldConflictBooking[] | null> {
  try {
    return await findOverlappingCapacityHoldingBookings(prisma, {
      lodgeId: held.lodgeId,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      excludeBookingId: held.bookingId,
    });
  } catch (err) {
    logger.error(
      { err, bookingId: held.bookingId },
      "Failed to compute exclusive-hold conflicts for an approved booking request",
    );
    return null;
  }
}

/**
 * What the approval's audit entry says about those bookings. A check that failed
 * writes no count and no list, because "0 overlaps" would tell a later reader
 * the lodge was clear when nobody knows (ALP-1156). Entries written before that
 * recorded a failed check as 0 and are left as they are (`INV-OPS-012`).
 */
export const approvalHoldOverlapsAudit = (overlaps: HoldConflictBooking[] | null) =>
  overlaps
    ? { overlappingConflictCount: overlaps.length, overlappingConflictBookingIds: overlaps.map((booking) => booking.id) }
    : { overlappingConflictCheckFailed: true };
