/**
 * Xero member grouping — mode-driven resolution contract (E8, #1934).
 *
 * This module is the single source of truth for "which Xero contact group(s)
 * should a member be in". It replaces the age-tier-only mechanism
 * (`age-tier-xero-groups.ts` + the `AgeTierSetting.xeroContactGroup*` columns)
 * with a club-level MODE (None | Membership Type | Membership Type + Age) over
 * a single rule table (`XeroContactGroupRule`).
 *
 * The pure functions here (`resolveMemberGrouping`, `planMemberGroupingSync`)
 * take plain data and return decisions — no Prisma, no Xero — so the
 * mode × rule-shape × member-state matrix is exhaustively table-testable. The
 * DB loaders at the bottom read the mode/rules and resolve a member's effective
 * membership type via the ONE shared helper (`resolveMembershipTypePolicyForMember`,
 * E4 #1930) at the CURRENT season year, so grouping and pricing cannot diverge.
 *
 * Invariants:
 * - The system NEVER deletes a Xero contact group; it only adds/removes a
 *   contact's membership of groups referenced by ACTIVE rules ("managed
 *   universe"). Unlisted Xero groups are never touched.
 * - NONE mode is a total no-op: never add, never remove.
 * - Add-suppression: the matched MANAGED group is added only when the contact
 *   is currently in NONE of (matched MANAGED ∪ matched ACCEPTED) — members
 *   deliberately parked in an accepted group get no spurious add.
 * - Subscription category (#5476) is a second, independent axis: a category
 *   the club mapped to an existing Xero group places its current-season
 *   members in that group. No mapping means the axis is off. Each axis plans
 *   on its own and {@link planMemberGroupingAxes} merges the two; one Xero
 *   group never serves both axes. Grouping is active when either axis is
 *   ({@link isXeroGroupingActive}).
 */

import type { AgeTier, XeroContactGroupRuleMode, XeroMemberGroupingMode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  resolveMembershipTypePolicyForMember,
  resolveMembershipTypePoliciesForMembers,
} from "@/lib/membership-type-policy";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import {
  categoryManagedUniverse,
  getXeroCategoryGroupMappings,
  groupingSeasonYear,
  type CategoryGroupingResolution,
  type XeroCategoryGroupMapping,
} from "@/lib/xero-category-grouping";
import { compareOrdinal } from "@/lib/ordinal-order";

// ---------------------------------------------------------------------------
// Pure types
// ---------------------------------------------------------------------------

export interface XeroGroupingRule {
  membershipTypeId: string | null;
  /**
   * Set of age tiers this rule targets (#2093). Stored canonical-sorted; the
   * EMPTY array means "all age tiers" (the old null "Any age" wildcard).
   */
  ageTiers: AgeTier[];
  kind: XeroContactGroupRuleMode; // MANAGED | ACCEPTED
  groupId: string;
  groupName: string | null;
  sortOrder: number;
}

export interface XeroGroupRef {
  id: string;
  name: string | null;
}

export interface MemberGroupingResolution {
  mode: XeroMemberGroupingMode;
  /** The single MANAGED group the sync should ensure the member is in. */
  managedGroup: XeroGroupRef | null;
  /** Union of matched ACCEPTED groups + the matched MANAGED group. */
  acceptedGroupIds: string[];
  /**
   * groupIds the sync MAY remove the member from — every group referenced by
   * an active rule that is applicable under the current mode. Removal only ever
   * targets groups in this set that are not accepted for the member.
   */
  managedUniverse: string[];
  /** null when a MANAGED/ACCEPTED match exists; otherwise a skip reason. */
  skippedReason: "grouping_mode_none" | "no_matching_rule" | null;
}

type GroupingAxisResolution = MemberGroupingResolution | CategoryGroupingResolution;

export interface MemberGroupingSyncPlan {
  managedGroup: XeroGroupRef | null;
  /** The group to ADD (managed group, suppressed when already accepted-in). */
  groupToAdd: XeroGroupRef | null;
  /** groupIds to REMOVE the member from. */
  groupIdsToRemove: string[];
  skippedReason: GroupingAxisResolution["skippedReason"];
  /** true when neither an add nor a remove is required. */
  isNoop: boolean;
}

/** Both axes' plans for one member, and the writes they add up to (#5476). */
export interface MemberGroupingAxesPlan {
  typePlan: MemberGroupingSyncPlan;
  categoryPlan: MemberGroupingSyncPlan;
  /** At most one per axis: the type group first, then the category group. */
  groupsToAdd: XeroGroupRef[];
  /** Either axis's removals, less any group either axis keeps the member in. */
  groupIdsToRemove: string[];
  isNoop: boolean;
}

// ---------------------------------------------------------------------------
// Pure resolution
// ---------------------------------------------------------------------------

/**
 * Specificity RUNG on the ladder type+tier (3) > type-only (2) > tier-only (1)
 * > neither (0). A rule's tier dimension counts as "present" only when it names
 * a NON-EMPTY set of tiers: an EMPTY set is the "all age tiers" wildcard and so
 * is the LEAST specific in the tier dimension (D-B4). Within-rung ordering by
 * tier COUNT (fewer tiers = more specific) is applied by the comparator below,
 * not folded into this scalar — keeping bucket boundaries clean.
 */
function ruleSpecificity(rule: XeroGroupingRule): number {
  return (rule.membershipTypeId !== null ? 2 : 0) + (rule.ageTiers.length > 0 ? 1 : 0);
}

/**
 * Compare two matched rules by specificity, most-specific first (D-B4):
 *  1. Higher {@link ruleSpecificity} rung wins (type+tier > type > tier > none).
 *  2. Same rung: among tier-bearing rules, FEWER tiers is more specific. Empty
 *     (all-tiers) sets sit on a lower rung than any non-empty set with the same
 *     type slot, so an all-tiers rule never out-ranks a tiered one here; two
 *     all-tiers rules share length 0 and fall through to the deterministic tie
 *     break. (The Infinity guard makes the intent explicit and is robust even
 *     if a caller passes a non-normalized empty set on a tier-bearing rung.)
 *  3. Deterministic tiebreak for exact ties: lower sortOrder, then groupId.
 */
function compareRuleSpecificity(left: XeroGroupingRule, right: XeroGroupingRule): number {
  const specDelta = ruleSpecificity(right) - ruleSpecificity(left);
  if (specDelta !== 0) return specDelta;
  const leftCount = left.ageTiers.length === 0 ? Infinity : left.ageTiers.length;
  const rightCount = right.ageTiers.length === 0 ? Infinity : right.ageTiers.length;
  if (leftCount !== rightCount) return leftCount - rightCount; // fewer tiers first
  if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
  return compareOrdinal(left.groupId, right.groupId);
}

/**
 * Whether a rule applies to a member under the given mode.
 * - MEMBERSHIP_TYPE: tier-bearing rules are inert (`ageTiers` must be empty); a
 *   rule matches when its (optional) membershipTypeId equals the member's type.
 * - MEMBERSHIP_TYPE_AND_AGE: the general match — the type slot is unset
 *   (wildcard) or equals the member's type, and the tier set is empty (all
 *   tiers) or contains the member's tier.
 */
function ruleMatchesMember(
  rule: XeroGroupingRule,
  mode: XeroMemberGroupingMode,
  membershipTypeId: string | null,
  ageTier: AgeTier | null,
): boolean {
  const typeMatch = rule.membershipTypeId === null || rule.membershipTypeId === membershipTypeId;
  if (mode === "MEMBERSHIP_TYPE") {
    return rule.ageTiers.length === 0 && typeMatch;
  }
  // MEMBERSHIP_TYPE_AND_AGE. An empty tier set is the all-tiers wildcard; a
  // non-empty set never matches a member with no tier (ageTier === null).
  const tierMatch =
    rule.ageTiers.length === 0 || (ageTier !== null && rule.ageTiers.includes(ageTier));
  return typeMatch && tierMatch;
}

/** groupIds referenced by active rules that are applicable under the mode. */
function computeManagedUniverse(
  mode: XeroMemberGroupingMode,
  activeRules: XeroGroupingRule[],
): string[] {
  if (mode === "NONE") {
    return [];
  }
  const universe = new Set<string>();
  for (const rule of activeRules) {
    // Tier-bearing rules are inert under MEMBERSHIP_TYPE — exclude their groups
    // from the removal universe so type-mode never strips an age-tier group.
    if (mode === "MEMBERSHIP_TYPE" && rule.ageTiers.length > 0) {
      continue;
    }
    universe.add(rule.groupId);
  }
  return [...universe];
}

/**
 * Pure resolution of a member's expected grouping from the mode + active rules.
 * `activeRules` must already be filtered to isActive === true.
 */
export function resolveMemberGrouping(params: {
  mode: XeroMemberGroupingMode;
  membershipTypeId: string | null;
  ageTier: AgeTier | null;
  activeRules: XeroGroupingRule[];
}): MemberGroupingResolution {
  const { mode, membershipTypeId, ageTier, activeRules } = params;

  if (mode === "NONE") {
    return {
      mode,
      managedGroup: null,
      acceptedGroupIds: [],
      managedUniverse: [],
      skippedReason: "grouping_mode_none",
    };
  }

  const managedUniverse = computeManagedUniverse(mode, activeRules);

  const matching = activeRules.filter((rule) =>
    ruleMatchesMember(rule, mode, membershipTypeId, ageTier),
  );

  // Most-specific MANAGED match (type+tier > type-only > tier-only; fewer tiers
  // more specific; all-tiers least specific), ties broken deterministically by
  // sortOrder then groupId (D-B4).
  const managedMatches = matching
    .filter((rule) => rule.kind === "MANAGED")
    .sort(compareRuleSpecificity);
  const managedRule = managedMatches[0] ?? null;
  const managedGroup: XeroGroupRef | null = managedRule
    ? { id: managedRule.groupId, name: managedRule.groupName }
    : null;

  const acceptedGroupIds = new Set<string>();
  for (const rule of matching) {
    if (rule.kind === "ACCEPTED") {
      acceptedGroupIds.add(rule.groupId);
    }
  }
  if (managedGroup) {
    acceptedGroupIds.add(managedGroup.id);
  }

  const skippedReason =
    !managedGroup && acceptedGroupIds.size === 0 ? "no_matching_rule" : null;

  return {
    mode,
    managedGroup,
    acceptedGroupIds: [...acceptedGroupIds],
    managedUniverse,
    skippedReason,
  };
}

/**
 * Turn a resolution + the member's CURRENT Xero group membership into the
 * concrete add/remove plan. Preserves add-suppression: the managed group is
 * added only when the member is in none of its accepted groups.
 */
export function planMemberGroupingSync(params: {
  resolution: GroupingAxisResolution;
  currentGroupIds: string[];
}): MemberGroupingSyncPlan {
  const { resolution, currentGroupIds } = params;

  // Any skip reason (NONE mode, or member matches no rule) means zero Xero
  // writes — never a removal. Stale managed-group memberships of skipped
  // members surface as information-only entries in the dry-run snapshot
  // (getXeroMemberGroupingSnapshot().informational) for admin-driven cleanup,
  // never auto-removed.
  if (resolution.skippedReason) {
    return {
      managedGroup: resolution.managedGroup,
      groupToAdd: null,
      groupIdsToRemove: [],
      skippedReason: resolution.skippedReason,
      isNoop: true,
    };
  }

  const universe = new Set(resolution.managedUniverse);
  const accepted = new Set(resolution.acceptedGroupIds);
  const current = new Set(currentGroupIds);

  const groupIdsToRemove = [...current].filter(
    (id) => universe.has(id) && !accepted.has(id),
  );
  const alreadyInAccepted = [...current].some((id) => accepted.has(id));
  const groupToAdd =
    resolution.managedGroup && !alreadyInAccepted ? resolution.managedGroup : null;

  return {
    managedGroup: resolution.managedGroup,
    groupToAdd,
    groupIdsToRemove,
    skippedReason: null,
    isNoop: !groupToAdd && groupIdsToRemove.length === 0,
  };
}

/**
 * Plan both axes against the one read of the contact's groups and merge them
 * (#5476). With the category axis off this is exactly the type axis's plan,
 * so a club that maps no category sees no change in what is written.
 */
export function planMemberGroupingAxes(params: {
  typeResolution: MemberGroupingResolution;
  categoryResolution: CategoryGroupingResolution;
  currentGroupIds: string[];
}): MemberGroupingAxesPlan {
  const { typeResolution, categoryResolution, currentGroupIds } = params;
  const typePlan = planMemberGroupingSync({ resolution: typeResolution, currentGroupIds });
  const categoryPlan = planMemberGroupingSync({ resolution: categoryResolution, currentGroupIds });

  const kept = new Set<string>();
  for (const resolution of [typeResolution, categoryResolution]) {
    if (resolution.skippedReason) continue;
    for (const id of resolution.acceptedGroupIds) kept.add(id);
  }
  const groupIdsToRemove = [
    ...new Set([...typePlan.groupIdsToRemove, ...categoryPlan.groupIdsToRemove]),
  ].filter((id) => !kept.has(id));
  const groupsToAdd: XeroGroupRef[] = [];
  for (const group of [typePlan.groupToAdd, categoryPlan.groupToAdd]) {
    if (group && !groupsToAdd.some((added) => added.id === group.id)) groupsToAdd.push(group);
  }
  return {
    typePlan,
    categoryPlan,
    groupsToAdd,
    groupIdsToRemove,
    isNoop: groupsToAdd.length === 0 && groupIdsToRemove.length === 0,
  };
}

// ---------------------------------------------------------------------------
// DB loaders
// ---------------------------------------------------------------------------

/** Reads the singleton grouping mode. Defaults to NONE when unset. */
export async function getXeroGroupingMode(): Promise<XeroMemberGroupingMode> {
  const settings = await prisma.xeroGroupingSettings.findUnique({
    where: { id: "default" },
    select: { mode: true },
  });
  return settings?.mode ?? "NONE";
}

/** Reads all ACTIVE rules, mapped to the pure {@link XeroGroupingRule} shape. */
export async function getActiveXeroGroupingRules(): Promise<XeroGroupingRule[]> {
  const rows = await prisma.xeroContactGroupRule.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    select: {
      membershipTypeId: true,
      ageTiers: true,
      mode: true,
      groupId: true,
      groupName: true,
      sortOrder: true,
    },
  });
  return rows.map((row) => ({
    membershipTypeId: row.membershipTypeId,
    ageTiers: row.ageTiers,
    kind: row.mode,
    groupId: row.groupId,
    groupName: row.groupName,
    sortOrder: row.sortOrder,
  }));
}

/**
 * Inactive grouping (mode NONE and no category mapped) carries no year-end: it
 * resolves no season, and its sync must stay a no-op that reads nothing from
 * Xero (#1934, #5259). Either axis being on makes it active, and an active
 * context always carries the year-end both axes' current season needs.
 */
export type XeroGroupingContext =
  | {
      mode: "NONE";
      activeRules: XeroGroupingRule[];
      categoryMappings: [];
      yearEndMonth: null;
    }
  | ActiveXeroGroupingContext;

export type ActiveXeroGroupingContext = {
  mode: XeroMemberGroupingMode;
  activeRules: XeroGroupingRule[];
  categoryMappings: XeroCategoryGroupMapping[];
  yearEndMonth: number;
};

/**
 * The one answer to "does grouping touch Xero at all" (#5476): a grouping
 * mode is set, or at least one category is mapped. Every short-circuit asks
 * this, never the mode alone.
 */
export function isXeroGroupingActive(context: {
  mode: XeroMemberGroupingMode;
  categoryMappings: readonly unknown[];
}): boolean {
  return context.mode !== "NONE" || context.categoryMappings.length > 0;
}

function isActiveContext(context: XeroGroupingContext): context is ActiveXeroGroupingContext {
  return context.yearEndMonth !== null;
}

/**
 * Loads the mode, active rules and category mappings together (one call for a
 * bulk run), and when grouping is active the club's year-end, which a cold
 * cache reads from Xero.
 */
export async function loadXeroGroupingContext(): Promise<XeroGroupingContext> {
  const [mode, activeRules, categoryMappings] = await Promise.all([
    getXeroGroupingMode(),
    getActiveXeroGroupingRules(),
    getXeroCategoryGroupMappings(),
  ]);
  if (mode === "NONE" && categoryMappings.length === 0) {
    return { mode, activeRules, categoryMappings: [], yearEndMonth: null };
  }
  return {
    mode,
    activeRules,
    categoryMappings,
    yearEndMonth: await refreshFinancialYearConfig(),
  };
}

/**
 * A member's effective membership type id for grouping — resolved via the ONE
 * shared policy helper (E4 #1930) at the CURRENT season year (`clubSeasonYear` at
 * `now`),
 * the same no-assignment fallback as pricing. Grouping resolves at "now";
 * pricing resolves per stay-night season — this is the deliberate difference,
 * so the two consumers must not be merged.
 *
 * Returns null when the effective type has no DB row (built-in default
 * fallback), in which case no type-keyed rule can match it.
 */
export async function resolveEffectiveMembershipTypeId(
  memberId: string,
  yearEndMonth: number,
  now: Date = new Date(),
): Promise<string | null> {
  const policy = await resolveMembershipTypePolicyForMember(prisma, {
    memberId,
    seasonYear: await groupingSeasonYear(yearEndMonth, now),
  });
  return policy?.membershipType.id ?? null;
}

/**
 * Resolve a member's grouping using pre-loaded context. Resolves the member's
 * effective membership type only when the mode needs it (never in NONE).
 */
export async function resolveMemberGroupingForMember(params: {
  memberId: string;
  ageTier: AgeTier | null;
  context: XeroGroupingContext;
  now?: Date;
}): Promise<MemberGroupingResolution> {
  const { memberId, ageTier, context } = params;
  if (context.mode === "NONE" || !isActiveContext(context)) {
    return resolveMemberGrouping({
      mode: "NONE",
      membershipTypeId: null,
      ageTier,
      activeRules: context.activeRules,
    });
  }
  const membershipTypeId = await resolveEffectiveMembershipTypeId(
    memberId,
    context.yearEndMonth,
    params.now,
  );
  return resolveMemberGrouping({
    mode: context.mode,
    membershipTypeId,
    ageTier,
    activeRules: context.activeRules,
  });
}

/**
 * Batch resolution for many members (bulk re-sync + dry-run snapshot). Resolves
 * every member's effective membership type in ONE query via the shared batch
 * policy helper (E4 #1930) at the current season year, then applies the pure
 * resolution. Under NONE, returns NONE resolutions without touching the policy.
 */
export async function resolveMemberGroupingsForMembers(params: {
  members: Array<{ id: string; ageTier: AgeTier | null }>;
  context: XeroGroupingContext;
  now?: Date;
}): Promise<Map<string, MemberGroupingResolution>> {
  const { members, context } = params;
  const result = new Map<string, MemberGroupingResolution>();

  if (context.mode === "NONE" || !isActiveContext(context)) {
    for (const member of members) {
      result.set(
        member.id,
        resolveMemberGrouping({
          mode: "NONE",
          membershipTypeId: null,
          ageTier: member.ageTier,
          activeRules: context.activeRules,
        }),
      );
    }
    return result;
  }

  const mode = context.mode;
  const seasonYear = await groupingSeasonYear(context.yearEndMonth, params.now);
  const policies = await resolveMembershipTypePoliciesForMembers(prisma, {
    memberIds: members.map((member) => member.id),
    seasonYear,
  });

  for (const member of members) {
    const membershipTypeId = policies.get(member.id)?.membershipType.id ?? null;
    result.set(
      member.id,
      resolveMemberGrouping({
        mode,
        membershipTypeId,
        ageTier: member.ageTier,
        activeRules: context.activeRules,
      }),
    );
  }
  return result;
}

/**
 * The managed-group universe — groupIds the sync may remove a member from:
 * the type axis's under the current mode (empty under NONE) and every mapped
 * category group (#5476). Used by the cancellation path to strip cancelled
 * members from managed groups without reading the retired age-tier columns.
 */
export async function getManagedGroupUniverse(): Promise<string[]> {
  // Not `loadXeroGroupingContext`: the universe names no season, so it must
  // not resolve the year-end.
  const [mode, activeRules, categoryMappings] = await Promise.all([
    getXeroGroupingMode(),
    getActiveXeroGroupingRules(),
    getXeroCategoryGroupMappings(),
  ]);
  return [
    ...new Set([
      ...computeManagedUniverse(mode, activeRules),
      ...categoryManagedUniverse(categoryMappings),
    ]),
  ];
}
