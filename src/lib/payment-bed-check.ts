import type { Prisma } from "@prisma/client";

import { countActiveGuestsForNight } from "@/lib/booking-guest-stay-ranges";
import { bookingHasCapacityOverride, bookingKeepsItsBeds, capacityHoldingBookingFilter } from "@/lib/booking-status";
import { checkCapacityForGuestRanges, type CapacityProposedGuest, type NightAvailability } from "@/lib/capacity";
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

/**
 * `INV-ADDPAY-007`: has this booking lost its beds to a cut in the lodge's
 * capacity? Being overbooked onto its nights never costs an approved, unpaid
 * request its beds, but an officer lowering the capacity does, once its deadline
 * is up. So only the deadline job asks this; paying first always ends it.
 *
 * Both leave a night short of beds. They are told apart by who else is there:
 * everyone let in over capacity carries the stamp (`INV-LOCKOUT-042`), so a night
 * still short with all of them set aside was cut. A night under a whole-lodge
 * hold is never read as cut. `nightDetails` is `checkBedsForPayment`'s.
 */
export async function bedsLostToCapacityCut(
  tx: Prisma.TransactionClient,
  lodgeId: string,
  booking: { id: string; checkIn: Date; checkOut: Date; capacityOverriddenAt: Date | null },
  nightDetails: NightAvailability[],
): Promise<boolean> {
  const shortNights = nightDetails.filter((night) => !night.wholeLodgeHeld && night.availableBeds < 0);
  if (shortNights.length === 0 || bookingHasCapacityOverride(booking)) return false;
  const letInOverCapacity = await tx.booking.findMany({
    where: {
      ...capacityHoldingBookingFilter(),
      id: { not: booking.id },
      lodgeId,
      checkIn: { lt: booking.checkOut },
      checkOut: { gt: booking.checkIn },
      capacityOverriddenAt: { not: null },
    },
    select: { checkIn: true, checkOut: true, guests: { include: { nights: true } } },
  });
  return shortNights.some((night) => {
    const theirBeds = letInOverCapacity.reduce((beds, other) => beds + countActiveGuestsForNight(other.guests, night.date, other), 0);
    return night.availableBeds + theirBeds < 0;
  });
}
