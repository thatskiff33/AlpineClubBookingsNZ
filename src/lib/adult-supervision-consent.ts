/**
 * What an invited member's yes does to an open no-adult review (`INV-HOST-059`).
 * They are an adult staying now, so nights the review waits for may be covered, on
 * their own booking and on the other half of a split one. Called in the answer's own
 * transaction, under the locks it holds; it takes none and adds no rule.
 */
import type { Prisma } from "@prisma/client";

import { sameChildNights } from "@/lib/adult-supervision-evidence";
import {
  loadSupervisionChange,
  SUPERVISION_GUEST_SELECT,
  writeOtherHalfReviews,
  writeSupervisionReview,
} from "@/lib/adult-supervision-party";
import { resolveModifyReviewUpdate, type ReviewedBooking } from "@/lib/booking-modify-review";
import { isCheckinBlockedByPendingReview } from "@/lib/booking-review";
import type { ClubDateFormat } from "@/lib/club-time";

const CONSENT_PARTY_SELECT = {
  id: true,
  parentBookingId: true,
  lodgeId: true,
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

type ConsentParty = Prisma.BookingGetPayload<{ select: typeof CONSENT_PARTY_SELECT }>;

/** The booking and its party as they stand before the answer is written. */
export function loadConsentParty(
  tx: Pick<Prisma.TransactionClient, "booking">,
  bookingId: string,
): Promise<ConsentParty> {
  return tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: CONSENT_PARTY_SELECT });
}

/**
 * Clear or shrink each review still waiting, on this booking and its other half. One
 * an officer approved or declined stands. A booking parked in AWAITING_REVIEW keeps
 * its review with no night left, because only an officer releases it (`INV-MOD-013`).
 */
export async function settleReviewsAfterAgreement(
  tx: Prisma.TransactionClient,
  before: ConsentParty,
  { guestId, actorMemberId, format }: { guestId: string; actorMemberId: string; format: ClubDateFormat },
): Promise<void> {
  const after = {
    ...before,
    guests: before.guests.map((guest) => (guest.id === guestId ? { ...guest, consentStatus: "CONFIRMED" as const } : guest)),
  };
  const change = await loadSupervisionChange(tx, before, after);
  if (isWaiting(before) && !sameChildNights(change.before, change.after)) {
    const update = resolveModifyReviewUpdate({
      booking: before, role: "USER", actorId: actorMemberId, change, format, door: { parkedKeepsReview: true },
    });
    await writeSupervisionReview(tx, before.id, update);
  }
  await writeOtherHalfReviews(
    tx,
    { otherHalves: change.otherHalves.filter(({ booking }) => isWaiting(booking)) },
    { actorId: actorMemberId, format },
  );
}

const isWaiting = (booking: ReviewedBooking): boolean => isCheckinBlockedByPendingReview(booking);
