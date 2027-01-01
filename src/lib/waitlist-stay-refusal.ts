import { WaitlistMinimumStayBasis, type Prisma } from "@prisma/client";
import { validateMinimumStay } from "@/lib/booking-policies";
import { seasonYearOfStoredDate } from "@/lib/financial-year";
import type { GuestWithConsent } from "@/lib/member-guest-consent";
import { guestsAtAnotherLodge, type MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import type { SubscriptionLockoutMode } from "@/lib/membership-lockout-settings";
import { loadPartySubscriptionFacts, type PartySubscriptionFacts } from "@/lib/party-subscription-facts";
import {
  evaluateNonMemberPricingRequirements,
  toSubscriptionLockoutParticipants,
} from "@/lib/subscription-lockout-enforcement";
import type { AgeTierSettingsReader } from "@/lib/subscription-lockout-facts";
import { resolveWaitlistMinimumStayBasis } from "@/lib/waitlist-minimum-stay-policy";

/**
 * What one offer pass or one page reads for every entry and lodge it judges
 * (`INV-CAP-046`): each thing once, when first needed, on `db`. So the number of
 * reads does not grow with the entries or with the lodges they chose. The offer
 * pass makes its own inside its transaction, after its locks, and it dies with
 * the pass; an accept judges one stay and takes none.
 */
export function waitlistRuleReads(
  db: Prisma.TransactionClient,
  entries: ReadonlyArray<{
    ownerMemberId: string | null;
    guests: ReadonlyArray<{ isMember: boolean; memberId: string | null }>;
  }>,
  settings: { yearEndMonth: number; readAgeTierSettings?: AgeTierSettingsReader },
) {
  const once = <T>(read: () => Promise<T>) => {
    let answer: Promise<T> | undefined;
    return () => (answer ??= read());
  };
  const basisRows = once(() => db.waitlistMinimumStayPolicy.findMany({ select: { scopeKey: true, basis: true } }));
  const factsBySeason = new Map<number, Promise<PartySubscriptionFacts>>();
  return {
    activePolicies: once(() => db.minimumStayPolicy.findMany({ where: { active: true } })),
    /** Which nights the minimum stay counts at a lodge: what an offer there is stamped with. */
    basisAt: async (lodgeId: string) => resolveWaitlistMinimumStayBasis(await basisRows(), lodgeId).basis,
    /** Who is paid up that season, among every entry's members and owners. */
    partyFacts(seasonYear: number) {
      const party = new Set(entries.flatMap(({ guests }) =>
        guests.flatMap(({ isMember, memberId }) => (isMember && memberId ? [memberId] : []))));
      const everyone = new Set([...party, ...entries.flatMap(({ ownerMemberId }) => ownerMemberId ?? [])]);
      const facts = factsBySeason.get(seasonYear) ?? loadPartySubscriptionFacts(db, {
        memberIds: [...everyone], partyMemberIds: [...party], seasonYear, ...settings,
      });
      factsBySeason.set(seasonYear, facts);
      return facts;
    },
  };
}

/**
 * Whether a lodge's rules refuse a waiting stay (`INV-CAP-046`). The offer pass,
 * both accepts and the notes on a waiting booking all ask this, so nobody is
 * offered a bed the accept must refuse.
 *
 * - The minimum stay counts the nights `basis` says (`INV-CAP-044`). An officer
 *   who made the booking (`createdById`) may have allowed a short stay, but only
 *   at the lodge they booked: at another lodge (`cross`) the rule always applies.
 * - The paid-up-adult rule (#2543) is never waived. At another lodge it is judged
 *   on the consent the NEW booking will hold (`INV-GUEST-021`): a member about to
 *   be asked again is not yet the party's paid-up adult.
 *
 * Inside a transaction, pass its own client. `reads` is for a caller judging many
 * entries at once (`waitlistRuleReads`).
 */
export async function waitlistStayRefusal(
  db: Prisma.TransactionClient,
  input: {
    /** Offered away from the entry's own lodge. */
    cross: boolean;
    createdById: string | null;
    /** Null on an offer from before the stamp: the nights asked for. */
    basis: WaitlistMinimumStayBasis | null;
    reads?: ReturnType<typeof waitlistRuleReads>;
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
  const { stay, yearEndMonth, reads } = input;
  const seasonYear = seasonYearOfStoredDate(stay.checkIn, yearEndMonth);
  if (input.cross || !input.createdById) {
    const start = input.basis === WaitlistMinimumStayBasis.NIGHTS_LEFT
      ? stay.checkIn : (stay.requestedCheckIn ?? stay.checkIn);
    const checked = await validateMinimumStay(start, stay.checkOut, input.lodgeId, db, await reads?.activePolicies());
    if (!checked.valid) return { kind: "MINIMUM_STAY" as const, violations: checked.violations };
  }
  const guests = input.cross ? guestsAtAnotherLodge(stay.guests, input.memberGuestPolicy) : stay.guests;
  const pricing = await evaluateNonMemberPricingRequirements(db, {
    mode: input.mode,
    lodgeId: input.lodgeId,
    seasonYear, yearEndMonth,
    readPartyFacts: reads && (() => reads.partyFacts(seasonYear)),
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
