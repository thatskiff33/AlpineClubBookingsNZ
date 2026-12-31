import { BookingStatus, type Prisma } from "@prisma/client";

import { getCapacityGuestRanges } from "@/lib/booking-create-guests";
import type { DraftBookingInput } from "@/lib/booking-create-types";
import { checkCapacityForGuestRanges } from "@/lib/capacity";
import { DRAFT_LIFETIME_HOURS } from "@/lib/draft-lifetime";

const DRAFT_LIFETIME_MS = DRAFT_LIFETIME_HOURS * 60 * 60 * 1000;

/**
 * ALP-1283 (`INV-MOD-013`): where a new draft lands. A member's draft that trips
 * the no-adult rule is parked in AWAITING_REVIEW, which holds beds and never
 * expires, only if the lodge has room. With none it stays a DRAFT with its review
 * open: no beds, no payment until an officer decides, and the ordinary 72-hour
 * expiry. An admin-created draft (auto-approved) is a DRAFT too. The caller holds
 * the lodge's capacity lock, so the answer stays true until it commits.
 */
export async function placeNewDraft(
  tx: Prisma.TransactionClient,
  { blockForReview, lodgeId, checkIn, checkOut, guests }: {
    blockForReview: boolean;
    lodgeId: string;
    checkIn: Date;
    checkOut: Date;
    guests: DraftBookingInput["guests"];
  },
): Promise<{ status: BookingStatus; draftExpiresAt: Date | null }> {
  if (blockForReview) {
    const { available } = await checkCapacityForGuestRanges(
      lodgeId, checkIn, checkOut, getCapacityGuestRanges(guests, checkIn, checkOut), undefined, tx,
    );
    if (available) return { status: BookingStatus.AWAITING_REVIEW, draftExpiresAt: null };
  }
  return { status: BookingStatus.DRAFT, draftExpiresAt: new Date(Date.now() + DRAFT_LIFETIME_MS) };
}
