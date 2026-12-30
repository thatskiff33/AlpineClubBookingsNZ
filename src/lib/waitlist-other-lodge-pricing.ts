import { seasonYearOfStoredDate } from "@/lib/financial-year";
import type { GuestWithConsent } from "@/lib/member-guest-consent";
import { guestsAtAnotherLodge, type MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import type { SubscriptionLockoutMode } from "@/lib/membership-lockout-settings";
import {
  evaluateNonMemberPricingRequirements,
  toSubscriptionLockoutParticipants,
} from "@/lib/subscription-lockout-enforcement";

/**
 * #2543's paid-up-adult rule for a party booked afresh at another lodge: the
 * offer pass asks it before offering, and the accept again, so a member is never
 * sent an offer this rule already refuses. Judged on the consent the NEW booking
 * will hold (`INV-GUEST-021`): a member who is about to be asked again is not yet
 * the party's paid-up adult.
 */
export async function evaluateOtherLodgePricing(
  db: Parameters<typeof evaluateNonMemberPricingRequirements>[0],
  input: {
    mode: SubscriptionLockoutMode;
    lodgeId: string;
    yearEndMonth: number;
    stay: {
      checkIn: Date;
      checkOut: Date;
      guests: ReadonlyArray<Parameters<typeof toSubscriptionLockoutParticipants>[0][number] & GuestWithConsent>;
    };
    ownerMemberId: string | null;
    memberGuestPolicy: MemberGuestReplacementPolicy;
  },
) {
  const { stay, yearEndMonth } = input;
  return evaluateNonMemberPricingRequirements(db, {
    mode: input.mode,
    lodgeId: input.lodgeId,
    seasonYear: seasonYearOfStoredDate(stay.checkIn, yearEndMonth), yearEndMonth,
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    // Owner decision, 3 Aug 2026: the requirement follows the unfinancial
    // member, not only their bed, so the entry's owner is judged too.
    bookingOwnerMemberId: input.ownerMemberId,
    participants: toSubscriptionLockoutParticipants(guestsAtAnotherLodge(stay.guests, input.memberGuestPolicy)),
  });
}
