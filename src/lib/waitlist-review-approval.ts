import type { Prisma } from "@prisma/client";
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
export class WaitlistApprovalRefusal extends Error {}

/** What the reprice needs, read before the approval's transaction opens (`INV-LOCK-004`). */
export async function waitlistApprovalPricing(format: ClubFormat) {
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
 * never charged. `waitlistRequestedCheckIn` is what says it came from the
 * waitlist, so the caller asks this of no other booking. It holds `lock(1)` and
 * the lodge key, and has claimed the review.
 */
export async function approveWaitlistStay(
  tx: Prisma.TransactionClient,
  current: WaitlistCandidateForReprice,
  pricing: Awaited<ReturnType<typeof waitlistApprovalPricing>> | null,
) {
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
