import type { AgeTier, Prisma } from "@prisma/client";

import { getAgeTierSettingsStrict } from "@/lib/age-tier";
import type { CalendarDate } from "@/lib/club-time";
import { loadMembershipLockoutSettingsStrict } from "@/lib/membership-lockout-settings";
import { resolveMembershipTypePoliciesForMembers } from "@/lib/membership-type-policy";
import type { AgeTierSettingData } from "@/lib/policies/age-tier";
import {
  liabilityRuleFor,
  resolveMemberSeasonLiability,
  type SubscriptionLiabilitySettings,
} from "@/lib/policies/subscription";
import { memberDisplayName } from "@/lib/member-serialization";
import {
  findStaleNotRequiredRows,
  type StaleNotRequiredRow,
} from "@/lib/member-subscription-defaults";
import { SUBSCRIPTION_BILLING_POPULATION_WHERE } from "@/lib/subscription-billing-population";
import { isIssuedUnpaidStatus } from "@/lib/subscription-lockout-facts";
import {
  SEASON_ROW_STATE_SELECT,
  type SeasonRowState,
} from "@/lib/subscription-season-row-note";

/**
 * What choosing a subscription-liability rule would change (#5190), read-only.
 *
 * Before a club opts in, an officer needs to see who the choice affects. For a
 * proposed pair this compares, for every member in the billing population
 * (`SUBSCRIPTION_BILLING_POPULATION_WHERE`: active, not archived — whom the
 * billing run considers), today's answers —
 * billing's and booking access's, which may differ only while the club is
 * `NOT_CHOSEN` — with the one answer both sides would give afterwards:
 *
 *  - `newlyOwing`: the proposed rule says they owe, and today at least one side
 *    says they do not (they would be invoiced, or would need to pay to book);
 *  - `noLongerOwing`: the proposed rule says they owe nothing, and today at
 *    least one side says they do, with the number of any unpaid invoice they
 *    already hold (an officer may want to void it);
 *  - `staleRecords`: their season row says "Not required" and nothing has
 *    billed, paid, covered or marked it, but the proposed rule says they owe —
 *    exactly the rows saving the rule would reset (`findStaleNotRequiredRows`,
 *    the clear-up's own selection), including those of members outside the
 *    billing population (inactive or archived), each flagged.
 *
 * Every answer comes from the shared rule (`resolveMemberSeasonLiability`)
 * with the same inputs billing and the booking gates read; nothing here is a
 * second copy of it. The admin liability section on the subscription-lockout
 * page shows this list before an officer saves a rule.
 */

export interface LiabilityImpactMember {
  memberId: string;
  name: string;
  /** Whether the billing run's answer changes for them. */
  billingChanges: boolean;
  /** Whether booking access's answer changes for them. */
  accessChanges: boolean;
}

export interface SubscriptionLiabilityImpact {
  seasonYear: number;
  current: SubscriptionLiabilitySettings;
  proposed: SubscriptionLiabilitySettings;
  newlyOwing: LiabilityImpactMember[];
  noLongerOwing: Array<LiabilityImpactMember & { unpaidInvoiceNumber: string | null }>;
  staleRecords: StaleNotRequiredRow[];
}

/** The facts one member's three answers are computed from. */
export interface LiabilityImpactFacts {
  memberId: string;
  name: string;
  subscriptionBehavior: Parameters<typeof resolveMemberSeasonLiability>[0]["subscriptionBehavior"];
  member: { ageTier: AgeTier; dateOfBirth: Date | null };
  /** Read with `SEASON_ROW_STATE_SELECT`, plus the invoice number. */
  seasonRow: (SeasonRowState & { xeroInvoiceNumber: string | null }) | null;
}

/**
 * The pure comparison, over facts already read. `staleRecords` is passed
 * through as read: it comes from the clear-up's own selection, not from here.
 */
export function classifyLiabilityImpact(input: {
  seasonYear: number;
  /** The club's resolved year-end month, which dates `seasonYear` (#5604). */
  yearEndMonth: number;
  /** The club's today: the day "Age today" reads the age on. */
  today: CalendarDate;
  current: SubscriptionLiabilitySettings;
  proposed: SubscriptionLiabilitySettings;
  ageTierSettings: AgeTierSettingData[];
  members: LiabilityImpactFacts[];
  staleRecords: StaleNotRequiredRow[];
}): SubscriptionLiabilityImpact {
  const currentBilling = liabilityRuleFor("billing", input.current);
  const currentAccess = liabilityRuleFor("access", input.current);
  // Once chosen, both sides read the same rule; billing's view stands for both.
  const proposedRule = liabilityRuleFor("billing", input.proposed);
  const impact: SubscriptionLiabilityImpact = {
    seasonYear: input.seasonYear,
    current: input.current,
    proposed: input.proposed,
    newlyOwing: [],
    noLongerOwing: [],
    staleRecords: input.staleRecords,
  };
  for (const facts of input.members) {
    // The season answer: under "Age today" a member who aged into a free
    // tier still has the season invoice billing sends them.
    const owes = (rule: typeof proposedRule) =>
      resolveMemberSeasonLiability({
        subscriptionBehavior: facts.subscriptionBehavior,
        member: facts.member,
        seasonRowStatus: facts.seasonRow?.status,
        seasonYear: input.seasonYear,
        yearEndMonth: input.yearEndMonth,
        asOf: input.today,
        rule,
        ageTierSettings: input.ageTierSettings,
      }).owesForSeason;
    const billingNow = owes(currentBilling);
    const accessNow = owes(currentAccess);
    const after = owes(proposedRule);
    const change = {
      memberId: facts.memberId,
      name: facts.name,
      billingChanges: billingNow !== after,
      accessChanges: accessNow !== after,
    };
    if (change.billingChanges || change.accessChanges) {
      if (after) {
        impact.newlyOwing.push(change);
      } else {
        const row = facts.seasonRow;
        impact.noLongerOwing.push({
          ...change,
          unpaidInvoiceNumber:
            row && isIssuedUnpaidStatus(row.status) ? row.xeroInvoiceNumber : null,
        });
      }
    }
  }
  return impact;
}

type ImpactReadDb = Pick<
  Prisma.TransactionClient,
  | "member"
  | "memberSubscription"
  | "membershipLockoutSettings"
  | "ageTierSetting"
  | "seasonalMembershipAssignment"
  | "membershipType"
>;

/**
 * Read every billing-population member's facts for the season
 * and classify them. Read-only, and strict: a failed settings read rejects
 * rather than comparing against a default.
 */
export async function buildSubscriptionLiabilityImpact(
  db: ImpactReadDb,
  params: {
    seasonYear: number;
    /** The club's resolved year-end month, which dates `seasonYear` (#5604). */
    yearEndMonth: number;
    proposed: SubscriptionLiabilitySettings;
    /** The club's today, resolved by the route (`INV-CONFIG-002`). */
    today: CalendarDate;
  },
): Promise<SubscriptionLiabilityImpact> {
  const { seasonYear, yearEndMonth, today } = params;
  // Stored settings first: the stale list states each row's members-list
  // status under them, which is what the members list shows today.
  const lockoutSettings = await loadMembershipLockoutSettingsStrict(db);
  const current: SubscriptionLiabilitySettings = {
    requiredTypeAgeRule: lockoutSettings.requiredTypeAgeRule,
    liabilityAgeSource: lockoutSettings.liabilityAgeSource,
  };
  const [ageTierSettings, members, staleRecords] = await Promise.all([
    getAgeTierSettingsStrict(db),
    db.member.findMany({
      // The members billing considers, as the billing preview reads them.
      where: { ...SUBSCRIPTION_BILLING_POPULATION_WHERE },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        ageTier: true,
        dateOfBirth: true,
        subscriptions: {
          where: { seasonYear },
          take: 1,
          select: { ...SEASON_ROW_STATE_SELECT, xeroInvoiceNumber: true },
        },
      },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
    }),
    // The rows saving the proposed rule would reset, as the clear-up selects them.
    findStaleNotRequiredRows(db, {
      seasonYear,
      yearEndMonth,
      settings: params.proposed,
      listSettings: current,
      today,
    }),
  ]);
  const policies = await resolveMembershipTypePoliciesForMembers(db, {
    memberIds: members.map((member) => member.id),
    seasonYear,
  });
  return classifyLiabilityImpact({
    seasonYear,
    yearEndMonth,
    today,
    current,
    proposed: params.proposed,
    ageTierSettings,
    staleRecords,
    members: members.map((member) => {
      const row = member.subscriptions[0];
      return {
        memberId: member.id,
        name: memberDisplayName(member),
        subscriptionBehavior: policies.get(member.id)?.subscriptionBehavior,
        member,
        seasonRow: row ?? null,
      };
    }),
  });
}
