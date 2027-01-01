import { BookingStatus, type AgeTier, type Prisma } from "@prisma/client";

import { isAdultAgeTier } from "@/lib/bed-allocation-age-mix";
import { getExplicitGuestBedNightKeys } from "@/lib/booking-guest-stay-ranges";

/**
 * Which linked bookings are genuine split guest children (#738): still PENDING,
 * carrying non-members, and not a #796 group joiner (joiners share
 * `parentBookingId` but always have a join row and settle through their own
 * flow). One definition for every caller that picks the children a
 * split-guest payment link goes to: the member's "send guest payment link"
 * route and the officer's fresh-copy panel. `issueSplitGuestPaymentLink`
 * applies {@link isSplitGuestChild} to the row it loads, plus deletion and the
 * saved-card rule, before it mints anything.
 *
 * Kept in its own dependency-free module so routes and services can import it
 * without pulling in the issuer (which several tests replace with a mock).
 */
export const SPLIT_GUEST_CHILD_WHERE = {
  status: BookingStatus.PENDING,
  hasNonMembers: true,
  groupBookingJoin: { is: null },
} as const satisfies Prisma.BookingWhereInput;

type SplitGuestRow = {
  parentBookingId: string | null;
  hasNonMembers: boolean;
  groupBookingJoin: { id: string } | null;
};

/**
 * Whether a booking is the non-member half of a split booking (#738) in ANY
 * status, paid and cancelled included, and not a #796 group joiner. Whether it is
 * still provisional is {@link isSplitGuestChild}.
 */
export function isSplitGuestHalf(booking: SplitGuestRow): boolean {
  return (
    booking.parentBookingId !== null &&
    booking.hasNonMembers === SPLIT_GUEST_CHILD_WHERE.hasNonMembers &&
    booking.groupBookingJoin === null
  );
}

/**
 * The same rule as {@link SPLIT_GUEST_CHILD_WHERE}, for a row already loaded: a
 * {@link isSplitGuestHalf} that is still provisional, so it holds no beds and
 * nothing has been charged for it.
 */
export function isSplitGuestChild(booking: SplitGuestRow & { status: BookingStatus }): boolean {
  return booking.status === SPLIT_GUEST_CHILD_WHERE.status && isSplitGuestHalf(booking);
}

/**
 * Whether `child` is the provisional half of `parent`'s split booking (#738), as
 * opposed to a Group Trip joiner: a joiner shares `parentBookingId` but joined as
 * another member. An organisation's two halves both have a null `memberId`, and
 * match (#3480).
 */
export function isSameOwnerSplitHalf(
  child: { id: string; parentBookingId: string | null; memberId: string | null },
  parent: { id: string; memberId: string | null },
): boolean {
  return (
    child.parentBookingId === parent.id &&
    child.memberId === parent.memberId &&
    child.id !== parent.id
  );
}

export interface SplitBookingParty {
  /** The member half's id for both halves; a booking's own id when it is not split. */
  partyId: string;
  /** Nights on which an adult of any half is staying. Shared by the halves. */
  adultNights: ReadonlySet<string>;
}

/**
 * {@link isSameOwnerSplitHalf} as a query, from either half: the direct parent and
 * direct children with the same owner. The caller adds which of them are still real.
 */
export function sameOwnerSplitSiblingWhere({
  id,
  parentBookingId,
  memberId,
}: {
  id: string;
  parentBookingId: string | null;
  memberId: string | null;
}): Prisma.BookingWhereInput {
  const relatedIds: Prisma.BookingWhereInput[] = [{ parentBookingId: id }];
  if (parentBookingId) relatedIds.push({ id: parentBookingId });
  return { OR: relatedIds, memberId, id: { not: id } };
}

type SplitHalfRow = {
  id: string;
  parentBookingId: string | null;
  memberId: string | null;
  lodgeId: string;
  groupBookingJoin: { id: string } | null;
};

/**
 * Which bookings are one split booking (`INV-CAP-009`, ALP-1354): each id with its
 * party's, the member half's. Halves at two lodges are two parties, since nobody
 * sleeps at both. A booking with a Group Trip join row is always its own party, so
 * a joiner whose account was later merged into the organiser's still is not
 * covered by the organiser's adults. THE ONE TEST, for bed placement and for the
 * children's rule (`INV-HOST-055`).
 */
function splitPartyIds(bookings: readonly SplitHalfRow[]): Map<string, string> {
  const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
  return new Map(
    bookings.map((booking) => {
      const parent = booking.parentBookingId ? bookingById.get(booking.parentBookingId) : undefined;
      const isHalf =
        parent &&
        !booking.groupBookingJoin &&
        booking.lodgeId === parent.lodgeId &&
        isSameOwnerSplitHalf(booking, parent);
      return [booking.id, isHalf ? parent.id : booking.id];
    }),
  );
}

/**
 * The rows {@link otherSplitHalves} needs to answer for one booking: itself, its
 * parent, and the children of either. `stillReal` is the caller's rule for a row
 * that counts; the booking itself is always read, whatever its state.
 */
export function splitPartyCandidatesWhere(
  { id, parentBookingId }: { id: string; parentBookingId: string | null },
  stillReal: Prisma.BookingWhereInput,
): Prisma.BookingWhereInput {
  const related: Prisma.BookingWhereInput[] = [{ parentBookingId: id }];
  if (parentBookingId) related.push({ id: parentBookingId }, { parentBookingId });
  return { OR: [{ id }, { AND: [{ OR: related }, stillReal] }] };
}

/** Of rows read with {@link splitPartyCandidatesWhere}, the other halves of one booking. */
export function otherSplitHalves<Row extends SplitHalfRow>(bookingId: string, rows: readonly Row[]): Row[] {
  const parties = splitPartyIds(rows);
  const party = parties.get(bookingId);
  return party ? rows.filter((row) => row.id !== bookingId && parties.get(row.id) === party) : [];
}

/**
 * The party each booking belongs to for bed placement (`INV-CAP-009`, ALP-1354):
 * the halves of one split booking are one party ({@link splitPartyIds}), every
 * other booking is its own.
 *
 * It knows only the bookings it is given, so the caller's query decides who
 * counts: leave out a cancelled half and its adult covers nobody.
 */
export function splitBookingParties(
  bookings: ReadonlyArray<
    SplitHalfRow & {
      guests: ReadonlyArray<{
        ageTier: AgeTier;
        stayStart: Date;
        stayEnd: Date;
        nights: { stayDate: Date }[];
      }>;
    }
  >,
): Map<string, SplitBookingParty> {
  const partyIds = splitPartyIds(bookings);
  const adultNightsByParty = new Map<string, Set<string>>();
  const parties = new Map<string, SplitBookingParty>();
  for (const booking of bookings) {
    const partyId = partyIds.get(booking.id) ?? booking.id;
    const adultNights = adultNightsByParty.get(partyId) ?? new Set<string>();
    adultNightsByParty.set(partyId, adultNights);
    for (const guest of booking.guests) {
      if (!isAdultAgeTier(guest.ageTier)) continue;
      for (const night of getExplicitGuestBedNightKeys(guest) ?? []) {
        adultNights.add(night);
      }
    }
    parties.set(booking.id, { partyId, adultNights });
  }
  return parties;
}

/** Which half of a split booking (#738) a booking is: the member's own, or their non-member guests'. */
export type SplitBookingHalf = "MEMBER" | "NON_MEMBER";

/**
 * The half each booking is, read from {@link splitBookingParties}. A booking that
 * is not part of a split among those given, a Group Trip joiner's included, has
 * no entry.
 */
export function splitBookingHalves(
  parties: ReadonlyMap<string, SplitBookingParty>,
): Map<string, SplitBookingHalf> {
  const halves = new Map<string, SplitBookingHalf>();
  for (const [bookingId, { partyId }] of parties) {
    if (partyId === bookingId) continue;
    halves.set(bookingId, "NON_MEMBER");
    halves.set(partyId, "MEMBER");
  }
  return halves;
}
