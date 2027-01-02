/**
 * Guest-persistence and capacity-range helpers for the booking-creation
 * service, plus the admin-review field resolver.
 *
 * Extracted verbatim from `booking-create.ts`. Depends only on the shared
 * `booking-create-types` module, never on the orchestrator, to avoid an import
 * cycle.
 */
import { AdminReviewStatus, type Prisma } from "@prisma/client";
import { adultSupervisionReviewReason } from "@/lib/booking-review";
import {
  childNightsOf,
  nightsOf,
  type SupervisionGuest,
} from "@/lib/adult-supervision";
import { supervisionEvidence, supervisionEvidenceJson } from "@/lib/adult-supervision-evidence";
import { assessPlannedParty, settleSupervisionEvidence } from "@/lib/adult-supervision-party";
import type { AdultMemberHostingPolicyDb } from "@/lib/adult-member-hosting-review";
import type { SupervisionReviewColumns } from "@/lib/booking-modify-review";
import {
  addCalendarDays,
  calendarDateOfDateOnlyInstant,
  calendarDateOfSerialisedDbDate,
  dateOnlyInstantOf,
  type CalendarDate,
  type ClubDateFormat,
} from "@/lib/club-time";
import { guestConsentStatus } from "@/lib/member-guest-consent";
import { requiredNightPriceCents } from "@/lib/required-price-cents";
import type { BookingStayRange, GuestNightInput } from "@/lib/booking-guest-stay-ranges";
import { deriveStayEnvelopeFromNights } from "@/lib/stay-envelope-from-nights";
import {
  bookingGuestDietaryCreateData,
  type BookingGuestDietaryWrite,
} from "@/lib/member-dietary-booking-writes";
import {
  type BookingGuestInput,
  BookingReviewJustificationRequiredError,
  type UnjudgedGuestInput,
} from "./booking-create-types";

/**
 * A party not saved yet, as the adult-supervision rule reads it: each row with its planned
 * consent and nights (#3770), and the linked member's age as the caller states it
 * (`INV-HOST-062`).
 */
export function plannedSupervisionGuests(
  guests: ReadonlyArray<Pick<BookingGuestInput, "ageTier" | "member" | "firstName" | "lastName" | "stayStart" | "stayEnd" | "nights"> & Parameters<typeof guestConsentStatus>[0]>,
): SupervisionGuest[] {
  return guests.map((guest) => ({
    ageTier: guest.ageTier,
    member: guest.member,
    firstName: guest.firstName,
    lastName: guest.lastName,
    consentStatus: guestConsentStatus(guest),
    stayStart: guest.stayStart,
    stayEnd: guest.stayEnd,
    nights: guest.nights,
  }));
}

/**
 * Whether the children's rule cannot trip whoever the outsiders turn out to be: each
 * is taken as a child, and the adults known without them must cover every night.
 */
export async function coveredWithoutOutsiders(
  db: AdultMemberHostingPolicyDb,
  lodgeId: string,
  known: Parameters<typeof plannedSupervisionGuests>[0],
  outsiders: readonly UnjudgedGuestInput[],
  range: BookingStayRange,
): Promise<boolean> {
  // `member: null`, so the age assumed here is the one judged, never a real one.
  const asChildren = plannedSupervisionGuests(outsiders.map((guest) => ({ ...guest, ageTier: "CHILD", member: null })));
  const party = [...plannedSupervisionGuests(known), ...asChildren];
  return (await assessPlannedParty(db, lodgeId, party, range)).nights.length === 0;
}

/** The review columns of a new booking, and whether it is held for an officer. */
export type NewBookingReview = SupervisionReviewColumns & { blockForReview: boolean };

const NO_REVIEW: NewBookingReview = Object.freeze({
  requiresAdminReview: false,
  adminReviewReason: null,
  memberReviewJustification: null,
  adminReviewStatus: null,
  adminReviewNotes: null,
  adminReviewedById: null,
  adminReviewedAt: null,
  adultSupervisionEvidence: null,
  blockForReview: false,
});

/**
 * Resolve the admin-review fields for a new booking from its party, the club's
 * choice at the lodge (`INV-HOST-054`) and who is making it.
 *
 * An officer booking for a member approves the nights they were shown, with the
 * reason they gave (the route asks first), so there is no second pass on their own
 * work. A member's booking with a gap needs a written justification and lands
 * PENDING, for an officer to decide from the booking requests queue.
 *
 * The one on-behalf create that does NOT approve is a policy-exception approval
 * (`reviewedMemberProposal`): the officer reviewed a named set of rules and adult
 * supervision was not among them, so it takes the member path.
 *
 * The choice is read on `db`, the caller's transaction where it holds one, and
 * not at all for a party with no child.
 */
export async function resolveAdminReviewFields(args: {
  db: AdultMemberHostingPolicyDb;
  lodgeId: string;
  checkIn: Date;
  checkOut: Date;
  format: ClubDateFormat;
  guests: BookingGuestInput[];
  isOnBehalf: boolean;
  sessionUserId: string;
  memberReviewJustification: string | undefined;
  /** The officer's own reason for a night with no adult, kept as the review's note. */
  adultSupervisionReason?: string | undefined;
  /**
   * #2526: this on-behalf create is EXECUTING A MEMBER'S ALREADY-REVIEWED
   * proposal (an approved booking-policy exception), so only the rules on the
   * officer's card were reviewed. Adult supervision is not one of them, so it
   * opens PENDING with the member's own words, exactly as a member self-create
   * does. Approving it there would let children arrive with no adult in the name
   * of an officer who was never told, defeating the #1422 check-in block.
   */
  reviewedMemberProposal?: boolean;
}): Promise<NewBookingReview> {
  const { children, nights } = await assessPlannedParty(args.db, args.lodgeId, plannedSupervisionGuests(args.guests), args);
  if (children.length === 0) return NO_REVIEW;

  const review = {
    requiresAdminReview: true,
    adminReviewReason: adultSupervisionReviewReason(nights, args.format),
  };
  const justification = args.memberReviewJustification?.trim();
  if (args.isOnBehalf && !args.reviewedMemberProposal) {
    return {
      ...review,
      memberReviewJustification: justification || null,
      adminReviewStatus: AdminReviewStatus.APPROVED,
      adminReviewNotes: args.adultSupervisionReason?.trim() || "Approved at creation by admin.",
      adminReviewedById: args.sessionUserId,
      adminReviewedAt: new Date(),
      adultSupervisionEvidence: supervisionEvidence(children, children),
      blockForReview: false,
    };
  }

  if (!justification) throw new BookingReviewJustificationRequiredError();
  return {
    ...review,
    memberReviewJustification: justification,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewNotes: null,
    adminReviewedById: null,
    adminReviewedAt: null,
    adultSupervisionEvidence: supervisionEvidence(children),
    blockForReview: true,
  };
}

/**
 * The review as one half of a split booking records it. A split books the members
 * and the non-members apart, so only a half with a child on one of the nights in
 * question carries it.
 */
export function reviewForHalf(
  review: NewBookingReview,
  half: readonly BookingGuestInput[],
  range: BookingStayRange,
): NewBookingReview {
  const nights = new Set(nightsOf(review.adultSupervisionEvidence?.uncovered ?? []));
  const concerned = childNightsOf(plannedSupervisionGuests(half), range).some((child) =>
    child.nights.some((night) => nights.has(night)),
  );
  return concerned ? review : NO_REVIEW;
}

/** The review columns a new booking is written with. The evidence follows once its guests have ids. */
export function newBookingReviewData(review: NewBookingReview) {
  return {
    requiresAdminReview: review.requiresAdminReview,
    adminReviewReason: review.adminReviewReason,
    memberReviewJustification: review.memberReviewJustification,
    adminReviewStatus: review.adminReviewStatus,
    adminReviewNotes: review.adminReviewNotes,
    adminReviewedById: review.adminReviewedById,
    adminReviewedAt: review.adminReviewedAt,
  };
}

/** Name the children in a new booking's evidence, once their rows exist. */
export async function recordNewBookingSupervision(
  tx: Pick<Prisma.TransactionClient, "booking" | "bookingGuest">,
  booking: BookingStayRange & { id: string },
  review: NewBookingReview,
): Promise<void> {
  const evidence = await settleSupervisionEvidence(tx, booking, review.adultSupervisionEvidence, []);
  if (!evidence) return;
  await tx.booking.update({
    where: { id: booking.id },
    data: { adultSupervisionEvidence: supervisionEvidenceJson(evidence) },
  });
}

/**
 * Turn an admin's on-behalf hosting confirmation into the decision the
 * reconciler records, or `null` for "nobody has decided this yet" (#2364, D-R4).
 *
 * Two things it deliberately will NOT do. It never produces a decision for a
 * MEMBER-created booking — a member cannot approve their own exception, so their
 * hazard opens PENDING and waits for an admin. And it never produces one from
 * the admin ROLE alone: an admin who supplies no reason gets `null`, which opens
 * the review PENDING rather than waving it through. The route refuses that
 * request outright and asks for the reason, so an admin never accidentally
 * leaves a member's booking sitting in a queue they did not know about — but
 * even if a future caller forgets that refusal, the failure mode here is an
 * extra review, never a silent approval.
 */
export function resolveAdultMemberHostingDecision(args: {
  isOnBehalf: boolean;
  sessionUserId: string;
  adultMemberHostingReason: string | undefined;
}): { reason: string; byMemberId: string } | null {
  if (!args.isOnBehalf) return null;
  const reason = args.adultMemberHostingReason?.trim();
  if (!reason) return null;
  return { reason, byMemberId: args.sessionUserId };
}

export type PricedGuest = {
  priceCents: number;
  perNightCents: number[];
  nightDates: Date[];
  // Rate-membership-type snapshot resolved at pricing time (#1930, E4).
  // Persisted on the BookingGuest so Xero line building picks the matching
  // item code. Optional so pre-refactor callers/tests still compile; a missing
  // value stores NULL and the Xero read falls back isMember -> FULL/NON_MEMBER.
  rateMembershipTypeId?: string | null;
};

/**
 * Build the nested guest create payload, including one BookingGuestNight row
 * per included night (issue #713). The guest's stayStart/stayEnd envelope is
 * derived from the priced nights (min night, last night + 1 day); a guest with
 * no priced nights falls back to the booking range. Every guest — contiguous or
 * not — gets per-night rows so the data model is uniform.
 *
 * `dietary` is REQUIRED and index-aligned with `guests` (#3029, `INV-MOD-059`):
 * what each new row carries, as `resolveBookingGuestDietary` decided it inside
 * the caller's transaction. Required so a new create site cannot forget to seed,
 * and opaque so this builder never holds the value itself.
 */
export function buildGuestCreateData(
  guests: UnjudgedGuestInput[],
  price: { guests: PricedGuest[] },
  checkIn: Date,
  checkOut: Date,
  dietary: readonly BookingGuestDietaryWrite[],
) {
  return guests.map((g, i) => {
    // #3167 (epic #2797) one level up from the per-night rule below: every call
    // site hands this an engine breakdown built for exactly these guests, so a
    // guest with no priced row is a wiring defect and there is no amount to
    // write for them. Refusing is the only answer that does not invent money
    // (#2800).
    const priced = price.guests[i];
    if (priced === undefined) {
      throw new Error(
        `The booking-create guest writer has no priced guest at breakdown position ${i} of ${price.guests.length} (#3167).`,
      );
    }
    const nightDates = priced.nightDates ?? [];
    // The envelope of the priced night set, from the one definition the
    // modification writer shares (INV-MOD-004). A guest with no priced night
    // keeps the booking-range fallback (INV-DATE, half-open).
    const envelope = deriveStayEnvelopeFromNights(nightDates);
    const stayStart = envelope?.stayStart ?? g.stayStart ?? checkIn;
    const stayEnd = envelope?.stayEnd ?? g.stayEnd ?? checkOut;
    return {
      firstName: g.firstName,
      lastName: g.lastName,
      ageTier: g.ageTier,
      isMember: g.isMember,
      memberId: g.memberId || null,
      stayStart,
      stayEnd,
      priceCents: priced.priceCents,
      rateMembershipTypeId: priced.rateMembershipTypeId ?? null,
      // Member-guest consent ("+ Add Member Guest", epic #2305, MG2 #2307). The
      // five columns arrive already decided by `buildMemberGuestConsentWrite` —
      // the single writer of the eight-shape table — so this layer persists them
      // and takes no view on what they should be. SPREAD ONLY WHEN PRESENT: a
      // family-scope or non-member guest carries nothing, and spreading five
      // explicit nulls instead would write the same values through a different
      // code path for every booking the club has ever made, for no gain.
      ...(g.memberGuestConsent ?? {}),
      // #3029: the stay's dietary/allergy snapshot, or no key at all.
      ...bookingGuestDietaryCreateData(dietary[i]),
      nights: {
        create: nightDates.map((stayDate, k) => ({
          stayDate,
          // #3167 (epic #2797): NO `?? 0` — the rule and the #3167 census are
          // in `required-price-cents.ts`. These rows BECOME the booking's
          // sold-price history the moment it is created, and all five call
          // sites of this function pass an engine breakdown, so the census's
          // single-producer verdict is the one that covers this site.
          priceCents: requiredNightPriceCents(
            priced.perNightCents,
            k,
            stayDate,
            "the booking-create guest writer"
          ),
          priceSource: "SOLD" as const,
        })),
      },
    };
  });
}

export function getCapacityGuestRanges(
  guests: UnjudgedGuestInput[],
  checkIn: Date,
  checkOut: Date
) {
  return guests.map((guest) => ({
    stayStart: guest.stayStart ?? checkIn,
    stayEnd: guest.stayEnd ?? checkOut,
    // Pass the explicit night set through so capacity counts a non-contiguous
    // guest only on the nights they actually stay (issue #713).
    nights: guest.nights ?? undefined,
    // Who the guest is, as the row will store it: a ticked custodian is one
    // space, not two (#3817).
    memberId: guest.memberId || null,
  }));
}

/**
 * Resolve the booking's effective date envelope from its guests (issue #713).
 *
 * Creation is expand-only: the range never shrinks below the member's stated
 * checkIn/checkOut, but auto-expands to cover any guest night that falls
 * outside it. In single-range mode (no explicit night sets, guest dates within
 * the stated range) the result equals the stated range exactly, so existing
 * behaviour is unchanged. Manage-guests editing recomputes the envelope from
 * the night sets directly (allowing shrink) on its own path.
 *
 * IT DECODES, AND IT DOES NOT PROJECT (#3107). This answer is used TWICE, and
 * that is why the frame it lands in is not a detail: it is written as
 * `booking.checkIn` / `checkOut`, and it is the admission window handed to
 * `checkCapacityForGuestRanges` inside `acquireLodgeCapacityLock`. The values it
 * reads are stored calendar days - the member's parsed request, a
 * `BookingGuest.stayStart` / `stayEnd`, a `BookingGuestNight.stayDate` - so the
 * day is read straight back out in UTC (`INV-DATE-019`'s first exact boundary,
 * over the columns `INV-DATE-026` declares date-only) and no zone is consulted.
 *
 * THE SEEDS ALWAYS DECODED AND THE CONTRIBUTIONS PROJECTED, which is the shape of
 * the defect rather than an aside: `formatDateOnly` seeded the min and max keys
 * on the true calendar, then every guest-derived key and BOTH returned bounds
 * went through `normalizeDateOnlyForTimeZone`. Behind Greenwich that is the
 * previous day, and it was applied TWICE on the path every ordinary create takes
 * - once to the contribution and once to the return - so the low bound came back
 * TWO days early, not one. `normalizeGuestStayRange` fills `stayStart` /
 * `stayEnd` from the booking range for every guest that supplies neither, so the
 * branch below always ran; a single day was lost only by a guest contributing
 * nothing at all, which no caller can produce.
 *
 * That is also why one consequence was LOUD. `createConfirmedBooking` re-checks
 * this resolved envelope against the club's own day, so behind Greenwich a
 * member whose stay started TODAY OR TOMORROW had a low bound already in the
 * past and was refused with `Cannot book in the past` - a 400 on an ordinary
 * create. The route's own gate reads the unresolved request and would have let
 * both through.
 *
 * Measured on `America/Denver`, two guests over the three nights
 * 2026-07-04/05/06 requested as 07-04 -> 07-07: the envelope stored 07-02 ->
 * 07-06, the admission check therefore inspected 07-02..07-05 and counted 0
 * proposed beds on two of those four nights and never looked at 07-06 at all -
 * the same under-count, on the same lock, that the night-key fix in
 * `booking-guest-stay-ranges.ts` closed one call deeper. And
 * because `BookingGuestNight.stayDate` is written true-calendar by
 * `pricing.ts`'s `normalizeBookingDate`, the created row STRADDLED ITSELF: an
 * envelope on one frame around night rows on another.
 *
 * THE DECODE HERE IS THE PERMISSIVE ONE, deliberately. `dateOnlyKey` in
 * `booking-guest-stay-ranges.ts` refuses a value carrying a time of day, because
 * everything reaching it is already a lodge-night key; the inputs here are the
 * booking service's own `Date` parameters, whose declared types are wider than
 * their callers currently are. `src/lib/stored-calendar-day.ts` holds the full
 * reasoning for that split, and the two cannot disagree about a DAY: both are
 * zone-free, so they differ only in whether a non-midnight value is floored or
 * refused.
 */
export function resolveBookingDateEnvelope(
  guests: UnjudgedGuestInput[],
  checkIn: Date,
  checkOut: Date
): { checkIn: Date; checkOut: Date } {
  let minKey = calendarDateOfDateOnlyInstant(checkIn);
  let maxNightKey = addCalendarDays(calendarDateOfDateOnlyInstant(checkOut), -1);

  const consider = (startKey: CalendarDate, lastNightKey: CalendarDate) => {
    if (startKey < minKey) minKey = startKey;
    if (lastNightKey > maxNightKey) maxNightKey = lastNightKey;
  };

  for (const guest of guests) {
    if (guest.nights && guest.nights.length > 0) {
      for (const entry of guest.nights) {
        const nightKey = nightEntryKey(entry);
        consider(nightKey, nightKey);
      }
    } else if (guest.stayStart && guest.stayEnd) {
      consider(
        calendarDateOfDateOnlyInstant(guest.stayStart),
        addCalendarDays(calendarDateOfDateOnlyInstant(guest.stayEnd), -1)
      );
    }
  }

  return {
    checkIn: dateOnlyInstantOf(minKey),
    checkOut: dateOnlyInstantOf(addCalendarDays(maxNightKey, 1)),
  };
}

/**
 * The lodge night one explicit entry names, on the true calendar (#3107).
 *
 * The string branch reads the leading day rather than reparsing, which is
 * {@link calendarDateOfSerialisedDbDate}'s reason for existing: a reparse would
 * resolve an offset first, so `"2026-07-04T12:00:00+13:00"` would decode a day
 * early. It replaces appending a UTC-midnight suffix to the string and then
 * projecting the result, which turned a `yyyy-mm-dd` entry into the previous day
 * behind Greenwich and threw on any longer ISO form, because the suffix landed
 * after the one the value already carried. `nightEntryKey` in
 * `booking-guest-stay-ranges.ts` derives the same key for the same entry, which
 * is what keeps this envelope and the nights counted inside it on one frame.
 */
function nightEntryKey(entry: GuestNightInput): CalendarDate {
  if (typeof entry === "string") {
    return calendarDateOfSerialisedDbDate(entry);
  }
  if (entry instanceof Date) {
    return calendarDateOfDateOnlyInstant(entry);
  }
  return nightEntryKey(entry.stayDate);
}
