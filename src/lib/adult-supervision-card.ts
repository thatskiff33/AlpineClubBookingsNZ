/**
 * What an officer's card shows of an open no-adult review, and the key that says
 * which nights it showed (`INV-HOST-056`). The queue builds it for the page and
 * the decision builds it again under the booking's locks, so an approval can only
 * cover what the officer was looking at.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { parseStoredHostingReview } from "@/lib/adult-member-hosting-stored-review";
import { hostingSiblingWhere } from "@/lib/adult-member-hosting-review";
import type { ChildNights } from "@/lib/adult-supervision";
import {
  childNightsInBoth,
  decidedChildNights,
  joinChildNights,
  parseSupervisionEvidence,
  supervisionEvidence,
  type AdultSupervisionEvidence,
} from "@/lib/adult-supervision-evidence";
import { SUPERVISION_GUEST_SELECT, uncoveredWithOtherHalves } from "@/lib/adult-supervision-party";
import { adultMemberHostingStateKey } from "@/lib/policies/adult-member-hosting";
import { isSameOwnerSplitHalf } from "@/lib/split-guest-children";

/** Nights by person, as the card lists them. */
type NamedNights = { name: string; nights: string[] };

export interface SupervisionReviewCard {
  /** Sent back with the decision; a different one means the card is out of date. */
  key: string;
  /** Each child's nights with no agreed adult that still wait for a decision. */
  uncoveredNights: NamedNights[];
  /** Each non-member guest's nights with no adult member, when that review is open too. */
  hostingNights: NamedNights[];
  /** The hosting review is open too, so approving decides both and needs a written reason. */
  hostingPending: boolean;
}

const CARD_SELECT = {
  id: true,
  parentBookingId: true,
  memberId: true,
  lodgeId: true,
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
  // The review is about the nights it recorded, less any an adult has since agreed
  // to. When none of those is left, or none was recorded, it is about every gap.
  const recorded = childNightsInBoth(evidence?.uncovered ?? [], gaps);
  const uncovered: ChildNights[] = recorded.length > 0 ? recorded : joinChildNights(gaps);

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
  const halves =
    bookings.length > 0
      ? await db.booking.findMany({ where: { OR: bookings.map(hostingSiblingWhere) }, select: CARD_SELECT })
      : [];
  return new Map(
    bookings.map((booking) => [
      booking.id,
      buildCard(
        booking,
        halves.filter((half) => isSameOwnerSplitHalf(half, booking) || isSameOwnerSplitHalf(booking, half)),
      ).card,
    ]),
  );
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
  const halves = await tx.booking.findMany({ where: hostingSiblingWhere(booking), select: CARD_SELECT });
  const { card, uncovered } = buildCard(booking, halves);
  return {
    card,
    evidence: supervisionEvidence(uncovered, joinChildNights(decidedChildNights(booking, []), uncovered)),
  };
}
