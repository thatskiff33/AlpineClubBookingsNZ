import type { AgeTier, MembershipTypeSubscriptionBehavior, Prisma } from "@prisma/client";
import type { AgeUpWarning } from "@/lib/subscription-age-up-warnings";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Mid-season age-ups in the subscription billing run under "Age today" (#5190
 * PR 3; `INV-MONEY-051`..`053`): what the planner raises for each kind of
 * change, what it refuses to raise twice, when it says "settle in Xero"
 * instead, and what the confirm writes.
 *
 * Season 2026 runs 2026-04-01 to 2027-03-31. The default tiers exempt CHILD
 * (5-9) and bill YOUTH (10-17) and ADULT (18+). A birthday on 15 June leaves
 * ten whole months, June included.
 */

const mocks = vi.hoisted(() => ({
  effectiveFee: vi.fn(),
  mapping: vi.fn(),
  startOperation: vi.fn(),
}));

vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/authoritative-fees", () => ({ getEffectiveMembershipAnnualFee: mocks.effectiveFee }));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: mocks.mapping }));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.join(":"),
  startXeroSyncOperation: mocks.startOperation,
}));

import { TEST_JOURNAL } from "./support/subscription-doors-double";
import { AGE_TIER_DEFAULTS, type AgeTierSettingData } from "@/lib/policies/age-tier";
import { __setFinancialYearEndMonthForTesting, getFinancialYearEndMonth } from "@/lib/financial-year";
import { liabilityRuleFor, seasonChargeLiabilityRule, type SubscriptionLiabilitySettings } from "@/lib/policies/subscription";
import { ageUpAdjustmentTotals } from "@/lib/membership-charge-calculation";
import type {
  SubscriptionBillingAgeUpAdjustment,
  SubscriptionBillingPlanEntry,
} from "@/lib/membership-subscription-billing-types";
import {
  ageUpCreditIdempotencyKey,
  ageUpTopUpChargeKey,
  confirmAgeUpAdjustments,
  createAgeUpPlanner,
  type AgeUpPlanMember,
} from "@/lib/subscription-age-up-billing";

const SEASON = 2026;
const AGE_TODAY: SubscriptionLiabilitySettings = {
  requiredTypeAgeRule: "AGE_TIER_EXEMPTS",
  liabilityAgeSource: "CURRENT_AGE",
};
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

type TypeRef = { id: string; key: string; name: string; subscriptionBehavior: MembershipTypeSubscriptionBehavior };
const FULL: TypeRef = { id: "type-full", key: "FULL", name: "Full", subscriptionBehavior: "BASED_ON_AGE_TIER" };

type Member = AgeUpPlanMember & { type: TypeRef };

function member(id: string, dateOfBirth: string, ageTier: AgeTier, overrides: Partial<Member> = {}): Member {
  return {
    id,
    firstName: id.charAt(0).toUpperCase() + id.slice(1),
    lastName: "Member",
    email: `${id}@example.test`,
    dateOfBirth: day(dateOfBirth),
    joinedDate: null,
    // Long before the season, with an assignment rolled forward before it
    // began: a member all season, so no Joined Date warning unless a test asks.
    createdAt: day("2020-01-01"),
    ageTier,
    seasonalMembershipAssignments: [{ createdAt: day("2026-03-01"), subscriptionCategory: null }],
    subscriptions: [],
    type: FULL,
    ...overrides,
  };
}

/** Turns 18 on 2026-06-15: Youth at season start, Adult from that day. */
const turnsEighteen = (overrides: Partial<Member> = {}) => member("ella", "2008-06-15", "YOUTH", overrides);
/** Turns 10 on 2026-06-15: an exempt Child at season start, a Youth from that day. */
const turnsTen = (overrides: Partial<Member> = {}) => member("tom", "2016-06-15", "CHILD", overrides);
/** Nothing places the member in the season: no assignment and no subscription row. */
const NO_SEASON_RECORD = { seasonalMembershipAssignments: [], subscriptions: [] } satisfies Partial<Member>;

type Fee = { id: string; amountCents: number; billingBasis: "PER_MEMBER" | "PER_FAMILY" | "NO_INVOICE" };
/** By tier; FLAT is the type's fee for every tier without its own. */
let fees: Partial<Record<AgeTier | "FLAT", Fee>>;
const tierOfFee = (id: string) => (id === "fee-FLAT" ? null : id.replace("fee-", "") as AgeTier);
const feeRow = (tier: AgeTier | null) => {
  const fee = (tier && fees[tier]) ?? fees.FLAT;
  return fee ? { ...fee, ageTier: tierOfFee(fee.id) } : null;
};
/** A stored charge whose fee an officer has since deleted. */
const DELETED_FEE = "fee-DELETED";

/** The season charge this app already holds for a member, as the planner reads it. */
type StoredRow = {
  id: string;
  memberId: string;
  status?: string;
  chargeCoverage: Array<{
    charge: {
      appOnly?: boolean;
      billingBasis: string;
      membershipTypeId: string | null;
      membershipAnnualFeeId: string | null;
      annualAmountCents: number;
      coveredMonths: number;
      decisionDate: Date;
      prorationRule: string;
      _count: { coverage: number };
    };
  }>;
  ageUpAdjustments: Array<{ ageUpDate: Date; kind: "TOP_UP" | "CREDIT"; status: string; seasonCharge: { status: string } }>;
};
/** An adjustment already raised, measured from a season charge in `seasonChargeStatus`. */
const raised = (ageUpDate: string, kind: "TOP_UP" | "CREDIT", status: string, seasonChargeStatus = "EMAILED") =>
  ({ ageUpDate: day(ageUpDate), kind, status, seasonCharge: { status: seasonChargeStatus } });
let stored: StoredRow[];

function seasonRow(memberId: string, charge: Partial<StoredRow["chargeCoverage"][number]["charge"]> | null, adjustments: StoredRow["ageUpAdjustments"] = []): StoredRow {
  return {
    id: `subscription-${memberId}`,
    memberId,
    chargeCoverage: charge === null ? [] : [{
      charge: {
        billingBasis: "PER_MEMBER",
        membershipTypeId: FULL.id,
        membershipAnnualFeeId: "fee-YOUTH",
        annualAmountCents: 6_000,
        coveredMonths: 12,
        decisionDate: day("2026-04-10"),
        prorationRule: "NONE",
        _count: { coverage: 1 },
        ...charge,
      },
    }],
    ageUpAdjustments: adjustments,
  };
}

/** A season entry this run is about to raise for the member alone. */
function entryFor(memberId: string, annualAmountCents: number, overrides: Record<string, unknown> = {}) {
  return {
    billingBasis: "PER_MEMBER",
    membershipTypeId: FULL.id,
    coveredMembers: [{ id: memberId }],
    annualAmountCents,
    coveredMonths: 12,
    ...overrides,
  } as unknown as SubscriptionBillingPlanEntry;
}

function planner(options: {
  yearEndMonth?: number;
  settings?: SubscriptionLiabilitySettings;
  decisionDate?: string;
  scoped?: boolean;
  xeroInvoicingOff?: boolean;
  ageTierSettings?: AgeTierSettingData[];
} = {}) {
  const warnings: AgeUpWarning[] = [];
  const db = {
    clubTimeSettings: { findUnique: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) },
    memberSubscription: {
      findMany: vi.fn(async (args: { where: { memberId: { in: string[] } } }) =>
        stored.filter((row) => args.where.memberId.in.includes(row.memberId))),
    },
    membershipAnnualFee: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        args.where.id.in.filter((id) => id !== DELETED_FEE).map((id) => ({ id, ageTier: tierOfFee(id) }))),
    },
  };
  const built = createAgeUpPlanner({
    db: db as unknown as Prisma.TransactionClient,
    seasonYear: SEASON,
    decisionDate: day(options.decisionDate ?? "2026-07-01"),
    yearEndMonth: options.yearEndMonth ?? 3,
    rule: liabilityRuleFor("billing", options.settings ?? AGE_TODAY),
    scoped: options.scoped ?? false,
    xeroInvoicingOff: options.xeroInvoicingOff ?? false,
    ageTierSettings: async () => options.ageTierSettings ?? AGE_TIER_DEFAULTS,
    feeFor: async (_typeId, tier) => feeRow(tier) as never,
    warn: (warning) => warnings.push(warning),
  });
  const plan = (members: Member[], entries: SubscriptionBillingPlanEntry[] = []) =>
    built.planAdjustments({ members, entries, membershipTypeOf: (one) => one.type });
  return { built, plan, warnings, db };
}

beforeEach(() => {
  vi.clearAllMocks();
  fees = {
    YOUTH: { id: "fee-YOUTH", amountCents: 6_000, billingBasis: "PER_MEMBER" },
    ADULT: { id: "fee-ADULT", amountCents: 12_000, billingBasis: "PER_MEMBER" },
  };
  stored = [];
  mocks.effectiveFee.mockImplementation(async ({ ageTier }: { ageTier: AgeTier | null }) =>
    feeRow(ageTier));
  mocks.mapping.mockResolvedValue({ code: "200", itemCode: "SUB", codeExplicitlyConfigured: true });
});

describe("the rule the season charge is billed by (INV-MONEY-051)", () => {
  it("is the season-start age under \"Age today\", and the club's own rule otherwise", () => {
    const ageToday = liabilityRuleFor("billing", AGE_TODAY);
    expect(seasonChargeLiabilityRule(ageToday)).toEqual({ ...ageToday, ageSource: "SEASON_START" });
    const seasonEnd = liabilityRuleFor("billing", { ...AGE_TODAY, liabilityAgeSource: "SEASON_END" });
    expect(seasonChargeLiabilityRule(seasonEnd)).toBe(seasonEnd);
  });
});

describe("a member who ages into owing: the part-season charge (INV-MONEY-051)", () => {
  it("is priced at the new tier and decided on the birthday", async () => {
    const { built, warnings } = planner();

    expect(await built.partSeasonCharge(turnsTen(), FULL)).toEqual({
      feeTier: "YOUTH",
      decisionDate: day("2026-06-15"),
    });
    expect(warnings).toEqual([]);
  });

  it("is raised, with a warning to check the Joined Date, for a member added after the birthday with none", async () => {
    // Exempt at season start, 10 on 15 June, added on 1 February with no
    // Joined Date: counted from June (10 months) unless the date is filled in.
    const { built, warnings } = planner({ decisionDate: "2027-02-01" });

    const addedLater = turnsTen({ createdAt: new Date("2027-02-01T03:00:00.000Z"), ...NO_SEASON_RECORD });
    expect(await built.partSeasonCharge(addedLater, FULL))
      .toEqual({ feeTier: "YOUTH", decisionDate: day("2026-06-15") });
    expect(warnings).toEqual([expect.objectContaining({
      kind: "check-joined-date",
      memberId: "tom",
      message: expect.stringContaining("have no Joined Date"),
    })]);
  });

  it("says nothing of the Joined Date when it is filled in, or the member was added before the birthday", async () => {
    const filledIn = planner({ decisionDate: "2027-02-01" });
    // Joined in February: the age-up is that day, and the warning has nothing to add.
    await filledIn.built.partSeasonCharge(
      turnsTen({ createdAt: day("2027-02-01"), joinedDate: day("2027-02-01") }), FULL);
    expect(filledIn.warnings).toEqual([]);

    const addedEarlier = planner({ decisionDate: "2027-02-01" });
    await addedEarlier.built.partSeasonCharge(turnsTen({ createdAt: day("2026-06-13"), ...NO_SEASON_RECORD }), FULL);
    expect(addedEarlier.warnings).toEqual([]);
  });

  it("bills a long-standing member from the birthday and says nothing of their old Joined Date", async () => {
    // A member since 2015, exempt at season start and a Youth from 15 June.
    // Their assignment was rolled forward in March; the season row was made
    // at 09:00 on 1 April in the club's zone, the season's first day.
    const { built, warnings } = planner({ decisionDate: "2027-02-01" });
    const continuous = turnsTen({
      joinedDate: day("2015-05-01"),
      subscriptions: [{ createdAt: new Date("2026-03-31T20:00:00.000Z") }],
    });

    expect(await built.partSeasonCharge(continuous, FULL))
      .toEqual({ feeTier: "YOUTH", decisionDate: day("2026-06-15") });
    expect(warnings).toEqual([]);
  });

  it("bills a rejoined member from the day they were mapped to the season, not the birthday", async () => {
    // Rejoined after the birthday, keeping a 2015 Joined Date. The approval
    // that mapped them wrote their season row at 10:30 on 3 September in the
    // club's zone (2 September in UTC): 7 months, not the birthday's 10.
    const { built, warnings } = planner({ decisionDate: "2027-02-01" });
    const rejoined = turnsTen({
      joinedDate: day("2015-05-01"),
      seasonalMembershipAssignments: [],
      subscriptions: [{ createdAt: new Date("2026-09-02T22:30:00.000Z") }],
    });

    expect(await built.partSeasonCharge(rejoined, FULL))
      .toEqual({ feeTier: "YOUTH", decisionDate: day("2026-09-03") });
    expect(warnings).toEqual([]);
  });

  it("takes the earlier of the assignment and the season row as the day they came into the season", async () => {
    // Mapped in September, and given a membership type by hand in November.
    const mappedThenAssigned = turnsTen({
      seasonalMembershipAssignments: [{ createdAt: new Date("2026-11-20T01:00:00.000Z"), subscriptionCategory: null }],
      subscriptions: [{ createdAt: new Date("2026-09-02T22:30:00.000Z") }],
    });
    expect(await planner({ decisionDate: "2027-02-01" }).built.partSeasonCharge(mappedThenAssigned, FULL))
      .toMatchObject({ decisionDate: day("2026-09-03") });

    // A member all season whose assignment was only rolled forward in August.
    const lateRollForward = turnsTen({
      seasonalMembershipAssignments: [{ createdAt: new Date("2026-08-10T01:00:00.000Z"), subscriptionCategory: null }],
      subscriptions: [{ createdAt: day("2026-03-20") }],
    });
    expect(await planner({ decisionDate: "2027-02-01" }).built.partSeasonCharge(lateRollForward, FULL))
      .toMatchObject({ decisionDate: day("2026-06-15") });

    // Given a membership type in August with no season row yet: the assignment alone dates it.
    const assignedOnly = turnsTen({
      seasonalMembershipAssignments: [{ createdAt: new Date("2026-08-10T01:00:00.000Z"), subscriptionCategory: null }],
      subscriptions: [],
    });
    expect(await planner({ decisionDate: "2027-02-01" }).built.partSeasonCharge(assignedOnly, FULL))
      .toMatchObject({ decisionDate: day("2026-08-10") });
  });

  it("keeps a Joined Date on the season's first day over a later season record", async () => {
    const { built, warnings } = planner({ decisionDate: "2027-02-01" });
    const joinedOnTheFirstDay = turnsTen({
      joinedDate: day("2026-04-01"),
      seasonalMembershipAssignments: [],
      subscriptions: [{ createdAt: new Date("2026-09-02T22:30:00.000Z") }],
    });

    expect(await built.partSeasonCharge(joinedOnTheFirstDay, FULL))
      .toEqual({ feeTier: "YOUTH", decisionDate: day("2026-06-15") });
    expect(warnings).toEqual([]);
  });

  it("warns to check an old Joined Date only when nothing places the member in the season", async () => {
    // Season 2026 starts on 1 April 2026 (year-end March).
    const { built, warnings } = planner({ decisionDate: "2027-02-01" });

    expect(await built.partSeasonCharge(turnsTen({ joinedDate: day("2015-05-01"), ...NO_SEASON_RECORD }), FULL))
      .toEqual({ feeTier: "YOUTH", decisionDate: day("2026-06-15") });
    expect(warnings).toEqual([expect.objectContaining({
      kind: "check-joined-date",
      memberId: "tom",
      message: "Tom Member's age group changed from Child to Youth on 2026-06-15, but their Joined Date (2015-05-01) is before this season and they have no membership record for this season, so it is counted from that day. If they joined or rejoined later, set their Joined Date to that day and preview again before confirming.",
    })]);

    const dayBefore = planner({ decisionDate: "2027-02-01" });
    await dayBefore.built.partSeasonCharge(turnsTen({ joinedDate: day("2026-03-31"), ...NO_SEASON_RECORD }), FULL);
    expect(dayBefore.warnings).toEqual([expect.objectContaining({ kind: "check-joined-date" })]);

    const onTheFirstDay = planner({ decisionDate: "2027-02-01" });
    await onTheFirstDay.built.partSeasonCharge(turnsTen({ joinedDate: day("2026-04-01"), ...NO_SEASON_RECORD }), FULL);
    expect(onTheFirstDay.warnings).toEqual([]);
  });

  it("is not raised before the birthday, and is raised on the day itself", async () => {
    expect(await planner({ decisionDate: "2026-06-14" }).built.partSeasonCharge(turnsTen(), FULL)).toBeNull();
    expect(await planner({ decisionDate: "2026-06-15" }).built.partSeasonCharge(turnsTen(), FULL)).not.toBeNull();
  });

  it("is decided on the join date for a member who joined after their birthday", async () => {
    // The Joined Date is the officer's own answer: a later season row does not move it.
    const joinedLater = turnsTen({
      joinedDate: day("2026-09-03"),
      subscriptions: [{ createdAt: new Date("2026-10-10T01:00:00.000Z") }],
      seasonalMembershipAssignments: [],
    });

    expect(await planner({ decisionDate: "2026-10-01" }).built.partSeasonCharge(joinedLater, FULL))
      .toMatchObject({ decisionDate: day("2026-09-03") });
  });

  it("prices a type that always requires a subscription by the member's stored tier", async () => {
    const required: TypeRef = { ...FULL, id: "type-required", subscriptionBehavior: "REQUIRED" };

    expect(await planner().built.partSeasonCharge(turnsTen(), required)).toMatchObject({ feeTier: "CHILD" });
  });

  it("is not raised for a member who already owed at the season's start", async () => {
    expect(await planner().built.partSeasonCharge(turnsEighteen(), FULL)).toBeNull();
  });

  it("is not raised by a membership approval, which bills only its own members", async () => {
    expect(await planner({ scoped: true }).built.partSeasonCharge(turnsTen(), FULL)).toBeNull();
  });

  it("is not raised under any other age source", async () => {
    const seasonStart = { ...AGE_TODAY, liabilityAgeSource: "SEASON_START" } as const;
    expect(await planner({ settings: seasonStart }).built.partSeasonCharge(turnsTen(), FULL)).toBeNull();
  });

  it("warns instead when the new tier's fee is billed to the family on one invoice", async () => {
    fees.YOUTH = { id: "fee-YOUTH", amountCents: 6_000, billingBasis: "PER_FAMILY" };
    const { built, plan, warnings } = planner();
    const tom = turnsTen();

    expect(await built.partSeasonCharge(tom, FULL)).toBeNull();

    expect(warnings).toEqual([expect.objectContaining({
      memberId: "tom",
      membershipTypeId: FULL.id,
      message: "Tom Member's age group changed from Child to Youth on 2026-06-15, but their membership fee is billed to their family on one invoice. Settle the age-group change in Xero.",
      context: { memberName: "Tom Member", ageUpDate: "2026-06-15", fromAgeTier: "CHILD", toAgeTier: "YOUTH" },
    })]);
    // Warned once: the adjustments pass does not name them a second time.
    expect(await plan([tom])).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

describe("a part-season charge already raised (ALP-1330)", () => {
  const birthday = day("2026-06-15");

  it("was priced at the tier the charge being raised is, whoever the run is scoped to", async () => {
    const whole = planner();
    expect(await whole.built.partSeasonTierOn(turnsTen(), FULL, birthday)).toBe("YOUTH");
    expect((await whole.built.partSeasonCharge(turnsTen(), FULL))?.feeTier).toBe("YOUTH");
    expect(await planner({ scoped: true }).built.partSeasonTierOn(turnsTen(), FULL, birthday)).toBe("YOUTH");
    // A type that always requires a subscription is priced by the stored tier.
    const required: TypeRef = { ...FULL, subscriptionBehavior: "REQUIRED" };
    expect(await whole.built.partSeasonTierOn(turnsTen({ ageTier: "ADULT" }), required, birthday)).toBe("ADULT");
  });

  it("is not one when it was decided before the birthday, or the member owed at the season's start", async () => {
    const { built } = planner();
    expect(await built.partSeasonTierOn(turnsTen(), FULL, day("2026-06-14"))).toBeNull();
    expect(await built.partSeasonTierOn(turnsEighteen(), FULL, birthday)).toBeNull();
    expect(await built.partSeasonTierOn(turnsTen({ dateOfBirth: null }), FULL, birthday)).toBeNull();
  });

  it.each(["SEASON_START", "SEASON_END", "NOT_CHOSEN"] as const)("is not one under %s", async (liabilityAgeSource) => {
    const { built } = planner({ settings: { ...AGE_TODAY, liabilityAgeSource } });
    expect(await built.partSeasonTierOn(turnsTen(), FULL, birthday)).toBeNull();
  });

  it.each(["CHILD", "YOUTH"] as const)("is not one when the %s fee is billed to the family, and nothing is said of it", async (tier) => {
    fees[tier] = { id: `fee-${tier}`, amountCents: 20_000, billingBasis: "PER_FAMILY" };
    const { built, warnings } = planner();
    expect(await built.partSeasonTierOn(turnsTen(), FULL, birthday)).toBeNull();
    expect(warnings).toEqual([]);
  });

  it.each([["has gone", null], ["sends no invoice", "NO_INVOICE"]] as const)("is not one when the new tier's fee %s", async (_what, billingBasis) => {
    if (billingBasis) fees.YOUTH = { id: "fee-YOUTH", amountCents: 0, billingBasis };
    else delete fees.YOUTH;
    expect(await planner().built.partSeasonTierOn(turnsTen(), FULL, birthday)).toBeNull();
  });

  it("settles nothing: the run still names a member it bills nothing for", async () => {
    stored = [seasonRow("tom", { billingBasis: "PER_FAMILY", decisionDate: day("2026-04-10") })];
    const { built, plan, warnings } = planner();

    await built.partSeasonTierOn(turnsTen(), FULL, birthday);
    await plan([turnsTen()]);

    expect(warnings).toEqual([expect.objectContaining({ kind: "settle-in-xero", memberId: "tom" })]);
  });
});

describe("a member who moves to a dearer tier: the top-up (INV-MONEY-052)", () => {
  it("does not top up a June birthday that preceded a July season", async () => {
    const { plan } = planner({ yearEndMonth: 6 });
    expect(await plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
  });

  const expectedTopUp: SubscriptionBillingAgeUpAdjustment = {
    key: "2026:age-up:ella:2026-06-15",
    kind: "TOP_UP",
    seasonYear: SEASON,
    memberId: "ella",
    memberName: "Ella Member",
    ageUpDate: "2026-06-15",
    fromAgeTier: "YOUTH",
    toAgeTier: "ADULT",
    coveredMonths: 10,
    fromAnnualCents: 6_000,
    toAnnualCents: 12_000,
    // (12000 - 6000) x 10 / 12.
    amountCents: 5_000,
    description: "Full membership 2026 - 2027 (10 months) — age group change, Youth to Adult",
    membershipTypeId: FULL.id,
    membershipTypeKey: "FULL",
    membershipTypeName: "Full",
    recipient: { id: "ella", name: "Ella Member", email: "ella@example.test" },
    xeroAccountCode: "200",
    xeroItemCode: "SUB",
  };

  it("is the fee difference for the months left, measured from the season charge this run raises", async () => {
    const { plan, warnings } = planner();

    expect(await plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([expectedTopUp]);
    expect(warnings).toEqual([]);
  });

  it("says nothing of an old Joined Date for a member the season's run billed", async () => {
    const { plan, warnings } = planner();

    expect(await plan([turnsEighteen({ joinedDate: day("2015-05-01") })], [entryFor("ella", 6_000)])).toEqual([expectedTopUp]);
    expect(warnings).toEqual([]);
  });

  it("is measured from the season charge already raised, at the new tier's fee on the day that charge was priced", async () => {
    stored = [seasonRow("ella", { annualAmountCents: 6_000, decisionDate: day("2026-04-10") })];
    const { plan, db } = planner();

    expect(await plan([turnsEighteen()])).toEqual([expectedTopUp]);

    // A fee-schedule change since April is not billed as an age-up.
    expect(mocks.effectiveFee).toHaveBeenCalledWith(
      { membershipTypeId: FULL.id, ageTier: "ADULT" },
      day("2026-04-10"),
      db,
    );
  });

  it("covers no more months than the season charge billed, for a member approved after their birthday", async () => {
    // Approved in September: the season charge billed Youth for seven months,
    // so the difference is owed for those seven, not the ten since June.
    stored = [seasonRow("ella", { coveredMonths: 7, decisionDate: day("2026-09-05") })];
    const [stored7] = await planner({ decisionDate: "2026-10-01" }).plan([turnsEighteen()]);
    expect(stored7).toMatchObject({
      kind: "TOP_UP",
      coveredMonths: 7,
      amountCents: Math.round((expectedTopUp.toAnnualCents - expectedTopUp.fromAnnualCents) * 7 / 12),
      description: expect.stringContaining("(7 months)"),
    });

    // The same when this run raises the part-season charge itself.
    stored = [];
    const [inRun] = await planner({ decisionDate: "2026-09-05" })
      .plan([turnsEighteen()], [entryFor("ella", 6_000, { coveredMonths: 7 })]);
    expect(inRun).toMatchObject({ coveredMonths: 7, amountCents: stored7!.amountCents });
  });

  it("rounds half a cent up", async () => {
    // (12001 - 6000) x 10 / 12 = 5000.83.
    fees.ADULT = { id: "fee-ADULT", amountCents: 12_001, billingBasis: "PER_MEMBER" };
    const [topUp] = await planner().plan([turnsEighteen()], [entryFor("ella", 6_000)]);
    expect(topUp).toMatchObject({ amountCents: 5_001 });

    // (12007 - 6000) x 1 / 12 = 500.58, for a birthday in the season's last month.
    fees.ADULT = { id: "fee-ADULT", amountCents: 12_007, billingBasis: "PER_MEMBER" };
    const march = member("ella", "2009-03-20", "YOUTH");
    const [late] = await planner({ decisionDate: "2027-03-25" }).plan([march], [entryFor("ella", 6_000)]);
    expect(late).toMatchObject({ coveredMonths: 1, amountCents: 501 });
  });

  it("is not raised before the birthday", async () => {
    expect(await planner({ decisionDate: "2026-06-14" }).plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
  });

  it("is not raised when both tiers cost the same", async () => {
    fees.ADULT = { id: "fee-ADULT", amountCents: 6_000, billingBasis: "PER_MEMBER" };
    const { plan, warnings } = planner();

    expect(await plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("is not raised for a type whose price does not follow age", async () => {
    const required: TypeRef = { ...FULL, id: "type-required", subscriptionBehavior: "REQUIRED" };
    const ella = turnsEighteen({ type: required });

    expect(await planner().plan([ella], [entryFor("ella", 6_000, { membershipTypeId: required.id })])).toEqual([]);
  });

  it("is not raised by a membership approval or under another age source", async () => {
    expect(await planner({ scoped: true }).plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
    const seasonEnd = { ...AGE_TODAY, liabilityAgeSource: "SEASON_END" } as const;
    expect(await planner({ settings: seasonEnd }).plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
  });

  it("is withheld, like every invoice, while the subscription income account is not mapped", async () => {
    mocks.mapping.mockResolvedValue({ code: "200", itemCode: null, codeExplicitlyConfigured: false });

    expect(await planner().plan([turnsEighteen()], [entryFor("ella", 6_000)])).toEqual([]);
  });

  it("is listed without an account, and without reading the mapping, in the read-only view while Xero is off", async () => {
    const [topUp] = await planner({ xeroInvoicingOff: true }).plan([turnsEighteen()], [entryFor("ella", 6_000)]);

    expect(topUp).toMatchObject({ kind: "TOP_UP", amountCents: 5_000, xeroAccountCode: null, xeroItemCode: null });
    expect(mocks.mapping).not.toHaveBeenCalled();
  });

  it("lists several members in key order, which the confirmation token depends on", async () => {
    const zoe = member("zoe", "2008-05-02", "YOUTH");
    const adam = member("adam", "2008-06-20", "YOUTH");

    const planned = await planner().plan([zoe, adam], [entryFor("zoe", 6_000), entryFor("adam", 6_000)]);

    expect(planned.map((item) => item.key)).toEqual(["2026:age-up:adam:2026-06-20", "2026:age-up:zoe:2026-05-02"]);
    // May leaves eleven months, June ten.
    expect(planned.map((item) => item.amountCents)).toEqual([5_000, 5_500]);
  });
});

describe("a member who moves to a cheaper tier, or out of owing: the credit (INV-MONEY-053)", () => {
  it("is the fee difference for the months left when the new tier is cheaper", async () => {
    fees = {
      YOUTH: { id: "fee-YOUTH", amountCents: 9_000, billingBasis: "PER_MEMBER" },
      ADULT: { id: "fee-ADULT", amountCents: 6_000, billingBasis: "PER_MEMBER" },
    };

    const [credit] = await planner().plan([turnsEighteen()], [entryFor("ella", 9_000)]);

    expect(credit).toMatchObject({
      kind: "CREDIT",
      fromAnnualCents: 9_000,
      toAnnualCents: 6_000,
      coveredMonths: 10,
      // (9000 - 6000) x 10 / 12, as a positive amount.
      amountCents: 2_500,
      description: "Full membership 2026 - 2027 (10 months) — age group change credit, Youth to Adult",
      // A credit is not an invoice line of this app's.
      xeroAccountCode: null,
      xeroItemCode: null,
    });
  });

  it("waits for an app-only season charge to be paid, and does not send the officer to Xero for it (#4519)", async () => {
    fees = { YOUTH: { id: "fee-YOUTH", amountCents: 6_000, billingBasis: "PER_MEMBER" }, ADULT: { id: "fee-ADULT", amountCents: 3_000, billingBasis: "PER_MEMBER" } };
    const row = { ...seasonRow("ella", { appOnly: true }), status: "NOT_INVOICED" };
    stored = [row];
    const unpaid = planner({ xeroInvoicingOff: true });
    expect(await unpaid.plan([turnsEighteen()])).toEqual([]);
    expect(unpaid.warnings.map((warning) => warning.message)).toEqual([expect.stringMatching(/billed in the app only and is not paid\. Once they have paid, mark it paid\./)]);
    expect(unpaid.warnings[0]!.message).not.toContain("in Xero");
    stored = [{ ...row, status: "PAID" }];
    expect(await planner().plan([turnsEighteen()])).toMatchObject([{ kind: "CREDIT", amountCents: 2_500 }]);
  });

  it("is the whole fee for the months left when the new tier owes nothing", async () => {
    // A club whose adults do not owe a subscription.
    const adultsExempt = AGE_TIER_DEFAULTS.map((tier) =>
      tier.tier === "ADULT" ? { ...tier, subscriptionRequiredForBooking: false } : tier);
    const { plan } = planner({ ageTierSettings: adultsExempt });

    const [credit] = await plan([turnsEighteen()], [entryFor("ella", 6_000)]);

    expect(credit).toMatchObject({ kind: "CREDIT", fromAnnualCents: 6_000, toAnnualCents: 0, amountCents: 5_000 });
    // No fee is looked up for a tier that owes nothing.
    expect(mocks.effectiveFee).not.toHaveBeenCalled();
  });

  it("is the mirror image of the top-up, to the cent", async () => {
    fees = {
      YOUTH: { id: "fee-YOUTH", amountCents: 12_001, billingBasis: "PER_MEMBER" },
      ADULT: { id: "fee-ADULT", amountCents: 6_000, billingBasis: "PER_MEMBER" },
    };

    const [credit] = await planner().plan([turnsEighteen()], [entryFor("ella", 12_001)]);

    expect(credit).toMatchObject({ kind: "CREDIT", amountCents: 5_001 });
  });
});

describe("an age-up is settled once (INV-MONEY-052)", () => {
  it.each(["PENDING", "CREDITED_ON_INVOICE", "CREDITED_TO_ACCOUNT"])(
    "raises nothing, and says nothing, when its adjustment already exists (%s)",
    async (status) => {
      stored = [seasonRow("ella", {}, [raised("2026-06-15", "TOP_UP", status)])];
      const { plan, warnings } = planner();

      expect(await plan([turnsEighteen()])).toEqual([]);
      expect(warnings).toEqual([]);
    },
  );

  it("does not raise a voided top-up again, and tells the officer why", async () => {
    stored = [seasonRow("ella", {}, [raised("2026-06-15", "TOP_UP", "VOIDED")])];
    const { plan, warnings } = planner();

    expect(await plan([turnsEighteen()])).toEqual([]);
    expect(warnings).toEqual([expect.objectContaining({
      memberId: "ella",
      message: expect.stringContaining("its top-up invoice was voided in Xero, so it is not raised again"),
    })]);
  });

  it.each([
    ["TOP_UP", "a top-up was already raised this season for an age-group change on 2026-05-01, so a second is not raised"],
    ["CREDIT", "a credit was already raised this season for an age-group change on 2026-05-01, so a second is not raised"],
  ] as const)(
    "raises no second %s when a corrected date of birth moves the age-up day, and tells the officer why",
    async (kind, why) => {
      stored = [seasonRow("ella", {}, [raised("2026-05-01", kind, "PENDING")])];
      const { plan, warnings } = planner();

      expect(await plan([turnsEighteen()])).toEqual([]);
      expect(warnings).toEqual([expect.objectContaining({ memberId: "ella", message: expect.stringContaining(why) })]);
    },
  );

  it.each(["TOP_UP", "CREDIT"] as const)(
    "names a %s whose season charge was voided, for settlement in Xero, and raises nothing",
    async (kind) => {
      stored = [seasonRow("ella", {}, [raised("2026-06-15", kind, "PENDING", "VOIDED")])];
      const { plan, warnings } = planner();

      expect(await plan([turnsEighteen()])).toEqual([]);
      expect(warnings).toEqual([expect.objectContaining({
        kind: "settle-in-xero",
        memberId: "ella",
        message: expect.stringContaining(`the season invoice its ${kind === "TOP_UP" ? "top-up" : "credit"} was measured from was voided in Xero`),
      })]);
    },
  );

  it("raises nothing more for a member this run bills a part-season charge", async () => {
    const { built, plan, warnings, db } = planner();
    const tom = turnsTen();
    await built.partSeasonCharge(tom, FULL);

    expect(await plan([tom], [entryFor("tom", 6_000)])).toEqual([]);
    expect(db.memberSubscription.findMany).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("raises nothing more for a member whose part-season charge was billed by an earlier run", async () => {
    // Covered already, so the main loop never asks about them; the stored
    // charge was decided on the birthday, which is what makes it part-season.
    stored = [seasonRow("tom", { decisionDate: day("2026-06-15") })];
    const { plan, warnings } = planner();

    expect(await plan([turnsTen()])).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

/**
 * A run bills a member a part-season charge, and a later run finds the charge
 * covering them (ALP-1344). Both runs work out the day they joined from the
 * same records, so the later one knows the charge for what it is.
 */
describe("a later run recognises the part-season charge an earlier one raised (INV-MONEY-051)", () => {
  /** Made at 09:00 on 3 September in the club's zone, still 2 September in UTC. */
  const THIRD_OF_SEPTEMBER = new Date("2026-09-02T21:00:00.000Z");
  /** When the first run was confirmed, which writes a season row for a member with none. */
  const CONFIRMED = new Date("2026-10-01T02:00:00.000Z");
  const assignedIn = (createdAt: Date) => ({ seasonalMembershipAssignments: [{ createdAt, subscriptionCategory: null }] });
  /** Tom, first given a membership type for the season after his birthday. */
  const assignedAfterBirthday = (overrides: Partial<Member> = {}) => turnsTen({ ...assignedIn(THIRD_OF_SEPTEMBER), ...overrides });

  /** Bill `tom` on 1 October and store the charge and season row the confirm writes. */
  async function billed(tom: Member): Promise<{ later: Member; decidedOn: Date }> {
    const charge = await planner({ decisionDate: "2026-10-01" }).built.partSeasonCharge(tom, tom.type);
    stored = [seasonRow(tom.id, { membershipAnnualFeeId: `fee-${charge!.feeTier}`, decisionDate: charge!.decisionDate, prorationRule: "REMAINING_MONTHS_INCLUSIVE" })];
    return {
      later: { ...tom, subscriptions: tom.subscriptions.length ? tom.subscriptions : [{ createdAt: CONFIRMED }] },
      decidedOn: charge!.decisionDate,
    };
  }

  async function laterWarnings(later: Member, decisionDate = "2026-11-01"): Promise<string[]> {
    const { plan, warnings } = planner({ decisionDate });
    expect(await plan([later])).toEqual([]);
    return warnings.map((warning) => warning.message);
  }

  it.each([
    ["no Joined Date and a first season record after their birthday", assignedAfterBirthday(), "2026-09-03"],
    ["a Joined Date before the season and a first season record after their birthday", assignedAfterBirthday({ joinedDate: day("2015-05-01") }), "2026-09-03"],
    ["a season row, not an assignment, as their first record", turnsTen({ joinedDate: day("2015-05-01"), seasonalMembershipAssignments: [], subscriptions: [{ createdAt: THIRD_OF_SEPTEMBER }] }), "2026-09-03"],
    ["a first season record before their birthday", turnsTen(), "2026-06-15"],
    ["a Joined Date in the season after their birthday", assignedAfterBirthday({ joinedDate: day("2026-08-20") }), "2026-08-20"],
    ["a Joined Date in the season before their birthday", assignedAfterBirthday({ joinedDate: day("2026-05-01") }), "2026-06-15"],
    // The confirm's own season row is their first record, made after the charge was dated.
    ["no season record until the run that billed them wrote one", turnsTen(NO_SEASON_RECORD), "2026-06-15"],
  ])("says nothing of a member with %s", async (_what, tom, expected) => {
    const { later, decidedOn } = await billed(tom);
    expect(decidedOn).toEqual(day(expected));
    expect(await laterWarnings(later)).toEqual([]);
  });

  it("knows it in a preview dated before the day they joined", async () => {
    const { later } = await billed(assignedAfterBirthday());
    expect(await laterWarnings(later, "2026-07-01")).toEqual([]);
  });

  it("knows one billed at a flat fee, while the new age group has none of its own", async () => {
    fees = { FLAT: { id: "fee-FLAT", amountCents: 6_000, billingBasis: "PER_MEMBER" } };
    const { later } = await billed(assignedAfterBirthday());
    stored[0]!.chargeCoverage[0]!.charge.membershipAnnualFeeId = "fee-FLAT";
    expect(await laterWarnings(later)).toEqual([]);
  });

  it("knows one billed at the new age group's own fee, after that fee has ended", async () => {
    const { later } = await billed(assignedAfterBirthday());
    delete fees.YOUTH;
    expect(await laterWarnings(later)).toEqual([]);
  });

  it("knows one whose new tier is billed no invoice", async () => {
    fees.YOUTH = { id: "fee-YOUTH", amountCents: 0, billingBasis: "NO_INVOICE" };
    const { later } = await billed(assignedAfterBirthday());
    stored[0]!.chargeCoverage[0]!.charge.billingBasis = "NO_INVOICE";
    expect(await laterWarnings(later)).toEqual([]);
  });

  it.each([
    ["a date of birth corrected to turn 10 after the day it was dated", { dateOfBirth: day("2016-10-05") }],
    ["a Joined Date filled in for another day", { joinedDate: day("2026-08-20") }],
    ["an earlier season record than the one it was dated from", assignedIn(day("2026-08-10"))],
    ["a move to another membership type", { type: { ...FULL, id: "type-other" } }],
  ] satisfies Array<[string, Partial<Member>]>)("still warns after %s", async (_what, changed) => {
    const { later } = await billed(assignedAfterBirthday());
    expect(await laterWarnings({ ...later, ...changed })).toEqual([
      expect.stringContaining("their season subscription is already on an invoice this app cannot add to"),
    ]);
  });

  // An approval makes the first season record and bills on that same day, so
  // the date alone would take each of these for the part-season charge.
  it.each([
    ["the family's charge", { billingBasis: "PER_FAMILY" }],
    ["a charge covering someone else too", { _count: { coverage: 2 } }],
    ["a charge for the whole season", { prorationRule: "NONE" }],
    ["a charge priced for the age group they left", { membershipAnnualFeeId: "fee-CHILD" }],
    ["a charge for another membership type", { membershipTypeId: "type-other" }],
    ["a flat charge, when the new age group has its own fee,", { membershipAnnualFeeId: "fee-FLAT" }],
    ["a charge whose fee has since been deleted", { membershipAnnualFeeId: DELETED_FEE }],
    ["a charge that names no fee", { membershipAnnualFeeId: null }],
  ])("still warns when %s was decided on the day of their first season record", async (_what, charge) => {
    const { later } = await billed(assignedAfterBirthday());
    Object.assign(stored[0]!.chargeCoverage[0]!.charge, charge);
    expect(await laterWarnings(later)).toEqual([
      expect.stringContaining("their season subscription is already on an invoice this app cannot add to"),
    ]);
  });

  it("still warns of a flat charge from when the new age group had its own fee, though that has ended", async () => {
    const { later } = await billed(assignedAfterBirthday());
    stored[0]!.chargeCoverage[0]!.charge.membershipAnnualFeeId = "fee-FLAT";
    const thatDay = feeRow("YOUTH");
    fees = { FLAT: { id: "fee-FLAT", amountCents: 0, billingBasis: "NO_INVOICE" } };
    mocks.effectiveFee.mockResolvedValue(thatDay);
    expect(await laterWarnings(later)).toHaveLength(1);
    expect(mocks.effectiveFee).toHaveBeenCalledWith({ membershipTypeId: FULL.id, ageTier: "YOUTH" }, day("2026-09-03"), expect.anything());
  });

  it("knows a flat charge dated before the club set up its fees", async () => {
    fees = { FLAT: { id: "fee-FLAT", amountCents: 6_000, billingBasis: "PER_MEMBER" } };
    const { later } = await billed(assignedAfterBirthday());
    stored[0]!.chargeCoverage[0]!.charge.membershipAnnualFeeId = "fee-FLAT";
    mocks.effectiveFee.mockResolvedValue(null);
    expect(await laterWarnings(later)).toEqual([]);
  });

  it("still warns when neither the charge's fee nor the new age group's exists any more", async () => {
    const { later } = await billed(assignedAfterBirthday());
    stored[0]!.chargeCoverage[0]!.charge.membershipAnnualFeeId = DELETED_FEE;
    delete fees.YOUTH;
    expect(await laterWarnings(later)).toHaveLength(1);
  });

  // A top-up or credit is still counted from the birthday, whatever day the
  // member's first season record was made.
  it.each([["TOP_UP", 12_000], ["CREDIT", 3_000]] as const)(
    "leaves a %s counted from the birthday, and one already raised alone",
    async (kind, adultFee) => {
      fees.ADULT = { id: "fee-ADULT", amountCents: adultFee, billingBasis: "PER_MEMBER" };
      const ella = turnsEighteen({ joinedDate: day("2015-05-01"), ...assignedIn(THIRD_OF_SEPTEMBER) });
      stored = [seasonRow("ella", {})];
      const { plan } = planner({ decisionDate: "2026-11-01" });
      expect(await plan([ella])).toEqual([expect.objectContaining({
        kind, ageUpDate: "2026-06-15", coveredMonths: 10, amountCents: Math.round(Math.abs(adultFee - 6_000) * 10 / 12),
      })]);

      stored = [seasonRow("ella", {}, [raised("2026-06-15", kind, "PENDING")])];
      expect(await laterWarnings(ella)).toEqual([]);
    },
  );
});

describe("a season charge this app cannot adjust is settled in Xero (the shared-invoice exception)", () => {
  const warned = async (members: Member[], entries: SubscriptionBillingPlanEntry[] = []) => {
    const { plan, warnings } = planner();
    expect(await plan(members, entries)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/Settle the age-group change in Xero\.$/);
    return warnings[0]!.message;
  };

  it("when the season charge is the family's", async () => {
    stored = [seasonRow("ella", { billingBasis: "PER_FAMILY", _count: { coverage: 3 } })];
    expect(await warned([turnsEighteen()])).toContain("their season subscription is on a shared or no-invoice charge");
  });

  it("when one per-member charge covers more than this member", async () => {
    stored = [seasonRow("ella", { _count: { coverage: 2 } })];
    expect(await warned([turnsEighteen()])).toContain("their season subscription is on a shared or no-invoice charge");
  });

  it("when the season charge is for another membership type", async () => {
    stored = [seasonRow("ella", { membershipTypeId: "type-other" })];
    expect(await warned([turnsEighteen()])).toContain("their season subscription is on a shared or no-invoice charge");
  });

  it("when the season charge was priced for a different age group than they started the season in", async () => {
    stored = [seasonRow("ella", { membershipAnnualFeeId: "fee-ADULT", annualAmountCents: 12_000 })];
    expect(await warned([turnsEighteen()])).toContain("their season subscription was priced for the Adult age group");
  });

  it("when nothing of this app's bills their season at all", async () => {
    // No stored charge and no entry: paid by hand, or on an older invoice.
    stored = [seasonRow("ella", null)];
    expect(await warned([turnsEighteen()])).toContain("their season subscription was not billed by this app");
  });

  it("when this run bills their season on the family's entry, not their own", async () => {
    const family = entryFor("ella", 20_000, { billingBasis: "PER_FAMILY", coveredMembers: [{ id: "ella" }, { id: "parent" }] });
    expect(await warned([turnsEighteen()], [family])).toContain("their season subscription was not billed by this app");
  });

  it("when the new tier's fee is billed to the family", async () => {
    fees.ADULT = { id: "fee-ADULT", amountCents: 12_000, billingBasis: "PER_FAMILY" };
    expect(await warned([turnsEighteen()], [entryFor("ella", 6_000)])).toContain("the Adult fee is not billed per member");
  });

  it("when the new tier has no fee", async () => {
    delete fees.ADULT;
    expect(await warned([turnsEighteen()], [entryFor("ella", 6_000)])).toContain("Full has no Adult fee");
  });

  it("when a member aged into owing but is already covered by a charge that is not their part-season one", async () => {
    stored = [seasonRow("tom", { decisionDate: day("2026-04-10") })];
    expect(await warned([turnsTen()])).toContain("their season subscription is already on an invoice this app cannot add to");
  });

  it("when a category charge covers a member who moved into owing", async () => {
    const inCategory = turnsTen({ seasonalMembershipAssignments: [{ createdAt: day("2026-03-01"), subscriptionCategory: { isActive: true } }] });
    expect(await warned([inCategory])).toContain("their subscription is a category charge shared with their family");
  });

  it("says nothing about a category member whose move does not change whether they owe", async () => {
    // A category fee is flat: Youth to Adult costs the same.
    const inCategory = turnsEighteen({ seasonalMembershipAssignments: [{ createdAt: day("2026-03-01"), subscriptionCategory: { isActive: true } }] });
    const { plan, warnings } = planner();

    expect(await plan([inCategory], [entryFor("ella", 6_000)])).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("still bills a member on a retired category by their own type", async () => {
    const retired = turnsEighteen({ seasonalMembershipAssignments: [{ createdAt: day("2026-03-01"), subscriptionCategory: { isActive: false } }] });

    expect(await planner().plan([retired], [entryFor("ella", 6_000)])).toHaveLength(1);
  });
});

/**
 * The confirm's writes, against a transaction double that records each call.
 * The duplicate-key and race behaviour on a real database is in
 * `subscription-age-up.realdb.test.ts`.
 */
describe("confirmAgeUpAdjustments", () => {
  const item = (overrides: Partial<SubscriptionBillingAgeUpAdjustment> = {}): SubscriptionBillingAgeUpAdjustment => ({
    key: "2026:age-up:ella:2026-06-15",
    kind: "TOP_UP",
    seasonYear: SEASON,
    memberId: "ella",
    memberName: "Ella Member",
    ageUpDate: "2026-06-15",
    fromAgeTier: "YOUTH",
    toAgeTier: "ADULT",
    coveredMonths: 10,
    fromAnnualCents: 6_000,
    toAnnualCents: 12_000,
    amountCents: 5_000,
    description: "Full membership 2026 - 2027 (10 months) — age group change, Youth to Adult",
    membershipTypeId: FULL.id,
    membershipTypeKey: "FULL",
    membershipTypeName: "Full",
    recipient: { id: "ella", name: "Ella Member", email: "ella@example.test" },
    xeroAccountCode: "200",
    xeroItemCode: "SUB",
    ...overrides,
  });

  it("totals top-ups and credits apart for the confirm's audit row and dialog", () => {
    expect(ageUpAdjustmentTotals([
      item(),
      item({ amountCents: 250 }),
      item({ kind: "CREDIT", amountCents: 4_000 }),
    ])).toEqual({ ageUpTopUpCents: 5_250, ageUpCreditCents: 4_000 });
    expect(ageUpAdjustmentTotals([])).toEqual({ ageUpTopUpCents: 0, ageUpCreditCents: 0 });
  });

  function transaction(existingAdjustment: { id: string } | null = null, seasonCover: { chargeId: string } | null = { chargeId: "charge-season" }) {
    const tx = {
      memberSubscription: { upsert: vi.fn(async () => ({ id: "subscription-ella" })) },
      membershipSubscriptionChargeCoverage: { findFirst: vi.fn(async () => seasonCover) },
      memberSubscriptionAgeUpAdjustment: {
        findUnique: vi.fn(async () => existingAdjustment),
        create: vi.fn(async () => ({ id: "adjustment-1" })),
      },
      membershipSubscriptionCharge: { findUnique: vi.fn(async (): Promise<{ id: string } | null> => null), upsert: vi.fn(async () => ({ id: "charge-top-up", createdAt: new Date("2026-07-01T00:00:00Z") })) },
    };
    return { tx, client: tx as unknown as Prisma.TransactionClient };
  }

  const confirm = (
    client: Prisma.TransactionClient,
    items: SubscriptionBillingAgeUpAdjustment[],
    yearEndMonth = 3,
  ) =>
    confirmAgeUpAdjustments(client, {
      preview: { ageUpAdjustments: items, dueDays: 30, yearEndMonth },
      source: "ANNUAL_BATCH",
      confirmedByMemberId: "officer-1",
      journal: TEST_JOURNAL as never,
    });

  it("ends a June club's top-up coverage on 30 June, whatever the process cache says (#5604)", async () => {
    // The persisted coverage end is the preview's resolved year-end, not the
    // cache's March, which a cold worker would still hold.
    const previous = getFinancialYearEndMonth();
    __setFinancialYearEndMonthForTesting(3);
    try {
      const { tx, client } = transaction();
      await confirm(client, [item()], 6);
      const charge = tx.membershipSubscriptionCharge.upsert.mock.calls[0]![0 as never] as unknown as {
        create: Record<string, unknown>;
      };
      expect(charge.create.coverageEnd).toEqual(day("2027-06-30"));
    } finally {
      __setFinancialYearEndMonthForTesting(previous);
    }
  });

  it("writes a top-up as a charge with one line and no coverage, links it, and queues its invoice", async () => {
    const { tx, client } = transaction();

    expect(await confirm(client, [item()])).toEqual(["charge-top-up"]);

    const key = ageUpTopUpChargeKey("subscription-ella");
    expect(tx.membershipSubscriptionCharge.upsert).toHaveBeenCalledTimes(1);
    const charge = tx.membershipSubscriptionCharge.upsert.mock.calls[0]![0 as never] as unknown as {
      where: unknown; update: unknown; create: Record<string, unknown>;
    };
    expect(charge.where).toEqual({ idempotencyKey: key });
    // A second confirm that reaches the upsert changes nothing on the charge.
    expect(charge.update).toEqual({});
    expect(charge.create).toMatchObject({
      idempotencyKey: key,
      seasonYear: SEASON,
      source: "ANNUAL_BATCH",
      status: "QUEUED",
      billingBasis: "PER_MEMBER",
      prorationRule: "REMAINING_MONTHS_INCLUSIVE",
      // The annual difference, and the part of it charged.
      annualAmountCents: 6_000,
      chargedAmountCents: 5_000,
      coveredMonths: 10,
      decisionDate: day("2026-06-15"),
      coverageStart: day("2026-06-01"),
      coverageEnd: day("2027-03-31"),
      recipientMemberId: "ella",
      recipientEmail: "ella@example.test",
      dueDays: 30,
      xeroAccountCode: "200",
      xeroItemCode: "SUB",
      invoiceReference: `MEMSUB-${key.slice(0, 24)}`,
      confirmedByMemberId: "officer-1",
      components: {
        create: [{
          label: "Age group change",
          description: "Full membership 2026 - 2027 (10 months) — age group change, Youth to Adult",
          annualAmountCents: 6_000,
          chargedAmountCents: 5_000,
          prorated: true,
          xeroAccountCode: "200",
          xeroItemCode: "SUB",
          sortOrder: 0,
        }],
      },
    });
    // The member's season row stays covered by their season charge alone.
    expect(charge.create).not.toHaveProperty("coverage");

    expect(tx.memberSubscriptionAgeUpAdjustment.create).toHaveBeenCalledWith({
      data: {
        memberSubscriptionId: "subscription-ella",
        seasonChargeId: "charge-season",
        memberId: "ella",
        seasonYear: SEASON,
        ageUpDate: day("2026-06-15"),
        kind: "TOP_UP",
        fromAgeTier: "YOUTH",
        toAgeTier: "ADULT",
        coveredMonths: 10,
        fromAnnualCents: 6_000,
        toAnnualCents: 12_000,
        amountCents: 5_000,
        description: "Full membership 2026 - 2027 (10 months) — age group change, Youth to Adult",
        chargeId: "charge-top-up",
      },
    });

    expect(mocks.startOperation).toHaveBeenCalledTimes(1);
    expect(mocks.startOperation).toHaveBeenCalledWith(expect.objectContaining({
      entityType: "INVOICE",
      localId: "charge-top-up",
      status: "PENDING",
      correlationKey: "membership-charge:charge-top-up:invoice-and-email:v1",
      idempotencyKey: "membership-charge:charge-top-up:invoice-and-email:v1",
      store: client,
    }));
  });

  it("writes a credit as an adjustment with one queued operation, and no charge", async () => {
    const { tx, client } = transaction();
    const credit = item({ kind: "CREDIT", fromAnnualCents: 9_000, toAnnualCents: 6_000, amountCents: 2_500, xeroAccountCode: null, xeroItemCode: null });

    expect(await confirm(client, [credit])).toEqual([]);

    expect(tx.membershipSubscriptionCharge.upsert).not.toHaveBeenCalled();
    expect(tx.memberSubscriptionAgeUpAdjustment.create).toHaveBeenCalledTimes(1);
    expect(tx.memberSubscriptionAgeUpAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "CREDIT", amountCents: 2_500, memberSubscriptionId: "subscription-ella", seasonChargeId: "charge-season" }),
      select: { id: true },
    });
    expect(tx.memberSubscriptionAgeUpAdjustment.create.mock.calls[0]![0 as never]).not.toHaveProperty("data.chargeId");
    expect(mocks.startOperation).toHaveBeenCalledTimes(1);
    expect(mocks.startOperation).toHaveBeenCalledWith({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "MemberSubscriptionAgeUpAdjustment",
      localId: "adjustment-1",
      queueType: "AGE_UP_CREDIT",
      requestPayload: { queueType: "AGE_UP_CREDIT", adjustmentId: "adjustment-1" },
      status: "PENDING",
      idempotencyKey: ageUpCreditIdempotencyKey("adjustment-1"),
      correlationKey: ageUpCreditIdempotencyKey("adjustment-1"),
      createdByMemberId: "officer-1",
      store: client,
    });
  });

  it.each(["TOP_UP", "CREDIT"] as const)(
    "writes and queues nothing for a %s whose adjustment already exists",
    async (kind) => {
      const { tx, client } = transaction({ id: "adjustment-earlier" });

      expect(await confirm(client, [item({ kind })])).toEqual([]);

      expect(tx.memberSubscriptionAgeUpAdjustment.findUnique).toHaveBeenCalledWith({
        where: { memberSubscriptionId: "subscription-ella" },
        select: { id: true },
      });
      expect(tx.memberSubscriptionAgeUpAdjustment.create).not.toHaveBeenCalled();
      expect(tx.membershipSubscriptionCharge.upsert).not.toHaveBeenCalled();
      expect(mocks.startOperation).not.toHaveBeenCalled();
    },
  );

  it.each(["TOP_UP", "CREDIT"] as const)(
    "ties a %s to the season charge whose active claim covers the member, and refuses one with none",
    async (kind) => {
      const covered = transaction();
      await confirm(covered.client, [item({ kind })]);
      expect(covered.tx.membershipSubscriptionChargeCoverage.findFirst).toHaveBeenCalledWith({
        where: { subscriptionId: "subscription-ella", releasedAt: null },
        select: { chargeId: true },
      });

      const { tx, client } = transaction(null, null);
      await expect(confirm(client, [item({ kind })])).rejects.toThrow("no season charge covering the member");
      expect(tx.memberSubscriptionAgeUpAdjustment.create).not.toHaveBeenCalled();
      expect(tx.membershipSubscriptionCharge.upsert).not.toHaveBeenCalled();
    },
  );

  it("refuses a top-up with no Xero account rather than queue an invoice that cannot be raised", async () => {
    const { tx, client } = transaction();

    await expect(confirm(client, [item({ xeroAccountCode: null })])).rejects.toThrow("no resolved Xero account code");

    expect(tx.membershipSubscriptionCharge.upsert).not.toHaveBeenCalled();
    expect(tx.memberSubscriptionAgeUpAdjustment.create).not.toHaveBeenCalled();
  });

  it("keys the top-up charge on the subscription alone, so neither a re-priced re-run nor a moved age-up day mints a second", () => {
    expect(ageUpTopUpChargeKey("subscription-ella")).toBe(ageUpTopUpChargeKey("subscription-ella"));
    expect(ageUpTopUpChargeKey("subscription-ella")).not.toBe(ageUpTopUpChargeKey("subscription-other"));
  });
});
