import type { Booking, BookingGuest } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { loadMemberGuestReplacementPolicy } from "@/lib/member-guest-add-policy";
import { losesAgreementAtAnotherLodge, needsFreshAgreement } from "@/lib/member-guest-consent-replace";
import { peekSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { prisma } from "@/lib/prisma";
import { resolveWaitlistMinimumStayBasis } from "@/lib/waitlist-minimum-stay-policy";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";
import { canOfferAtAnotherLodge } from "@/lib/waitlist-queue";
import { waitlistStayRefusal } from "@/lib/waitlist-stay-refusal";

export type WaitlistOfferBlockEntry = Pick<
  Booking,
  "id" | "status" | "memberId" | "createdById" | "checkIn" | "checkOut" | "waitlistRequestedCheckIn"
> & {
  guests: Array<Pick<BookingGuest, "stayStart" | "stayEnd" | "isMember" | "memberId" | "consentStatus"> & {
    nights: { stayDate: Date }[];
  }>;
};

/** Which of a waiting entry's lodges the offer pass would skip, and why. */
export type WaitlistOfferBlock = {
  /** One sentence for each blocked lodge. Never says whose subscription is unpaid. */
  reasons: string[];
  /** These rules allow the stay at another lodge they chose. Not a promise: its access and rates are not checked. */
  otherLodgeOpen: boolean;
};

const REASONS = {
  MINIMUM_STAY: "this stay is shorter than the lodge’s minimum stay.",
  PAID_UP_ADULT: "this booking needs a paid-up adult member staying with the party.",
} as const;
/** The accept asks an invited member again for another lodge (`INV-GUEST-021`). */
const NOT_YET_AGREED = "An invited member does not count until they agree to stay at this lodge.";

/**
 * The waiting entries the offer pass would skip today at an open lodge they
 * named, by the pass's own rule (`waitlistStayRefusal`, `INV-CAP-046`). An entry
 * with nothing in its way has no row. Display only: it takes no lock, writes
 * nothing and sends nothing, and it says nothing about beds, rates or access.
 */
export async function waitlistOfferBlocked(
  entries: readonly WaitlistOfferBlockEntry[],
  today: Date,
): Promise<Map<string, WaitlistOfferBlock>> {
  const blocks = new Map<string, WaitlistOfferBlock>();
  const waiting = new Map(entries.filter((entry) => entry.status === "WAITLISTED").map((entry) => [entry.id, entry]));
  if (waiting.size === 0) return blocks;

  const lodge = { select: { id: true, name: true, active: true } } as const;
  const [targets, basisRows, activePolicies, mode, yearEndMonth, memberGuestPolicy] = await Promise.all([
    prisma.booking.findMany({
      where: { id: { in: [...waiting.keys()] }, status: "WAITLISTED" },
      select: {
        id: true,
        lodge,
        waitlistAlternateLodges: { select: { lodge }, orderBy: { lodge: { name: "asc" } } },
        promoRedemptions: { select: { id: true } },
      },
    }),
    prisma.waitlistMinimumStayPolicy.findMany({ select: { scopeKey: true, basis: true } }),
    prisma.minimumStayPolicy.findMany({ where: { active: true } }),
    peekSubscriptionLockoutMode(),
    clubFinancialYearEndMonth(),
    loadMemberGuestReplacementPolicy(),
  ]);

  for (const target of targets) {
    const entry = waiting.get(target.id);
    const stay = entry && waitlistStayLeft(entry, today);
    if (!entry || !stay) continue;
    const staysHome = !canOfferAtAnotherLodge(target) || losesAgreementAtAnotherLodge(stay.guests, memberGuestPolicy);
    const alternates = staysHome ? [] : target.waitlistAlternateLodges.map((row) => row.lodge);
    const reasons: string[] = [];
    let otherLodgeOpen = false;
    for (const choice of [target.lodge, ...alternates]) {
      if (!choice.active) continue;
      const cross = choice.id !== target.lodge.id;
      const decision = await waitlistStayRefusal(prisma, {
        lodgeId: choice.id,
        cross,
        createdById: entry.createdById,
        ownerMemberId: bookingOwner(entry).memberId,
        stay,
        mode,
        yearEndMonth,
        memberGuestPolicy,
        basis: resolveWaitlistMinimumStayBasis(basisRows, choice.id).basis,
        activePolicies,
      });
      if (decision.kind === "OK") {
        otherLodgeOpen = true;
        continue;
      }
      const askedAgain = cross && decision.kind === "PAID_UP_ADULT" && needsFreshAgreement(stay.guests, memberGuestPolicy);
      reasons.push(`${choice.name}: ${REASONS[decision.kind]}${askedAgain ? ` ${NOT_YET_AGREED}` : ""}`);
    }
    if (reasons.length > 0) blocks.set(entry.id, { reasons, otherLodgeOpen });
  }
  return blocks;
}
