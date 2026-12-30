import type { Prisma } from "@prisma/client";

import { countActiveGuestsForNight, getActiveGuestsForNight } from "@/lib/booking-guest-stay-ranges";
import { buildPendingAdultReservationNightIndex } from "@/lib/booking-request-pending-adult-reservations";
import { bookingHasCapacityOverride, bookingKeepsItsBeds, capacityHoldingBookingFilter } from "@/lib/booking-status";
import { checkCapacityForGuestRanges, type CapacityProposedGuest, type NightAvailability } from "@/lib/capacity";
import { formatDateOnly, parseDateOnly } from "@/lib/date-only";
import { listConfirmedPartnerPairs } from "@/lib/double-bed-sharing";
import { getLodgePartnerSharedCapacityStatus } from "@/lib/lodge-capacity";
import logger from "@/lib/logger";
import { overCapacityNights } from "@/lib/over-capacity-confirmation";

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
 * Both leave a night short of beds, so it asks whether the lodge is too small
 * for this booking and everyone who was let in within capacity: their guests,
 * and a school hold's unnamed adults. Set aside are the bookings stamped as let
 * in over capacity (`INV-LOCKOUT-042`) and the beds no booking has, such as a hut
 * leader's. A couple staying the night may share a double bed, so they may take
 * one bed. When it cannot tell, the booking is kept: a stamped party is set aside
 * whole, and a night under a whole-lodge hold is never read as cut.
 * `nightDetails` is `checkBedsForPayment`'s.
 */
export async function bedsLostToCapacityCut(
  tx: Prisma.TransactionClient,
  lodgeId: string,
  booking: { id: string; checkIn: Date; checkOut: Date; guests: CapacityProposedGuest[]; capacityOverriddenAt: Date | null },
  nightDetails: NightAvailability[],
): Promise<boolean> {
  const shortNights = overCapacityNights({ nightDetails }).map((night) => parseDateOnly(night.date));
  if (shortNights.length === 0 || bookingHasCapacityOverride(booking)) return false;
  const letInWithinCapacity = await tx.booking.findMany({
    where: {
      ...capacityHoldingBookingFilter(),
      id: { not: booking.id },
      lodgeId,
      checkIn: { lt: booking.checkOut },
      checkOut: { gt: booking.checkIn },
      capacityOverriddenAt: null,
    },
    select: {
      checkIn: true,
      checkOut: true,
      guests: { include: { nights: true } },
      pendingAdultReservationNights: { select: { night: true, adultCount: true } },
    },
  });
  const { capacity, partnerSharedHeadroom } = await getLodgePartnerSharedCapacityStatus(lodgeId, tx);
  const unnamedAdults = buildPendingAdultReservationNightIndex(
    letInWithinCapacity.flatMap((stay) => stay.pendingAdultReservationNights), shortNights,
  );
  const stays = [booking, ...letInWithinCapacity];
  const couples = partnerSharedHeadroom === 0
    ? []
    : await listConfirmedPartnerPairs(stays.flatMap((stay) => stay.guests.flatMap((guest) => guest.memberId ?? [])), tx);
  return shortNights.some((night) => {
    const here = new Set(
      stays.flatMap((stay) => getActiveGuestsForNight<CapacityProposedGuest>(stay.guests, night, stay)).map((guest) => guest.memberId),
    );
    const shared = couples.filter((pair) => here.has(pair.memberAId) && here.has(pair.memberBId)).length;
    const beds = stays.reduce(
      (sum, stay) => sum + countActiveGuestsForNight(stay.guests, night, stay),
      unnamedAdults.get(formatDateOnly(night)) ?? 0,
    );
    return beds > capacity + Math.min(shared, partnerSharedHeadroom);
  });
}
