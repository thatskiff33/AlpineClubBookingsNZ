import type { Prisma } from "@prisma/client";
import { bookingFinalPriceCents } from "@/lib/booking-final-price";
import { EDIT_DOOR_BOOKING_INCLUDE } from "@/lib/booking-modify-validation";
import { bookingOwner } from "@/lib/booking-owner";
import { bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import {
  nightKey,
  persistRepricedPromotions,
  priceStoredBookingPromotions,
  promoArrivalDate,
  promotionView,
  type GuestClaim,
} from "@/lib/booking-promotions";
import type { StrandNightPrices } from "@/lib/booking-strand-night-prices";
import { capCarriedPromotionRecords, carriedCapRowScaler } from "@/lib/carried-promotion-cap";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import {
  editedBookingTotalCents,
  refuseNegativeStoredGuestTotals,
  valuedStrandNightPrices,
} from "@/lib/edit-night-valuation";
import logger from "@/lib/logger";
import {
  recordBookingNightAdjustments,
  restoreBookingNightAdjustments,
  snapshotBookingNightAdjustments,
} from "@/lib/night-adjustment-write";
import { calculatePromoDiscount } from "@/lib/pricing";
import {
  assignmentRequiresAssignedBooker,
  assignmentRequiresGuestSelection,
  hasAssignedMembers,
  scopeGuestsForAssignedMembers,
  scopedAssignmentMemberIds,
} from "@/lib/promo-guest-scope";
import { writeNightsLeft, type WaitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What approving a waitlist stay reads: what an edit reads, and whom each code took something off for. */
export const WAITLIST_APPROVAL_INCLUDE = {
  ...EDIT_DOOR_BOOKING_INCLUDE,
  promoRedemptions: {
    include: {
      ...EDIT_DOOR_BOOKING_INCLUDE.promoRedemptions.include,
      allocations: { select: { memberId: true } },
      nightAdjustments: { select: { beneficiaryMemberId: true, bookingGuestId: true, bookingGuestNightId: true } },
    },
  },
  guests: {
    include: {
      nights: {
        ...EDIT_DOOR_BOOKING_INCLUDE.guests.include.nights,
        select: { ...EDIT_DOOR_BOOKING_INCLUDE.guests.include.nights.select, id: true },
      },
    },
  },
} satisfies Prisma.BookingInclude;

export type WaitlistApprovalBooking = Prisma.BookingGetPayload<{ include: typeof WAITLIST_APPROVAL_INCLUDE }>;

const WRITER = "the waitlist approval";

type AcceptedRedemption = WaitlistApprovalBooking["promoRedemptions"][number];

/** Whom a code is given to: no members listed means anyone. */
type CodeTerms = Pick<AcceptedRedemption["promoCode"], "assignedMembersOnlyOwnNights" | "assignments">;

/** The nights earlier codes were recorded taking, so a later one could not. */
function nightsTakenBy(
  earlier: readonly AcceptedRedemption[],
  placeOf: (row: AcceptedRedemption["nightAdjustments"][number]) => { index: number; stayDate: Date | null } | undefined,
) {
  const claims = new Map<number, GuestClaim>();
  for (const { promoCode: { code }, nightAdjustments } of earlier) {
    for (const { index, stayDate } of nightAdjustments.flatMap((row) => placeOf(row) ?? [])) {
      const claim = claims.get(index) ?? { wholeGuestBy: null, nights: new Map() };
      claims.set(index, claim);
      if (stayDate) claim.nights.set(nightKey(stayDate), code);
      else claim.wholeGuestBy = code;
    }
  }
  return claims;
}

/**
 * Whom a code was given to when the stay was accepted. The club may since have
 * given it to others, or changed what being given it means, and what it was then
 * is not stored; what it took off, and for whom, is. So each reading is put
 * through the engine over the stay as accepted, today's first, and the first to
 * reach the guests recorded is the answer. None at all: the code stands as it is.
 */
function termsAsAccepted(
  booking: WaitlistApprovalBooking,
  redemption: AcceptedRedemption,
  earlier: readonly AcceptedRedemption[],
  held: readonly StrandNightPrices[],
): CodeTerms | undefined {
  const { promoCode, memberId: booker, nightAdjustments } = redemption;
  const holders = [...new Set([
    ...redemption.allocations.flatMap(({ memberId }) => memberId ?? []),
    ...nightAdjustments.map((row) => row.beneficiaryMemberId),
  ])];
  if (holders.length === 0) return undefined;

  const places = new Map(booking.guests.flatMap((guest, index) => [
    [guest.id, { index, stayDate: null as Date | null }] as const,
    ...guest.nights.map((night) => [night.id, { index, stayDate: night.stayDate }] as const),
  ]));
  const placeOf = (row: AcceptedRedemption["nightAdjustments"][number]) =>
    places.get(row.bookingGuestNightId ?? row.bookingGuestId ?? "");
  const { view, toOriginal } = promotionView(held, nightsTakenBy(earlier, placeOf));
  const reached = new Set(nightAdjustments.map((row) => placeOf(row)?.index));
  const counted = redemption.eligibleGuestCount ?? reached.size;
  const picked = new Set(redemption.guestTargets.map(({ bookingGuestId }) => bookingGuestId));

  const read = (terms: CodeTerms) => {
    const code = { ...promoCode, ...terms };
    const memberIds = terms.assignments.map(({ memberId }) => memberId);
    return { code, memberIds, ownNightsOf: scopedAssignmentMemberIds(code, memberIds) };
  };
  const namesTheHolders = (terms: CodeTerms) => {
    const { code, memberIds, ownNightsOf } = read(terms);
    if (hasAssignedMembers(ownNightsOf)) {
      return holders.every((memberId) => memberIds.includes(memberId)) &&
        nightAdjustments.every((row) => booking.guests[placeOf(row)?.index ?? -1]?.memberId === row.beneficiaryMemberId);
    }
    return holders.every((memberId) => memberId === booker) &&
      (!assignmentRequiresAssignedBooker(code, memberIds) || memberIds.some((memberId) => memberId === booker));
  };
  const reachesTheSame = (terms: CodeTerms) => {
    const { code, memberIds, ownNightsOf } = read(terms);
    const shown = assignmentRequiresGuestSelection(code, memberIds) && picked.size > 0
      ? view.filter((_, index) => picked.has(booking.guests[toOriginal[index]!]!.id))
      : scopeGuestsForAssignedMembers(view, ownNightsOf);
    const { targets } = calculatePromoDiscount(code, { totalPriceCents: booking.totalPriceCents, guests: shown });
    const given = new Set(targets.map(({ guest }) => toOriginal[view.findIndex((other) => other === guest)]));
    return given.size > 0 && given.size === (counted || given.size) && [...reached].every((index) => given.has(index));
  };

  const givenTo = (memberIds: string[], assignedMembersOnlyOwnNights: boolean): CodeTerms => ({
    assignedMembersOnlyOwnNights, assignments: memberIds.map((memberId) => ({ memberId })),
  });
  const readings = [
    { assignedMembersOnlyOwnNights: promoCode.assignedMembersOnlyOwnNights, assignments: promoCode.assignments },
    ...(booker && picked.size > 0 ? [givenTo([booker], false)] : []),
    givenTo(holders, true),
    givenTo([], true),
  ].filter(namesTheHolders);
  // None may, where the club has since changed what the code takes off or how many guests it is for.
  return readings.find(reachesTheSame) ?? readings[0];
}

/**
 * The codes the member accepted, judged as accepted: what a code asks before it
 * is TAKEN (still on, its dates, its lodges, who may use it) was answered then.
 * What it takes off and its own caps are read as they stand, and a code whose
 * holder's nights have all passed is released as an edit releases it (`INV-MONEY-024`).
 */
function acceptedCodes(booking: WaitlistApprovalBooking, held: readonly StrandNightPrices[]) {
  return bookingPromoRedemptions(booking).map((redemption, order, inOrder) => {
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
        ...termsAsAccepted(booking, redemption, inOrder.slice(0, order), held),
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
  const held = valuedStrandNightPrices(booking.guests, booking);
  const strands = held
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

  const redemptions = acceptedCodes(booking, held);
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
