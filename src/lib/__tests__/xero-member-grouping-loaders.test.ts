import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settingsFindUnique: vi.fn(),
  ruleFindMany: vi.fn(),
  resolveMembershipTypePolicyForMember: vi.fn(),
  refreshFinancialYearConfig: vi.fn(),
  categoryGroupFindMany: vi.fn(),
  assignmentFindUnique: vi.fn(),
  assignmentFindMany: vi.fn(),
}));

vi.mock("@/lib/financial-year-server", () => ({
  refreshFinancialYearConfig: mocks.refreshFinancialYearConfig,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroGroupingSettings: { findUnique: mocks.settingsFindUnique },
    xeroContactGroupRule: { findMany: mocks.ruleFindMany },
    xeroSubscriptionCategoryGroup: { findMany: mocks.categoryGroupFindMany },
    seasonalMembershipAssignment: {
      findUnique: mocks.assignmentFindUnique,
      findMany: mocks.assignmentFindMany,
    },
  },
}));

vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland",
}));

vi.mock("@/lib/membership-type-policy", () => ({
  resolveMembershipTypePolicyForMember: mocks.resolveMembershipTypePolicyForMember,
}));

import {
  getXeroGroupingMode,
  getManagedGroupUniverse,
  loadXeroGroupingContext,
  resolveMemberGroupingForMember,
  type XeroGroupingRule,
} from "@/lib/xero-member-grouping";
import {
  resolveCategoryGroupingForMember,
  resolveCategoryGroupingsForMembers,
  type XeroCategoryGroupMapping,
} from "@/lib/xero-category-grouping";

const mappings: XeroCategoryGroupMapping[] = [
  { subscriptionCategoryId: "cat-couple", isIndividual: false, groupId: "g-couple", groupName: "Couples" },
  { subscriptionCategoryId: "cat-individual", isIndividual: true, groupId: "g-single", groupName: "Singles" },
];

function dbMapping(mapping: XeroCategoryGroupMapping) {
  return {
    subscriptionCategoryId: mapping.subscriptionCategoryId,
    groupId: mapping.groupId,
    groupName: mapping.groupName,
    subscriptionCategory: { isBuiltIn: mapping.isIndividual },
  };
}

const rules: XeroGroupingRule[] = [
  { membershipTypeId: null, ageTiers: ["ADULT"], kind: "MANAGED", groupId: "g-adult", groupName: "Adults", sortOrder: 0 },
  { membershipTypeId: null, ageTiers: ["YOUTH"], kind: "MANAGED", groupId: "g-youth", groupName: "Youth", sortOrder: 1 },
  { membershipTypeId: "life", ageTiers: [], kind: "MANAGED", groupId: "g-life", groupName: "Life", sortOrder: 2 },
];

function dbRule(rule: XeroGroupingRule) {
  return {
    membershipTypeId: rule.membershipTypeId,
    ageTiers: rule.ageTiers,
    mode: rule.kind,
    groupId: rule.groupId,
    groupName: rule.groupName,
    sortOrder: rule.sortOrder,
  };
}

describe("xero-member-grouping DB loaders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ruleFindMany.mockResolvedValue(rules.map(dbRule));
    mocks.categoryGroupFindMany.mockResolvedValue([]);
  });

  describe("getXeroGroupingMode", () => {
    it("returns the stored mode", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "MEMBERSHIP_TYPE_AND_AGE" });
      expect(await getXeroGroupingMode()).toBe("MEMBERSHIP_TYPE_AND_AGE");
    });

    it("defaults to NONE when unset", async () => {
      mocks.settingsFindUnique.mockResolvedValue(null);
      expect(await getXeroGroupingMode()).toBe("NONE");
    });
  });

  describe("getManagedGroupUniverse", () => {
    it("is empty under NONE (no managed removals)", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "NONE" });
      expect(await getManagedGroupUniverse()).toEqual([]);
    });

    it("spans all active rule groups under MEMBERSHIP_TYPE_AND_AGE", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "MEMBERSHIP_TYPE_AND_AGE" });
      expect((await getManagedGroupUniverse()).sort()).toEqual(["g-adult", "g-life", "g-youth"]);
    });

    it("excludes tier-bearing rule groups under MEMBERSHIP_TYPE", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "MEMBERSHIP_TYPE" });
      expect(await getManagedGroupUniverse()).toEqual(["g-life"]);
    });

    // The universe names no season. Resolving the year-end here would put a
    // possible Xero read in front of every cancellation's group removal.
    // #5476: a cancelled member leaves mapped category groups too, even when
    // no grouping mode is set.
    it("adds every mapped category group, also under NONE", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "NONE" });
      mocks.categoryGroupFindMany.mockResolvedValue(mappings.map(dbMapping));
      expect((await getManagedGroupUniverse()).sort()).toEqual(["g-couple", "g-single"]);
    });

    it("never resolves the club's year-end", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "MEMBERSHIP_TYPE_AND_AGE" });
      await getManagedGroupUniverse();
      expect(mocks.refreshFinancialYearConfig).not.toHaveBeenCalled();
    });
  });

  describe("loadXeroGroupingContext", () => {
    // #1934: under NONE the managed-group sync is a total no-op that makes no
    // Xero call. A cold year-end resolution reads the Xero organisation, so
    // NONE must not start one (#5259).
    it("does not resolve the club's year-end under NONE", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "NONE" });
      expect(await loadXeroGroupingContext()).toEqual({
        mode: "NONE",
        activeRules: rules,
        categoryMappings: [],
        yearEndMonth: null,
      });
      expect(mocks.refreshFinancialYearConfig).not.toHaveBeenCalled();
    });

    it("carries the club's resolved year-end under a grouping mode", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "MEMBERSHIP_TYPE_AND_AGE" });
      mocks.refreshFinancialYearConfig.mockResolvedValue(6);
      expect(await loadXeroGroupingContext()).toEqual({
        mode: "MEMBERSHIP_TYPE_AND_AGE",
        activeRules: rules,
        categoryMappings: [],
        yearEndMonth: 6,
      });
    });

    // #5476: the category axis groups at the current season, so a mapping
    // needs the year-end even with no grouping mode.
    it("carries the year-end and the mappings under NONE once a category is mapped", async () => {
      mocks.settingsFindUnique.mockResolvedValue({ mode: "NONE" });
      mocks.categoryGroupFindMany.mockResolvedValue(mappings.map(dbMapping));
      mocks.refreshFinancialYearConfig.mockResolvedValue(3);
      expect(await loadXeroGroupingContext()).toEqual({
        mode: "NONE",
        activeRules: rules,
        categoryMappings: mappings,
        yearEndMonth: 3,
      });
    });
  });

  describe("resolveMemberGroupingForMember", () => {
    it("does not resolve the membership type under NONE", async () => {
      const res = await resolveMemberGroupingForMember({
        memberId: "m1",
        ageTier: "ADULT",
        context: { mode: "NONE", activeRules: rules, categoryMappings: [], yearEndMonth: null },
      });
      expect(res.skippedReason).toBe("grouping_mode_none");
      expect(mocks.resolveMembershipTypePolicyForMember).not.toHaveBeenCalled();
    });

    it("resolves the effective membership type and matches type rules", async () => {
      mocks.resolveMembershipTypePolicyForMember.mockResolvedValue({
        membershipType: { id: "life" },
      });
      const res = await resolveMemberGroupingForMember({
        memberId: "m1",
        ageTier: "ADULT",
        context: { yearEndMonth: 3, mode: "MEMBERSHIP_TYPE_AND_AGE", activeRules: rules, categoryMappings: [] },
      });
      // type+null(2) beats tier-only ADULT(1) -> g-life wins
      expect(res.managedGroup?.id).toBe("g-life");
      expect(mocks.resolveMembershipTypePolicyForMember).toHaveBeenCalled();
    });

    it.each([
      { yearEndMonth: 3, seasonYear: 2026 },
      { yearEndMonth: 6, seasonYear: 2025 },
      { yearEndMonth: 12, seasonYear: 2026 },
    ])(
      "resolves the type in season $seasonYear on 15 June 2026 for a month-$yearEndMonth year-end",
      async ({ yearEndMonth, seasonYear }) => {
        mocks.resolveMembershipTypePolicyForMember.mockResolvedValue({
          membershipType: { id: "life" },
        });
        await resolveMemberGroupingForMember({
          memberId: "m1",
          ageTier: "ADULT",
          context: { yearEndMonth, mode: "MEMBERSHIP_TYPE_AND_AGE", activeRules: rules, categoryMappings: [] },
          now: new Date("2026-06-15T00:00:00.000Z"),
        });
        expect(mocks.resolveMembershipTypePolicyForMember).toHaveBeenCalledWith(
          expect.anything(),
          { memberId: "m1", seasonYear },
        );
      },
    );

    it("falls back to tier-only rule when the effective type has no DB row", async () => {
      mocks.resolveMembershipTypePolicyForMember.mockResolvedValue({
        membershipType: { id: null },
      });
      const res = await resolveMemberGroupingForMember({
        memberId: "m1",
        ageTier: "ADULT",
        context: { yearEndMonth: 3, mode: "MEMBERSHIP_TYPE_AND_AGE", activeRules: rules, categoryMappings: [] },
      });
      expect(res.managedGroup?.id).toBe("g-adult");
    });
  });

  describe("category axis loaders (#5476)", () => {
    const active = { mode: "NONE" as const, activeRules: rules, categoryMappings: mappings, yearEndMonth: 3 };

    it("reads no assignment while no category is mapped", async () => {
      const off = { mode: "MEMBERSHIP_TYPE_AND_AGE" as const, activeRules: rules, categoryMappings: [], yearEndMonth: 3 };
      expect((await resolveCategoryGroupingForMember({ memberId: "m1", context: off })).skippedReason).toBe("category_grouping_off");
      expect((await resolveCategoryGroupingsForMembers({ memberIds: ["m1"], context: off })).get("m1")?.skippedReason).toBe("category_grouping_off");
      expect(mocks.assignmentFindUnique).not.toHaveBeenCalled();
      expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
    });

    it("places a member by their current-season category, read at the grouping season", async () => {
      mocks.assignmentFindUnique.mockResolvedValue({ subscriptionCategoryId: "cat-couple" });
      const res = await resolveCategoryGroupingForMember({
        memberId: "m1",
        context: active,
        now: new Date("2026-06-15T00:00:00.000Z"),
      });
      expect(res.managedGroup).toEqual({ id: "g-couple", name: "Couples" });
      // A 31 March year-end puts 15 June 2026 in the 2026 season.
      expect(mocks.assignmentFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { memberId_seasonYear: { memberId: "m1", seasonYear: 2026 } } }),
      );
    });

    it("treats no current-season assignment, and an assignment with no category, as Individual", async () => {
      mocks.assignmentFindUnique.mockResolvedValue(null);
      expect((await resolveCategoryGroupingForMember({ memberId: "m1", context: active })).managedGroup?.id).toBe("g-single");
      mocks.assignmentFindMany.mockResolvedValue([
        { memberId: "m1", subscriptionCategoryId: "cat-couple" },
        { memberId: "m2", subscriptionCategoryId: null },
      ]);
      const batch = await resolveCategoryGroupingsForMembers({ memberIds: ["m1", "m2", "m3"], context: active });
      expect([...batch].map(([id, res]) => [id, res.managedGroup?.id])).toEqual([
        ["m1", "g-couple"],
        ["m2", "g-single"],
        ["m3", "g-single"],
      ]);
      expect(mocks.assignmentFindMany).toHaveBeenCalledTimes(1);
    });
  });
});
