import { BookingStatus, PaymentStatus, Prisma } from "@prisma/client";

export const CAPACITY_HOLDING_BOOKING_STATUSES = [
  BookingStatus.PAID,
  // COMPLETED means the stay has started or remains operationally active.
  // It must keep consuming lodge capacity until checkout.
  BookingStatus.COMPLETED,
  // CONFIRMED holds capacity for pay-on-account bookings (school groups,
  // issue #709): the booking is confirmed at approval and the lodge is
  // reserved while the emailed Xero invoice is outstanding. It flips to PAID
  // when the invoice is reconciled. School quote acceptances also land here
  // (issue #1254), so an accepted-but-unpaid school booking holds its beds.
  BookingStatus.CONFIRMED,
  // AWAITING_REVIEW must hold the bed: otherwise another member could book
  // the same dates while an admin is deciding, and approval would overbook.
  // The quote lifecycle (issue #1254) also reuses this status for the "sent
  // quote" hold — a sent quote reserves the beds/guest-nights while the
  // requester decides, so it must consume capacity.
  BookingStatus.AWAITING_REVIEW,
  // NOTE: PENDING does NOT hold capacity *by status alone* (issue #737). Members
  // pay up front and land on PAID; split-booking non-member children (#738) and
  // "only-if-my-guests-come" holds are provisional and stay bumpable — the
  // bump-on-no-capacity safety in cron-confirm-pending.ts and the
  // most-recent-first bumping still target those PENDING bookings.
  //
  // EXCEPTION (issue #1254, refines #737): a PENDING booking that is the
  // *converted* booking of a BookingRequest (an accepted-but-unpaid quote, or a
  // directly-approved request) DOES hold capacity until it is paid, expires, or
  // is cancelled. That extension is relation-based (originBookingRequest is
  // set), not status-based, so it lives in `capacityHoldingBookingFilter()`
  // below rather than in this status set. Generic PENDING remains non-holding.
] as const;

export const PAYMENT_OWED_BOOKING_STATUSES = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
] as const;

/**
 * "Already paid for": a paid booking, and a completed stay — the post-stay
 * cron flips PAID -> COMPLETED, so every reader asking whether a booking's
 * price has been settled must accept both. One home (#3638, `INV-SSOT`): the
 * payment-link doors, the Xero invoice-paid loop's already-paid arm and its
 * second-instrument test all read it, so the three cannot drift apart.
 */
export const PAID_LIKE_BOOKING_STATUSES = [
  BookingStatus.PAID,
  BookingStatus.COMPLETED,
] as const satisfies readonly BookingStatus[];

export function isPaidLikeBookingStatus(status: BookingStatus | string): boolean {
  return (PAID_LIKE_BOOKING_STATUSES as readonly string[]).includes(status);
}

export const IMMEDIATE_PAYMENT_BOOKING_STATUSES = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.DRAFT,
  BookingStatus.PENDING,
] as const;

// #3245 DELETED `MEMBER_MODIFIABLE_BOOKING_STATUSES`, and the deletion is the
// point rather than tidying. It was marked "test seam", had NO production
// reader, and answered "which bookings may a member modify?" — the question
// #3245 gave one home in `booking-edit-policy.ts`. It answered it DIFFERENTLY:
// it admitted `AWAITING_REVIEW`, which every edit door refuses, which
// `INV-MOD-047` leans on being refused, and which `booking-edit-eligibility-
// one-home.test.ts` now pins as refused for every role.
//
// #3245 removed three copies of that answer from the doors so the next door
// written would have one example to copy. Leaving this one behind would have
// left the most FINDABLE example — exported, canonically named, in the
// lifecycle-status module, and blessed by a matrix test — saying the wrong
// thing. A dead definition is not harmless when its name is the question
// somebody is about to ask. Ask `canModifyBookingInActiveLifecycle`.
//
// The one thing its comment recorded that the edit policy does NOT capture —
// why the guest-add route, since removed, carried an unreachable
// AWAITING_REVIEW branch — was filed as #3500, which deleted that branch and its
// three `releaseFromReview` siblings: only the officer review route releases AWAITING_REVIEW.

export const OPERATIONAL_STAY_BOOKING_STATUSES = [
  BookingStatus.PAID,
  BookingStatus.COMPLETED,
] as const;

export const ACTIVE_BOOKING_STATUSES = [
  BookingStatus.PENDING,
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
  BookingStatus.AWAITING_REVIEW,
] as const;

// The status set the admin bookings list shows for its `?upcoming=N` view — see
// `buildBookingWhere` in admin-bookings-service.ts, which applies exactly these
// statuses when no explicit `status` filter is supplied. Deliberately EXCLUDES
// AWAITING_REVIEW (a booking still under admin review is not yet a confirmed
// upcoming check-in). The admin dashboard's "Bookings" officer card reuses this
// constant for its headline count so the card number matches the list it deep
// links to (`/admin/bookings?upcoming=7`) instead of over-counting via the wider
// ACTIVE_BOOKING_STATUSES.
export const UPCOMING_CHECK_IN_BOOKING_STATUSES = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
  BookingStatus.PENDING,
] as const;

/**
 * The booking states whose attendance may COVER another booking's non-member
 * guest-night under the `SAME_BOOKING_OWNER` host scope (#2576 §3).
 *
 * Declared HERE, beside the rest of the lifecycle sets, because the owner's
 * decision is explicit that this rule reads "the repository's canonical
 * lifecycle helpers rather than adding a second independent status list". The
 * hosting evaluator is pure and the same-owner loader is a query builder;
 * neither is the place a club's idea of "genuinely confirmed active attendance"
 * should be spelled out for the second time.
 *
 * CONFIRMED and PAID, and nothing else. Both are the club's own statement that
 * the stay is happening: PAID is settled, and CONFIRMED is the pay-on-account /
 * accepted-quote hold that reserves the beds while an emailed invoice is
 * outstanding. Every other state is excluded for a reason the owner listed by
 * name:
 *
 *  - `DRAFT`, `PENDING` — a draft, an unconfirmed request, or a provisional
 *    "only if my guests come" hold. A speculative booking must not allow another
 *    booking to confirm.
 *  - `PAYMENT_PENDING` — named in the exclusion list in as many words.
 *  - `AWAITING_REVIEW` — a booking (or a sent quote) waiting on an officer or an
 *    exception decision is not yet attendance anybody has agreed to.
 *  - `WAITLISTED`, `WAITLIST_OFFERED` — a queue position and an unaccepted offer
 *    are not stays.
 *  - `BUMPED`, `CANCELLED` — gone.
 *  - `COMPLETED` — see the historical set below.
 *
 * A soft-deleted (archived) booking is excluded by `deletedAt`, which is a
 * column rather than a status; `hostingCoverageSourceBookingFilter` applies it,
 * so use that filter rather than this set alone in a query.
 *
 * NOT the same question as `capacityHoldingBookingFilter`. That set answers
 * "does this booking consume a bed", which AWAITING_REVIEW and a converted
 * PENDING quote both do — holding a bed is not the same as the club having
 * accepted that these people are coming.
 */
export const HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES = [
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
] as const;

/**
 * The same set plus `COMPLETED`, for evaluating HISTORICAL compliance only
 * (#2576 §3: "historical completed attendance may be considered only where
 * evaluating historical compliance; it must not be used as current or future
 * coverage").
 *
 * Deliberately a separate constant rather than a flag on the set above, so a
 * caller has to name which question it is asking. Nothing on a booking write
 * path may use this one — a completed stay cannot cover a future night, and
 * `COMPLETED` is reached the moment a stay starts, so treating it as current
 * coverage would let a stay that has begun and ended keep clearing a rule.
 */
export const HISTORICAL_HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES = [
  ...HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES,
  BookingStatus.COMPLETED,
] as const;

/** Per-booking form of the set above. `historical` opts into COMPLETED. */
export function isHostingCoverageSourceBookingStatus(
  status: string,
  options: { historical?: boolean } = {},
): boolean {
  const set = options.historical
    ? HISTORICAL_HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES
    : HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES;
  return (set as readonly string[]).includes(status);
}

/**
 * The `where` fragment for "this booking's attendance may supply same-owner
 * coverage" (#2576 §3) — the status set above AND not soft-deleted.
 *
 * Use this rather than a bare `status: { in: [...] }`: an archived booking is
 * excluded by `deletedAt`, not by its status, and the owner's exclusion list
 * names archived bookings explicitly.
 */
export function hostingCoverageSourceBookingFilter(
  options: { historical?: boolean } = {},
): Prisma.BookingWhereInput {
  return {
    status: {
      in: [
        ...(options.historical
          ? HISTORICAL_HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES
          : HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES),
      ],
    },
    deletedAt: null,
  };
}

// A member's existing "real stay" for the cross-lodge duplicate-stay guard
// (ADR-004, #1587): everything that is not cancelled/bumped and not a waitlist
// placeholder. This includes PAYMENT_PENDING (a real pending stay awaiting
// payment) and COMPLETED (for completeness, though it cannot overlap a future
// offer's dates); it excludes WAITLISTED / WAITLIST_OFFERED, which are not
// stays. Shared by the pre-flight guard (waitlist-cross-lodge.ts) and the
// in-transaction guard (createConfirmedBooking) so both count identically.
export const DUPLICATE_STAY_BOOKING_STATUSES = [
  ...ACTIVE_BOOKING_STATUSES,
  BookingStatus.COMPLETED,
] as const;

/**
 * A real stay, live or finished (`DUPLICATE_STAY_BOOKING_STATUSES`). Also the
 * statuses the cash-cover reader answers for, and so the ones the booking
 * narrative words from its answer (`INV-PAY-177`): both ask here.
 */
export function isRealStayBookingStatus(status: string): boolean {
  return (DUPLICATE_STAY_BOOKING_STATUSES as readonly string[]).includes(status);
}

export function isPaymentOwedBookingStatus(status: string) {
  return (PAYMENT_OWED_BOOKING_STATUSES as readonly string[]).includes(status);
}

/**
 * Whether a booking's own price is still owed: it is in a payment-owed status
 * and its payment has not succeeded. One home (`INV-PAY-119`, `INV-SSOT`): the
 * dashboard's Payment Owed card and the booking page's pay, credit,
 * change-fee and Internet Banking cards all read it, so they cannot quote
 * different amounts owed.
 * Additional asks are a separate question (`outstandingAdditionalAskCents`).
 */
export function isBookingOwnAmountOwed(booking: {
  status: string;
  payment: { status: string } | null;
}): boolean {
  return (
    isPaymentOwedBookingStatus(booking.status) &&
    booking.payment?.status !== PaymentStatus.SUCCEEDED
  );
}

// test seam
export function isCapacityHoldingBookingStatus(status: string) {
  return (CAPACITY_HOLDING_BOOKING_STATUSES as readonly string[]).includes(status);
}

/**
 * An approved booking request whose booking nobody has paid for yet: `PENDING`
 * and the converted booking of a `BookingRequest`. It holds its beds until it is
 * paid, expires or is cancelled (#1254, `INV-CAP-004`), so an edit or a review
 * release leaves it `PENDING` (ALP-1255, `INV-MOD-018`).
 */
export function isUnpaidApprovedRequestBooking(booking: {
  status: string;
  isRequestConverted?: boolean;
}): boolean {
  return (
    booking.status === BookingStatus.PENDING &&
    Boolean(booking.isRequestConverted)
  );
}

/**
 * Per-booking analogue of `capacityHoldingBookingFilter()` (the DB-query form
 * below): does THIS booking consume lodge capacity? (issue #1254). A booking
 * holds when its status is capacity-holding, OR it is PENDING and is the
 * converted booking of a BookingRequest (accepted-but-unpaid quote / approved
 * request), OR it is PAYMENT_PENDING and carries an admin capacity hold
 * (#1764). Pass `isRequestConverted` = whether the booking has an
 * `originBookingRequest`, and `hasAdminCapacityHold` = whether
 * `adminCapacityHoldAt` is set. Generic PENDING stays non-holding (#737
 * preserved).
 *
 * Use this wherever a display or decision needs a per-row holding answer (e.g.
 * the bed board's Held vs Provisional tag) instead of the pure status check —
 * `isCapacityHoldingBookingStatus` alone would mislabel a held quote booking
 * or an admin-held payment-pending booking.
 */
export function bookingHoldsCapacity(booking: {
  status: string;
  isRequestConverted?: boolean;
  hasAdminCapacityHold?: boolean;
}): boolean {
  if (isCapacityHoldingBookingStatus(booking.status)) return true;
  if (isUnpaidApprovedRequestBooking(booking)) return true;
  // Admin capacity hold (#1764) is status-scoped to PAYMENT_PENDING (the v1
  // scope): a stale flag on a cancelled/expired booking can never hold, and a
  // booking that later reaches a naturally-holding status is already counted
  // by the status check above — OR semantics, counted exactly once.
  return (
    booking.status === BookingStatus.PAYMENT_PENDING &&
    Boolean(booking.hasAdminCapacityHold)
  );
}

/**
 * Does THIS booking carry a persisted capacity override (#1771)? When true, a
 * payment-time / settlement capacity re-check must NOT cancel/refund, 409, or
 * bump the booking — it was deliberately admitted above the lodge ceiling by an
 * admin. Set at every over-capacity admission site (create/modify/force-confirm/
 * capacity-hold). A payment door does not read it alone: it asks
 * `bookingKeepsItsBeds`, through `checkBedsForPayment`.
 */
export function bookingHasCapacityOverride(booking: {
  capacityOverriddenAt: Date | null;
}): boolean {
  return booking.capacityOverriddenAt != null;
}

/**
 * ALP-1288 (`INV-LOCKOUT-042`): are this booking's beds its own whatever anyone
 * else has been given since? Yes when it holds them (`bookingHoldsCapacity`), or
 * when an officer let it in over capacity. Someone overbooked later never costs
 * it the right to pay.
 */
export function bookingKeepsItsBeds(booking: {
  status: string;
  originBookingRequest: { id: string } | null;
  adminCapacityHoldAt: Date | null;
  capacityOverriddenAt: Date | null;
}): boolean {
  return (
    bookingHasCapacityOverride(booking) ||
    bookingHoldsCapacity({
      status: booking.status,
      isRequestConverted: Boolean(booking.originBookingRequest),
      hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
    })
  );
}

/**
 * Prisma update-data fragment that releases an admin capacity hold (#1764).
 * Spread into every terminal status flip (the cancel paths and cancel-like
 * cron transitions) so no cancelled/expired booking keeps a stale hold record.
 * Capacity correctness never depends on this — the filter's admin-hold
 * disjunct is scoped to PAYMENT_PENDING, so a booking that left that status
 * stopped holding the moment it transitioned — but the shared release keeps
 * rows honest and the audit story simple ("cancel releases the hold").
 */
/**
 * The child bookings an ORGANISER_PAYS group cancel must clean up (#1236, #3209).
 *
 * Here rather than in `group-cancel.ts` because TWO modules must agree on it and
 * neither may be the other's source: `group-cancel.ts` decides which children a
 * cancel CLAIMS, and `cron-group-settlement-reaper.ts` decides which children a
 * crash-interrupted cleanup can still be FOUND by. They carried identical copies
 * until #3209 (`INV-SSOT`), and had they drifted the resume phase would silently
 * have stopped recovering the very children the cancel loop failed on. This module
 * is the leaf both already depend on, so sharing it here costs neither an import
 * cycle nor a test double.
 */
export const ORGANISER_CANCEL_ACTIVE_CHILD_STATUSES = [
  BookingStatus.AWAITING_REVIEW,
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
] as const;

export const RELEASE_ADMIN_CAPACITY_HOLD_UPDATE = {
  adminCapacityHoldAt: null,
  adminCapacityHoldByMemberId: null,
} as const;

/**
 * Prisma update-data fragment that releases an exclusive whole-lodge hold
 * (ADR-001, issue #177). Spread alongside `RELEASE_ADMIN_CAPACITY_HOLD_UPDATE` by
 * the cancel paths and cancel-like cron transitions that can be releasing a hold,
 * so no cancelled/bumped/expired booking keeps a stale `wholeLodgeHold` record.
 *
 * NOT "every terminal status flip", which is what this said until #3209 and what
 * made it look usable as a census key for one. Measured then: SEVEN files spread
 * it and TWELVE flip a booking to a terminal status, so ten cancelling writers
 * spread neither fragment — correctly, because a booking that never held the
 * lodge has no hold to release. A guard that needs to find terminal flips must
 * read the status write itself; `adult-member-hosting-call-sites.test.ts` does,
 * and keeps this constant only as a cross-check on that reader.
 *
 * Capacity correctness never depends on this. Enforcement is status-scoped:
 * `getLodgeHeldNights` and every masking index intersect the hold flag with
 * `capacityHoldingBookingFilter()`, so a booking that left a capacity-holding
 * status stopped blocking new admissions the moment it transitioned — a stale
 * `wholeLodgeHold = true` on a cancelled row blocks nothing. The release exists
 * to keep rows honest and, crucially, so a cancelled-then-reinstated booking
 * does not silently RE-ARM its old hold with a stale actor/audit trail (#177):
 * reinstatement must start from no hold, and the officer re-sets it deliberately
 * through the audited exclusive-hold route.
 *
 * Mirrors the capacity-hold sibling: pure field clearing. Where the transition
 * runs with an audit context (the `booking-cancel-audit.ts` cancellation audit funnel)
 * a `booking.exclusiveHold.released` entry is recorded when a hold was actually
 * released; the bulk/fragment cron and group-cancel transitions have no
 * per-booking audit context, so — exactly as the capacity-hold release does
 * there — the field clearing is best-effort audit-wise and stands on its own.
 */
export const RELEASE_WHOLE_LODGE_HOLD_UPDATE = {
  wholeLodgeHold: false,
  wholeLodgeHoldAt: null,
  wholeLodgeHoldByMemberId: null,
} as const;

/**
 * The single source of truth for "which bookings consume lodge capacity" as a
 * Prisma `where` fragment. Use this — never a bare `status: { in: [...] }` — in
 * every occupancy/availability query so the rule stays consistent everywhere.
 *
 * Capacity is held by:
 *   1. Any booking in a capacity-holding status (PAID/COMPLETED/CONFIRMED/
 *      AWAITING_REVIEW),
 *   2. PENDING bookings that were converted from a BookingRequest — i.e. an
 *      accepted-but-unpaid quote or a directly-approved request (issue #1254,
 *      refining #737). These reserve the bed until payment, expiry, or cancel,
 *      and
 *   3. PAYMENT_PENDING bookings carrying an admin capacity hold (issue #1764):
 *      an admin reserved the beds while the member sorts out payment. The
 *      disjunct is deliberately status-scoped — a cancelled/expired booking
 *      with a stale hold flag can never hold, and a booking that pays (moving
 *      to a status in clause 1) is counted once via that clause, keeping the
 *      claim path idempotent with an existing admin hold.
 *
 * Generic PENDING bookings (split-booking non-member children #738, member
 * "only-if-my-guests-come" holds) have no `originBookingRequest`, so they stay
 * non-holding and bumpable — #737 is preserved. PAYMENT_PENDING without an
 * admin hold stays non-holding exactly as before (#737).
 *
 * The result is a self-contained `AND`-able fragment (its top level is `OR`);
 * spread it into a larger `where` alongside date/exclusion clauses.
 */
export function capacityHoldingBookingFilter(): Prisma.BookingWhereInput {
  return {
    OR: [
      { status: { in: [...CAPACITY_HOLDING_BOOKING_STATUSES] } },
      {
        status: BookingStatus.PENDING,
        originBookingRequest: { isNot: null },
      },
      {
        status: BookingStatus.PAYMENT_PENDING,
        adminCapacityHoldAt: { not: null },
      },
    ],
  };
}

/**
 * Lifecycle order of a booking (Decision-menu D9a / #1215): the admin list's
 * status sort, and the order of every admin status picker — the calendar's
 * pills, the list's status dropdown and the calendar route's accepted values
 * all derive from BOOKING_STATUSES_IN_LIFECYCLE_ORDER (INV-SSOT-001, #4923).
 * Typed `Record<BookingStatus, number>` so a new enum value fails typecheck
 * until it is ranked, rather than silently missing from those lists.
 */
const BOOKING_STATUS_LIFECYCLE_RANK: Record<BookingStatus, number> = {
  DRAFT: 0,
  PENDING: 1,
  PAYMENT_PENDING: 2,
  CONFIRMED: 3,
  PAID: 4,
  COMPLETED: 5,
  WAITLISTED: 6,
  WAITLIST_OFFERED: 7,
  AWAITING_REVIEW: 8,
  CANCELLED: 9,
  BUMPED: 10,
};

/** Every booking status, in lifecycle order. */
export const BOOKING_STATUSES_IN_LIFECYCLE_ORDER: readonly BookingStatus[] =
  (Object.keys(BOOKING_STATUS_LIFECYCLE_RANK) as BookingStatus[]).sort(
    (a, b) => BOOKING_STATUS_LIFECYCLE_RANK[a] - BOOKING_STATUS_LIFECYCLE_RANK[b]
  );

/** Narrows untrusted input (a query string, browser storage) to a booking status. */
export function isBookingStatus(value: unknown): value is BookingStatus {
  return typeof value === "string" && Object.hasOwn(BOOKING_STATUS_LIFECYCLE_RANK, value);
}

/** Lifecycle rank for sorting; values that are not a booking status rank last. */
export function bookingStatusLifecycleRank(status: string): number {
  return isBookingStatus(status)
    ? BOOKING_STATUS_LIFECYCLE_RANK[status]
    : BOOKING_STATUSES_IN_LIFECYCLE_ORDER.length;
}
