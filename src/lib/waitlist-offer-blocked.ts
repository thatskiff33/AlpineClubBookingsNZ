import type { Booking, BookingGuest } from "@prisma/client";
import { getAgeTierSettingsStrict } from "@/lib/age-tier";
import { bookingOwner } from "@/lib/booking-owner";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { loadMemberGuestReplacementPolicy } from "@/lib/member-guest-add-policy";
import { losesAgreementAtAnotherLodge, needsFreshAgreement, type MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import { peekSubscriptionLockoutMode, peekSubscriptionLockoutModeStrict } from "@/lib/member-subscription-eligibility";
import { prisma } from "@/lib/prisma";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";
import { canOfferAtAnotherLodge } from "@/lib/waitlist-queue";
import { waitlistPaidUpAdultReason, type WaitlistRefusedRule } from "@/lib/waitlist-refusal-wording";
import { waitlistRuleReads, waitlistStayRefusal } from "@/lib/waitlist-stay-refusal";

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

/** One open lodge the offer pass would skip for a waiting entry, and the rule's own facts. */
export interface WaitlistBlockedLodge {
  lodgeId: string;
  lodgeName: string;
  rule: WaitlistRefusedRule;
  /** The nights left. The minimum stay may have been judged on the nights asked for (`INV-CAP-044`). */
  checkIn: Date;
  checkOut: Date;
}

/**
 * Whether a party could be offered any lodge but its own, whatever that lodge's
 * rules say. The pass records no refusal where it could not (`INV-CAP-047`).
 */
export function canMoveToAnotherLodge(
  entry: Parameters<typeof canOfferAtAnotherLodge>[0],
  guests: Parameters<typeof losesAgreementAtAnotherLodge>[0],
  policy: MemberGuestReplacementPolicy,
): boolean {
  return canOfferAtAnotherLodge(entry) && !losesAgreementAtAnotherLodge(guests, policy);
}

/** As the screens show it: one sentence for each blocked lodge. */
export async function waitlistOfferBlocked(
  entries: readonly WaitlistOfferBlockEntry[],
  today: Date,
): Promise<Map<string, WaitlistOfferBlock>> {
  const blocks = await waitlistBlockedLodges(entries, today);
  return new Map([...blocks].map(([id, { lodges, otherLodgeOpen }]) => [id, {
    reasons: lodges.map(({ lodgeName, rule }) =>
      `${lodgeName}: ${rule.code === "MINIMUM_STAY" ? "this stay is shorter than the lodge’s minimum stay." : waitlistPaidUpAdultReason(rule)}`),
    otherLodgeOpen,
  }]));
}

/**
 * The waiting entries the offer pass would skip today at an open lodge they
 * named, by the pass's own rule (`waitlistStayRefusal`, `INV-CAP-046`). An entry
 * with nothing in its way has no row. It takes no lock, writes nothing and sends
 * nothing, and it says nothing about beds, rates or access.
 *
 * `strict` is for a caller that acts on "nothing in its way" (the owed email,
 * `INV-CAP-047`): if the unpaid-subscription setting or the age tiers cannot be
 * read it throws, where a screen falls back to a default.
 */
export async function waitlistBlockedLodges(
  entries: readonly WaitlistOfferBlockEntry[],
  today: Date,
  { strict = false }: { strict?: boolean } = {},
): Promise<Map<string, { lodges: WaitlistBlockedLodge[]; otherLodgeOpen: boolean }>> {
  const blocks = new Map<string, { lodges: WaitlistBlockedLodge[]; otherLodgeOpen: boolean }>();
  const waiting = new Map(entries.filter((entry) => entry.status === "WAITLISTED").map((entry) => [entry.id, entry]));
  if (waiting.size === 0) return blocks;

  const lodge = { select: { id: true, name: true, active: true } } as const;
  const [targets, mode, yearEndMonth, memberGuestPolicy] = await Promise.all([
    prisma.booking.findMany({
      where: { id: { in: [...waiting.keys()] }, status: "WAITLISTED" },
      select: {
        id: true,
        lodge,
        waitlistAlternateLodges: { select: { lodge }, orderBy: { lodge: { name: "asc" } } },
        promoRedemptions: { select: { id: true } },
      },
    }),
    strict ? peekSubscriptionLockoutModeStrict() : peekSubscriptionLockoutMode(),
    clubFinancialYearEndMonth(),
    loadMemberGuestReplacementPolicy(),
  ]);

  const reads = waitlistRuleReads(
    prisma,
    [...waiting.values()].map((entry) => ({ ownerMemberId: bookingOwner(entry).memberId, guests: entry.guests })),
    { yearEndMonth, ...(strict ? { readAgeTierSettings: () => getAgeTierSettingsStrict() } : {}) },
  );
  for (const target of targets) {
    const entry = waiting.get(target.id);
    const stay = entry && waitlistStayLeft(entry, today);
    if (!entry || !stay) continue;
    const alternates = canMoveToAnotherLodge(target, stay.guests, memberGuestPolicy)
      ? target.waitlistAlternateLodges.map((row) => row.lodge) : [];
    const lodges: WaitlistBlockedLodge[] = [];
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
        basis: await reads.basisAt(choice.id),
        reads,
      });
      if (decision.kind === "OK") {
        otherLodgeOpen = true;
        continue;
      }
      lodges.push({
        lodgeId: choice.id,
        lodgeName: choice.name,
        rule: decision.kind === "MINIMUM_STAY"
          ? { code: decision.kind, minimumNights: Math.max(...decision.violations.map((violation) => violation.minimumNights)) }
          : { code: decision.kind, askedAgain: cross && needsFreshAgreement(stay.guests, memberGuestPolicy) },
        checkIn: stay.checkIn,
        checkOut: stay.checkOut,
      });
    }
    if (lodges.length > 0) blocks.set(entry.id, { lodges, otherLodgeOpen });
  }
  return blocks;
}
