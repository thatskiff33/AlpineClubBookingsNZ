import { type Booking, BookingStatus, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import type { ClubFormat } from "@/lib/club-format";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { clubTimeZone } from "@/lib/club-time/server";
import { formatDateOnly } from "@/lib/date-only";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { nightsLeftUnpriced } from "@/lib/waitlist-force-confirm";
import { repriceWaitlistCandidate, waitlistStayLeft, type WaitlistCandidateForReprice } from "@/lib/waitlist-nights-left";
import { guestNames, removedGuestsAuditField } from "@/lib/waitlist-offer-checks";

/** The officer's answer when an approval is refused: thrown, so nothing it wrote commits. */
class WaitlistApprovalRefusal extends Error {}

/** That answer as a 409, or null when `err` is something else. */
export function waitlistApprovalRefused(err: unknown): NextResponse | null {
  return err instanceof WaitlistApprovalRefusal ? NextResponse.json({ error: err.message }, { status: 409 }) : null;
}

/**
 * Whether approving `booking` releases a stay that came from the waitlist, read
 * before the claim changes its status. `waitlistRequestedCheckIn` is what says so.
 */
function heldFromWaitlist(booking: Pick<Booking, "status" | "waitlistRequestedCheckIn">): boolean {
  return booking.status === BookingStatus.AWAITING_REVIEW && Boolean(booking.waitlistRequestedCheckIn);
}

/** What the reprice needs, read before the approval's transaction opens (`INV-LOCK-004`). Null when no waitlist stay is held. */
export async function waitlistApprovalPricing(booking: Parameters<typeof heldFromWaitlist>[0], format: ClubFormat) {
  if (!heldFromWaitlist(booking)) return null;
  return {
    format,
    zone: await clubTimeZone(),
    yearEndMonth: await refreshFinancialYearConfig(),
    mode: await resolveSubscriptionLockoutMode(),
  };
}

/**
 * Approve a waitlist stay that was held for review for its nights left, at their
 * price (`INV-CAP-044`): nights go on passing while it waits, and a past night is
 * never charged. Null, and nothing touched, for any other booking. `current` is
 * the row as it was before the claim. The caller holds `lock(1)` and the lodge
 * key, has claimed the review, and reconciles the beds next.
 */
export async function approveWaitlistStay(
  tx: Prisma.TransactionClient,
  current: WaitlistCandidateForReprice,
  pricing: Awaited<ReturnType<typeof waitlistApprovalPricing>>,
) {
  if (!heldFromWaitlist(current)) return null;
  if (!pricing) throw new WaitlistApprovalRefusal("The booking changed. Reload it before approving.");
  const today = clubToday(pricing.zone);
  const stay = waitlistStayLeft(current, dateOnlyInstantOf(today));
  if (!stay) throw new WaitlistApprovalRefusal("Every night of this stay has passed. Decline the booking instead.");
  const priceCents = stay.nightsGone
    ? await repriceWaitlistCandidate(tx, current, stay, current.lodgeId, today, pricing.format, pricing.yearEndMonth, pricing.mode)
    : current.finalPriceCents;
  if (priceCents === null) {
    throw new WaitlistApprovalRefusal(
      nightsLeftUnpriced(stay.guests, "decline this booking and make a new one for the nights left.").error,
    );
  }
  const checkOut = formatDateOnly(stay.checkOut);
  return {
    booking: { checkIn: stay.checkIn, finalPriceCents: priceCents },
    audit: {
      before: { checkIn: formatDateOnly(current.checkIn), checkOut, priceCents: current.finalPriceCents },
      after: { checkIn: formatDateOnly(stay.checkIn), checkOut, priceCents },
      ...removedGuestsAuditField(guestNames(stay.departed)),
    },
  };
}
