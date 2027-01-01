import type { AgeTier, Booking, BookingGuest, BookingGuestNight, Prisma } from "@prisma/client";
import { bookingDiscountCents, bookingFinalPriceCents } from "@/lib/booking-final-price";
import {
  loadSeasonRateData,
  recalculateBookingPromo,
} from "@/lib/booking-guest-removal-service";
import { bookingOwner } from "@/lib/booking-owner";
import { assessAdultSupervision, isSupervisedChild } from "@/lib/adult-supervision";
import { loadAdultSupervisionMode } from "@/lib/adult-supervision-party";
import { pendingSupervisionReview } from "@/lib/booking-review";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate, ClubDateFormat } from "@/lib/club-time";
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
import { deriveStayEnvelopeFromNights } from "@/lib/stay-envelope-from-nights";
import { carriesUnvaluedStoredNight } from "@/lib/stored-night-price-write";
import type { AgeTierSettingsReader } from "@/lib/subscription-lockout-facts";
import type { FreedNightRange } from "@/lib/waitlist-queue";
import { firstNightLeft, waitlistStayHasEnded } from "@/lib/waitlist-stay-ended";
import { automaticReviewReason } from "@/lib/review-reason-label";

/**
 * What an offer reads to shorten and price a waitlist entry: its guests with
 * their nights, and every promo code in the shape the re-price needs.
 */
export const WAITLIST_REPRICE_INCLUDE = {
  guests: { include: { nights: true, member: { select: { ageTier: true } } } }, // per-night sets (issue #713)
  promoRedemptions: {
    include: {
      guestTargets: { select: { bookingGuestId: true } },
      promoCode: {
        include: {
          assignments: { select: { memberId: true } },
          lodges: { select: { lodgeId: true } },
        },
      },
    },
  },
} satisfies Prisma.BookingInclude;

export type WaitlistCandidateForReprice = Prisma.BookingGetPayload<{
  include: typeof WAITLIST_REPRICE_INCLUDE;
}>;

/** A guest's nights as the shortening rule reads them. */
interface GuestNights {
  stayStart: Date;
  stayEnd: Date;
  nights?: ReadonlyArray<{ stayDate: Date }> | null;
}

/** The nights of a waitlist entry that are still to come, and who is on them. */
export interface WaitlistStayLeft<G> {
  checkIn: Date;
  checkOut: Date;
  /** The guests with a night left, each trimmed to the nights left. */
  guests: G[];
  /** The guests whose nights have all passed. */
  departed: G[];
  /** The check-in asked for, once a night has passed; null for a whole stay. */
  requestedCheckIn: Date | null;
  /** A night has passed since the row was last written, so it is out of date. */
  nightsGone: boolean;
}

/**
 * THE rule for what a waitlist entry can still be offered or booked
 * (`INV-CAP-044`): its nights from the club's own `today` on. Null when no night
 * is left. Always a new value: one entry can be tried at two lodges in one pass,
 * so the row it was read from is never changed in place.
 */
export function waitlistStayLeft<G extends GuestNights>(
  entry: {
    checkIn: Date;
    checkOut: Date;
    waitlistRequestedCheckIn: Date | null;
    guests: readonly G[];
  },
  today: Date,
): WaitlistStayLeft<G> | null {
  if (waitlistStayHasEnded(entry.checkOut, today)) return null;
  // A stay parked for review with every night to come is marked with its own check-in.
  const asked = entry.waitlistRequestedCheckIn;
  const shortenedFrom = asked && asked.getTime() < entry.checkIn.getTime() ? asked : null;
  const nightsGone = firstNightLeft(entry.checkIn, today).getTime() !== entry.checkIn.getTime();
  if (!nightsGone) {
    return {
      checkIn: entry.checkIn,
      checkOut: entry.checkOut,
      guests: [...entry.guests],
      departed: [],
      requestedCheckIn: shortenedFrom,
      nightsGone,
    };
  }

  const guests: G[] = [];
  const departed: G[] = [];
  for (const guest of entry.guests) {
    const left = guestNightsLeft(guest, today);
    if (left) guests.push({ ...guest, ...left });
    else departed.push(guest);
  }
  if (guests.length === 0) return null;
  return {
    // The first night somebody still has: a party with a gap in its nights may
    // have nobody staying today.
    checkIn: new Date(Math.min(...guests.map((guest) => guest.stayStart.getTime()))),
    checkOut: entry.checkOut,
    guests,
    departed,
    requestedCheckIn: shortenedFrom ?? entry.checkIn,
    nightsGone,
  };
}

/** One guest's nights left, or null when they have all passed. */
function guestNightsLeft(guest: GuestNights, today: Date): GuestNights | null {
  if (!guest.nights || guest.nights.length === 0) {
    // A row from before per-night sets (#713): the range is all there is.
    if (waitlistStayHasEnded(guest.stayEnd, today)) return null;
    return {
      stayStart: firstNightLeft(guest.stayStart, today),
      stayEnd: guest.stayEnd,
      nights: guest.nights,
    };
  }
  const nights = guest.nights.filter((night) => night.stayDate.getTime() >= today.getTime());
  const range = deriveStayEnvelopeFromNights(nights.map((night) => night.stayDate));
  return range && { ...range, nights };
}

/** The nights of a freed range still to come; null when it has all passed. */
export function freedNightsLeft(range: FreedNightRange, today: Date): FreedNightRange | null {
  const left = (nights: { checkIn: Date; checkOut: Date }) =>
    waitlistStayHasEnded(nights.checkOut, today)
      ? null
      : { checkIn: firstNightLeft(nights.checkIn, today), checkOut: nights.checkOut };
  const whole = left(range);
  if (!whole || !range.runs) return whole;
  const runs = range.runs.flatMap((run) => left(run) ?? []);
  return runs.length > 0 ? { ...whole, runs } : null;
}

/** What shortening an entry reads of a guest, whichever load it came from. */
type ShorteningGuest = Pick<BookingGuest, "id" | "ageTier" | "isMember" | "consentStatus" | "stayStart" | "stayEnd"> & {
  nights: ReadonlyArray<Pick<BookingGuestNight, "stayDate" | "priceCents">>;
  member: { ageTier: AgeTier } | null;
};

/** What shortening an entry reads and writes of its no-adult review. */
type ShortenedEntry = Pick<Booking, "id" | "lodgeId" | "requiresAdminReview" | "adminReviewStatus">;

/**
 * The entry's own columns once a night has passed, beside whatever price its
 * writer sets. Nothing for a stay that is up to date. A child left on a night with
 * no adult is flagged for review as a removal flags it (#1100, `INV-HOST-054`),
 * under the choice at the entry's own lodge; a review already recorded stands.
 */
async function shortenedStayColumns(
  tx: Prisma.TransactionClient,
  entry: ShortenedEntry,
  stay: WaitlistStayLeft<ShorteningGuest>,
  format: ClubDateFormat,
): Promise<Prisma.BookingUncheckedUpdateInput> {
  if (!stay.nightsGone) return {};
  const reviewRecorded = entry.requiresAdminReview && entry.adminReviewStatus !== null;
  const uncovered =
    reviewRecorded || !stay.guests.some(isSupervisedChild)
      ? []
      : assessAdultSupervision(stay.guests, stay, await loadAdultSupervisionMode(entry.lodgeId, tx)).children;
  return {
    checkIn: stay.checkIn,
    waitlistRequestedCheckIn: stay.requestedCheckIn,
    hasNonMembers: stay.guests.some((guest) => !guest.isMember),
    ...(uncovered.length > 0
      ? {
          ...pendingSupervisionReview(uncovered, [], format),
          memberReviewJustification: automaticReviewReason("on the nights left, a child is staying with no adult."),
        }
      : {}),
  };
}

/**
 * Take the guests whose nights have all passed off the entry. Their nights go
 * with them, and there are no chores to clear: only a paid stay is on a roster.
 */
async function removeDepartedGuests(
  tx: Prisma.TransactionClient,
  stay: WaitlistStayLeft<ShorteningGuest>,
): Promise<void> {
  if (stay.departed.length === 0) return;
  const ids = stay.departed.map((guest) => guest.id);
  await tx.bookingGuest.deleteMany({ where: { id: { in: ids } } });
}

/**
 * Shorten an entry that is offered at ANOTHER lodge (ADR-004). Its own rows are
 * not repriced: each keeps the price it was stored at, and the entry's total
 * becomes the sum of what remains. The stored promo adjustment stays, capped so
 * it never takes off more than the nights left cost. False, with nothing
 * written, when a night left has no known price (`INV-MOD-028`), so there is no
 * sum. The caller holds the entry's lodge key and has found the stay offerable.
 */
export async function dropPastNightsAtStoredPrices(
  tx: Prisma.TransactionClient,
  entry: Pick<
    WaitlistCandidateForReprice,
    "id" | "lodgeId" | "requiresAdminReview" | "adminReviewStatus" | "promoAdjustmentCents"
  >,
  stay: WaitlistStayLeft<ShorteningGuest>,
  format: ClubDateFormat,
): Promise<boolean> {
  if (!stay.nightsGone) return true;
  const guestCents = new Map<string, number>();
  for (const guest of stay.guests) {
    let priceCents = 0;
    for (const night of guest.nights) {
      if (night.priceCents === null) return declineStoredPrices(entry.id, "a night left has no known price");
      priceCents += night.priceCents;
    }
    // A guest from before per-night rows (#713) has no price for any one night.
    if (guest.nights.length === 0) return declineStoredPrices(entry.id, "a guest has no per-night prices");
    guestCents.set(guest.id, priceCents);
  }
  const totalPriceCents = [...guestCents.values()].reduce((sum, cents) => sum + cents, 0);
  const promoAdjustmentCents = Math.max(entry.promoAdjustmentCents, -totalPriceCents);
  await writeNightsLeft(tx, entry, stay, { guestCents, totalPriceCents, promoAdjustmentCents }, format);
  return true;
}

/**
 * Write a shortened entry whose night prices stand: the guests and nights that
 * have passed go, and the guests and the booking take `price`. The caller settled
 * the price and its promo records, and holds the entry's lodge key.
 */
export async function writeNightsLeft(
  tx: Prisma.TransactionClient,
  entry: ShortenedEntry,
  stay: WaitlistStayLeft<ShorteningGuest>,
  price: { guestCents: ReadonlyMap<string, number>; totalPriceCents: number; promoAdjustmentCents: number },
  format: ClubDateFormat,
): Promise<void> {
  const { totalPriceCents, promoAdjustmentCents } = price;
  await removeDepartedGuests(tx, stay);
  for (const guest of stay.guests) {
    await tx.bookingGuestNight.deleteMany({
      where: { bookingGuestId: guest.id, stayDate: { lt: stay.checkIn } },
    });
    await tx.bookingGuest.update({
      where: { id: guest.id },
      data: { stayStart: guest.stayStart, stayEnd: guest.stayEnd, priceCents: price.guestCents.get(guest.id)! },
    });
  }
  await tx.booking.update({
    where: { id: entry.id },
    data: {
      ...(await shortenedStayColumns(tx, entry, stay, format)),
      totalPriceCents,
      discountCents: bookingDiscountCents({ promoAdjustmentCents }),
      promoAdjustmentCents,
      finalPriceCents: bookingFinalPriceCents({ totalPriceCents, promoAdjustmentCents }),
    },
  });
}

/**
 * Reprice a waitlisted booking at current season rates, membership-type
 * policy, group discount, and promo validity, persisting the new totals and
 * per-guest prices (#1035). Returns the price the member will pay on
 * confirmation. On failure the stored snapshot is kept and returned — an
 * offer must never be blocked by a repricing edge case. The same fallback covers
 * the one reprice this DECLINES to do: a booking carrying a night whose sold
 * price is not known (#3166, `INV-MOD-028`) is offered at its stored snapshot
 * rather than having the blank rewritten as a guess.
 *
 * It prices `stay`, the nights left, and shortens the entry to them in the same
 * write (`INV-CAP-044`). A shortened stay has no such fallback, because the
 * snapshot covers nights that have passed: one that cannot be priced answers
 * NULL, with nothing written, and the caller offers or books nothing.
 */
export async function repriceWaitlistCandidate(
  tx: Prisma.TransactionClient,
  candidate: WaitlistCandidateForReprice,
  // The nights left (`waitlistStayLeft`), at today as read under the caller's locks.
  stay: WaitlistStayLeft<WaitlistCandidateForReprice["guests"][number]>,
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
  /** Age tiers the offer pass read before its transaction, for the same reason as the mode. */
  readAgeTierSettings?: AgeTierSettingsReader,
): Promise<number | null> {
  const shortened = stay.requestedCheckIn !== null;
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
  if (carriesUnvaluedStoredNight(stay.guests)) {
    if (shortened) return declineShortenedStay(candidate.id, "a night left has no known sold price (#3166)");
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
  let writing = false;
  try {
    const seasonRateData = await loadSeasonRateData(tx, lodgeId);
    const groupDiscountSetting = await tx.groupDiscountSetting.findUnique({
      where: { id: "default" },
    });
    const guestsForPricing = stay.guests.map((guest) => ({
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
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      guests: guestsForPricing,
      seasons: seasonRateData,
      groupDiscount: toGroupDiscountConfig(groupDiscountSetting),
      seasonYear: seasonYearOfStoredDate(stay.checkIn, yearEndMonth), yearEndMonth,
      subscriptionLockoutMode,
      readAgeTierSettings,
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
        firstNight: stay.checkIn,
        // #3827 (D-3813-4): a guest still awaiting acceptance takes no code.
        consentStatus: stay.guests[index]!.consentStatus,
      };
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
    const repricedGuests = stay.guests.map((guest, index) => {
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

    // The promotion re-price writes, so everything that can refuse for a reason
    // of this entry's own is above it. The departing guests' promo targets still
    // stand here, as they do when a guest is removed.
    writing = true;
    const promoResult = await recalculateBookingPromo({
      tx,
      bookingId: candidate.id,
      booking: candidate,
      newTotalPriceCents,
      guestNightRates,
      todayAtClub,
    });
    const newFinalPriceCents = bookingFinalPriceCents({
      totalPriceCents: newTotalPriceCents,
      promoAdjustmentCents: promoResult.newPromoAdjustmentCents,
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
            ...(stay.nightsGone ? { stayStart: guest.stayStart, stayEnd: guest.stayEnd } : {}),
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
    await removeDepartedGuests(tx, stay);
    await tx.booking.update({
      where: { id: candidate.id },
      data: {
        ...(await shortenedStayColumns(tx, candidate, stay, format)),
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
    if (shortened) {
      // Part-written: the caller's transaction must not commit it.
      if (writing) throw err;
      return declineShortenedStay(candidate.id, "it could not be priced", err);
    }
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
    guestIds: stay.guests.map((guest) => guest.id),
    targets: repriced.adjustmentTargets,
    writer: "the waitlist offer reprice",
  });
  return repriced.newFinalPriceCents;
}

function declineStoredPrices(bookingId: string, reason: string): false {
  logger.warn(
    { bookingId },
    `The nights left of a waitlisted booking are not offered at another lodge: ${reason}`,
  );
  return false;
}

function declineShortenedStay(bookingId: string, reason: string, err?: unknown): null {
  logger.error(
    { err, bookingId },
    `The nights left of a waitlisted booking are not offered: ${reason}`,
  );
  return null;
}
