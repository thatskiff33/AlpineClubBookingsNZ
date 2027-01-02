import { AdminReviewStatus, BookingStatus, type Prisma } from "@prisma/client";
import {
  assessAdultSupervision,
  childNightsOf,
  describeSupervisionNights,
  nightsOf,
  type AdultSupervisionMode,
  type ChildNights,
  type SupervisionGuest,
} from "@/lib/adult-supervision";
import { childNightsExcept, decidedChildNights, supervisionEvidence, supervisionEvidenceJson } from "@/lib/adult-supervision-evidence";
import { isCapacityHoldingBookingStatus } from "@/lib/booking-status";
import { asksMembersAtAnotherLodge, guestsAtAnotherLodge, type MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import type { GuestWithConsent } from "@/lib/member-guest-consent";
import type { ClubDateFormat } from "@/lib/club-time";
import { isNoRoomReview, NO_ROOM_REVIEW_REASON } from "@/lib/review-reason-label";

/** The rule's sentence where no nights are at hand. A review records `adultSupervisionReviewReason`. */
export const ADULT_SUPERVISION_REVIEW_REASON =
  "This booking has a child staying a night with no adult who has agreed to come, so it should be reviewed by an admin.";

/** The same sentence naming the nights, short enough for `Booking.adminReviewReason` (300 characters). */
export function adultSupervisionReviewReason(nights: readonly string[], format: ClubDateFormat): string {
  if (nights.length === 0) return ADULT_SUPERVISION_REVIEW_REASON;
  return `This booking has a child staying with no adult who has agreed to come on ${describeSupervisionNights(nights, format)}, so it should be reviewed by an admin.`;
}

/**
 * The stored reason as one reader gets it. It names the nights a child is alone, so
 * only the booking's owner and officers read it (ALP-1318's rule for the note beside
 * it): a guest on the booking, or whoever holds a payment link, reads the sentence.
 */
export function reviewReasonFor(
  { adminReviewReason }: { adminReviewReason: string | null },
  { readsNights }: { readsNights: boolean },
): string | null {
  if (readsNights || !adminReviewReason) return adminReviewReason;
  // What the booking paid is the owner's business too, and no child is why (ALP-1442).
  return isNoRoomReview({ adminReviewReason }) ? null : ADULT_SUPERVISION_REVIEW_REASON;
}

/**
 * The adult-member hosting sentence (#2364). Its own field, not appended to
 * `adminReviewReason` — see `Booking.adultMemberHostingReview` in the schema for
 * why the two hazards do not share storage.
 */
export const ADULT_MEMBER_HOSTING_REVIEW_REASON =
  "This booking has non-member guests on nights when no adult member is staying, so it should be reviewed by an admin.";

/**
 * Every reason a booking is currently in admin review, as CODES (#2364).
 *
 * The issue asks for simultaneous minors and hosting hazards to be reported as
 * structured codes "without overloading the legacy single review string", and
 * this is where that happens: a booking can carry both at once, and each hazard
 * keeps its own prose and its own state. Deliberately DERIVED at read time from
 * the two states rather than stored as a third column — a stored copy is one
 * more thing that can disagree with the columns it summarises, and every writer
 * of either hazard would have to remember to maintain it.
 *
 * `FREE_STAY_NO_ROOM` (ALP-1442) shares the supervision review's columns and is told
 * apart by its stored sentence. A reader that may not load that sentence (the AI
 * diagnostics) cannot tell, and still gets `ADULT_SUPERVISION` for it.
 *
 * Order is fixed (the shared columns first) so responses and snapshots are stable.
 */
export const BOOKING_REVIEW_REASON_CODES = [
  "ADULT_SUPERVISION",
  "ADULT_MEMBER_HOSTING_REQUIRED",
  "FREE_STAY_NO_ROOM",
] as const;

export type BookingReviewReasonCode =
  (typeof BOOKING_REVIEW_REASON_CODES)[number];

export function bookingReviewReasonCodes(booking: {
  requiresAdminReview: boolean;
  adminReviewStatus: AdminReviewStatus | string | null;
  adultMemberHostingReviewStatus: AdminReviewStatus | string | null;
  adminReviewReason?: string | null;
}): BookingReviewReasonCode[] {
  const codes: BookingReviewReasonCode[] = [];
  if (booking.requiresAdminReview === true) codes.push(isNoRoomReview(booking) ? "FREE_STAY_NO_ROOM" : "ADULT_SUPERVISION");
  if (booking.adultMemberHostingReviewStatus !== null) {
    codes.push("ADULT_MEMBER_HOSTING_REQUIRED");
  }
  return codes;
}

const REVIEW_REASON_SENTENCES: Record<BookingReviewReasonCode, string> = {
  ADULT_SUPERVISION: ADULT_SUPERVISION_REVIEW_REASON,
  ADULT_MEMBER_HOSTING_REQUIRED: ADULT_MEMBER_HOSTING_REVIEW_REASON,
  FREE_STAY_NO_ROOM: NO_ROOM_REVIEW_REASON,
};

/** The human sentence for each code, in the same fixed order. */
export function bookingReviewReasonSentences(
  codes: readonly BookingReviewReasonCode[],
): string[] {
  return codes.map((code) => REVIEW_REASON_SENTENCES[code]);
}

/** What a waitlist entry holds for the adult-supervision rule (`INV-HOST-054`). */
export type WaitlistReviewEntry = {
  checkIn: Date;
  checkOut: Date;
  guests: readonly SupervisionGuest[];
  adminReviewStatus: AdminReviewStatus | null;
  adultSupervisionEvidence: unknown;
};

/** The child-nights of a waiting party with no adult that no officer has decided. */
function undecidedChildNights(entry: WaitlistReviewEntry, mode: AdultSupervisionMode) {
  const decided = decidedChildNights(entry, childNightsOf(entry.guests, entry));
  return { decided, uncovered: childNightsExcept(assessAdultSupervision(entry.guests, entry, mode).children, decided) };
}

/**
 * Whether confirming a waitlisted party, by the member or by an officer, must
 * park it in `AWAITING_REVIEW` instead of letting it be paid for: a child has a
 * night left with no adult and no officer has approved that, or its review is
 * still waiting. That second one holds whoever is staying now and whatever the
 * club's choice: an invited adult agreeing never closes the review, and
 * `openReviewBlocksNewPayment` would leave it unpayable, without beds. Null when
 * it may go on; otherwise the columns to write with the park, none for a review
 * already waiting. A review an officer turned down is asked for again when an
 * officer confirms by hand; a member's accept is refused before this.
 */
export function waitlistConfirmReviewPark(
  entry: WaitlistReviewEntry,
  mode: AdultSupervisionMode,
  format: ClubDateFormat,
): ReturnType<typeof pendingSupervisionReview> | Record<string, never> | null {
  if (entry.adminReviewStatus === AdminReviewStatus.PENDING) return {};
  const { uncovered, decided } = undecidedChildNights(entry, mode);
  return uncovered.length > 0 ? pendingSupervisionReview(uncovered, decided, format) : null;
}

/** The columns that ask an officer to review a child's nights with no adult. */
export function pendingSupervisionReview(
  uncovered: readonly ChildNights[],
  decided: readonly ChildNights[],
  format: ClubDateFormat,
) {
  return {
    requiresAdminReview: true,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewReason: adultSupervisionReviewReason(nightsOf(uncovered), format),
    adminReviewNotes: null,
    adminReviewedById: null,
    adminReviewedAt: null,
    adultSupervisionEvidence: supervisionEvidenceJson(supervisionEvidence(uncovered, decided)),
  };
}

/**
 * Whether accepting an offer at `priceCents` waits for an officer. The member's own
 * lodge books a stay with nothing to pay at once. Another lodge books the party
 * anew, so an approval on this entry does not go with it and a party with a gap
 * always waits there, a free one included. A member who agreed to come here is
 * asked again there (`INV-GUEST-021`), so they are not an adult yet. `mode` is the
 * choice at the lodge making the offer.
 */
export function waitlistOfferWaitsForReview(
  entry: WaitlistReviewEntry & { waitlistOfferedLodgeId: string | null },
  priceCents: number,
  memberGuestPolicy: MemberGuestReplacementPolicy,
  mode: AdultSupervisionMode,
): boolean {
  if (entry.waitlistOfferedLodgeId) {
    return assessAdultSupervision(guestsAtAnotherLodge(entry.guests, memberGuestPolicy), entry, mode).nights.length > 0;
  }
  if (priceCents <= 0) return false;
  return entry.adminReviewStatus === AdminReviewStatus.PENDING || undecidedChildNights(entry, mode).uncovered.length > 0;
}

/** Whether accepting an offer at another lodge asks an invited member, for that lodge, to come. */
export function waitlistOfferAsksMembersAgain(
  booking: { guests: readonly GuestWithConsent[]; waitlistOfferedLodgeId: string | null },
  memberGuestPolicy: MemberGuestReplacementPolicy,
): boolean {
  return booking.waitlistOfferedLodgeId !== null && asksMembersAtAnotherLodge(booking.guests, memberGuestPolicy);
}

type ReviewGate = {
  requiresAdminReview: boolean;
  adminReviewStatus: AdminReviewStatus | string | null;
  adminReviewReason: string | null;
};

/**
 * F27 / #1372 + #1422. A booking left with a child's night no adult covers is
 * flagged for admin review and KEPT in its PAID status — never parked to
 * AWAITING_REVIEW, so the captured-money invariant (#1100) holds. While that
 * admin review is still PENDING the booking must be BLOCKED from lodge check-in
 * (a child-safety gate): an admin has to clear the review before the party can
 * arrive.
 *
 * This predicate is the single source of truth for "is this booking blocked
 * from check-in by a pending admin review". #1422 broadened it to key on ANY
 * pending admin review (`requiresAdminReview === true && adminReviewStatus ===
 * PENDING`) rather than the specific adult-supervision reason. This blocks any
 * PAID/COMPLETED booking with a pending admin review; today the only such
 * reason is adult-supervision, but the broadened scope is intentional (owner
 * decision) so a future review type inherits the check-in gate automatically.
 *
 * Safe because every lodge query pre-filters `status IN
 * OPERATIONAL_STAY_BOOKING_STATUSES = [PAID, COMPLETED]`; AWAITING_REVIEW
 * (pre-payment) parked bookings are not in that set, so nothing new is
 * over-blocked.
 *
 * #2364 note: a pending ADULT-MEMBER HOSTING review deliberately does NOT
 * appear here, so it does not turn a party away at the door. The two are not
 * the same kind of hazard — the minors gate exists because a lodge full of
 * unaccompanied under-18s is a child-safety problem, whereas hosting is a club
 * membership rule the club chose to make reviewable and, by D-R4, always
 * administratively overridable. Refusing arrival for it would also punish the
 * wrong people: the fix is an adult member joining the booking, which nobody at
 * the door can do. The hosting hazard therefore surfaces to admins as a review,
 * and #2365 owns whatever consequence the club decides it should carry.
 */
export function isCheckinBlockedByPendingReview(booking: ReviewGate): boolean {
  return (
    booking.requiresAdminReview === true &&
    booking.adminReviewStatus === AdminReviewStatus.PENDING
  );
}

/**
 * Prisma `where` fragment (AND-able) that admits bookings requiring no review
 * or carrying explicit APPROVED review state (#1372 / #1422 / #2586). Spread it into any
 * lodge-scoped `booking` filter — never hand-roll the condition — so every
 * check-in enforcement surface (arrive/depart, roster generate/confirm) applies
 * the block identically. REJECTED and malformed unresolved legacy states remain
 * ineligible rather than becoming operational during a follow-up transition.
 *
 * NOTE (#1422): the guest LIST (check-in roster the kiosk shows staff) no
 * longer spreads this filter — it INCLUDES blocked bookings and flags them via
 * `isCheckinBlockedByPendingReview` so staff can see who is blocked. The
 * mutation/enforcement paths below keep excluding them (defense in depth).
 */
export function checkinNotBlockedByPendingReviewFilter(): Prisma.BookingWhereInput {
  return {
    OR: [
      // Most bookings never require review. Once review is required, only an
      // explicit approval is operationally admissible; PENDING, REJECTED and
      // malformed legacy null states all remain blocked. The explicit OR also
      // avoids nullable `not` semantics silently admitting a null status.
      { requiresAdminReview: false },
      { adminReviewStatus: AdminReviewStatus.APPROVED },
    ],
  };
}

/**
 * The unpaid statuses an edit parks for review, and a review keeps from being
 * paid: CONFIRMED and paid bookings are neither (#1100).
 */
export const UNPAID_REVIEWABLE_STATUSES: readonly BookingStatus[] = [
  BookingStatus.DRAFT,
  BookingStatus.PENDING,
  BookingStatus.PAYMENT_PENDING,
];

/**
 * ALP-1276 (`INV-MOD-013`): must an officer decide this booking's review before
 * any NEW money is taken for it? A booking under review is parked in
 * AWAITING_REVIEW, which no pay door accepts, so this catches one left payable
 * with its review still open. Every pay door asks it. Only an explicit approval
 * clears it. A payment already captured is still recorded: no settle asks this.
 */
export function openReviewBlocksNewPayment(
  booking: Pick<ReviewGate, "requiresAdminReview" | "adminReviewStatus"> & { status: string },
): boolean {
  return (
    booking.requiresAdminReview &&
    booking.adminReviewStatus !== AdminReviewStatus.APPROVED &&
    UNPAID_REVIEWABLE_STATUSES.some((status) => status === booking.status)
  );
}

/** The bookings `openReviewBlocksNewPayment` does not block, as a query. */
export function openReviewDoesNotBlockNewPaymentFilter(): Prisma.BookingWhereInput {
  return {
    OR: [
      { status: { notIn: [...UNPAID_REVIEWABLE_STATUSES] } },
      { requiresAdminReview: false },
      { adminReviewStatus: AdminReviewStatus.APPROVED },
    ],
  };
}

/**
 * Should an admin alert fire because an edit NEWLY dropped a capacity-holding
 * (paid) booking into the minors-only blocked state (#1372)? True only when:
 *   1. the booking now sits in the blocked state (pending minors-only review),
 *   2. it was NOT already in a pending review before the edit (no repeat
 *      alerts just because the guest list shuffled), and
 *   3. it kept a live capacity-holding status (PAID/CONFIRMED/COMPLETED) rather
 *      than being parked to AWAITING_REVIEW — a parked pre-payment booking has
 *      no captured money and is already surfaced to the member, so the email is
 *      the nudge for the paid booking that stays PAID.
 */
export function minorsReviewAlertShouldFire({
  previous,
  updated,
}: {
  previous: {
    requiresAdminReview: boolean;
    adminReviewStatus: AdminReviewStatus | string | null;
  };
  updated: ReviewGate & { status: string };
}): boolean {
  if (!isCheckinBlockedByPendingReview(updated)) return false;

  const wasAlreadyPendingReview =
    previous.requiresAdminReview === true &&
    previous.adminReviewStatus === AdminReviewStatus.PENDING;
  if (wasAlreadyPendingReview) return false;

  return (
    updated.status !== BookingStatus.AWAITING_REVIEW &&
    isCapacityHoldingBookingStatus(updated.status)
  );
}
