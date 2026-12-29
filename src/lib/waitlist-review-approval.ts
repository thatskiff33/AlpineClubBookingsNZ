import type { Prisma } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { clubTimeZone } from "@/lib/club-time/server";
import { formatDateOnly } from "@/lib/date-only";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { nightsLeftUnpriced } from "@/lib/waitlist-force-confirm";
import { repriceWaitlistCandidate, waitlistStayLeft, type WaitlistCandidateForReprice } from "@/lib/waitlist-nights-left";

export class WaitlistApprovalRefusal extends Error {}

export async function waitlistApprovalPricing(format: ClubFormat) {
  return {
    format,
    zone: await clubTimeZone(),
    yearEndMonth: await refreshFinancialYearConfig(),
    mode: await resolveSubscriptionLockoutMode(),
  };
}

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
  if (priceCents === null) throw new WaitlistApprovalRefusal(nightsLeftUnpriced(stay.guests).error);
  const checkOut = formatDateOnly(stay.checkOut);
  return {
    booking: { checkIn: stay.checkIn, finalPriceCents: priceCents },
    audit: {
      before: { checkIn: formatDateOnly(current.checkIn), checkOut, priceCents: current.finalPriceCents },
      after: { checkIn: formatDateOnly(stay.checkIn), checkOut, priceCents },
    },
  };
}
