import type { Prisma } from "@prisma/client";
import { bookingDiscountCents, bookingFinalPriceCents } from "@/lib/booking-final-price";
import { EDIT_DOOR_BOOKING_INCLUDE } from "@/lib/booking-modify-validation";
import { bookingOwner } from "@/lib/booking-owner";
import { bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import {
  claimForPromotion,
  persistRepricedPromotions,
  priceStoredBookingPromotions,
  promoArrivalDate,
  promotionView,
  type PricedBookingPromotions,
  type PromotionClaims,
} from "@/lib/booking-promotions";
import type { StrandNightPrices } from "@/lib/booking-strand-night-prices";
import { capCarriedPromotionRecords, carriedCapRowScaler } from "@/lib/carried-promotion-cap";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import {
  editedBookingTotalCents,
  NegativeEditedHeadlineError,
  refuseNegativeStoredGuestTotals,
  valuedStrandNightPrices,
} from "@/lib/edit-night-valuation";
import logger from "@/lib/logger";
import {
  deriveNightAdjustmentState,
  memberBenefitAllocations,
  recordBookingNightAdjustments,
  restoreBookingNightAdjustments,
  snapshotBookingNightAdjustments,
  type PromoAdjustmentTarget,
} from "@/lib/night-adjustment-write";
import { calculatePromoDiscountForGuestRates } from "@/lib/promo";
import { PROMO_ELIGIBILITY_ALREADY_ACCEPTED } from "@/lib/promo-accepted-eligibility";
import {
  assignmentRequiresAssignedBooker,
  assignmentRequiresGuestSelection,
  hasAssignedMembers,
  scopedAssignmentMemberIds,
} from "@/lib/promo-guest-scope";
import { writeNightsLeft, type WaitlistStayLeft } from "@/lib/waitlist-nights-left";

/** What approving a waitlist stay reads: what an edit reads, and whom each code took something off for. */
export const WAITLIST_APPROVAL_INCLUDE = {
  ...EDIT_DOOR_BOOKING_INCLUDE,
  promoRedemptions: {
    include: {
      ...EDIT_DOOR_BOOKING_INCLUDE.promoRedemptions.include,
      allocations: { select: { memberId: true, priceAdjustmentCents: true, freeNightsUsed: true } },
      nightAdjustments: { select: { beneficiaryMemberId: true, bookingGuestId: true, bookingGuestNightId: true, amountCents: true } },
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

const centsOf = (amounts: readonly number[]) => amounts.reduce((sum, cents) => sum + cents, 0);

type AcceptedRedemption = WaitlistApprovalBooking["promoRedemptions"][number];

/** Where each row a code recorded sits, by the night's id or, for one on the whole guest, the guest's. */
const adjustmentPlaces = (booking: WaitlistApprovalBooking) =>
  new Map<string, Pick<PromoAdjustmentTarget, "guestIndex" | "scope" | "stayDate">>(booking.guests.flatMap((guest, guestIndex) => [
    [guest.id, { guestIndex, scope: "guest", stayDate: null }] as const,
    ...guest.nights.map((night) => [night.id, { guestIndex, scope: "night", stayDate: night.stayDate }] as const),
  ]));

/** Whom a code is given to: no members listed means anyone. */
type CodeTerms = Pick<AcceptedRedemption["promoCode"], "assignedMembersOnlyOwnNights" | "assignments">;

/**
 * Whom a code was given to when the stay was accepted. The club may since have
 * given it to others, or changed what being given it means, and what it was then
 * is not stored; what it took off, and for whom, is. So each reading is put
 * through the engine over the stay as accepted, today's first, and the first to
 * give what was recorded is the answer. Two may, where the club has since changed
 * whose the code is and it is for fewer guests than are staying, or a guest had to
 * agree to the stay: today's then stands.
 */
function termsAsAccepted(
  booking: WaitlistApprovalBooking,
  redemption: AcceptedRedemption,
  earlier: readonly AcceptedRedemption[],
  held: readonly StrandNightPrices[],
): CodeTerms | undefined {
  const { promoCode, memberId: booker, eligibleGuestCount } = redemption;
  const places = adjustmentPlaces(booking);
  const recorded = ({ nightAdjustments }: AcceptedRedemption) => nightAdjustments.flatMap((row) => {
    const place = places.get(row.bookingGuestNightId ?? row.bookingGuestId ?? "");
    return place ? [{ ...place, beneficiaryMemberId: row.beneficiaryMemberId }] : [];
  });
  const rows = recorded(redemption);
  const holders = new Set([
    ...redemption.allocations.flatMap(({ memberId }) => memberId ?? []),
    ...rows.map((row) => row.beneficiaryMemberId),
  ]);

  const claims: PromotionClaims = new Map();
  for (const other of earlier) claimForPromotion(claims, other.promoCode.code, recorded(other));
  // A guest who had yet to agree was not shown to the code (D-3813-4). When each did, against
  // when it was priced, is not reliably stored: so as they are now, then as if still to agree.
  const parties = [held, held.map((strand, index) =>
    booking.guests[index]!.consentRequestedAt && !rows.some((row) => row.guestIndex === index)
      ? { ...strand, consentStatus: "PENDING" as const }
      : strand)].map((guests) => promotionView(guests, claims));
  const picked = new Set(redemption.guestTargets.map(({ bookingGuestId }) => bookingGuestId));

  const read = (terms: CodeTerms) => {
    const code = { ...promoCode, ...terms };
    const memberIds = terms.assignments.map(({ memberId }) => memberId);
    const ownNightsOf = scopedAssignmentMemberIds(code, memberIds);
    // Only a member's own booking may use a code that is not for its members' own nights.
    const refused = booker === null || (assignmentRequiresAssignedBooker(code, memberIds) && !memberIds.includes(booker));
    if (refused && !hasAssignedMembers(ownNightsOf)) return [];
    return parties.flatMap(({ view, toOriginal }) => {
      const shown = assignmentRequiresGuestSelection(code, memberIds) && picked.size > 0
        ? view.filter((_, index) => picked.has(booking.guests[toOriginal[index]!]!.id))
        : view;
      const result = calculatePromoDiscountForGuestRates(code, booking.totalPriceCents, booker, shown, ownNightsOf);
      const given = result.targets.map(({ guest, beneficiaryMemberId }) => ({
        guestIndex: toOriginal[view.findIndex((other) => other === guest)], beneficiaryMemberId,
      }));
      if (![...holders].every((memberId) => given.some((one) => one.beneficiaryMemberId === memberId))) return [];
      const matches = result.eligibleGuestCount === (eligibleGuestCount ?? new Set(rows.map((row) => row.guestIndex)).size) &&
        rows.every((row) => given.some((one) => one.guestIndex === row.guestIndex && one.beneficiaryMemberId === row.beneficiaryMemberId));
      return [{ terms, matches }];
    });
  };
  const givenTo = (memberIds: string[], assignedMembersOnlyOwnNights: boolean): CodeTerms => ({
    assignedMembersOnlyOwnNights, assignments: memberIds.map((memberId) => ({ memberId })),
  });
  const readings = [
    { assignedMembersOnlyOwnNights: promoCode.assignedMembersOnlyOwnNights, assignments: promoCode.assignments },
    ...(booker && picked.size > 0 ? [givenTo([booker], false)] : []),
    givenTo([...holders], true),
    givenTo([], true),
  ].flatMap(read);
  // None may match, where the club has since changed what the code takes off or how many guests it is for.
  return (readings.find(({ matches }) => matches) ?? readings[0])?.terms;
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
        ...PROMO_ELIGIBILITY_ALREADY_ACCEPTED,
        ...termsAsAccepted(booking, redemption, inOrder.slice(0, order), held),
      },
    };
  });
}

/**
 * What the accepted codes took off the nights and guests left, from the rows
 * recorded at the accept: a night's row stays with the night, and one on the
 * whole guest with the guest, up to what is left of the nights no earlier code
 * holds (`INV-MONEY-039`). A member with no row left loses their share, and a
 * code with none is released. `null` where the rows do not add up to what was
 * accepted (`INV-MONEY-029`).
 */
function acceptedDiscountLeft(
  booking: WaitlistApprovalBooking,
  { priced }: PricedBookingPromotions,
  strands: readonly (StrandNightPrices & { nightDates: Date[] })[],
): PricedBookingPromotions["priced"] | null {
  const recorded = new Map(booking.promoRedemptions.map((redemption) => [redemption.id, redemption]));
  const known = booking.promoRedemptions.every(({ nightAdjustments, priceAdjustmentCents, allocations }) =>
    deriveNightAdjustmentState({
      rows: nightAdjustments, redemption: { priceAdjustmentCents, allocations: memberBenefitAllocations(allocations) },
    }) === "KNOWN");
  if (!known || centsOf(booking.promoRedemptions.map((one) => one.priceAdjustmentCents)) !== booking.promoAdjustmentCents) return null;

  const places = adjustmentPlaces(booking);
  const claims: PromotionClaims = new Map();
  const outcomes = priced.outcomes.map((outcome): (typeof priced.outcomes)[number] => {
    const { promoCode, promoCodeId, nightAdjustments, allocations } = recorded.get(outcome.application.redemption.id)!;
    const { view, toOriginal } = promotionView(strands, claims);
    const leftToPay = view.map((guest) => centsOf(guest.perNightRates));
    const adjustmentTargets = nightAdjustments.flatMap((row) => {
      const place = places.get(row.bookingGuestNightId ?? row.bookingGuestId ?? "")!;
      const guestIndex = strands.findIndex((strand) => strand.bookingGuestId === booking.guests[place.guestIndex]!.id);
      const { stayDate } = place;
      const shown = toOriginal.indexOf(guestIndex);
      if (shown < 0 || (stayDate && !view[shown]!.nightDates!.some((night) => night.getTime() === stayDate.getTime()))) return [];
      const amountCents = Math.max(row.amountCents!, 0 - leftToPay[shown]!);
      leftToPay[shown]! += amountCents;
      return [{ ...place, guestIndex, promoCodeId, beneficiaryMemberId: row.beneficiaryMemberId, amountCents }];
    });
    if (nightAdjustments.length > 0 && adjustmentTargets.length === 0) {
      return { ...outcome, result: { error: "nobody it was used for is still staying", beneficiaryMemberIds: [] } };
    }
    claimForPromotion(claims, promoCode.code, adjustmentTargets);
    const beneficiaryMemberIds = [...new Set(adjustmentTargets.map((target) => target.beneficiaryMemberId))];
    const shares = beneficiaryMemberIds.map((memberId) => {
      const mine = adjustmentTargets.filter((target) => target.beneficiaryMemberId === memberId);
      const priceAdjustmentCents = centsOf(mine.map((target) => target.amountCents));
      return {
        memberId,
        priceAdjustmentCents,
        discountCents: bookingDiscountCents({ promoAdjustmentCents: priceAdjustmentCents }),
        // One row for each free night (`calculatePromoDiscountForGuestRates`).
        freeNightsUsed: Math.min(mine.length, allocations.find((one) => one.memberId === memberId)?.freeNightsUsed ?? 0),
      };
    });
    const priceAdjustmentCents = centsOf(shares.map((share) => share.priceAdjustmentCents));
    return {
      ...outcome,
      result: {
        beneficiaryMemberIds,
        discount: {
          priceAdjustmentCents,
          discountCents: bookingDiscountCents({ promoAdjustmentCents: priceAdjustmentCents }),
          freeNightsUsed: centsOf(shares.map((share) => share.freeNightsUsed)),
          eligibleGuestCount: new Set(adjustmentTargets.map((target) => target.guestIndex)).size,
          allocations: shares,
          targets: [],
          adjustmentTargets,
        },
      },
    };
  });
  const adjustmentTargets = outcomes.flatMap(({ result }) => result.discount?.adjustmentTargets ?? []);
  const priceAdjustmentCents = centsOf(adjustmentTargets.map((target) => target.amountCents!));
  return {
    outcomes, adjustmentTargets, priceAdjustmentCents,
    discountCents: bookingDiscountCents({ promoAdjustmentCents: priceAdjustmentCents }),
  };
}

/**
 * Take the nights that have passed off a stay whose price the member already
 * accepted, and answer what the nights left cost (`INV-CAP-044`). They are valued
 * as an edit that takes nights off values them (`INV-MOD-028`): a stored night
 * price stays, group discount included, and the season's rates are not read. The
 * codes are worked out again over those nights, and where they now take off less
 * in all than they did there at the accept, what they did stands. Never more than
 * was accepted, whatever the records say, and never below nothing: a booking's
 * total can be below its guests' (`editedBookingTotalCents`), and a fixed nightly
 * price is not capped at the total.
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
    strand.bookingGuestId, centsOf(strand.perNightRates),
  ]));
  const totalPriceCents = editedBookingTotalCents(booking, centsOf([...guestCents.values()]));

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
  const accepted = decided && acceptedDiscountLeft(booking, decided, strands);
  const promotions = decided && accepted && accepted.priceAdjustmentCents < decided.priced.priceAdjustmentCents
    ? { ...decided, priced: accepted }
    : decided;
  const decidedCents = promotions?.priced.priceAdjustmentCents ?? 0;
  const finalPriceCents = Math.max(0, Math.min(
    bookingFinalPriceCents({ totalPriceCents, promoAdjustmentCents: decidedCents }),
    booking.finalPriceCents,
  ));
  const promoAdjustmentCents = finalPriceCents - totalPriceCents;

  if (promoAdjustmentCents === decidedCents) {
    const promo = promotions && await persistRepricedPromotions(tx, promotions);
    await writeNightsLeft(tx, booking, stay, { guestCents, totalPriceCents, promoAdjustmentCents });
    await recordBookingNightAdjustments(tx, {
      format, bookingId, writer: WRITER,
      guestIds: strands.map((strand) => strand.bookingGuestId),
      targets: promo?.adjustmentTargets ?? [],
    });
    return finalPriceCents;
  }
  // No record says what was taken off which night, or the codes would take off more
  // than the nights left cost, so the whole stored discount is cut to fit, as an edit
  // under way carries it: every code stays used, one whose guest has come off included.
  // Cutting to fit shrinks a discount. The floor can ask for more than was stored, and
  // stretching codes of which one raised the price would record what neither did.
  if (promoAdjustmentCents < booking.promoAdjustmentCents && booking.promoRedemptions.some((one) => one.priceAdjustmentCents > 0)) {
    throw new NegativeEditedHeadlineError();
  }
  const snapshot = await snapshotBookingNightAdjustments(tx, bookingId);
  const scaled = await capCarriedPromotionRecords(tx, {
    bookingId, storedPromoAdjustmentCents: booking.promoAdjustmentCents, cappedPromoAdjustmentCents: promoAdjustmentCents,
  });
  await writeNightsLeft(tx, booking, stay, { guestCents, totalPriceCents, promoAdjustmentCents });
  await restoreBookingNightAdjustments(tx, { snapshot, writer: WRITER, scaleSurvivors: carriedCapRowScaler(scaled) });
  return finalPriceCents;
}
