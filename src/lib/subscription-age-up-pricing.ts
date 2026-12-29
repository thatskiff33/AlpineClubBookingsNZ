/**
 * What a mid-season age-up is, and the tier its fee is priced at, for the
 * planner in `subscription-age-up-billing.ts` (`INV-MONEY-051`..`053`). It reads
 * the club's settings and fees, and changes nothing.
 */
import type { AgeTier, MembershipFeeBillingBasis, MembershipSubscriptionCharge, MembershipTypeSubscriptionBehavior } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, compareCalendarDates, type CalendarDate } from "@/lib/club-time";
import type { AgeTierSettingData } from "@/lib/policies/age-tier";
import {
  resolveAgeUpEvent,
  subscriptionFeeTier,
  type AgeUpEvent,
  type SubscriptionLiabilityRule,
} from "@/lib/policies/subscription";

/** What decides a member's tier on a day, and so the tier their fee is priced at. */
export type AgedMember = { dateOfBirth: Date | null; ageTier: AgeTier };
export type PricedType = { id: string; subscriptionBehavior: MembershipTypeSubscriptionBehavior };

/**
 * The main loop's pricing rule: a BASED_ON_AGE_TIER type by the liability tier,
 * every other policy by the stored tier, whose price does not move.
 */
export const feeTierOf = (member: AgedMember, type: PricedType, tier: AgeTier) =>
  subscriptionFeeTier(type.subscriptionBehavior, tier, member.ageTier);

/** What an age-up is and what it is priced at, for a member on a day (the run's own, unless told). */
export function ageUpPricing(
  input: {
    seasonYear: number;
    yearEndMonth: number;
    /** The club's billing rule. */
    rule: SubscriptionLiabilityRule;
    ageTierSettings: () => Promise<AgeTierSettingData[]>;
    /** The preview's memoised fee on its decision date. */
    feeFor: (membershipTypeId: string, ageTier: AgeTier | null) => Promise<{ billingBasis: MembershipFeeBillingBasis; ageTier: AgeTier | null } | null>;
  },
  asOf: CalendarDate,
) {
  const eventFor = async (
    member: AgedMember,
    subscriptionBehavior: MembershipTypeSubscriptionBehavior,
    joinedDate: Date | null,
    on = asOf,
  ): Promise<AgeUpEvent | null> =>
    resolveAgeUpEvent({
      dateOfBirth: member.dateOfBirth,
      joinedDate,
      seasonYear: input.seasonYear,
      yearEndMonth: input.yearEndMonth,
      asOf: on,
      rule: input.rule,
      subscriptionBehavior,
      ageTierSettings: await input.ageTierSettings(),
    });

  // The one answer to "did this member age into owing by `on`, and at what tier
  // is the part-season fee priced" (INV-SSOT): the charge being raised and one
  // already raised both read it.
  const moveIntoOwing = async (member: AgedMember, type: PricedType, joinedDate: Date | null, on = asOf) => {
    const event = await eventFor(member, type.subscriptionBehavior, joinedDate, on);
    if (!event || event.fromOwes || !event.toOwes) return null;
    const fromFee = await input.feeFor(type.id, feeTierOf(member, type, event.fromTier));
    const feeTier = feeTierOf(member, type, event.toTier);
    const toFee = await input.feeFor(type.id, feeTier);
    const billingBasis = toFee?.billingBasis ?? null;
    // A family fee covers the member on the family's one invoice (the
    // tier-exempt child stays in its coverage, #2148 Q5): never a second.
    const billedToFamily = fromFee?.billingBasis === "PER_FAMILY" || billingBasis === "PER_FAMILY";
    return { event, feeTier, toFee, billingBasis, billedToFamily };
  };

  return { eventFor, moveIntoOwing };
}

/**
 * Whether a stored charge is the member's own part-season one, raised for
 * `move`: their move into owing, as at the day the charge was decided
 * (ALP-1344). The day alone does not say so. An approval makes a member's first
 * season record and bills on that same day, so a family's charge, a whole
 * season's or another tier's can carry it, and none of them settles the age-up.
 * A flat fee says so only when the new tier had no fee of its own (`toFee`).
 */
export function isOwnPartSeasonCharge(
  charge: Pick<MembershipSubscriptionCharge, "billingBasis" | "prorationRule" | "membershipTypeId" | "decisionDate"> & {
    _count: { coverage: number };
  },
  /** The tier the charge's fee is for: null when it is flat, undefined when the fee no longer exists. */
  pricedTier: AgeTier | null | undefined,
  membershipTypeId: string,
  move: { event: Pick<AgeUpEvent, "ageUpDate">; feeTier: AgeTier | null; toFee: { ageTier: AgeTier | null } | null } | null,
): boolean {
  return move !== null &&
    compareCalendarDates(calendarDateOfDateOnlyInstant(charge.decisionDate), move.event.ageUpDate) === 0 &&
    charge.billingBasis !== "PER_FAMILY" &&
    charge._count.coverage === 1 &&
    charge.prorationRule === "REMAINING_MONTHS_INCLUSIVE" &&
    charge.membershipTypeId === membershipTypeId &&
    pricedTier !== undefined &&
    (pricedTier === move.feeTier || pricedTier === move.toFee?.ageTier);
}
