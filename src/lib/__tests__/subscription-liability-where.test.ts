import type {
  AgeTier,
  MembershipTypeSubscriptionBehavior,
  Role,
  SubscriptionStatus,
} from "@prisma/client";
import { describe, expect, it } from "vitest";

import { requireCalendarDate } from "@/lib/club-time";
import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { ROLE_VALUES } from "@/lib/member-roles";
import {
  effectiveSubscriptionBehavior,
  isSubscriptionNotRequiredForMembershipType,
  roleDefaultSubscriptionBehaviors,
  type RoleDefaultSubscriptionBehaviors,
} from "@/lib/membership-types";
import type { AgeTierSettingData } from "@/lib/policies/age-tier";
import type { SubscriptionLiabilitySettings } from "@/lib/policies/subscription";
import {
  MEMBER_LIST_SUBSCRIPTION_STATUS_FILTERS,
  memberListSubscriptionFilterConditions,
  subscriptionNotRequiredMemberConditions,
} from "@/lib/subscription-liability-where";
import {
  listSubscriptionStatus,
  notRequiredRowBillingNote,
} from "@/lib/subscription-season-row-note";

// #5190: the admin members list, its CSV export and the subscriptions list
// filter "subscription not required" in SQL and then show the shared rule's own
// answer per row (billing side until the club chooses, owner decision Q2). If the two disagree, a member is listed under the wrong filter.
// This holds the SQL form to the rule over the same members, for every setting.

const SEASON = 2026;
const today = requireCalendarDate("2026-07-01");

// INFANT and CHILD are age-exempt; YOUTH and ADULT owe a subscription. The bands
// cover every age, as the age-tier settings screen requires.
const AGE_TIER_SETTINGS: AgeTierSettingData[] = [
  { tier: "INFANT", minAge: 0, maxAge: 4, label: "Infant", sortOrder: 0, subscriptionRequiredForBooking: false },
  { tier: "CHILD", minAge: 5, maxAge: 12, label: "Child", sortOrder: 1, subscriptionRequiredForBooking: false },
  { tier: "YOUTH", minAge: 13, maxAge: 17, label: "Youth", sortOrder: 2, subscriptionRequiredForBooking: true },
  { tier: "ADULT", minAge: 18, maxAge: null, label: "Adult", sortOrder: 3, subscriptionRequiredForBooking: true },
];

const SETTINGS: SubscriptionLiabilitySettings[] = [
  { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" },
  { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "CURRENT_AGE" },
  { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" },
  { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_START" },
  { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_END" },
  { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_START" },
  { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_END" },
];

// Season 2026 runs 2026-04-01 to 2027-03-31. These dates of birth sit either
// side of the CHILD/YOUTH boundary (13th birthday) at each end of the season.
const DATES_OF_BIRTH: Array<Date | null> = [
  null,
  new Date("2013-04-01T00:00:00.000Z"), // 13 on the first day: YOUTH all season
  new Date("2013-04-02T00:00:00.000Z"), // 12 at the start, 13 at the end
  new Date("2014-03-31T00:00:00.000Z"), // 12 at the start, 13 on the last day
  new Date("2014-04-01T00:00:00.000Z"), // 12 all season
  new Date("2023-06-01T00:00:00.000Z"), // INFANT
  new Date("1980-01-01T00:00:00.000Z"), // ADULT
];

// #5451: a member with no assignment falls back to the club's STORED
// role-default type, which a club can edit, so the SQL must follow the stored
// behaviour for every role, including a role default that is now
// BASED_ON_AGE_TIER.
const ROLE_DEFAULTS: Array<{ club: string; roleDefaults: RoleDefaultSubscriptionBehaviors }> = [
  { club: "seeded", roleDefaults: roleDefaultSubscriptionBehaviors([]) },
  {
    club: "admins owe, members by age tier",
    roleDefaults: roleDefaultSubscriptionBehaviors([
      { key: "ADMIN", subscriptionBehavior: "REQUIRED" },
      { key: "FULL", subscriptionBehavior: "BASED_ON_AGE_TIER" },
    ]),
  },
  {
    club: "members exempt, admins by age tier",
    roleDefaults: roleDefaultSubscriptionBehaviors([
      { key: "ADMIN", subscriptionBehavior: "BASED_ON_AGE_TIER" },
      { key: "FULL", subscriptionBehavior: "NOT_REQUIRED" },
    ]),
  },
  {
    club: "schools and non-members owe, the kiosk by age tier",
    roleDefaults: roleDefaultSubscriptionBehaviors([
      { key: "SCHOOL", subscriptionBehavior: "REQUIRED" },
      { key: "NON_MEMBER", subscriptionBehavior: "REQUIRED" },
      { key: "LODGE", subscriptionBehavior: "BASED_ON_AGE_TIER" },
    ]),
  },
];
const SEEDED = ROLE_DEFAULTS[0]!.roleDefaults;
const CASES = SETTINGS.flatMap((liabilitySettings) =>
  ROLE_DEFAULTS.map(({ club, roleDefaults }) => ({ liabilitySettings, club, roleDefaults })),
);

const STORED_TIERS: AgeTier[] = ["CHILD", "YOUTH", "ADULT", "NOT_APPLICABLE"];
// Every role, so each role's own default key is exercised (#5451).
const ROLES: readonly Role[] = ROLE_VALUES;
const ASSIGNMENTS: Array<MembershipTypeSubscriptionBehavior | null> = [
  null,
  "REQUIRED",
  "NOT_REQUIRED",
  "BASED_ON_AGE_TIER",
];
const ROW_STATUSES: Array<SubscriptionStatus | null> = [null, "NOT_REQUIRED", "PAID"];

interface FakeMember {
  role: Role;
  ageTier: AgeTier;
  dateOfBirth: Date | null;
  assignment: MembershipTypeSubscriptionBehavior | null;
  rowStatus: SubscriptionStatus | null;
}

function* members(): Generator<FakeMember> {
  for (const role of ROLES)
    for (const ageTier of STORED_TIERS)
      for (const dateOfBirth of DATES_OF_BIRTH)
        for (const assignment of ASSIGNMENTS)
          for (const rowStatus of ROW_STATUSES)
            yield { role, ageTier, dateOfBirth, assignment, rowStatus };
}

function asRow(member: FakeMember) {
  return {
    role: member.role,
    ageTier: member.ageTier,
    dateOfBirth: member.dateOfBirth,
    seasonalMembershipAssignments: member.assignment
      ? [{ seasonYear: SEASON, membershipType: { subscriptionBehavior: member.assignment } }]
      : [],
    subscriptions: member.rowStatus
      ? [{ seasonYear: SEASON, status: member.rowStatus }]
      : [],
  };
}

function ruleSaysNotRequired(
  member: FakeMember,
  liabilitySettings: SubscriptionLiabilitySettings,
  seasonRowStatus: SubscriptionStatus | null,
  roleDefaults: RoleDefaultSubscriptionBehaviors = SEEDED,
  ageTierSettings: AgeTierSettingData[] = AGE_TIER_SETTINGS,
) {
  return isSubscriptionNotRequiredForMembershipType({
    subscriptionBehavior: effectiveSubscriptionBehavior(member.assignment, member.role, roleDefaults),
    member,
    seasonRowStatus,
    seasonYear: SEASON,
    yearEndMonth: 3,
    today,
    ageTierSettings,
    liabilitySettings,
  });
}

describe("subscriptionNotRequiredMemberConditions matches the shared liability rule", () => {
  it.each(CASES)(
    "agrees member for member under $liabilitySettings.requiredTypeAgeRule/$liabilitySettings.liabilityAgeSource for a $club club",
    ({ liabilitySettings, roleDefaults }) => {
      const where = {
        OR: subscriptionNotRequiredMemberConditions({
          seasonYear: SEASON,
          yearEndMonth: 3,
          today,
          ageTierSettings: AGE_TIER_SETTINGS,
          liabilitySettings,
          roleDefaults,
        }),
      };
      let exempt = 0;
      for (const member of members()) {
        const expected = ruleSaysNotRequired(member, liabilitySettings, member.rowStatus, roleDefaults);
        if (expected) exempt += 1;
        expect(matchesWhere(asRow(member), where), JSON.stringify(member)).toBe(expected);
      }
      // Neither side may agree by matching everyone or no one.
      expect(exempt).toBeGreaterThan(0);
      expect(exempt).toBeLessThan([...members()].length);
    },
  );

  it.each(CASES)(
    "without the season-row clause, agrees with the rule judging no row, under $liabilitySettings.requiredTypeAgeRule/$liabilitySettings.liabilityAgeSource for a $club club",
    ({ liabilitySettings, roleDefaults }) => {
      const where = {
        OR: subscriptionNotRequiredMemberConditions({
          seasonYear: SEASON,
          yearEndMonth: 3,
          today,
          ageTierSettings: AGE_TIER_SETTINGS,
          liabilitySettings,
          roleDefaults,
          includeSeasonRowExemption: false,
        }),
      };
      for (const member of members()) {
        expect(matchesWhere(asRow(member), where), JSON.stringify(member)).toBe(
          ruleSaysNotRequired(member, liabilitySettings, null, roleDefaults),
        );
      }
    },
  );

  // Owner decision Q2 (#5190, 22 Nov 2026): the lists follow billing until the
  // club chooses. An organisation or school account carries the NOT_APPLICABLE
  // tier and no date of birth; on a REQUIRED type it is listed as owing while
  // NOT_CHOSEN (booking access would let it book), then follows the choice.
  it("lists an organisation on a REQUIRED type as owing while NOT_CHOSEN, then follows the club's choice", () => {
    const organisation: FakeMember = {
      role: "USER",
      ageTier: "NOT_APPLICABLE",
      dateOfBirth: null,
      assignment: "REQUIRED",
      rowStatus: null,
    };
    const listedNotRequired = (liabilitySettings: SubscriptionLiabilitySettings) => {
      const sql = matchesWhere(asRow(organisation), {
        OR: subscriptionNotRequiredMemberConditions({
          seasonYear: SEASON,
          yearEndMonth: 3,
          today,
          ageTierSettings: AGE_TIER_SETTINGS,
          liabilitySettings,
          roleDefaults: SEEDED,
        }),
      });
      expect(sql).toBe(ruleSaysNotRequired(organisation, liabilitySettings, null));
      return sql;
    };
    expect(listedNotRequired({ requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" })).toBe(false);
    expect(listedNotRequired({ requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_START" })).toBe(true);
    expect(listedNotRequired({ requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_END" })).toBe(true);
    expect(listedNotRequired({ requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_START" })).toBe(false);
  });

  // The members list and CSV export ask for owing members with `NOT: { OR }`.
  // A NULL comparison inside that negation is unknown in PostgreSQL and drops
  // the row from BOTH filters, so a member with no date of birth must meet
  // only two-valued clauses (the evaluator throws on an unknown under NOT).
  it.each(CASES)(
    "negated, still places every member (no date of birth included) under $liabilitySettings.requiredTypeAgeRule/$liabilitySettings.liabilityAgeSource for a $club club",
    ({ liabilitySettings, roleDefaults }) => {
      const where = {
        NOT: {
          OR: subscriptionNotRequiredMemberConditions({
            seasonYear: SEASON,
            yearEndMonth: 3,
            today,
            ageTierSettings: AGE_TIER_SETTINGS,
            liabilitySettings,
            roleDefaults,
          }),
        },
      };
      for (const member of members()) {
        expect(matchesWhere(asRow(member), where), JSON.stringify(member)).toBe(
          !ruleSaysNotRequired(member, liabilitySettings, member.rowStatus, roleDefaults),
        );
      }
    },
  );
});

// #5190 PR 3 review: under "Age today" the season charge is billed at the
// season-start tier, so a member who has aged into a FREE tier since the season
// started still has their season invoice. The lists must not call them "Not
// required" while booking access holds them to it (`INV-LOCKOUT-020`).
describe("a member who aged into a free tier this season is not listed as not required", () => {
  // YOUTH owes and ADULT is free here, so turning 18 is ageing OUT of owing.
  const FREE_ADULT_TIERS: AgeTierSettingData[] = AGE_TIER_SETTINGS.map((setting) =>
    setting.tier === "ADULT" ? { ...setting, subscriptionRequiredForBooking: false } : setting,
  );
  const AGE_TODAY = SETTINGS.filter((settings) => settings.liabilityAgeSource === "CURRENT_AGE");
  // 17 when the season started (1 April 2026), 18 by today (1 July 2026).
  const agedOut: FakeMember = {
    role: "USER",
    ageTier: "ADULT",
    dateOfBirth: new Date("2008-05-15T00:00:00.000Z"),
    assignment: "BASED_ON_AGE_TIER",
    rowStatus: null,
  };
  // 18 before the season started: free all season.
  const freeAllSeason: FakeMember = { ...agedOut, dateOfBirth: new Date("2008-03-31T00:00:00.000Z") };
  const conditions = (
    liabilitySettings: SubscriptionLiabilitySettings,
    roleDefaults: RoleDefaultSubscriptionBehaviors = SEEDED,
  ) => ({
    OR: subscriptionNotRequiredMemberConditions({
      seasonYear: SEASON,
      yearEndMonth: 3,
      today,
      ageTierSettings: FREE_ADULT_TIERS,
      liabilitySettings,
      roleDefaults,
    }),
  });
  // #5451: the two-date tier clause under each club's stored role defaults.
  const AGE_TODAY_CASES = AGE_TODAY.flatMap((liabilitySettings) =>
    ROLE_DEFAULTS.map(({ club, roleDefaults }) => ({ liabilitySettings, club, roleDefaults })),
  );

  it.each(AGE_TODAY_CASES)(
    "agrees member for member under $liabilitySettings.requiredTypeAgeRule/$liabilitySettings.liabilityAgeSource for a $club club",
    ({ liabilitySettings, roleDefaults }) => {
      const where = conditions(liabilitySettings, roleDefaults);
      const negated = { NOT: where };
      for (const base of members()) {
        for (const dateOfBirth of [base.dateOfBirth, agedOut.dateOfBirth, freeAllSeason.dateOfBirth]) {
          const member = { ...base, dateOfBirth };
          const expected = ruleSaysNotRequired(member, liabilitySettings, member.rowStatus, roleDefaults, FREE_ADULT_TIERS);
          expect(matchesWhere(asRow(member), where), JSON.stringify(member)).toBe(expected);
          expect(matchesWhere(asRow(member), negated), JSON.stringify(member)).toBe(!expected);
        }
      }
    },
  );

  it("keeps them out of the not-required filter, and lets a member free all season in", () => {
    const ageTierExempts = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" } as const;
    for (const rowStatus of [null, "UNPAID", "PAID"] as const) {
      const member = { ...agedOut, rowStatus };
      expect(ruleSaysNotRequired(member, ageTierExempts, rowStatus, SEEDED, FREE_ADULT_TIERS), String(rowStatus)).toBe(false);
      expect(matchesWhere(asRow(member), conditions(ageTierExempts)), String(rowStatus)).toBe(false);
    }
    expect(ruleSaysNotRequired(freeAllSeason, ageTierExempts, null, SEEDED, FREE_ADULT_TIERS)).toBe(true);
    expect(matchesWhere(asRow(freeAllSeason), conditions(ageTierExempts))).toBe(true);
    // Every other rule reads one age, so nothing changes for it.
    const seasonEnd = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_END" } as const;
    expect(ruleSaysNotRequired(agedOut, seasonEnd, null, SEEDED, FREE_ADULT_TIERS)).toBe(true);
    expect(matchesWhere(asRow(agedOut), conditions(seasonEnd))).toBe(true);
  });
});

// #5190 review (owner decision 22 Nov 2026): a saved "Not required" row the
// billing side treats as owing shows billing's status with a note. Every list
// filter must hold exactly the members whose row shows that status (#2149),
// so each member below matches one filter: the one its row displays.
describe("memberListSubscriptionFilterConditions matches the displayed status", () => {
  const FILTERS = ["NOT_REQUIRED", "NONE", ...MEMBER_LIST_SUBSCRIPTION_STATUS_FILTERS];
  const ROWS: Array<{ status: SubscriptionStatus; covered: boolean } | null> = [
    null,
    { status: "NOT_REQUIRED", covered: false },
    { status: "NOT_REQUIRED", covered: true },
    { status: "NOT_INVOICED", covered: false },
    { status: "PAID", covered: false },
  ];

  function* listMembers() {
    for (const role of ROLES)
      for (const ageTier of STORED_TIERS)
        for (const dateOfBirth of DATES_OF_BIRTH)
          for (const assignment of ASSIGNMENTS)
            for (const row of ROWS)
              for (const active of [true, false])
                yield { role, ageTier, dateOfBirth, assignment, row, active };
  }
  type ListMember = ReturnType<typeof listMembers> extends Generator<infer T> ? T : never;

  function dbRow(member: ListMember) {
    return {
      ...asRow({ ...member, rowStatus: null }),
      active: member.active,
      archivedAt: null,
      subscriptions: member.row
        ? [{
            seasonYear: SEASON,
            status: member.row.status,
            xeroInvoiceId: null,
            manuallyMarkedPaidAt: null,
            chargeCoverage: member.row.covered ? [{ id: "claim", releasedAt: null }] : [],
          }]
        : [],
    };
  }

  function displayed(
    member: ListMember,
    liabilitySettings: SubscriptionLiabilitySettings,
    roleDefaults: RoleDefaultSubscriptionBehaviors = SEEDED,
  ) {
    const seasonRow = member.row
      ? {
          status: member.row.status,
          xeroInvoiceId: null,
          manuallyMarkedPaidAt: null,
          chargeCoverage: member.row.covered ? [{ id: "claim" }] : [],
        }
      : null;
    const facts = {
      subscriptionBehavior: effectiveSubscriptionBehavior(member.assignment, member.role, roleDefaults),
      member: { ...member, archivedAt: null },
      seasonYear: SEASON,
      yearEndMonth: 3,
      today,
      ageTierSettings: AGE_TIER_SETTINGS,
      liabilitySettings,
    };
    return (
      listSubscriptionStatus({
        notRequired: isSubscriptionNotRequiredForMembershipType({
          ...facts,
          seasonRowStatus: seasonRow?.status,
        }),
        seasonRowStatus: seasonRow?.status,
        billingNote: notRequiredRowBillingNote({ ...facts, seasonRow }),
      }) ?? "NONE"
    );
  }

  it.each(CASES)("places every member under the filter its row shows, under $liabilitySettings.requiredTypeAgeRule/$liabilitySettings.liabilityAgeSource for a $club club", ({ liabilitySettings, roleDefaults }) => {
    const notRequiredConditions = subscriptionNotRequiredMemberConditions({
      seasonYear: SEASON,
      yearEndMonth: 3,
      today,
      ageTierSettings: AGE_TIER_SETTINGS,
      liabilitySettings,
      roleDefaults,
    });
    let noted = 0;
    for (const member of listMembers()) {
      const shown = displayed(member, liabilitySettings, roleDefaults);
      if (member.row?.status === "NOT_REQUIRED" && shown === "NOT_INVOICED") noted += 1;
      const matched = FILTERS.filter((filter) =>
        matchesWhere(dbRow(member), {
          AND: memberListSubscriptionFilterConditions(filter, {
            seasonYear: SEASON,
            notRequiredConditions,
          }),
        }),
      );
      expect(matched, JSON.stringify(member)).toEqual([shown]);
    }
    // Under NOT_CHOSEN billing ignores the saved row, so some rows are noted.
    if (liabilitySettings.requiredTypeAgeRule === "NOT_CHOSEN") expect(noted).toBeGreaterThan(0);
  });

  it("shows a noted member as not invoiced, under that filter only", () => {
    const member: ListMember = {
      role: "USER",
      ageTier: "ADULT",
      dateOfBirth: null,
      assignment: "BASED_ON_AGE_TIER",
      row: { status: "NOT_REQUIRED", covered: false },
      active: true,
    };
    const liabilitySettings = SETTINGS[0];
    expect(displayed(member, liabilitySettings)).toBe("NOT_INVOICED");
    const notRequiredConditions = subscriptionNotRequiredMemberConditions({
      seasonYear: SEASON,
      yearEndMonth: 3,
      today,
      ageTierSettings: AGE_TIER_SETTINGS,
      liabilitySettings,
      roleDefaults: SEEDED,
    });
    for (const filter of FILTERS) {
      expect(
        matchesWhere(dbRow(member), {
          AND: memberListSubscriptionFilterConditions(filter, { seasonYear: SEASON, notRequiredConditions }),
        }),
        filter,
      ).toBe(filter === "NOT_INVOICED");
    }
  });
});
