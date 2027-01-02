/**
 * The adult-supervision rule read from the database (`INV-HOST-055`): the club's
 * choice at a lodge, and both halves of a split booking as one party. Every read
 * and write is on the caller's client, so a door holding the booking locks never
 * takes a second connection (`INV-LOCK-004`). No lock is taken here: the other
 * half is at the same lodge, under the keys the caller already holds.
 */
import type { BookingStatus, Prisma } from "@prisma/client";

import {
  loadAdultMemberHostingPolicy,
  type AdultMemberHostingPolicyDb,
} from "@/lib/adult-member-hosting-review";
import {
  assessAdultSupervision,
  childNightsOf,
  isSupervisedChild,
  isUnsavedGuestRef,
  describeSupervisionNights,
  nightsOf,
  supervisedNights,
  type AdultSupervisionAssessment,
  type AdultSupervisionMode,
  type ChildNights,
  type SupervisionGuest,
  type UncoveredChild,
} from "@/lib/adult-supervision";
import {
  childNightsInBoth,
  sameChildNights,
  supervisionEvidence,
  type AdultSupervisionEvidence,
} from "@/lib/adult-supervision-evidence";
import { getGuestBedNightKeys, sameNightKeys, type BookingStayRange } from "@/lib/booking-guest-stay-ranges";
import {
  resolveModifyReviewUpdate,
  supervisionPreview,
  supervisionReviewData,
  type ReviewedBooking,
  type SupervisionReviewUpdate,
} from "@/lib/booking-modify-review";
import { minorsReviewAlertShouldFire, UNPAID_REVIEWABLE_STATUSES } from "@/lib/booking-review";
import type { ClubDateFormat } from "@/lib/club-time";
import { HOSTING_SIBLING_LIFECYCLE_WHERE } from "@/lib/hosting-split-siblings";
import { otherSplitHalves, splitPartyCandidatesWhere } from "@/lib/split-guest-children";

/** The guest columns the rule reads. */
export const SUPERVISION_GUEST_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  ageTier: true,
  member: { select: { ageTier: true } },
  consentStatus: true,
  stayStart: true,
  stayEnd: true,
  nights: { select: { stayDate: true } },
} as const satisfies Prisma.BookingGuestSelect;

/** What says which bookings are halves of one split booking. */
export const SPLIT_HALF_SELECT = {
  id: true,
  parentBookingId: true,
  memberId: true,
  lodgeId: true,
  groupBookingJoin: { select: { id: true } },
} as const satisfies Prisma.BookingSelect;

/** Every row that could be a half of this booking, itself included; `otherSplitHalves` says which are. */
export const supervisionHalvesWhere = (booking: { id: string; parentBookingId: string | null }) =>
  splitPartyCandidatesWhere(booking, HOSTING_SIBLING_LIFECYCLE_WHERE);

const HALF_SELECT = {
  ...SPLIT_HALF_SELECT,
  status: true,
  checkIn: true,
  checkOut: true,
  requiresAdminReview: true,
  adminReviewReason: true,
  memberReviewJustification: true,
  adminReviewStatus: true,
  adminReviewNotes: true,
  adminReviewedById: true,
  adminReviewedAt: true,
  adultSupervisionEvidence: true,
  guests: { select: SUPERVISION_GUEST_SELECT },
} as const satisfies Prisma.BookingSelect;

type OtherHalf = ReviewedBooking & BookingStayRange & { id: string; guests: SupervisionGuest[] };

/** One booking's children before and after a change, with whoever else covers them. */
export interface SupervisionChange {
  mode: AdultSupervisionMode;
  /** Child-nights with no adult, whatever the club's choice: an open review stays while one is left. */
  before: UncoveredChild[];
  after: UncoveredChild[];
  /** Every night the children held, and hold now, covered or not. */
  heldBefore: ChildNights[];
  heldAfter: ChildNights[];
  /** No gap is left only because an adult on the other half of a split booking covers it. */
  coveredByOtherHalf: boolean;
  /** The same for each other half, judged with this half's adults. */
  otherHalves: Array<{ booking: OtherHalf; change: Omit<SupervisionChange, "otherHalves"> }>;
}

type Party = BookingStayRange & { guests: readonly SupervisionGuest[] };

const NOTHING_TO_JUDGE: SupervisionChange = {
  mode: "DISABLED",
  before: [],
  after: [],
  heldBefore: [],
  heldAfter: [],
  coveredByOtherHalf: false,
  otherHalves: [],
};

/** What the club chose for children with no adult at this lodge. */
export async function loadAdultSupervisionMode(
  lodgeId: string | null | undefined,
  db: AdultMemberHostingPolicyDb,
): Promise<AdultSupervisionMode> {
  return (await loadAdultMemberHostingPolicy(lodgeId, db)).supervisionMode;
}

/**
 * A party not saved yet, judged under the choice at its lodge. The choice is not
 * read for a party with no child.
 */
export async function assessPlannedParty(
  db: AdultMemberHostingPolicyDb,
  lodgeId: string | null | undefined,
  guests: readonly SupervisionGuest[],
  range: BookingStayRange,
): Promise<AdultSupervisionAssessment> {
  const mode = guests.some(isSupervisedChild) ? await loadAdultSupervisionMode(lodgeId, db) : "DISABLED";
  return assessAdultSupervision(guests, range, mode);
}

/** Another party's guests as cover only. Its nights are its own, never this booking's range. */
function asCover(party: Party): SupervisionGuest[] {
  return party.guests.map((guest) => ({ ...guest, nights: getGuestBedNightKeys(guest, party), coverOnly: true }));
}

const gapsOf = (guests: readonly SupervisionGuest[], range: BookingStayRange) =>
  assessAdultSupervision(guests, range, "ADMIN_REVIEW_REQUIRED").children;

/** A booking's child-nights with no adult on it or on its other halves, whatever the club's choice. */
export function uncoveredWithOtherHalves(booking: Party, otherHalves: readonly Party[]): UncoveredChild[] {
  return gapsOf([...booking.guests, ...otherHalves.flatMap(asCover)], booking);
}

function changeOf(
  mode: AdultSupervisionMode,
  own: { before: Party; after: Party },
  cover: { before: readonly Party[]; after: readonly Party[] },
): Omit<SupervisionChange, "otherHalves"> {
  const { before, after } = own;
  const uncoveredAfter = uncoveredWithOtherHalves(after, cover.after);
  return {
    mode,
    before: uncoveredWithOtherHalves(before, cover.before),
    after: uncoveredAfter,
    heldBefore: childNightsOf(before.guests, before),
    heldAfter: childNightsOf(after.guests, after),
    coveredByOtherHalf: uncoveredAfter.length === 0 && gapsOf(after.guests, after).length > 0,
  };
}

/** Whether the rule can say anything here: a child, a recorded review, or adult nights the other half may rely on. */
function changeMatters(booking: Party & Pick<ReviewedBooking, "requiresAdminReview">, after: Party): boolean {
  return (
    booking.requiresAdminReview ||
    [...booking.guests, ...after.guests].some(isSupervisedChild) ||
    !sameNightKeys(
      [...supervisedNights(booking.guests, booking)].sort(),
      [...supervisedNights(after.guests, after)].sort(),
    )
  );
}

/**
 * What a change does to the children's cover, on this booking and on the other
 * half of a split one. `booking` is as it stands before the change is written,
 * read under the caller's locks.
 */
export async function loadSupervisionChange(
  tx: AdultMemberHostingPolicyDb & Pick<Prisma.TransactionClient, "booking">,
  booking: Party &
    Pick<ReviewedBooking, "requiresAdminReview"> & {
      id: string;
      parentBookingId: string | null;
      lodgeId: string | null;
    },
  after: Party,
): Promise<SupervisionChange> {
  // Asked of the party as it is judged: an invited adult who goes may be cover only the other half relies on.
  if (!changeMatters({ ...withLeaversAgreed(booking, after), requiresAdminReview: booking.requiresAdminReview }, after)) {
    return NOTHING_TO_JUDGE;
  }
  const mode = await loadAdultSupervisionMode(booking.lodgeId, tx);
  const rows = await tx.booking.findMany({
    where: supervisionHalvesWhere(booking),
    select: HALF_SELECT,
    orderBy: { id: "asc" },
  });
  return supervisionChange(mode, booking, after, otherSplitHalves(booking.id, rows));
}

/**
 * The party before a change, with each guest the change takes off read as having
 * agreed. An invited adult who says no, never answers or is taken off was still who
 * the child was to stay with, so their going opens those nights (`INV-HOST-056`).
 */
function withLeaversAgreed(before: Party, after: Party): Party {
  const staying = new Set(after.guests.map((guest) => guest.id));
  const guests = before.guests.map((guest) => (staying.has(guest.id) ? guest : { ...guest, consentStatus: null }));
  return { checkIn: before.checkIn, checkOut: before.checkOut, guests };
}

/** The same, over what was read. */
export function supervisionChange(
  mode: AdultSupervisionMode,
  stored: Party,
  after: Party,
  halves: readonly OtherHalf[],
): SupervisionChange {
  const booking = withLeaversAgreed(stored, after);
  return {
    ...changeOf(mode, { before: booking, after }, { before: halves, after: halves }),
    otherHalves: halves.map((half) => {
      const rest = halves.filter((other) => other !== half);
      return {
        booking: half,
        change: changeOf(mode, { before: half, after: half }, { before: [...rest, booking], after: [...rest, after] }),
      };
    }),
  };
}

const OTHER_HALF_DOOR = {
  automaticReason: (nights: string) =>
    `a change to the other half of this booking left a child with no adult on ${nights}.`,
  parkedKeepsReview: true,
};

/** A paid booking a change has just kept from check-in, for the officers' email. */
export interface NewlyBlockedBooking {
  checkIn: Date;
  checkOut: Date;
  guests: readonly unknown[];
  adminReviewReason: string | null;
}

/** Whether an open review stops the booking's check-in; on one still to be paid it stops the payment. */
export function reviewStopsCheckIn(status: BookingStatus): boolean {
  return status !== "AWAITING_REVIEW" && !UNPAID_REVIEWABLE_STATUSES.includes(status);
}

/** The nights a change opens on one other half, which an officer must approve. */
export interface OpenedOtherHalf {
  bookingId: string;
  nights: string[];
  /** `reviewStopsCheckIn`. */
  cannotCheckIn: boolean;
}

function openedOtherHalves({ otherHalves }: Pick<SupervisionChange, "otherHalves">): OpenedOtherHalf[] {
  return otherHalves.flatMap(({ booking, change }) => {
    if (sameChildNights(change.before, change.after)) return [];
    const { nights } = supervisionPreview(booking, change);
    return nights.length > 0 ? [{ bookingId: booking.id, nights, cannotCheckIn: reviewStopsCheckIn(booking.status) }] : [];
  });
}

/**
 * What whoever makes a change is told it does to the other half of a split
 * booking: the preview says it before the save and the save's reply after it. The
 * nights only, never a guest's name: that half may not be theirs to see.
 */
export function otherHalfReviewNotice(
  change: Pick<SupervisionChange, "otherHalves">,
  format: ClubDateFormat,
): string | null {
  const opened = openedOtherHalves(change);
  if (opened.length === 0) return null;
  const nights = describeSupervisionNights([...new Set(opened.flatMap((half) => half.nights))].sort(), format);
  const waits = opened.some((half) => half.cannotCheckIn) ? "nobody on that part can check in" : "it cannot be paid";
  return (
    `This change leaves a child on the other part of this booking with no adult who has agreed to come on ${nights}. ` +
    `An officer needs to approve that, and ${waits} until then.`
  );
}

export interface OtherHalfReviews {
  otherHalvesBlocked: NewlyBlockedBooking[];
  /** `otherHalfReviewNotice`, for the reply. */
  otherHalfNotice: string | null;
  /** The same as facts, for a linked move's offer. */
  otherHalvesOpened: OpenedOtherHalf[];
}

/**
 * Write a decided review on its own: its columns and nothing else. They are named one
 * by one, so the money census (`INV-MONEY-031`) reads that no price is among them.
 */
export async function writeSupervisionReview(
  tx: Pick<Prisma.TransactionClient, "booking">,
  bookingId: string,
  update: SupervisionReviewUpdate,
): Promise<void> {
  const review = supervisionReviewData(update);
  await tx.booking.updateMany({
    where: { id: bookingId, deletedAt: null },
    data: {
      requiresAdminReview: review.requiresAdminReview,
      adminReviewReason: review.adminReviewReason,
      memberReviewJustification: review.memberReviewJustification,
      adminReviewStatus: review.adminReviewStatus,
      adminReviewNotes: review.adminReviewNotes,
      adminReviewedById: review.adminReviewedById,
      adminReviewedAt: review.adminReviewedAt,
      adultSupervisionEvidence: review.adultSupervisionEvidence,
    },
  });
}

/**
 * Write what the change did to the other half's review, in the caller's
 * transaction. Only its review columns: its status, its beds and its price stay.
 * Returns each paid half this newly keeps from check-in, to tell officers about
 * after the commit (`INV-ADDPAY-004`), and what the reply says of it.
 */
export async function writeOtherHalfReviews(
  tx: Pick<Prisma.TransactionClient, "booking">,
  { otherHalves }: Pick<SupervisionChange, "otherHalves">,
  { actorId, format }: { actorId: string; format: ClubDateFormat },
): Promise<OtherHalfReviews> {
  const blocked: NewlyBlockedBooking[] = [];
  for (const { booking, change } of otherHalves) {
    if (sameChildNights(change.before, change.after)) continue;
    // Whoever makes the change was not shown this half's nights, so an officer's
    // change never approves them: it is always judged as a member's.
    const update = resolveModifyReviewUpdate({ booking, role: "USER", actorId, change, format, door: OTHER_HALF_DOOR });
    await writeSupervisionReview(tx, booking.id, update);
    if (minorsReviewAlertShouldFire({ previous: booking, updated: { ...update, status: booking.status } })) {
      blocked.push({ ...booking, adminReviewReason: update.adminReviewReason });
    }
  }
  return {
    otherHalvesBlocked: blocked,
    otherHalfNotice: otherHalfReviewNotice({ otherHalves }, format),
    otherHalvesOpened: openedOtherHalves({ otherHalves }),
  };
}

/**
 * The evidence with every guest named by id. A guest being added has no id when
 * the rule is judged, so once the rows are written the new ones are read back: a
 * night is uncovered for the whole party, so each new child's share is their own
 * nights among those. Nothing is read when every child already had a row.
 */
export async function settleSupervisionEvidence(
  tx: Pick<Prisma.TransactionClient, "bookingGuest">,
  booking: BookingStayRange & { id: string },
  evidence: AdultSupervisionEvidence | null,
  knownGuestIds: readonly string[],
): Promise<AdultSupervisionEvidence | null> {
  if (!evidence) return null;
  const lists = [evidence.uncovered, evidence.decided];
  if (!lists.flat().some((child) => isUnsavedGuestRef(child.guestId))) return evidence;
  const rows = await tx.bookingGuest.findMany({
    where: { bookingId: booking.id, id: { notIn: [...knownGuestIds] } },
    select: SUPERVISION_GUEST_SELECT,
  });
  const held = childNightsOf(rows, booking);
  const [uncovered = [], decided = []] = lists.map((list) => {
    const nights = nightsOf(list.filter((child) => isUnsavedGuestRef(child.guestId)));
    return [
      ...list.filter((child) => !isUnsavedGuestRef(child.guestId)),
      ...childNightsInBoth(held, held.map(({ guestId }) => ({ guestId, nights }))),
    ];
  });
  return supervisionEvidence(uncovered, decided);
}

/** An edit's review columns as its `Booking` write takes them, once the guests it added have rows. */
export async function settledSupervisionReviewData(
  tx: Pick<Prisma.TransactionClient, "bookingGuest">,
  booking: BookingStayRange & { id: string },
  update: SupervisionReviewUpdate,
  guestsBefore: ReadonlyArray<{ id: string }>,
) {
  const known = guestsBefore.map((guest) => guest.id);
  const evidence = await settleSupervisionEvidence(tx, booking, update.adultSupervisionEvidence, known);
  return supervisionReviewData({ ...update, adultSupervisionEvidence: evidence });
}
