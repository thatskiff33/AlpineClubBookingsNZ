/**
 * Xero member grouping by subscription category (#5476, ALP-731): the second,
 * independent grouping axis beside membership type and age.
 *
 * A club opts in by mapping a category to an existing Xero contact group
 * (`XeroSubscriptionCategoryGroup`). The pure resolver here says which mapped
 * group a member belongs in; `xero-member-grouping.ts` plans it beside the
 * type axis and merges the two (`planMemberGroupingAxes`). Grouping follows the
 * member's CURRENT-season category, the season the type axis uses.
 */

import { prisma } from "@/lib/prisma";
import { fixedClubClock } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubSeasonYear } from "@/lib/financial-year";

/**
 * A subscription category mapped to an existing Xero group (#5476). The
 * built-in Individual category may be mapped: it is the category of every
 * member with no current-season category.
 */
export interface XeroCategoryGroupMapping {
  subscriptionCategoryId: string;
  /** The built-in Individual row, which a null assignment means. */
  isIndividual: boolean;
  groupId: string;
  groupName: string | null;
}

/**
 * The category axis's answer for one member, in the shape
 * {@link planMemberGroupingSync} plans from. Every mapped group is in the
 * universe, so a member leaves the other categories' groups, including when
 * their own category has no group.
 */
export interface CategoryGroupingResolution {
  managedGroup: { id: string; name: string | null } | null;
  acceptedGroupIds: string[];
  managedUniverse: string[];
  /** Set only when no category is mapped: the axis is off. */
  skippedReason: "category_grouping_off" | null;
}


/** What the category axis needs from a loaded grouping context. */
export type CategoryGroupingInputs = {
  categoryMappings: XeroCategoryGroupMapping[];
  /** Null only when grouping is inactive; then no category is mapped either. */
  yearEndMonth: number | null;
};

/**
 * The category axis's managed universe: every mapped group, once. The one
 * answer the per-member plan and the cancellation path both use.
 */
export function categoryManagedUniverse(mappings: XeroCategoryGroupMapping[]): string[] {
  return [...new Set(mappings.map((mapping) => mapping.groupId))];
}

/**
 * Pure category-axis resolution (#5476). A null category is Individual. A
 * member whose category has no group is placed in none and leaves every
 * mapped group; with no mapping at all the axis is off and plans nothing.
 */
export function resolveCategoryGrouping(params: {
  subscriptionCategoryId: string | null;
  mappings: XeroCategoryGroupMapping[];
}): CategoryGroupingResolution {
  const { subscriptionCategoryId, mappings } = params;
  if (mappings.length === 0) {
    return {
      managedGroup: null,
      acceptedGroupIds: [],
      managedUniverse: [],
      skippedReason: "category_grouping_off",
    };
  }
  const mapping = mappings.find((candidate) =>
    subscriptionCategoryId === null
      ? candidate.isIndividual
      : candidate.subscriptionCategoryId === subscriptionCategoryId,
  );
  const managedGroup = mapping ? { id: mapping.groupId, name: mapping.groupName } : null;
  return {
    managedGroup,
    acceptedGroupIds: managedGroup ? [managedGroup.id] : [],
    managedUniverse: categoryManagedUniverse(mappings),
    skippedReason: null,
  };
}

/** Every category mapped to a Xero group (#5476); empty when the axis is off. */
export async function getXeroCategoryGroupMappings(): Promise<XeroCategoryGroupMapping[]> {
  const rows = await prisma.xeroSubscriptionCategoryGroup.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      subscriptionCategoryId: true,
      groupId: true,
      groupName: true,
      subscriptionCategory: { select: { isBuiltIn: true } },
    },
  });
  return rows.map((row) => ({
    subscriptionCategoryId: row.subscriptionCategoryId,
    isIndividual: row.subscriptionCategory.isBuiltIn,
    groupId: row.groupId,
    groupName: row.groupName,
  }));
}

/** The current season year both grouping axes group at. */
export async function groupingSeasonYear(yearEndMonth: number, now?: Date): Promise<number> {
  return clubSeasonYear(
    await readClubTimeZoneOutsideRequest(),
    now ? fixedClubClock(now) : undefined,
    yearEndMonth,
  );
}

/**
 * A member's current-season subscription category id (#5476), or null for
 * Individual, which includes a member with no current-season assignment. The
 * same season as the type axis: grouping resolves at "now".
 */
export async function resolveCurrentSubscriptionCategoryId(
  memberId: string,
  yearEndMonth: number,
  now: Date = new Date(),
): Promise<string | null> {
  const assignment = await prisma.seasonalMembershipAssignment.findUnique({
    where: {
      memberId_seasonYear: { memberId, seasonYear: await groupingSeasonYear(yearEndMonth, now) },
    },
    select: { subscriptionCategoryId: true },
  });
  return assignment?.subscriptionCategoryId ?? null;
}

/**
 * The category axis for one member using pre-loaded context (#5476). Reads
 * the member's assignment only when a category is mapped.
 */
export async function resolveCategoryGroupingForMember(params: {
  memberId: string;
  context: CategoryGroupingInputs;
  now?: Date;
}): Promise<CategoryGroupingResolution> {
  const { context } = params;
  if (context.yearEndMonth === null || context.categoryMappings.length === 0) {
    return resolveCategoryGrouping({ subscriptionCategoryId: null, mappings: [] });
  }
  return resolveCategoryGrouping({
    subscriptionCategoryId: await resolveCurrentSubscriptionCategoryId(
      params.memberId,
      context.yearEndMonth,
      params.now,
    ),
    mappings: context.categoryMappings,
  });
}

/**
 * Batch category axis (#5476): every member's current-season category in one
 * query, then the pure resolution. Reads nothing when no category is mapped.
 */
export async function resolveCategoryGroupingsForMembers(params: {
  memberIds: string[];
  context: CategoryGroupingInputs;
  now?: Date;
}): Promise<Map<string, CategoryGroupingResolution>> {
  const { memberIds, context } = params;
  const result = new Map<string, CategoryGroupingResolution>();
  if (context.yearEndMonth === null || context.categoryMappings.length === 0) {
    const off = resolveCategoryGrouping({ subscriptionCategoryId: null, mappings: [] });
    for (const memberId of memberIds) result.set(memberId, off);
    return result;
  }
  const seasonYear = await groupingSeasonYear(context.yearEndMonth, params.now);
  const assignments = memberIds.length
    ? await prisma.seasonalMembershipAssignment.findMany({
        where: { memberId: { in: memberIds }, seasonYear },
        select: { memberId: true, subscriptionCategoryId: true },
      })
    : [];
  const categoryByMemberId = new Map(
    assignments.map((row) => [row.memberId, row.subscriptionCategoryId]),
  );
  for (const memberId of memberIds) {
    result.set(
      memberId,
      resolveCategoryGrouping({
        subscriptionCategoryId: categoryByMemberId.get(memberId) ?? null,
        mappings: context.categoryMappings,
      }),
    );
  }
  return result;
}
