/**
 * What a change to a booking writes to its no-adult review (`INV-MOD-013`,
 * `INV-HOST-056`): the one decision, for the batch edit, the guest add and
 * removal, the date change and shift, and the other half of a split booking.
 *
 * It compares the children's uncovered nights before and after the change. Only a
 * new or wider gap that no officer has decided opens a review, so an edit that
 * leaves an old gap alone never sends an existing booking to an officer.
 */
import { AdminReviewStatus, Prisma, type Role } from "@prisma/client";

import { describeSupervisionNights, nightsOf, type ChildNights } from "@/lib/adult-supervision";
import {
  childNightsExcept,
  childNightsInBoth,
  decidedChildNights,
  joinChildNights,
  parseSupervisionEvidence,
  sameChildNights,
  supervisionEvidence,
  supervisionEvidenceJson,
  type AdultSupervisionEvidence,
} from "@/lib/adult-supervision-evidence";
import type { SupervisionChange } from "@/lib/adult-supervision-party";
import { ApiError } from "@/lib/api-error";
import {
  BookingModifyReviewJustificationRequiredError,
  type LoadedBookingForModify,
} from "@/lib/booking-modify-validation";
import { adultSupervisionReviewReason } from "@/lib/booking-review";
import type { ClubDateFormat } from "@/lib/club-time";
import { automaticReviewReason } from "@/lib/review-reason-label";

/** The review columns of a booking, as a change writes them. */
export interface SupervisionReviewColumns {
  requiresAdminReview: boolean;
  adminReviewReason: string | null;
  memberReviewJustification: string | null;
  adminReviewStatus: AdminReviewStatus | null;
  adminReviewNotes: string | null;
  adminReviewedById: string | null;
  adminReviewedAt: Date | null;
  adultSupervisionEvidence: AdultSupervisionEvidence | null;
}

export type SupervisionReviewUpdate = SupervisionReviewColumns & {
  /**
   * When true, status must move to AWAITING_REVIEW unless already there. There is
   * no counterpart flag: an edit never releases AWAITING_REVIEW, which only the
   * officer's review route does (#3500, `INV-MOD-013`).
   */
  parkForReview: boolean;
};

export type ReviewedBooking = Pick<
  LoadedBookingForModify,
  | "status"
  | "requiresAdminReview"
  | "adminReviewReason"
  | "memberReviewJustification"
  | "adminReviewStatus"
  | "adminReviewNotes"
  | "adminReviewedById"
  | "adminReviewedAt"
  | "adultSupervisionEvidence"
>;

/** How one door differs from Edit Booking, which asks the member for a reason. */
export interface SupervisionReviewDoor {
  /** Recorded as the officer's note when their own change is the approval. */
  approvedNote?: string;
  /** The reason written for somebody nobody can ask, given the nights: `automaticReviewReason`'s text. */
  automaticReason?: (nights: string) => string;
  /** A parked booking keeps its open review even with no gap left: only an officer releases it. */
  parkedKeepsReview?: boolean;
}

/**
 * The door for a booking dragged along by a linked move (`INV-HOST-050`): nobody
 * is asked for a reason, and with `role: "USER"` the review opens for an officer.
 */
export const LINKED_MOVE_DEPENDENT_DOOR: SupervisionReviewDoor = {
  automaticReason: (nights) =>
    `this booking was moved together with another one, which left a child with no adult on ${nights}.`,
  parkedKeepsReview: true,
};

/** Whether the person making the change is one of the guests it takes off. */
export function takesThemselvesOff(actorMemberId: string, leaving: ReadonlyArray<{ memberId: string | null }>): boolean {
  return leaving.some((guest) => guest.memberId === actorMemberId);
}

/**
 * Whose change it is for the review, at every door that takes guests off. An
 * officer taking themselves off is a guest leaving, not an officer approving it,
 * so the whole edit is judged as a member's.
 */
export function supervisionReviewRole<R extends string>(
  role: R,
  actorMemberId: string,
  leaving: ReadonlyArray<{ memberId: string | null }>,
): R | "USER" {
  return takesThemselvesOff(actorMemberId, leaving) ? "USER" : role;
}

const EDIT_BOOKING_DOOR: SupervisionReviewDoor = { approvedNote: "Approved at modification by admin." };

const CLEARED: SupervisionReviewUpdate = Object.freeze({
  requiresAdminReview: false,
  adminReviewReason: null,
  memberReviewJustification: null,
  adminReviewStatus: null,
  adminReviewNotes: null,
  adminReviewedById: null,
  adminReviewedAt: null,
  adultSupervisionEvidence: null,
  parkForReview: false,
});

type JudgedChange = Pick<
  SupervisionChange,
  "mode" | "before" | "after" | "heldBefore" | "heldAfter" | "coveredByOtherHalf"
>;

/**
 * Marked as needing a review that nobody was ever asked for, by an add from before
 * ALP-1276. It cannot be paid and is on no officer's list, so the next edit settles it.
 */
const reviewNeverAsked = (booking: Pick<ReviewedBooking, "requiresAdminReview" | "adminReviewStatus">): boolean =>
  booking.requiresAdminReview && booking.adminReviewStatus === null;

/**
 * The child-nights a change leaves with no adult that it found covered and no
 * officer has decided. Where a review was never asked for, every gap left is one.
 */
function openedChildNights(booking: ReviewedBooking, change: JudgedChange): { decided: ChildNights[]; opened: ChildNights[] } {
  const decided = decidedChildNights(booking, change.heldBefore);
  if (change.mode === "DISABLED") return { decided, opened: [] };
  const alreadyThere = reviewNeverAsked(booking) ? [] : change.before;
  return { decided, opened: childNightsExcept(childNightsExcept(change.after, alreadyThere), decided) };
}

/** Whether a review is waiting or declined, so the change adds to it and asks nobody for a new reason. */
function reviewStands(booking: Pick<ReviewedBooking, "requiresAdminReview" | "adminReviewStatus">): boolean {
  return (
    booking.requiresAdminReview &&
    (booking.adminReviewStatus === AdminReviewStatus.PENDING || booking.adminReviewStatus === AdminReviewStatus.REJECTED)
  );
}

/** What the edit preview shows: the nights this change opens, and whether the save needs a reason. */
export function supervisionPreview(booking: ReviewedBooking, change: JudgedChange) {
  const { opened } = openedChildNights(booking, change);
  const names = new Map(change.after.map(({ guestId, name }) => [guestId, name]));
  return {
    needsReason: opened.length > 0 && !reviewStands(booking),
    nights: nightsOf(opened),
    children: opened.map(({ guestId, nights }) => ({ name: names.get(guestId) ?? "", nights })),
  };
}

export function resolveModifyReviewUpdate({
  booking,
  role,
  actorId,
  change,
  memberReviewJustification,
  format,
  door = EDIT_BOOKING_DOOR,
}: {
  booking: ReviewedBooking;
  role: Role | string;
  actorId: string;
  change: JudgedChange;
  memberReviewJustification?: string | undefined;
  format: ClubDateFormat;
  door?: SupervisionReviewDoor;
}): SupervisionReviewUpdate {
  const { after, before } = change;
  const status = booking.adminReviewStatus;
  const recorded = booking.requiresAdminReview && status !== null;
  const evidence = parseSupervisionEvidence(booking.adultSupervisionEvidence);
  const justification = memberReviewJustification?.trim();
  /** The recorded review as it stands; an open one still parks a booking not yet paid (#1100). */
  const kept: SupervisionReviewUpdate = {
    requiresAdminReview: booking.requiresAdminReview,
    adminReviewReason: booking.adminReviewReason,
    // With no review there is nothing for a reason to explain, so none is stored.
    memberReviewJustification: (recorded && justification) || booking.memberReviewJustification,
    adminReviewStatus: status,
    adminReviewNotes: booking.adminReviewNotes,
    adminReviewedById: booking.adminReviewedById,
    adminReviewedAt: booking.adminReviewedAt,
    adultSupervisionEvidence: evidence,
    parkForReview: recorded && status === AdminReviewStatus.PENDING,
  };

  if (after.length === 0) {
    const parked = door.parkedKeepsReview && booking.status === "AWAITING_REVIEW" && status !== null;
    // A split half recorded before the two halves were read as one party.
    const oldHalfReview = recorded && !evidence && change.coveredByOtherHalf;
    // Otherwise the rule is met: the review goes, in place, with the status untouched (#3500).
    return parked || oldHalfReview ? kept : { ...CLEARED };
  }
  if (recorded && status === AdminReviewStatus.REJECTED) return kept;
  if (reviewNeverAsked(booking) && change.mode === "DISABLED") return { ...CLEARED };

  const { decided, opened } = openedChildNights(booking, change);

  if (recorded && status === AdminReviewStatus.PENDING) {
    if (opened.length === 0 && sameChildNights(before, after)) return kept;
    const stillOpen = joinChildNights(childNightsInBoth(evidence?.uncovered ?? before, after), opened);
    const uncovered = stillOpen.length > 0 ? stillOpen : joinChildNights(after);
    return {
      ...kept,
      adminReviewReason: adultSupervisionReviewReason(nightsOf(uncovered), format),
      adultSupervisionEvidence: supervisionEvidence(uncovered, decided),
    };
  }

  if (opened.length === 0) {
    // An approval from before the nightly rule covers the nights held until now, not ones added here.
    const pinsOldApproval =
      recorded && !evidence && !sameChildNights(change.heldBefore, change.heldAfter);
    return pinsOldApproval ? { ...kept, adultSupervisionEvidence: supervisionEvidence([], decided) } : kept;
  }

  const nights = nightsOf(opened);
  const review = { requiresAdminReview: true, adminReviewReason: adultSupervisionReviewReason(nights, format) };
  if (role === "ADMIN") {
    return {
      ...review,
      memberReviewJustification: justification || null,
      adminReviewStatus: AdminReviewStatus.APPROVED,
      adminReviewNotes: door.approvedNote ?? null,
      adminReviewedById: actorId,
      adminReviewedAt: new Date(),
      adultSupervisionEvidence: supervisionEvidence(opened, joinChildNights(decided, opened)),
      parkForReview: false,
    };
  }

  const reason = justification || (door.automaticReason && automaticReviewReason(door.automaticReason(describeSupervisionNights(nights, format))));
  if (!reason) throw new BookingModifyReviewJustificationRequiredError();
  return {
    ...review,
    memberReviewJustification: reason,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewNotes: null,
    adminReviewedById: null,
    adminReviewedAt: null,
    adultSupervisionEvidence: supervisionEvidence(opened, decided),
    parkForReview: true,
  };
}

/** The same columns as a `Booking` write takes them; the flag that parks is the caller's. */
export function supervisionReviewData(update: SupervisionReviewUpdate) {
  return {
    requiresAdminReview: update.requiresAdminReview,
    adminReviewReason: update.adminReviewReason,
    memberReviewJustification: update.memberReviewJustification,
    adminReviewStatus: update.adminReviewStatus,
    adminReviewNotes: update.adminReviewNotes,
    adminReviewedById: update.adminReviewedById,
    adminReviewedAt: update.adminReviewedAt,
    adultSupervisionEvidence: update.adultSupervisionEvidence
      ? supervisionEvidenceJson(update.adultSupervisionEvidence)
      : Prisma.DbNull,
  };
}

const GUEST_ADD_NEEDS_REVIEW_REASON_MESSAGE =
  "With these guests added, a child would stay a night with no adult who has agreed to come, so an officer needs to look at it. Open Edit Booking, add the guests there and say why. Nothing was changed.";

const DATE_CHANGE_NEEDS_REVIEW_REASON_MESSAGE =
  "On these dates a child would stay a night with no adult who has agreed to come, so an officer needs to look at it. Open Edit Booking, change the dates there and say why. Nothing was changed.";

/**
 * For a door with no field for a member's reason, which is what opens a review:
 * the member is refused and pointed at Edit Booking (ALP-1276), and an officer's
 * own change is recorded approved. The booking keeps its status, so a parked one
 * keeps its open review.
 */
function resolveWithoutReasonField(
  input: Omit<Parameters<typeof resolveModifyReviewUpdate>[0], "memberReviewJustification" | "door">,
  message: string,
): SupervisionReviewUpdate {
  try {
    const update = resolveModifyReviewUpdate({
      ...input,
      door: { ...EDIT_BOOKING_DOOR, parkedKeepsReview: true },
    });
    return { ...update, parkForReview: false };
  } catch (err) {
    throw reasonNotAskedHere(err, message);
  }
}

const reasonNotAskedHere = (err: unknown, message: string): unknown =>
  err instanceof BookingModifyReviewJustificationRequiredError ? new ApiError(message, 400) : err;

/** The date door's answer when the linked move it runs needs the booking's own reason. */
export const dateChangeReasonNotAskedHere = (err: unknown): unknown =>
  reasonNotAskedHere(err, DATE_CHANGE_NEEDS_REVIEW_REASON_MESSAGE);

export function resolveGuestAddReviewFields(
  input: Parameters<typeof resolveWithoutReasonField>[0],
): SupervisionReviewUpdate {
  return resolveWithoutReasonField(input, GUEST_ADD_NEEDS_REVIEW_REASON_MESSAGE);
}

export function resolveDateChangeReviewFields(
  input: Parameters<typeof resolveWithoutReasonField>[0],
): SupervisionReviewUpdate {
  return resolveWithoutReasonField(input, DATE_CHANGE_NEEDS_REVIEW_REASON_MESSAGE);
}
