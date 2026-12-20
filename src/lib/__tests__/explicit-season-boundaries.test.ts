import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { CalendarDate } from "@/lib/club-time";
import { resolveFinanceDashboardSelection } from "@/lib/finance-dashboard-ranges";
import {
  __setFinancialYearEndMonthForTesting,
  getFinancialYearEndMonth,
  seasonYearOfStoredDate,
} from "@/lib/financial-year";
import { calculateMembershipCharge, seasonBounds } from "@/lib/membership-charge-calculation";
import { AGE_TIER_DEFAULTS, computeAgeTierWithSettings, getSeasonStartDate } from "@/lib/policies/age-tier";
import { liabilityRuleFor, resolveAgeUpPart, resolveMemberSeasonLiability } from "@/lib/policies/subscription";
import { resolveMemberSubscriptionSettlement, resolveSettlementToday } from "@/lib/subscription-lockout-facts";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const season = { seasonYear: 2026, yearEndMonth: 6 };
const start = new Date("2026-07-01T00:00:00.000Z");
const end = new Date("2027-06-30T00:00:00.000Z");
const member = { dateOfBirth: new Date("2016-06-30T00:00:00.000Z"), ageTier: "CHILD" } as const;
const liabilitySettings = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_START" } as const;
const facts = { ...season, member, subscriptionBehavior: "BASED_ON_AGE_TIER", ageTierSettings: AGE_TIER_DEFAULTS } as const;
const today = "2026-07-01" as CalendarDate;

describe("June year-end while the process still remembers March", () => {
  let previous: number;
  beforeEach(() => {
    previous = getFinancialYearEndMonth();
    __setFinancialYearEndMonthForTesting(3);
  });
  afterEach(() => __setFinancialYearEndMonthForTesting(previous));

  it("classifies a June birthday at the July boundary", () => {
    const reference = getSeasonStartDate(2026, 6);
    expect(reference).toEqual(start);
    expect(computeAgeTierWithSettings(member.dateOfBirth, reference, AGE_TIER_DEFAULTS)).toBe("YOUTH");
    expect(seasonYearOfStoredDate(new Date("2026-06-30T00:00:00.000Z"), 6)).toBe(2025);
  });

  it("bounds the billing year at UTC midnight", () => {
    expect(seasonBounds(2026, 6)).toEqual({ start, end });
  });

  it("charges all twelve months from July", () => {
    expect(calculateMembershipCharge({
      ...season, decisionDate: start, annualAmountCents: 12000, prorationRule: "REMAINING_MONTHS_INCLUSIVE",
    })).toMatchObject({ coveredMonths: 12, amountCents: 12000, coverageStart: start, coverageEnd: end });
  });

  it("bills a member already ten in July", () => {
    expect(resolveMemberSeasonLiability({
      ...facts, seasonRowStatus: null, asOf: today, rule: liabilityRuleFor("billing", liabilitySettings),
    }).owesForSeason).toBe(true);
  });

  it("does not defer access liability for a birthday before July", () => {
    expect(resolveMemberSubscriptionSettlement({
      ...facts, today, liabilitySettings, coveredByNoInvoiceCharge: false,
      issuedUnpaidAgeUpTopUp: false, subscriptionStatus: null,
    }).subscriptionRequired).toBe(true);
  });

  it("uses July for the non-current-age fallback without reading the clock", async () => {
    await expect(resolveSettlementToday({} as never, liabilitySettings, 2026, undefined, 6)).resolves.toBe(today);
  });

  it("prices a June birthday in the final month of this season", () => {
    expect(resolveAgeUpPart({
      ...season, dateOfBirth: new Date("2017-06-15T00:00:00.000Z"), joinedDate: null,
      asOf: "2027-06-30" as CalendarDate, subscriptionBehavior: "BASED_ON_AGE_TIER",
      ageTierSettings: AGE_TIER_DEFAULTS, annualCentsFor: () => 12000,
      rule: liabilityRuleFor("billing", { ...liabilitySettings, liabilityAgeSource: "CURRENT_AGE" }),
    })).toMatchObject({ coveredMonths: 1, signedDifferenceCents: 1000 });
  });

  it("keeps the dashboard's explicit year-to-date boundary", () => {
    expect(resolveFinanceDashboardSelection({
      today: start, format: CLUB_FORMAT_TEST, searchParams: { range: "financial-year-to-date" }, financialYearEndMonth: 6,
    }).primary.from).toBe("2026-07-01");
  });
});
