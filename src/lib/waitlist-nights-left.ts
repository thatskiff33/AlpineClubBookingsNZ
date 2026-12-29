import type { AgeTier, Prisma } from "@prisma/client";
import { bookingFinalPriceCents } from "@/lib/booking-final-price";
import {
  loadSeasonRateData,
  recalculateBookingPromo,
} from "@/lib/booking-guest-removal-service";
import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import { seasonYearOfStoredDate } from "@/lib/financial-year";
import logger from "@/lib/logger";
import type { SubscriptionLockoutMode } from "@/lib/membership-lockout-settings";
import { priceBookingGuestsWithMembershipTypePolicy } from "@/lib/membership-type-policy";
import {
  recordBookingNightAdjustments,
  type PromoAdjustmentTarget,
} from "@/lib/night-adjustment-write";
import { toGroupDiscountConfig } from "@/lib/policies/booking-route-decisions";
import { requiredNightPriceCents } from "@/lib/required-price-cents";
import { carriesUnvaluedStoredNight } from "@/lib/stored-night-price-write";

export type WaitlistCandidateForReprice = Prisma.BookingGetPayload<{
  include: {
    guests: { include: { nights: true } };
    promoRedemptions: {
      include: {
        guestTargets: { select: { bookingGuestId: true } };
        promoCode: { include: { assignments: { select: { memberId: true } } } };
      };
    };
  };
}>;

/**
 * Reprice a waitlisted booking at current season rates, membership-type
 * policy, group discount, and promo validity, persisting the new totals and
 * per-guest prices (#1035). Returns the price the member will pay on
 * confirmation. On failure the stored snapshot is kept and returned — an
 * offer must never be blocked by a repricing edge case. The same fallback covers
 * the one reprice this DECLINES to do: a booking carrying a night whose sold
 * price is not known (#3166, `INV-MOD-028`) is offered at its stored snapshot
 * rather than having the blank rewritten as a guess.
 */
export async function repriceWaitlistCandidate(
  tx: Prisma.TransactionClient,
  candidate: WaitlistCandidateForReprice,
  // Lodge whose seasons price this entry (multi-lodge): the candidate's
  // own lodge. Upstream #1035 priced club-wide; per-lodge seasons make
  // that a lodge-scoped read here.
  lodgeId: string,
  // #3123 — the club's own calendar day, resolved by the sweep BEFORE it opened
  // this transaction, for exactly the same reason as the mode below and passed
  // the same way. It decides the promotion's validity window in the reprice, and
  // reading the club's persisted timezone here would be a
  // `clubTimeSettings.findUnique` on a second pooled connection while this
  // transaction holds every active lodge's capacity key (`INV-LOCK-004`).
  //
  // REQUIRED, and positioned ahead of the optional mode so it cannot be
  // defaulted: the default is what put this decision on the container's zone.
  todayAtClub: CalendarDate,
  format: ClubFormat,
  yearEndMonth: number,
  // #2543 — the club's mode, resolved by the sweep BEFORE it opened this
  // transaction. This reprice inherits the unpaid-subscription reprice like every
  // other pricing call, and it passes no locked night prices, so the WHOLE stay
  // re-bases at current rates; being handed the mode keeps that consistent with
  // the offer the member is about to be sent and keeps a settings read out from
  // under the per-lodge capacity lock this transaction holds.
  subscriptionLockoutMode?: SubscriptionLockoutMode,
): Promise<number> {
  /**
   * #3166 (`INV-MOD-028`): A BLANK IS NEVER REPAIRED BY A REPRICE.
   *
   * This reprice passes no locked night prices, deletes every night row and
   * rewrites the lot at today's rates — so a night whose stored price is `NULL`
   * ("not known", written by a parked edit under #3170) would come back as a
   * real integer that nobody decided, in the very column the next edit reads as
   * sold-price evidence. Nothing else ever clears a blank: settling a review
   * writes an amount to the TASK, not a price to the night row.
   *
   * REACHABLE, not theoretical. `ADMIN_FUTURE_EDIT_STATUSES` includes
   * `WAITLISTED`, so an admin edit can park a waitlisted booking and write
   * `NULL`s into it; this sweep would then convert them into guesses while the
   * review task raised by that very edit is still OPEN, and the officer pricing
   * it would be reading rows the application had invented after the fact.
   *
   * The offer still goes out. Falling back to the stored snapshot is this
   * function's own documented behaviour for a reprice it cannot do, and for a
   * parked booking the snapshot is the last figure a person stood behind. Logged
   * at warn rather than error because nothing failed — a decision was declined.
   */
  if (carriesUnvaluedStoredNight(candidate.guests)) {
    logger.warn(
      { bookingId: candidate.id },
      "Waitlisted booking carries a night with no known sold price; offering at the stored snapshot rather than repricing over it (#3166)"
    );
    return candidate.finalPriceCents;
  }

  // #3276 (INV-MONEY-029): the recorder runs AFTER this try/catch, not inside
  // it. The catch below degrades to the stored snapshot instead of rolling
  // back, so a refusal raised inside it after the night rewrite would commit a
  // half-reprice. Outside it, a refusal fails the sweep transaction like any
  // other post-mutation error, and the recorder itself refuses before it writes.
  let repriced: {
    newFinalPriceCents: number;
    adjustmentTargets: PromoAdjustmentTarget[];
  } | null = null;
  try {
    const seasonRateData = await loadSeasonRateData(tx, lodgeId);
    const groupDiscountSetting = await tx.groupDiscountSetting.findUnique({
      where: { id: "default" },
    });
    const guestsForPricing = candidate.guests.map((guest) => ({
      bookingGuestId: guest.id,
      ageTier: guest.ageTier as AgeTier,
      isMember: guest.isMember,
      memberId: guest.memberId ?? null,
      stayStart: guest.stayStart,
      stayEnd: guest.stayEnd,
      nights: guest.nights,
    }));

    const priceBreakdown = await priceBookingGuestsWithMembershipTypePolicy(tx, {
      ownerMemberId: bookingOwner(candidate).memberId,
      checkIn: candidate.checkIn,
      checkOut: candidate.checkOut,
      guests: guestsForPricing,
      seasons: seasonRateData,
      groupDiscount: toGroupDiscountConfig(groupDiscountSetting),
      seasonYear: seasonYearOfStoredDate(candidate.checkIn, yearEndMonth), yearEndMonth,
      subscriptionLockoutMode,
      // Finding 2 (privacy re-review of MG3 #2308). An unattended sweep with no
      // member on the other end of the response: there is nobody to collapse the
      // refusal FOR, and the operator reading the failure needs the name.
      skipAuthorization: true,
    });

    const newTotalPriceCents = priceBreakdown.totalPriceCents;
    // Each guest's own priced row, read once. The breakdown was built from
    // `guestsForPricing`, so a guest with no row is a wiring defect and there
    // is no amount to promo-allocate against — refused, not guessed (#2800).
    const guestNightRates = guestsForPricing.map((guest, index) => {
      const priced = priceBreakdown.guests[index];
      if (priced === undefined) {
        throw new Error(
          `The waitlist offer reprice has no priced guest at breakdown position ${index} of ${priceBreakdown.guests.length} (#3031).`,
        );
      }
      return {
        bookingGuestId: guest.bookingGuestId,
        memberId: guest.memberId,
        isMember: guest.isMember,
        perNightRates: priced.perNightCents,
        nightDates: priced.nightDates,
        firstNight: candidate.checkIn,
        // #3827 (D-3813-4): a guest still awaiting acceptance takes no code.
        consentStatus: candidate.guests[index]!.consentStatus,
      };
    });
    const promoResult = await recalculateBookingPromo({
      tx,
      bookingId: candidate.id,
      booking: candidate,
      newTotalPriceCents,
      guestNightRates,
      todayAtClub,
    });
    const newFinalPriceCents =
      bookingFinalPriceCents({
        totalPriceCents: newTotalPriceCents,
        promoAdjustmentCents: promoResult.newPromoAdjustmentCents,
      });

    // #3031 (epic #2797): THE NIGHT ROWS THIS REPRICE PRICED, built and checked
    // BEFORE anything is written.
    //
    // This used to move `BookingGuest.priceCents` and leave `BookingGuestNight`
    // untouched, so after any rate change between the waitlist entry and the
    // offer the rows summed to the OLD total while the guest carried the NEW
    // one. That is a strand that does not reconcile — INV-MOD-028's
    // `STORED_TOTAL_MISMATCH` — manufactured fresh, on a healthy live booking,
    // every time this ran. Every subsequent in-progress edit on that booking
    // would then be REFUSED, and every single-guest removal would commit with
    // its money PARKED for a person to price (#3032) — both for a mismatch the
    // application itself had created.
    //
    // The amounts were already in hand: `perNightCents` and `nightDates` are the
    // same values `guestNightRates` hands to the promo allocator above, so this
    // writes what the offer is actually charging rather than deriving anything.
    //
    // BUILT FIRST, and that ordering is load-bearing. This function's catch
    // degrades to the stored snapshot and lets the offer go out, so a throw
    // BETWEEN two writes would commit half a reprice — a guest at the new total
    // with its night rows already deleted. Everything that can refuse is
    // therefore resolved here, before the first mutation.
    //
    // Each guest is paired with its own priced row here, so the writes below
    // read the pair rather than the breakdown by position again (#2800).
    const repricedGuests = candidate.guests.map((guest, index) => {
      const priced = priceBreakdown.guests[index];
      if (priced === undefined) {
        throw new Error(
          `The waitlist offer reprice has no priced guest at breakdown position ${index} for booking guest ${guest.id} (#3031).`,
        );
      }
      const nightDates = priced.nightDates ?? [];
      const nightRows = nightDates.map((stayDate, k) => ({
        bookingGuestId: guest.id,
        stayDate,
        // NO `?? 0`. These rows become the booking's sold-price history from
        // here on, and a magic zero would be read back by the next edit as
        // evidence the member paid nothing for the night. The rule itself, why
        // it refuses rather than defaults, and the caller census behind it are
        // stated once in `required-price-cents.ts` (#3031, #3167); all this
        // site says is which writer it is.
        priceCents: requiredNightPriceCents(
          priced.perNightCents,
          k,
          stayDate,
          "the waitlist offer reprice",
        ),
        priceSource: "SOLD" as const,
      }));
      return { guest, priced, nightRows };
    });

    await Promise.all(
      repricedGuests.map(async ({ guest, priced, nightRows }) => {
        await tx.bookingGuest.update({
          where: { id: guest.id },
          // Reprice overwrites the rate-membership-type snapshot alongside the
          // price (#1930, E4): the offer re-bases the whole booking at current
          // rates before the member confirms.
          data: {
            priceCents: priced.priceCents,
            rateMembershipTypeId: priced.rateMembershipTypeId,
          },
        });
        // Delete-then-create, exactly as every other night writer does, because
        // the repriced night SET can differ from the stored one.
        await tx.bookingGuestNight.deleteMany({
          where: { bookingGuestId: guest.id },
        });
        if (nightRows.length > 0) {
          await tx.bookingGuestNight.createMany({ data: nightRows });
        }
      })
    );
    await tx.booking.update({
      where: { id: candidate.id },
      data: {
        totalPriceCents: newTotalPriceCents,
        discountCents: promoResult.newDiscountCents,
        promoAdjustmentCents: promoResult.newPromoAdjustmentCents,
        finalPriceCents: newFinalPriceCents,
      },
    });

    if (newFinalPriceCents !== candidate.finalPriceCents) {
      logger.info(
        {
          bookingId: candidate.id,
          previousFinalPriceCents: candidate.finalPriceCents,
          newFinalPriceCents,
          promoRemoved: promoResult.promoRemoved,
          // #2390: this reprice shares `recalculateBookingPromo` with guest
          // removal, so it inherits the same rule — nobody already benefiting
          // loses the discount. An offer-time reprice has no member in front of
          // it to tell, so the split is logged for the admin instead.
          promoCoverageNote: promoResult.promoCoverage?.message ?? null,
        },
        "Repriced waitlisted booking at offer time"
      );
    }

    repriced = { newFinalPriceCents, adjustmentTargets: promoResult.adjustmentTargets };
  } catch (err) {
    logger.error(
      { err, bookingId: candidate.id },
      "Failed to reprice waitlisted booking at offer time; offering at the stored snapshot"
    );
    return candidate.finalPriceCents;
  }
  // #3276: after the last night write and the promotion write, and outside the
  // degrade path above (see the comment at the top of the try).
  await recordBookingNightAdjustments(tx, {
    format,
    bookingId: candidate.id,
    guestIds: candidate.guests.map((guest) => guest.id),
    targets: repriced.adjustmentTargets,
    writer: "the waitlist offer reprice",
  });
  return repriced.newFinalPriceCents;
}
