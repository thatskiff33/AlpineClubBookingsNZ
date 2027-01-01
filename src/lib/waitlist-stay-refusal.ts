import { WaitlistMinimumStayBasis, type MinimumStayPolicy, type Prisma } from "@prisma/client";
import { validateMinimumStay } from "@/lib/booking-policies";
import { seasonYearOfStoredDate } from "@/lib/financial-year";
import type { GuestWithConsent } from "@/lib/member-guest-consent";
import { guestsAtAnotherLodge, type MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import type { SubscriptionLockoutMode } from "@/lib/membership-lockout-settings";
import {
  evaluateNonMemberPricingRequirements,
  toSubscriptionLockoutParticipants,
} from "@/lib/subscription-lockout-enforcement";

export async function waitlistStayRefusal(
  db: Prisma.TransactionClient,
  input: {
    cross: boolean;
    createdById: string | null;
    basis: WaitlistMinimumStayBasis | null;
    activePolicies?: readonly MinimumStayPolicy[];
    mode: SubscriptionLockoutMode;
    lodgeId: string;
    yearEndMonth: number;
    stay: {
      requestedCheckIn: Date | null;
      checkIn: Date;
      checkOut: Date;
      guests: ReadonlyArray<Parameters<typeof toSubscriptionLockoutParticipants>[0][number] & GuestWithConsent>;
    };
    ownerMemberId: string | null;
    memberGuestPolicy: MemberGuestReplacementPolicy;
  },
) {
  const { stay, yearEndMonth } = input;
  if (input.cross || !input.createdById) {
    const start = input.basis === WaitlistMinimumStayBasis.NIGHTS_LEFT
      ? stay.checkIn : (stay.requestedCheckIn ?? stay.checkIn);
    const checked = await validateMinimumStay(start, stay.checkOut, input.lodgeId, db, input.activePolicies);
    if (!checked.valid) return { kind: "MINIMUM_STAY" as const, violations: checked.violations };
  }
  const guests = input.cross ? guestsAtAnotherLodge(stay.guests, input.memberGuestPolicy) : stay.guests;
  const pricing = await evaluateNonMemberPricingRequirements(db, {
    mode: input.mode,
    lodgeId: input.lodgeId,
    seasonYear: seasonYearOfStoredDate(stay.checkIn, yearEndMonth), yearEndMonth,
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    // Owner decision, 3 Aug 2026: the requirement follows the unfinancial
    // member, not only their bed, so the entry's owner is judged too.
    bookingOwnerMemberId: input.ownerMemberId,
    participants: toSubscriptionLockoutParticipants(guests),
  });
  if (pricing?.violation) return { kind: "PAID_UP_ADULT" as const, violation: pricing.violation };
  return { kind: "OK" as const, memberRateNotice: pricing?.memberRateNotice ?? null };
}
