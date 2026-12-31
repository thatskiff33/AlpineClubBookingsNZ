// Split out of src/lib/booking-modify-settlement.ts (ALP-1255, to keep that file
// within its size budget): where an edit leaves the booking's status and its
// non-member hold, and what an officer's review release gives back.

import { BookingStatus, type Prisma } from "@prisma/client";

import type { LoadedBookingForLifecycle } from "@/lib/booking-modify-validation";
import { UNPAID_REVIEWABLE_STATUSES } from "@/lib/booking-review";
import { bookingHasCapacityOverride, bookingHoldsCapacity, isUnpaidApprovedRequestBooking } from "@/lib/booking-status";
import { checkCapacityForGuestRanges, type CapacityProposedGuest } from "@/lib/capacity";
import { getNonMemberHoldPolicy } from "@/lib/cancellation";
import { nonMemberHoldEnd } from "@/lib/non-member-hold-end";
import { InsufficientCapacityError, NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import { calculateBookingHoldDecision } from "@/lib/policies/booking-route-decisions";

/**
 * ALP-1255 (`INV-MOD-013`): whether a review took this booking out of the
 * PENDING an unpaid approved request keeps. An older edit may already have moved
 * it to PAYMENT_PENDING, with no beds; parked from there it now gets no deadline
 * (`resolveEditedBookingHold`), and only there can a credit election be saved
 * (`INV-PAY-003`). A booking parked before ALP-1255 was deployed can carry a
 * deadline although its beds were sold, so a true answer here is not proof the
 * beds are free: `requestBedsAtRelease` checks them before PENDING is restored.
 */
export function wasParkedAsUnpaidApprovedRequest(booking: {
  originBookingRequest: { id: string } | null;
  nonMemberHoldUntil: Date | null;
  creditElectionCents: number | null;
}): boolean {
  return (
    Boolean(booking.originBookingRequest) &&
    booking.nonMemberHoldUntil !== null &&
    booking.creditElectionCents === null
  );
}

/**
 * ALP-1255 (`INV-MOD-013`): what approving its review does with the beds of a
 * booking parked in AWAITING_REVIEW. `"kept"`: an unpaid approved request whose
 * party still fits its own nights, or which an officer let in over capacity, so
 * it is released to PENDING. `"taken"`: such a request whose beds the lodge
 * no longer has, so it is released to PAYMENT_PENDING, which holds none unless an
 * admin capacity hold does. `"none"`: any other parked booking. The caller holds
 * the lodge's capacity lock, so the answer stays true until it commits.
 */
export async function requestBedsAtRelease(
  tx: Prisma.TransactionClient,
  booking: Parameters<typeof wasParkedAsUnpaidApprovedRequest>[0] & {
    id: string;
    lodgeId: string;
    checkIn: Date;
    checkOut: Date;
    capacityOverriddenAt: Date | null;
    guests: CapacityProposedGuest[];
  },
): Promise<"kept" | "taken" | "none"> {
  if (!wasParkedAsUnpaidApprovedRequest(booking)) return "none";
  if (bookingHasCapacityOverride(booking)) return "kept";
  // The booking itself is left out of the count: AWAITING_REVIEW holds beds.
  const { available } = await checkCapacityForGuestRanges(
    booking.lodgeId, booking.checkIn, booking.checkOut, booking.guests, booking.id, tx,
  );
  return available ? "kept" : "taken";
}

/**
 * What the officer's reply and the audit entry both carry when a release gave no
 * beds back. Nothing when an admin capacity hold keeps the booking's beds.
 */
export function bedsNotGivenBackNote(
  requestBeds: Awaited<ReturnType<typeof requestBedsAtRelease>>,
  booking: { adminCapacityHoldAt: Date | null },
): { bedsNotGivenBack?: true } {
  return requestBeds === "taken" && !booking.adminCapacityHoldAt ? { bedsNotGivenBack: true } : {};
}

/**
 * ALP-1276 (`INV-MOD-013`): would this edit park a booking holding no beds into
 * beds the lodge does not have, since AWAITING_REVIEW holds them? For the three
 * edits that reach a park without the batch edit's own bed check: a guest
 * removal, an edit that keeps the price, and an officer's edit of a DRAFT
 * (ALP-1283). `booking` carries the dates the edit leaves. Only a park is asked, and never for
 * a booking that already holds its beds, or that an officer let in over
 * capacity. The caller holds the lodge's capacity lock.
 */
export async function reviewParkLacksBeds(
  tx: Prisma.TransactionClient,
  {
    booking,
    lodgeId,
    guests,
    parkForReview,
  }: {
    booking: {
      id: string;
      status: BookingStatus;
      checkIn: Date;
      checkOut: Date;
      originBookingRequest: { id: string } | null;
      adminCapacityHoldAt: Date | null;
      capacityOverriddenAt: Date | null;
    };
    lodgeId: string;
    /** The party the edit leaves behind. */
    guests: CapacityProposedGuest[];
    parkForReview: boolean;
  },
): Promise<boolean> {
  if (
    !parkForReview ||
    !UNPAID_REVIEWABLE_STATUSES.includes(booking.status) ||
    bookingHasCapacityOverride(booking) ||
    bookingHoldsCapacity({
      status: booking.status,
      isRequestConverted: Boolean(booking.originBookingRequest),
      hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
    })
  ) {
    return false;
  }
  const { available } = await checkCapacityForGuestRanges(
    lodgeId, booking.checkIn, booking.checkOut, guests, booking.id, tx,
  );
  return !available;
}

/** The refusal an owner's or officer's edit gets there: the batch edit's own error and sentence. */
export async function assertBedsForReviewPark(
  ...args: Parameters<typeof reviewParkLacksBeds>
): Promise<void> {
  if (await reviewParkLacksBeds(...args)) {
    throw new InsufficientCapacityError(NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE);
  }
}

type EditedBookingHold = {
  newStatus: BookingStatus;
  newNonMemberHoldUntil: Date | null;
  /** #2266: this edit parked a DRAFT, so the caller must null draftExpiresAt. */
  clearDraftExpiresAt: boolean;
};

export async function resolveEditedBookingHold(
  tx: Prisma.TransactionClient,
  {
    booking,
    newCheckIn,
    hasNonMembers,
    parkForReview,
    reviewOpen,
    skipBookingLifecycleRules,
  }: {
    booking: LoadedBookingForLifecycle;
    newCheckIn: Date;
    hasNonMembers: boolean;
    parkForReview: boolean;
    /** `openReviewBlocksNewPayment`, over the review fields this edit leaves. */
    reviewOpen: boolean;
    skipBookingLifecycleRules: boolean;
  },
): Promise<EditedBookingHold> {
  let newNonMemberHoldUntil = booking.nonMemberHoldUntil;
  let newStatus = booking.status;

  // Parking moves a booking to AWAITING_REVIEW only from the pre-payment
  // statuses that state was built for: approval releases AWAITING_REVIEW toward
  // payment, which must never happen to captured money (#1100). A
  // paid/confirmed booking that trips a review rule is flagged (the caller
  // writes requiresAdminReview + adminReviewStatus PENDING, which drives the
  // admin queue) but keeps its status.
  //
  // #2266: DRAFT parks too, in CREATE PARITY — a member-created draft that
  // trips the no-adult rule at booking-create lands directly in
  // AWAITING_REVIEW when the lodge has room (`placeNewDraft`), so a member DRAFT edit that trips
  // the same rule must land in the same place. Without this, the edit wrote
  // adminReviewStatus PENDING while the booking STAYED DRAFT — and the DRAFT
  // pay/confirm doors did not check review fields, so a minors-only booking
  // could reach PAID with its review still pending. Parking from DRAFT also
  // clears draftExpiresAt (via clearDraftExpiresAt below), again matching
  // create. Approval then releases to PAYMENT_PENDING exactly like a
  // review-parked created draft.
  let clearDraftExpiresAt = false;
  if (parkForReview && UNPAID_REVIEWABLE_STATUSES.includes(newStatus)) {
    clearDraftExpiresAt = newStatus === BookingStatus.DRAFT;
    newStatus = "AWAITING_REVIEW";
  }
  // Under review but not parked (someone left a full lodge's booking): the
  // status and hold wait for the officer as they are (ALP-1276, `INV-MOD-013`).
  if (reviewOpen && !parkForReview) {
    return { newStatus, newNonMemberHoldUntil, clearDraftExpiresAt };
  }
  // No release arm here: an edit never reaches AWAITING_REVIEW (every edit
  // door refuses it), so the only writer that releases it is the officer
  // review route (#3500, `INV-MOD-013`).

  // ALP-1255 (`INV-MOD-018`): an unpaid approved request booking holds its beds
  // because it is PENDING, and its deadline is the requester's time to pay, set
  // at approval. Recalculating the hold here would move it to PAYMENT_PENDING,
  // which holds no beds, or rewrite that deadline, so both are kept.
  if (
    isUnpaidApprovedRequestBooking({
      status: booking.status,
      isRequestConverted: Boolean(booking.originBookingRequest),
    })
  ) {
    return { newStatus, newNonMemberHoldUntil, clearDraftExpiresAt };
  }

  // One parked from any other status holds no beds by that status, so it gets no
  // deadline: `wasParkedAsUnpaidApprovedRequest` reads that at its release.
  if (booking.originBookingRequest && newStatus === BookingStatus.AWAITING_REVIEW) {
    return { newStatus, newNonMemberHoldUntil: null, clearDraftExpiresAt };
  }

  // #2266: a DRAFT never carries a hold — it holds no capacity and owes no
  // money until the pay step (or $0 confirm-draft) makes it real, and THAT
  // door computes the hold rail. Member draft edits reach here with
  // skipBookingLifecycleRules false (only admin edits of non-lifecycle
  // statuses skip), so without this guard a member editing a draft with
  // non-member guests would stamp a meaningless nonMemberHoldUntil onto it.
  const isDraftEdit = booking.status === BookingStatus.DRAFT;
  if (!skipBookingLifecycleRules && hasNonMembers && !isDraftEdit) {
    const holdPolicy = await getNonMemberHoldPolicy(newCheckIn, booking.lodgeId, tx);
    const holdDecision = calculateBookingHoldDecision({
      hasNonMembers,
      checkIn: newCheckIn,
      holdDays: holdPolicy.holdDays,
      holdEnabled: holdPolicy.enabled,
    });

    if (holdDecision.shouldBePending) {
      newNonMemberHoldUntil = nonMemberHoldEnd(newCheckIn, holdPolicy.holdDays);
    } else {
      newNonMemberHoldUntil = null;
      // ALP-1276 (`INV-MOD-013`): the status this edit is writing, so a booking
      // parked for review above stays parked, whatever the hold says.
      if (newStatus === "PENDING") {
        newStatus = "PAYMENT_PENDING";
      }
    }
  } else if (!skipBookingLifecycleRules && !isDraftEdit) {
    newNonMemberHoldUntil = null;
  }

  return { newStatus, newNonMemberHoldUntil, clearDraftExpiresAt };
}
