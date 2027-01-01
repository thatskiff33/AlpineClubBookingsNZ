/**
 * What an officer's card shows of an open no-adult review, and the key that says
 * which nights it showed (`INV-HOST-057`). The queue builds it for the page and
 * the decision builds it again under the booking's locks, so an approval can only
 * cover what the officer was looking at.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { parseStoredHostingReview } from "@/lib/adult-member-hosting-stored-review";
import type { ChildNights } from "@/lib/adult-supervision";
import {
  childNightsExcept,
  childNightsInBoth,
  decidedChildNights,
  joinChildNights,
  parseSupervisionEvidence,
  supervisionEvidence,
  type AdultSupervisionEvidence,
} from "@/lib/adult-supervision-evidence";
import {
  SPLIT_HALF_SELECT,
  SUPERVISION_GUEST_SELECT,
  supervisionHalvesWhere,
  uncoveredWithOtherHalves,
} from "@/lib/adult-supervision-party";
import { adultMemberHostingStateKey } from "@/lib/policies/adult-member-hosting";
import { otherSplitHalves } from "@/lib/split-guest-children";

/** Nights by person, as the card lists them. */
type NamedNights = { name: string; nights: string[] };

export interface SupervisionReviewCard {
  /** Sent back with the decision; a different one means the card is out of date. */
  key: string;
  /** Each child's nights with no agreed adult that still wait for a decision. */
  uncoveredNights: NamedNights[];
  /** Each non-member guest's nights with no adult member, when that review is open too. */
  hostingNights: NamedNights[];
  /** The hosting review is open too, so approving decides both. */
  hostingPending: boolean;
  /**
   * Approving needs the officer's own written reason: the hosting review is open, or
   * a group join has nights listed (`INV-HOST-060`). A joiner's words never stand in.
   */
  reasonRequired: boolean;
}

const CARD_SELECT = {
  ...SPLIT_HALF_SELECT,
  checkIn: true,
  checkOut: true,
  adminReviewStatus: true,
  adultSupervisionEvidence: true,
  adultMemberHostingReview: true,
  adultMemberHostingReviewStatus: true,
  guests: { select: SUPERVISION_GUEST_SELECT },
} as const satisfies Prisma.BookingSelect;

type CardBooking = Prisma.BookingGetPayload<{ select: typeof CARD_SELECT }>;

function buildCard(booking: CardBooking, otherHalves: readonly CardBooking[]) {
  const gaps = uncoveredWithOtherHalves(booking, otherHalves);
  const evidence = parseSupervisionEvidence(booking.adultSupervisionEvidence);
  // Every gap there is now that the review recorded, or that nobody has decided: an
  // old gap, or one a change made by the release before this rule left unrecorded.
  // With none of those left it is about every gap.
  const waiting = joinChildNights(
    childNightsInBoth(evidence?.uncovered ?? [], gaps),
    childNightsExcept(gaps, decidedChildNights(booking, [])),
  );
  const uncovered: ChildNights[] = waiting.length > 0 ? waiting : joinChildNights(gaps);

  const hostingPending = booking.adultMemberHostingReviewStatus === "PENDING";
  const hosting = hostingPending ? parseStoredHostingReview(booking.adultMemberHostingReview) : null;
  const hostingNights = new Map<string, NamedNights>();
  for (const { guestRef, guestName, night } of hosting?.requirements.uncovered ?? []) {
    const guest = hostingNights.get(guestRef) ?? { name: guestName, nights: [] };
    guest.nights.push(night);
    hostingNights.set(guestRef, guest);
  }

  const names = new Map(booking.guests.map((guest) => [guest.id, `${guest.firstName} ${guest.lastName}`.trim()]));
  const card: SupervisionReviewCard = {
    key: createHash("sha256")
      .update(
        JSON.stringify([
          uncovered.map(({ guestId, nights }) => [guestId, nights]),
          hostingPending,
          hosting && adultMemberHostingStateKey(hosting),
        ]),
      )
      .digest("hex"),
    uncoveredNights: uncovered.map(({ guestId, nights }) => ({ name: names.get(guestId) ?? "", nights })),
    hostingNights: [...hostingNights.values()].map((guest) => ({ ...guest, nights: [...guest.nights].sort() })),
    hostingPending,
    reasonRequired: hostingPending || (booking.groupBookingJoin !== null && uncovered.length > 0),
  };
  return { card, uncovered };
}

/** The card for each booking on a page of the queue whose review is still open. */
export async function loadSupervisionReviewCards(
  db: Pick<Prisma.TransactionClient, "booking">,
  bookingIds: readonly string[],
): Promise<Map<string, SupervisionReviewCard>> {
  if (bookingIds.length === 0) return new Map();
  const bookings = await db.booking.findMany({ where: { id: { in: [...bookingIds] } }, select: CARD_SELECT });
  const rows =
    bookings.length > 0
      ? await db.booking.findMany({ where: { OR: bookings.map(supervisionHalvesWhere) }, select: CARD_SELECT })
      : [];
  return new Map(bookings.map((booking) => [booking.id, buildCard(booking, otherSplitHalves(booking.id, rows)).card]));
}

/**
 * One booking's card as it stands now, with what approving it records: the nights
 * shown join those an officer had already decided. Read on the decision's own
 * transaction, under its locks.
 */
export async function loadSupervisionDecision(
  tx: Pick<Prisma.TransactionClient, "booking">,
  bookingId: string,
): Promise<{ card: SupervisionReviewCard; evidence: AdultSupervisionEvidence } | null> {
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: CARD_SELECT });
  if (!booking) return null;
  const rows = await tx.booking.findMany({ where: supervisionHalvesWhere(booking), select: CARD_SELECT });
  const { card, uncovered } = buildCard(booking, otherSplitHalves(booking.id, rows));
  return {
    card,
    evidence: supervisionEvidence(uncovered, joinChildNights(decidedChildNights(booking, []), uncovered)),
  };
}
