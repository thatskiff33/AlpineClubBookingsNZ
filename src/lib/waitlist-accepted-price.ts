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
import { writeNightsLeft, type WaitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What approving a waitlist stay reads: what an edit reads, and whom each code took something off for. */
export const WAITLIST_APPROVAL_INCLUDE = {
  ...EDIT_DOOR_BOOKING_INCLUDE,
  guests: {
    include: {
      nights: {
        ...EDIT_DOOR_BOOKING_INCLUDE.guests.include.nights,
        select: { ...EDIT_DOOR_BOOKING_INCLUDE.guests.include.nights.select, id: true },
      },
    },
  },
  promoRedemptions: {
    include: {
      ...EDIT_DOOR_BOOKING_INCLUDE.promoRedemptions.include,
      allocations: { select: { memberId: true } },
      nightAdjustments: { select: { beneficiaryMemberId: true, bookingGuestId: true, bookingGuestNightId: true } },
    },
  },
} satisfies Prisma.BookingInclude;

export type WaitlistApprovalBooking = Prisma.BookingGetPayload<{ include: typeof WAITLIST_APPROVAL_INCLUDE }>;

const WRITER = "the waitlist approval";

type AcceptedRedemption = WaitlistApprovalBooking["promoRedemptions"][number];

/**
 * Whose nights a code reached when the stay was accepted, read from what was
 * recorded then: the club may since have given it to other members, or changed
 * what being given it means. No members listed means it is open to anyone.
 */
function reachAsAccepted(
  { promoCode, ...redemption }: AcceptedRedemption,
  guests: WaitlistApprovalBooking["guests"],
) {
  const booker = redemption.memberId;
  const { nightAdjustments, guestTargets } = redemption;
  const givenTo = (memberIds: string[], assignedMembersOnlyOwnNights: boolean, picked = guestTargets) => ({
    guestTargets: picked,
    terms: { assignedMembersOnlyOwnNights, assignments: memberIds.map((memberId) => ({ memberId })) },
  });
  const openToAnyone = givenTo([], true);
  const asItIsNow = {
    guestTargets,
    terms: { assignedMembersOnlyOwnNights: promoCode.assignedMembersOnlyOwnNights, assignments: promoCode.assignments },
  };

  const holders = redemption.allocations.flatMap(({ memberId }) => memberId ?? []);
  // Only a code kept to its members' own nights is held by anyone but the booker.
  if (holders.some((memberId) => memberId !== booker)) return givenTo(holders, true);

  const guestOf = new Map(guests.flatMap((guest) => [guest.id, ...guest.nights.map(({ id }) => id)].map((id) => [id, guest] as const)));
  const spentOn = nightAdjustments.map((row) => guestOf.get(row.bookingGuestNightId ?? row.bookingGuestId ?? ""));
  const reached = new Set(spentOn.map((guest) => guest?.id));
  const counted = redemption.eligibleGuestCount ?? reached.size;

  // Picks outlive a change that stopped the code asking for them, so they count only where the record agrees.
  const picked = new Set(guestTargets.map(({ bookingGuestId }) => bookingGuestId));
  if (booker && picked.size > 0 && counted <= picked.size && [...reached].every((id) => id && picked.has(id))) {
    const some = reached.size > 0 && counted < picked.size;
    return givenTo([booker], false, some ? guestTargets.filter(({ bookingGuestId }) => reached.has(bookingGuestId)) : guestTargets);
  }
  if (holders.length === 0) return asItIsNow;

  // The booker alone holds an open code whoever it is spent on, and one given to them only on their own nights.
  if (!guests.some((guest) => guest.memberId === booker)) return openToAnyone;
  if (reached.size === 0) return asItIsNow;
  if (counted > reached.size || nightAdjustments.some((row, index) => spentOn[index]?.memberId !== row.beneficiaryMemberId)) return openToAnyone;
  // A code for one guest leaves the same record either way.
  return promoCode.maxGuestsPerBooking === 1 && promoCode.assignments.length === 0 ? openToAnyone : givenTo(holders, true);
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
    const { guestTargets, terms } = reachAsAccepted(redemption, booking.guests);
    return {
      ...redemption,
      guestTargets,
      promoCode: {
        ...promoCode,
        active: true,
        validFrom: null,
        validUntil: null,
        bookingStartFrom: null,
        bookingStartUntil: null,
        membersOnly: false,
        lodges: [],
        ...terms,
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
