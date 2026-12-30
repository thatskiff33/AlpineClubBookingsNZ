import type { Prisma } from "@prisma/client";

import { bookingKeepsItsBeds } from "@/lib/booking-status";
import { checkCapacityForGuestRanges, type CapacityProposedGuest } from "@/lib/capacity";
import logger from "@/lib/logger";

/**
 * ALP-1288 (`INV-LOCKOUT-042`): the one answer every payment door reads. The
 * stay is counted against everybody else's beds, and a booking those beds do not
 * leave room for may still pay when its own beds are already its own
 * (`bookingKeepsItsBeds`). The caller holds the lodge's capacity lock and
 * passes the booking as re-read under it.
 *
 * A whole-lodge hold placed on another booking counts as a full lodge here and
 * is treated the same way (ADR-001, #118). It stops only new admissions
 * (decision 5, `INV-CAP-021`); a clash with a booking already in is allowed,
 * shown to officers and sorted out by hand (decision 1), so a payment never
 * refuses or cancels that booking because of it.
 */
export async function checkBedsForPayment(
  tx: Prisma.TransactionClient,
  lodgeId: string,
  booking: Parameters<typeof bookingKeepsItsBeds>[0] & {
    id: string;
    checkIn: Date;
    checkOut: Date;
    guests: CapacityProposedGuest[];
  },
) {
  const { available, nightDetails } = await checkCapacityForGuestRanges(
    lodgeId, booking.checkIn, booking.checkOut, booking.guests, booking.id, tx,
  );
  const mayPay = available || bookingKeepsItsBeds(booking);
  if (!available && mayPay) {
    logger.info(
      { bookingId: booking.id, status: booking.status },
      "Payment goes ahead on a full lodge: this booking already holds its beds, or an officer let it in over capacity",
    );
  }
  return { mayPay, nightDetails };
}
