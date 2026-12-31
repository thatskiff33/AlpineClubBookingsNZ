import { beforeEach, describe, expect, it, vi } from "vitest";

// #2041: checkMembershipStatus must honour BASED_ON_AGE_TIER dominance — an
// already-swept tier-exempt member (NOT_REQUIRED season row) must not be
// re-marked required by a Xero sync after a manual mid-season tier promotion.
const mocks = vi.hoisted(() => ({
  memberFindUnique: vi.fn(),
  subFindUnique: vi.fn(),
  updateMany: vi.fn(),
  createMany: vi.fn(),
  resolvePolicy: vi.fn(),
  lockoutSettings: vi.fn(),
  ageTiers: vi.fn(),
  enqueueHostingCoverage: vi.fn(async () => 0),
  settleHostingCoverage: vi.fn(async () => ({})),
}));

vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
// #4519: what it posts is proved on PostgreSQL; here, that an exempt write asks for it.
const settle = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock("@/lib/subscription-journal-postings", async (importOriginal) => ({ ...(await importOriginal<object>()), postManualSubscriptionReceiptWhenSettled: settle }));
vi.mock("@/lib/prisma", () => ({
  prisma: (() => {
    const client = {
    member: { findUnique: mocks.memberFindUnique },
    membershipSubscriptionChargeCoverage: { findMany: vi.fn(async () => [{ chargeId: "family-charge" }]) },
    booking: { findMany: vi.fn(async () => []) },
    memberSubscription: {
      findUnique: mocks.subFindUnique,
      updateMany: mocks.updateMany,
      createMany: mocks.createMany,
    },
    };
    return {
      ...client,
      $transaction: (cb: (tx: typeof client) => unknown) => cb(client),
    };
  })(),
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueHostingCoverageReevaluationForMember: mocks.enqueueHostingCoverage,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));
vi.mock("@/lib/membership-type-policy", () => ({
  resolveMembershipTypePolicyForMember: mocks.resolvePolicy,
}));
// CHILD is age-exempt; YOUTH and ADULT owe a subscription.
vi.mock("@/lib/age-tier", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/age-tier")),
  getAgeTierSettings: mocks.ageTiers,
}));
const AGE_TIERS = [
  { tier: "CHILD", minAge: 5, maxAge: 12, label: "Child", sortOrder: 1, subscriptionRequiredForBooking: false },
  { tier: "YOUTH", minAge: 13, maxAge: 17, label: "Youth", sortOrder: 2, subscriptionRequiredForBooking: true },
  { tier: "ADULT", minAge: 18, maxAge: null, label: "Adult", sortOrder: 3, subscriptionRequiredForBooking: true },
];
vi.mock("@/lib/membership-lockout-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/membership-lockout-settings")),
  loadMembershipLockoutSettings: mocks.lockoutSettings,
  loadMembershipLockoutSettingsStrict: mocks.lockoutSettings,
}));
const NOT_CHOSEN = { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" };

import { checkMembershipStatus } from "@/lib/xero-membership-sync";

describe("checkMembershipStatus BASED_ON_AGE_TIER dominance (#2041)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // writeXeroDerivedSubscriptionState updates the existing row (fence matches
    // manuallyMarkedPaidAt = null), so count is 1 and it never creates.
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.createMany.mockResolvedValue({ count: 0 });
    mocks.lockoutSettings.mockResolvedValue({ mode: "HARD_BLOCK", ...NOT_CHOSEN });
    mocks.ageTiers.mockResolvedValue(AGE_TIERS);
  });

  it("while NOT_CHOSEN, a NOT_REQUIRED row dominates: an exempt member promoted to a requiring tier stays NOT_REQUIRED", async () => {
    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "USER", ageTier: "YOUTH", xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_REQUIRED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "BASED_ON_AGE_TIER" });
    // Stored YOUTH would require one.

    const result = await checkMembershipStatus("m1", 2026);

    expect(result.status).toBe("NOT_REQUIRED");
    expect(mocks.resolvePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledWith(
      "m1",
      expect.anything(),
      // #3123: the club's day, resolved before the transaction opened.
      expect.any(Date),
      { cause: "SYSTEM_CHANGE" },
    );
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(1);
  });

  it("consults the type policy (membership type is the sole authority, #2149), then defers to the age-tier flag", async () => {
    // #2149: role-based exemption dropped — checkMembershipStatus now always
    // resolves the effective membership type. A non-NOT_REQUIRED type with no
    // dominating NOT_REQUIRED row falls through to the per-age-tier flag.
    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "USER", ageTier: "CHILD", xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_INVOICED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "REQUIRED" });
    // Exempt CHILD on a REQUIRED type: exempt on the access side while NOT_CHOSEN.

    const result = await checkMembershipStatus("m1", 2026);

    expect(result.status).toBe("NOT_REQUIRED");
    expect(mocks.resolvePolicy).toHaveBeenCalledTimes(1);
  });

  it("once the club has chosen, the season row exempts nobody and its REQUIRED-type rule decides (#5190)", async () => {
    mocks.lockoutSettings.mockResolvedValue({
      mode: "HARD_BLOCK",
      requiredTypeAgeRule: "ALWAYS_OWES",
      liabilityAgeSource: "SEASON_START",
    });
    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "USER", ageTier: "YOUTH", dateOfBirth: null, xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_REQUIRED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "BASED_ON_AGE_TIER" });
    await expect(checkMembershipStatus("m1", 2026)).resolves.toMatchObject({ status: "NOT_INVOICED" });

    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "USER", ageTier: "CHILD", dateOfBirth: null, xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_INVOICED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "REQUIRED" });
    await expect(checkMembershipStatus("m1", 2026)).resolves.toMatchObject({ status: "NOT_INVOICED" });
  });

  it("a NOT_REQUIRED membership type is never billed regardless of role (#2149)", async () => {
    // A bare ADMIN/LODGE account resolves via the role→default-type fallback to
    // its own NOT_REQUIRED built-in type; the age-tier flag is never consulted.
    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "ADMIN", ageTier: "ADULT", xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_INVOICED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "NOT_REQUIRED" });

    const result = await checkMembershipStatus("m1", 2026);

    expect(result.status).toBe("NOT_REQUIRED");
    expect(mocks.resolvePolicy).toHaveBeenCalledTimes(1);
  });

  it("REQUIRED types are byte-unchanged: a NOT_REQUIRED row does NOT dominate; the required path runs", async () => {
    mocks.memberFindUnique.mockResolvedValue({ id: "m1", role: "USER", ageTier: "YOUTH", xeroContactId: null });
    mocks.subFindUnique.mockResolvedValue({
      status: "NOT_REQUIRED", manuallyMarkedPaidAt: null, xeroInvoiceId: null,
      xeroOnlineInvoiceUrl: null, paidAt: null,
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "REQUIRED" });

    const result = await checkMembershipStatus("m1", 2026);

    // Required path (no Xero contact, no immutable charge invoice) returns
    // NOT_INVOICED — the dominance branch did NOT fire for a REQUIRED type.
    expect(result.status).toBe("NOT_INVOICED");
  });
});

// #5190 PR 3 review (`INV-LOCKOUT-020`): under "Age today" the season charge is
// billed at the season-start tier, so a member who has since aged into a free
// tier still has that invoice. The sync must keep following it: writing
// NOT_REQUIRED would clear an unpaid row's invoice link and let them book.
describe("checkMembershipStatus under \"Age today\", for a member who aged into a free tier", () => {
  // YOUTH owes and ADULT is free, so turning 18 in the season is ageing out.
  const FREE_ADULT_TIERS = AGE_TIERS.map((setting) =>
    setting.tier === "ADULT" ? { ...setting, subscriptionRequiredForBooking: false } : setting,
  );
  const row = (status: string) => ({
    status, manuallyMarkedPaidAt: null, xeroInvoiceId: "inv-season",
    xeroOnlineInvoiceUrl: null, paidAt: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.createMany.mockResolvedValue({ count: 0 });
    mocks.ageTiers.mockResolvedValue(FREE_ADULT_TIERS);
    mocks.lockoutSettings.mockResolvedValue({
      mode: "HARD_BLOCK",
      requiredTypeAgeRule: "AGE_TIER_EXEMPTS",
      liabilityAgeSource: "CURRENT_AGE",
    });
    mocks.resolvePolicy.mockResolvedValue({ subscriptionBehavior: "BASED_ON_AGE_TIER" });
  });

  // The frozen clock is 1 July 2026; season 2026 started on 1 April 2026.
  it.each(["UNPAID", "PAID"])("never writes NOT_REQUIRED over their %s season row", async (status) => {
    // 17 at the season start, 18 on 15 May 2026.
    mocks.memberFindUnique.mockResolvedValue({
      id: "m1", role: "USER", ageTier: "ADULT", dateOfBirth: new Date("2008-05-15T00:00:00.000Z"), xeroContactId: null,
    });
    mocks.subFindUnique.mockResolvedValue(row(status));

    const result = await checkMembershipStatus("m1", 2026);

    expect(result.status).not.toBe("NOT_REQUIRED");
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it("still writes NOT_REQUIRED for a member who was in the free tier when the season started", async () => {
    mocks.memberFindUnique.mockResolvedValue({
      id: "m1", role: "USER", ageTier: "ADULT", dateOfBirth: new Date("2008-03-31T00:00:00.000Z"), xeroContactId: null,
    });
    mocks.subFindUnique.mockResolvedValue({ ...row("NOT_INVOICED"), xeroInvoiceId: null });

    await expect(checkMembershipStatus("m1", 2026)).resolves.toMatchObject({ status: "NOT_REQUIRED" });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    // #4519: they may be the last of a family whose others were marked paid by hand.
    expect(settle).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ heldChargeIds: ["family-charge"], marking: false }));
  });
});
