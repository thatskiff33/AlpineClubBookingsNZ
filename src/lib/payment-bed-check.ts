import type { BookingStatus, Prisma } from "@prisma/client";

import { countActiveGuestsForNight, getActiveGuestsForNight } from "@/lib/booking-guest-stay-ranges";
import { buildPendingAdultReservationNightIndex } from "@/lib/booking-request-pending-adult-reservations";
import { bookingHasCapacityOverride, bookingKeepsItsBeds, capacityHoldingBookingFilter } from "@/lib/booking-status";
import { acquireLodgeCapacityLock, checkCapacityForGuestRanges, type CapacityProposedGuest, type NightAvailability } from "@/lib/capacity";
import { formatDateOnly, parseDateOnly } from "@/lib/date-only";
import { listConfirmedPartnerPairs } from "@/lib/double-bed-sharing";
import { getLodgePartnerSharedCapacityStatus } from "@/lib/lodge-capacity";
import { getDefaultLodgeId } from "@/lib/lodges";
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

/** A booking as a card payment door re-reads it under its lodge's lock. */
const CARD_OFFER_INCLUDE = {
  // Per-night sets (#713): a stay with a gap is counted on the nights it has.
  guests: { include: { nights: true, member: { select: { ageTier: true } } } },
  originBookingRequest: { select: { id: true } },
} as const satisfies Prisma.BookingInclude;
type BookingForCardOffer = Prisma.BookingGetPayload<{ include: typeof CARD_OFFER_INCLUDE }>;

/**
 * ALP-1378 (`INV-LOCKOUT-042`): may this booking be offered a card payment now?
 * The payment link and the member's pay step ask it before a first payment,
 * before handing back one the member has not finished, and before a new one
 * after a refund. It takes the lodge's capacity lock, then judges only what it
 * reads after it. `refuseFirst` throws the door's own refusals, which come
 * before the count of beds.
 *
 * It only reads. A "no" leaves a payment already started as it is, so it can be
 * offered again if beds come back; a page still open can finish it, and the
 * check when the money arrives decides that. The doors still retire one at the
 * wrong amount or currency, before they ask.
 */
export async function checkCardPaymentOffer(
  tx: Prisma.TransactionClient,
  bookingId: string,
  payableStatuses: readonly BookingStatus[],
  refuseFirst: (booking: BookingForCardOffer) => void | Promise<void>,
): Promise<"mayPay" | "notPayable" | "noBeds"> {
  // Before the lock, only its key is read: a booking never changes lodge.
  const lockTarget = await tx.booking.findUnique({ where: { id: bookingId }, select: { lodgeId: true } });
  const lodgeId = lockTarget?.lodgeId ?? (await getDefaultLodgeId(tx));
  await acquireLodgeCapacityLock(tx, lodgeId);

  const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: CARD_OFFER_INCLUDE });
  if (!booking || !payableStatuses.includes(booking.status)) return "notPayable";
  await refuseFirst(booking);
  return (await checkBedsForPayment(tx, lodgeId, booking)).mayPay ? "mayPay" : "noBeds";
}

/**
 * `INV-ADDPAY-007`: has this booking lost its beds to a cut in the lodge's
 * capacity? Being overbooked onto its nights never cancels an approved, unpaid
 * request at its deadline, but an officer lowering the capacity does. So only
 * the deadline job asks this; paying first always ends it.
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
