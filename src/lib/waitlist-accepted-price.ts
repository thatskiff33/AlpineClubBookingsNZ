import type { Prisma } from "@prisma/client";
import { bookingFinalPriceCents } from "@/lib/booking-final-price";
import { EDIT_DOOR_BOOKING_INCLUDE } from "@/lib/booking-modify-validation";
import { bookingOwner } from "@/lib/booking-owner";
import { bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import { persistRepricedPromotions, priceStoredBookingPromotions, promoArrivalDate } from "@/lib/booking-promotions";
import { capCarriedPromotionRecords, carriedCapRowScaler } from "@/lib/carried-promotion-cap";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import { editedBookingTotalCents, refuseNegativeStoredGuestTotals, valuedStrandNightPrices } from "@/lib/edit-night-valuation";
import logger from "@/lib/logger";
import {
  recordBookingNightAdjustments,
  restoreBookingNightAdjustments,
  snapshotBookingNightAdjustments,
} from "@/lib/night-adjustment-write";
import { assignedMembersOnlyOwnNights } from "@/lib/promo-guest-scope";
import { writeNightsLeft, type WaitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What approving a waitlist stay reads: what an edit reads, and who each code was given to. */
export const WAITLIST_APPROVAL_INCLUDE = {
  ...EDIT_DOOR_BOOKING_INCLUDE,
  promoRedemptions: {
    include: { ...EDIT_DOOR_BOOKING_INCLUDE.promoRedemptions.include, allocations: { select: { memberId: true } } },
  },
} satisfies Prisma.BookingInclude;

export type WaitlistApprovalBooking = Prisma.BookingGetPayload<{ include: typeof WAITLIST_APPROVAL_INCLUDE }>;

const WRITER = "the waitlist approval";

type AcceptedRedemption = WaitlistApprovalBooking["promoRedemptions"][number];

/**
 * Who a code was given to when the stay was accepted, read from what it was used
 * for. An assigned code reaches only its own members' nights, so today's list
 * would drop a discount the club has since taken from a member, or add one for a
 * member who had none. Empty means open to anyone.
 */
function assignedAsAccepted({ promoCode, ...redemption }: AcceptedRedemption, guests: WaitlistApprovalBooking["guests"]) {
  const booker = redemption.memberId;
  // The booker picked the guests, so only a code given to the booker has any stored.
  if (!assignedMembersOnlyOwnNights(promoCode)) return booker && redemption.guestTargets.length > 0 ? [{ memberId: booker }] : [];
  const holders = redemption.allocations.flatMap(({ memberId }) => (memberId ? [{ memberId }] : []));
  // An open code on an organisation's booking names nobody.
  if (holders.length === 0) return booker ? promoCode.assignments : [];
  if (holders.some(({ memberId }) => memberId !== booker)) return holders;
  // The booker alone: an open code is recorded so, and so is one given to the booker.
  const open = !guests.some((guest) => guest.memberId === booker) || (redemption.eligibleGuestCount ?? 0) > 1;
  return open || promoCode.assignments.length === 0 ? [] : holders;
}

/**
 * The codes the member accepted, judged as accepted: what a code asks before it
 * is TAKEN (still on, its dates, its lodges, who may use it) was answered then.
 * What it takes off and its own caps are read as they stand, and a code whose
 * holder's nights have all passed is released as an edit releases it (`INV-MONEY-024`).
 */
function acceptedCodes(booking: WaitlistApprovalBooking) {
  return bookingPromoRedemptions(booking).map((redemption) => {
    const { promoCode } = redemption;
    return {
      ...redemption,
      promoCode: {
        ...promoCode,
        active: true,
        validFrom: null,
        validUntil: null,
        bookingStartFrom: null,
        bookingStartUntil: null,
        membersOnly: false,
        lodges: [],
        assignments: assignedAsAccepted(redemption, booking.guests),
      },
    };
  });
}

/**
 * Take the nights that have passed off a stay whose price the member already
 * accepted, and answer what the nights left cost (`INV-CAP-044`). They are valued
 * as an edit that takes nights off values them (`INV-MOD-028`): a stored night
 * price stays, group discount included, and the season's rates are not read. The
 * codes are worked out again over those nights. Never more than was accepted: a
 * code whose terms were cut meanwhile keeps enough of its discount for that.
 *
 * The caller holds `lock(1)` and the lodge key; the code rows are locked here.
 */
export async function chargeNightsLeftAtAcceptedPrice(
  tx: Prisma.TransactionClient,
  booking: WaitlistApprovalBooking,
  stay: WaitlistStayLeft<WaitlistApprovalBooking["guests"][number]>,
  todayAtClub: CalendarDate,
  format: ClubFormat,
): Promise<number> {
  const bookingId = booking.id;
  refuseNegativeStoredGuestTotals(logger, { bookingId, site: WRITER }, booking.guests);
  const staying = new Set(stay.guests.map((guest) => guest.id));
  // Valued on every night held, then cut: a blank night's share is of its guest's whole stored total.
  const strands = valuedStrandNightPrices(booking.guests, booking)
    .filter((strand) => staying.has(strand.bookingGuestId))
    .map((strand) => {
      const left = strand.nightDates.flatMap((night, index) => (night >= stay.checkIn ? [index] : []));
      return {
        ...strand,
        firstNight: stay.checkIn,
        nightDates: left.map((index) => strand.nightDates[index]!),
        perNightRates: left.map((index) => strand.perNightRates[index]!),
      };
    });
  const guestCents = new Map(strands.map((strand) => [
    strand.bookingGuestId, strand.perNightRates.reduce((sum, cents) => sum + cents, 0),
  ]));
  const totalPriceCents = editedBookingTotalCents(booking, [...guestCents.values()].reduce((sum, cents) => sum + cents, 0));

  const redemptions = acceptedCodes(booking);
  const decided = redemptions.length === 0 ? null : await priceStoredBookingPromotions(tx, {
    bookingId,
    redemptions,
    memberId: bookingOwner(booking).memberId,
    bookingCheckIn: promoArrivalDate(booking),
    totalPriceCents,
    guests: strands,
    lodgeId: booking.lodgeId,
    todayAtClub,
  });
  const decidedCents = decided?.priced.priceAdjustmentCents ?? 0;
  const finalPriceCents = Math.min(
    bookingFinalPriceCents({ totalPriceCents, promoAdjustmentCents: decidedCents }),
    booking.finalPriceCents,
  );
  const promoAdjustmentCents = finalPriceCents - totalPriceCents;

  if (promoAdjustmentCents === decidedCents) {
    const promo = decided && await persistRepricedPromotions(tx, decided);
    await writeNightsLeft(tx, booking, stay, { guestCents, totalPriceCents, promoAdjustmentCents });
    await recordBookingNightAdjustments(tx, {
      format, bookingId, writer: WRITER,
      guestIds: strands.map((strand) => strand.bookingGuestId),
      targets: promo?.adjustmentTargets ?? [],
    });
    return finalPriceCents;
  }
  // The stored discount stands, cut to fit, as an edit under way carries it.
  const snapshot = await snapshotBookingNightAdjustments(tx, bookingId);
  const scaled = await capCarriedPromotionRecords(tx, {
    bookingId, storedPromoAdjustmentCents: booking.promoAdjustmentCents, cappedPromoAdjustmentCents: promoAdjustmentCents,
  });
  await writeNightsLeft(tx, booking, stay, { guestCents, totalPriceCents, promoAdjustmentCents });
  await restoreBookingNightAdjustments(tx, { snapshot, writer: WRITER, scaleSurvivors: carriedCapRowScaler(scaled) });
  return finalPriceCents;
}
