import type { AgeTier } from "@prisma/client";
import { resolveMembershipTypePoliciesForMembers } from "@/lib/membership-type-policy";
import type { HostingMemberFacts } from "@/lib/policies/adult-member-hosting";
import type { SubscriptionLockoutDb } from "@/lib/subscription-lockout-enforcement";
import {
  loadMemberSubscriptionSettlements,
  type AgeTierSettingsReader,
  type MemberSubscriptionSettlement,
} from "@/lib/subscription-lockout-facts";

type LiveMemberFacts = HostingMemberFacts & { ageTier: AgeTier };

/** Everything `evaluateNonMemberPricingRequirements` reads about people, by member id. */
export interface PartySubscriptionFacts {
  members: ReadonlyMap<string, LiveMemberFacts>;
  settlements: ReadonlyMap<string, MemberSubscriptionSettlement>;
}

/**
 * Read those facts for one season. `partyMemberIds` are the members staying, the
 * only ones the presence test judges; `memberIds` adds owners who are not. A
 * caller judging many parties reads them all at once and hands the answer back
 * through `readPartyFacts`.
 */
export async function loadPartySubscriptionFacts(
  db: SubscriptionLockoutDb,
  input: {
    memberIds: string[];
    partyMemberIds: string[];
    seasonYear: number; yearEndMonth: number;
    readAgeTierSettings?: AgeTierSettingsReader;
  },
): Promise<PartySubscriptionFacts> {
  const { memberIds, partyMemberIds, seasonYear, yearEndMonth } = input;
  const policies = await resolveMembershipTypePoliciesForMembers(db, { memberIds, seasonYear });
  // Live standing facts for the PARTY only: the presence test judges who is on
  // the booking, and an owner who is not staying is not one of them (nor could
  // they satisfy the requirement if they were — they are unfinancial).
  const members: LiveMemberFacts[] = partyMemberIds.length
    ? await db.member.findMany({
        where: { id: { in: partyMemberIds } },
        select: {
          id: true,
          ageTier: true,
          active: true,
          cancelledAt: true,
          archivedAt: true,
        },
      })
    : [];
  const settlements = await loadMemberSubscriptionSettlements(db, {
    memberIds,
    seasonYear, yearEndMonth,
    subscriptionBehaviorByMember: new Map(
      [...policies].map(([memberId, policy]) => [
        memberId,
        policy.subscriptionBehavior,
      ]),
    ),
    ...(input.readAgeTierSettings
      ? { readAgeTierSettings: input.readAgeTierSettings }
      : {}),
  });
  return { members: new Map(members.map((member) => [member.id, member])), settlements };
}
