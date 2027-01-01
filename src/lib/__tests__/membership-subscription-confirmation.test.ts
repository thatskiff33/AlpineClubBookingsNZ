import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settingsFind: vi.fn(),
  lockoutFind: vi.fn(),
  coverageFindMany: vi.fn(),
  coverageFindUnique: vi.fn(),
  coverageFindFirst: vi.fn(),
  memberFindMany: vi.fn(),
  typeFindMany: vi.fn(),
  chargeFindMany: vi.fn(),
  familyGroupMemberFindMany: vi.fn(),
  familyGroupMemberGroupBy: vi.fn(),
  familyMarkerFindMany: vi.fn(),
  chargeUpsert: vi.fn(),
  chargeFindUnique: vi.fn(),
  chargeCount: vi.fn(),
  subscriptionCreateMany: vi.fn(),
  subscriptionFind: vi.fn(),
  subscriptionFindMany: vi.fn(),
  subscriptionUpdateMany: vi.fn(),
  exceptionUpdateMany: vi.fn(),
  exceptionUpsert: vi.fn(),
  operationCount: vi.fn(),
  operationCreate: vi.fn(),
  operationUpdateMany: vi.fn(),
  transaction: vi.fn(),
  mapping: vi.fn(),
  fee: vi.fn(),
  categoryFee: vi.fn(),
  familyMode: vi.fn(),
  audit: vi.fn(),
  enqueue: vi.fn(),
  client: null as unknown,
}));

vi.mock("@/lib/xero-invoicing-guard", () =>
  import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"),
);
vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/prisma", () => {
  const client = {
    $executeRaw: vi.fn(),
    $transaction: mocks.transaction,
    membershipSubscriptionBillingSettings: { findUnique: mocks.settingsFind },
    membershipLockoutSettings: { findUnique: mocks.lockoutFind },
    membershipSubscriptionChargeCoverage: { findMany: mocks.coverageFindMany, findUnique: mocks.coverageFindUnique, findFirst: mocks.coverageFindFirst },
    membershipSubscriptionCharge: { findMany: mocks.chargeFindMany, findUnique: mocks.chargeFindUnique, count: mocks.chargeCount, upsert: mocks.chargeUpsert },
    familyGroupMember: { findMany: mocks.familyGroupMemberFindMany, groupBy: mocks.familyGroupMemberGroupBy },
    familyGroupSeasonInvoiceMarker: { findMany: mocks.familyMarkerFindMany },
    xeroObjectLink: { findMany: vi.fn(async () => []) },
    membershipBillingException: { updateMany: mocks.exceptionUpdateMany, upsert: mocks.exceptionUpsert },
    member: { findMany: mocks.memberFindMany },
    membershipType: { findMany: mocks.typeFindMany },
    memberSubscription: { createMany: mocks.subscriptionCreateMany, findUniqueOrThrow: mocks.subscriptionFind, findMany: mocks.subscriptionFindMany, updateMany: mocks.subscriptionUpdateMany },
    xeroSyncOperation: { count: mocks.operationCount, create: mocks.operationCreate, updateMany: mocks.operationUpdateMany },
  };
  mocks.client = client;
  return { prisma: client };
});
vi.mock("@/lib/authoritative-fees", () => ({
  getEffectiveMembershipAnnualFee: mocks.fee,
  getEffectiveSubscriptionCategoryFee: mocks.categoryFee,
  getFamilyBillingMode: mocks.familyMode,
}));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: mocks.mapping }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/xero-subscription-invoices", () => ({ enqueueMembershipSubscriptionChargeOperation: mocks.enqueue }));

import { setXeroInvoicingEnabled } from "@/lib/__tests__/helpers/xero-invoicing-guard-mock";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { postSubscriptionCharge, TEST_JOURNAL } from "./support/subscription-doors-double";
import {
  buildSubscriptionBillingPreview,
  confirmSubscriptionBillingPreview,
  queueApprovedMembershipSubscriptionCharges,
  reconcileSubscriptionBillingExceptions,
} from "@/lib/membership-subscription-billing";
import {
  SUBSCRIPTION_BILLING_CONFIRM_TIMEOUT_MS,
  SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS,
} from "@/lib/subscription-billing-season-lock";

/** The member's season row as the confirm reads it back after adding it. */
const seasonRow = (over: Record<string, unknown> = {}) => ({
  id: "subscription-1", memberId: "member-1", status: "NOT_INVOICED", xeroInvoiceId: null, voidGeneration: 0, ...over,
});

const memberRows = () => (mocks.client as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw;

describe("membership subscription confirmation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.settingsFind.mockResolvedValue({ invoiceDueDays: 30 });
    // #5190: no row is the NOT_CHOSEN liability rule, the pre-#5190 billing rule.
    mocks.lockoutFind.mockResolvedValue(null);
    mocks.familyMode.mockResolvedValue("BILL_FAMILY_VIA_BILLING_MEMBER");
    mocks.coverageFindMany.mockResolvedValue([]);
    mocks.coverageFindUnique.mockResolvedValue(null);
    mocks.coverageFindFirst.mockResolvedValue(null);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    // Every billed row is still as the confirm read it (#4519).
    mocks.subscriptionUpdateMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({ count: where.id.in.length }));
    // …and every member billed is still with the club: how many `FROM "Member" … FOR SHARE` matched.
    memberRows().mockImplementation(async (sql: readonly string[], ids?: { values: unknown[] }) => (sql.join("").includes('FROM "Member"') ? ids!.values.length : 0));
    mocks.memberFindMany.mockResolvedValue([{
      id: "member-1", firstName: "Member", lastName: "One", email: "member@example.test",
      role: "USER", seasonalMembershipAssignments: [{ membershipType: {
        id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "REQUIRED",
      } }], familyGroupMemberships: [],
    }]);
    mocks.typeFindMany.mockResolvedValue([]);
    mocks.chargeFindMany.mockResolvedValue([]);
    mocks.familyGroupMemberFindMany.mockResolvedValue([]);
    mocks.familyGroupMemberGroupBy.mockResolvedValue([]);
    mocks.familyMarkerFindMany.mockResolvedValue([]);
    mocks.fee.mockResolvedValue({
      id: "fee-1", amountCents: 12_000, billingBasis: "PER_MEMBER", prorationRule: "NONE",
    });
    mocks.mapping.mockResolvedValue({ code: "203", itemCode: "SUB", codeExplicitlyConfigured: true });
    mocks.subscriptionFind.mockResolvedValue(seasonRow());
    mocks.chargeUpsert.mockResolvedValue({ id: "charge-1" });
    mocks.chargeFindUnique.mockResolvedValue(null);
    mocks.chargeCount.mockResolvedValue(0);
    mocks.operationCount.mockResolvedValue(0);
    mocks.operationCreate.mockResolvedValue({ id: "operation-1" });
    mocks.transaction.mockImplementation(async (callback: (client: unknown) => unknown) => callback(mocks.client));
    // Subscription-category decoupling: no category fee by default — this
    // file's default member has no subscriptionCategory on their assignment.
    mocks.categoryFee.mockResolvedValue(null);
  });

  describe("another Xero invoice the app did not count (ALP-1462, INV-MONEY-064)", () => {
    const INVOICE = { id: "third", number: "INV-0003", totalCents: 11_500, partCredited: false, paid: true };
    const memberWith = (uncountedXeroInvoices: unknown) => mocks.memberFindMany.mockResolvedValue([{
      id: "member-1", firstName: "Sam", lastName: "Example", email: "sam@example.test", role: "USER", xeroContactId: "contact-1",
      subscriptions: [{ createdAt: new Date("2026-04-02T00:00:00Z"), status: "NOT_INVOICED", uncountedXeroInvoices }],
      seasonalMembershipAssignments: [{ membershipType: { id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "REQUIRED" } }], familyGroupMemberships: [],
    }]);
    const preview = (xeroInvoicingOff = false) => buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z"), memberIds: ["member-1"], yearEndMonth: 3, xeroInvoicingOff });
    const confirmed = (made: Awaited<ReturnType<typeof preview>>, source: "ANNUAL_BATCH" | "NEW_MEMBER_APPROVAL") =>
      confirmSubscriptionBillingPreview({ preview: made, expectedConfirmationToken: made.confirmationToken, source, confirmedByMemberId: "officer-1" });
    const audited = () => JSON.parse(mocks.audit.mock.calls.at(-1)![0].details);

    it("is pointed out beside the ordinary entry, and an officer's confirm bills it and records what was seen", async () => {
      memberWith([INVOICE]);
      const made = await preview();
      expect(made.entries.map((entry) => entry.chargedAmountCents)).toEqual([12_000]);
      expect(made.exceptions).toEqual([expect.objectContaining({ code: "UNCOUNTED_XERO_INVOICE", memberId: "member-1", message: expect.stringContaining("INV-0003 for $115.00, paid") })]);
      expect(await confirmed(made, "ANNUAL_BATCH")).toEqual({ chargeIds: ["charge-1"], exceptionCount: 0 });
      expect(mocks.exceptionUpsert).not.toHaveBeenCalled();
      expect(audited()).toMatchObject({ exceptionCount: 0, acknowledgedWarnings: [{ code: "UNCOUNTED_XERO_INVOICE", context: { memberId: "member-1", uncountedInvoices: [INVOICE] } }] });
    });

    it("an approval neither withholds nor stores it, for a family's charge either", async () => {
      memberWith([INVOICE]);
      const [member] = await mocks.memberFindMany();
      mocks.memberFindMany.mockResolvedValue([{ ...member, billingFamilyGroupId: "family-1", familyGroupMemberships: [{ familyGroupId: "family-1", familyGroup: { billingMembership: {
        familyGroupId: "family-1", member: { id: "member-1", firstName: "Sam", lastName: "Example", email: "sam@example.test", active: true, archivedAt: null } } } }] }]);
      mocks.fee.mockResolvedValue({ id: "fee-1", amountCents: 12_000, billingBasis: "PER_FAMILY", prorationRule: "NONE" });
      const made = await preview();
      expect([made.entries.map((entry) => entry.familyGroupId), made.exceptions.map((item) => item.code)]).toEqual([["family-1"], ["UNCOUNTED_XERO_INVOICE"]]);
      expect(await confirmed(made, "NEW_MEMBER_APPROVAL")).toEqual({ chargeIds: ["charge-1"], exceptionCount: 0 });
      expect(mocks.exceptionUpsert).not.toHaveBeenCalled();
      expect(audited()).toMatchObject({ exceptionCount: 0, acknowledgedWarnings: [] });
    });

    it("one that appears after the preview asks for a refresh, and bills nobody", async () => {
      memberWith([]);
      const made = await preview();
      expect(made.exceptions).toEqual([]);
      memberWith([INVOICE]);
      await expect(confirmed(made, "ANNUAL_BATCH")).rejects.toThrow("refresh and confirm the current preview");
      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    });

    it("counts a member nobody has checked, which a check can clear without asking for a refresh, and none while Xero is off", async () => {
      memberWith(null);
      const made = await preview();
      expect([made.uncheckedForOtherInvoices, made.exceptions]).toEqual([1, []]);
      expect((await preview(true)).uncheckedForOtherInvoices).toBe(0);
      memberWith([]);
      expect((await preview()).uncheckedForOtherInvoices).toBe(0);
      expect((await confirmed(made, "ANNUAL_BATCH")).chargeIds).toEqual(["charge-1"]);
    });
  });

  describe("the money journal and billing in the app only (#4519)", () => {
    const decisionDate = new Date("2026-07-13T00:00:00.000Z");
    const row = { id: "charge-1", billingBasis: "PER_MEMBER", chargedAmountCents: 12_000, recipientMemberId: "member-1", createdAt: new Date("2026-07-13T02:00:00Z"),
      components: [{ id: "k1", label: "Fee", chargedAmountCents: 12_000 }] };
    const previewIn = (xeroInvoicingOff: boolean) => buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate, xeroInvoicingOff });
    const confirmOf = (preview: Awaited<ReturnType<typeof previewIn>>) =>
      confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: "officer-1" });
    const globalLockTaken = () => vi.mocked((mocks.client as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw).mock.calls
      .map((call) => (call[0] as string[]).join("?")).findIndex((sql) => sql.includes("pg_advisory_xact_lock(1)"));

    beforeEach(() => mocks.chargeUpsert.mockResolvedValue(row));
    afterEach(() => setXeroInvoicingEnabled(true));

    it("posts a new charge once, in the confirm's own transaction, naming whom it covers; a repeat posts nothing", async () => {
      await confirmOf(await previewIn(false));
      expect(postSubscriptionCharge).toHaveBeenCalledExactlyOnceWith(mocks.client, TEST_JOURNAL, expect.objectContaining({
        createdAt: row.createdAt, voidedChargeIds: [], actorMemberId: "officer-1",
        facts: expect.objectContaining({ chargeId: "charge-1", chargedAmountCents: 12_000, coveredSubscriptionIds: ["subscription-1"] }),
      }));
      expect(globalLockTaken()).toBe(-1);
      mocks.chargeFindUnique.mockResolvedValue({ id: "charge-1" });
      await confirmOf(await previewIn(false));
      expect(postSubscriptionCharge).toHaveBeenCalledTimes(1);
    });

    it("billing a voided season again takes lock(1) before the season key, and names the voided charge", async () => {
      mocks.chargeFindMany.mockImplementation(async ({ where }: { where: { status?: unknown } }) => (where.status === "VOIDED" ? [{ id: "charge-voided" }] : []));
      await confirmOf(await previewIn(false));
      expect(globalLockTaken()).toBe(0);
      expect(vi.mocked(postSubscriptionCharge).mock.calls[0]?.[2]).toMatchObject({ voidedChargeIds: ["charge-voided"] });
      // ALP-1396: an officer asked to bill the rest of that family has nothing left to do.
      expect(mocks.operationUpdateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        where: expect.objectContaining({ correlationKey: { in: ["voided-family-bill-part-covered:charge-voided"] }, manuallyResolvedAt: null }) }));
    });

    it("billing a season with nothing voided closes no task", async () => {
      await confirmOf(await previewIn(false));
      expect(mocks.operationUpdateMany).not.toHaveBeenCalled();
    });

    it("with Xero off, confirms the charge for the app only: still posted, and nothing queued for Xero", async () => {
      setXeroInvoicingEnabled(false);
      mocks.mapping.mockResolvedValue({ code: "200", itemCode: null, codeExplicitlyConfigured: false });
      const preview = await previewIn(true);
      expect(preview.exceptions).toEqual([]);
      await confirmOf(preview);
      expect(mocks.chargeUpsert.mock.calls[0]?.[0].create).toMatchObject({ appOnly: true, status: "QUEUED", xeroAccountCode: "200" });
      expect(mocks.operationCreate).not.toHaveBeenCalled();
      expect(postSubscriptionCharge).toHaveBeenCalledTimes(1);
    });

    it("with Xero on, a charge is never app only and its invoice is queued (control)", async () => {
      await confirmOf(await previewIn(false));
      expect(mocks.chargeUpsert.mock.calls[0]?.[0].create).toMatchObject({ appOnly: false });
      expect(mocks.operationCreate).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])("refuses as changed when Xero was switched since the preview (previewed with it off: %s)", async (previewedOff) => {
      const preview = await previewIn(previewedOff);
      setXeroInvoicingEnabled(previewedOff);
      await expect(confirmOf(preview)).rejects.toThrow(/preview changed/i);
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("refuses the whole confirm when a member it billed was paid or invoiced while it ran", async () => {
      mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
      await expect(confirmOf(await previewIn(false))).rejects.toThrow(/preview changed/i);
      expect(mocks.subscriptionUpdateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["subscription-1"] }, status: "NOT_INVOICED", xeroInvoiceId: null }, data: { status: "NOT_INVOICED" } });
      // Asked last, after the charge: a mark that comes later waits for the commit.
      expect(mocks.subscriptionUpdateMany.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.chargeUpsert.mock.invocationCallOrder[0]!);
    });

    it("refuses the whole confirm when a member it billed left while it ran, asked after the season rows are held", async () => {
      memberRows().mockResolvedValue(0);
      await expect(confirmOf(await previewIn(false))).rejects.toThrow(/preview changed/i);
      const asked = memberRows().mock.calls.findIndex((call) => (call[0] as string[]).join("").includes('FROM "Member"'));
      expect((memberRows().mock.calls[asked]![0] as string[]).join("?")).toMatch(/"cancelledAt" IS NULL ORDER BY "id" FOR SHARE/);
      expect(memberRows().mock.invocationCallOrder[asked]).toBeGreaterThan(mocks.subscriptionUpdateMany.mock.invocationCallOrder[0]!);
    });

    it.each([[true, "NOT_INVOICED"], [false, "NOT_REQUIRED"]])("a row that read NOT_REQUIRED becomes payable only when billed in the app only (Xero off: %s)", async (off, status) => {
      if (off) setXeroInvoicingEnabled(false);
      mocks.subscriptionFind.mockResolvedValue(seasonRow({ status: "NOT_REQUIRED" }));
      await confirmOf(await previewIn(off));
      expect(mocks.subscriptionUpdateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["subscription-1"] }, status: "NOT_REQUIRED", xeroInvoiceId: null }, data: { status } });
    });

    it("the two modes never share a confirmation token", async () => {
      expect((await previewIn(true)).confirmationToken).not.toBe((await previewIn(false)).confirmationToken);
    });

    it("an approval with Xero off raises the app-only charge, says so, and asks Xero for nothing", async () => {
      setXeroInvoicingEnabled(false);
      mocks.chargeCount.mockResolvedValue(1);
      const result = await queueApprovedMembershipSubscriptionCharges({ memberIds: ["member-1"], approvedByMemberId: "officer-1", decisionDate });
      expect(result).toEqual({ chargeIds: ["charge-1"], exceptionCount: 0, billedInAppOnly: true });
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.operationCreate).not.toHaveBeenCalled();
    });
  });

  it("atomically snapshots the mapping and coverage, then replays to the existing charge", async () => {
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026,
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });
    const first = await confirmSubscriptionBillingPreview({
      preview,
      expectedConfirmationToken: preview.confirmationToken,
      source: "ANNUAL_BATCH",
    });
    expect(first.chargeIds).toEqual(["charge-1"]);
    expect(mocks.chargeUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        xeroAccountCode: "203",
        xeroItemCode: "SUB",
        chargedAmountCents: 12_000,
        // No per-covered-member membershipTypeId/Name — those audit columns
        // were dropped from the subscription-category redesign (write-only,
        // nothing ever read them back).
        coverage: { create: [{ subscriptionId: "subscription-1", memberId: "member-1", memberName: "Member One" }] },
      }),
    }));
    expect(mocks.operationCreate).toHaveBeenCalledTimes(1);

    mocks.coverageFindMany
      .mockResolvedValueOnce([{ memberId: "member-1" }])
      .mockResolvedValueOnce([{ chargeId: "charge-1" }]);
    const replay = await confirmSubscriptionBillingPreview({
      preview,
      expectedConfirmationToken: preview.confirmationToken,
      source: "ANNUAL_BATCH",
    });
    expect(replay.chargeIds).toEqual(["charge-1"]);
    expect(mocks.chargeUpsert).toHaveBeenCalledTimes(1);
    expect(mocks.operationCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["PAID", { status: "PAID" }],
    ["on a Xero invoice", { status: "UNPAID", xeroInvoiceId: "invoice-1" }],
  ])("bills nobody when the season row turns up %s after the bill was drawn up (ALP-1263)", async (_what, over) => {
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });
    mocks.subscriptionFind.mockResolvedValue(seasonRow(over));

    await expect(confirmSubscriptionBillingPreview({
      preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH",
    })).rejects.toThrow("Billing preview changed; refresh and confirm the current preview.");

    expect(mocks.subscriptionCreateMany).toHaveBeenCalledWith({
      data: [{ memberId: "member-1", seasonYear: 2026, status: "NOT_INVOICED" }], skipDuplicates: true,
    });
    expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    expect(mocks.operationCreate).not.toHaveBeenCalled();
  });

  it("rechecks an archived stored role default during confirm and snapshots one charge", async () => {
    mocks.memberFindMany.mockResolvedValue([{
      id: "member-1", firstName: "Member", lastName: "One", email: "member@example.test",
      role: "USER", ageTier: "ADULT", seasonalMembershipAssignments: [], familyGroupMemberships: [],
    }]);
    mocks.typeFindMany.mockImplementation(async ({ where }: { where: { key: { in: string[] }; isActive?: boolean } }) =>
      where.key.in.includes("FULL") && where.isActive !== true
        ? [{ id: "type-full", key: "FULL", name: "Full", isActive: false, subscriptionBehavior: "REQUIRED" }]
        : []);
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026, decisionDate: new Date("2026-04-01T00:00:00.000Z"),
    });
    expect(preview.entries).toHaveLength(1);
    expect(preview.entries[0]).toMatchObject({ membershipTypeId: "type-full", membershipAnnualFeeId: "fee-1" });
    const result = await confirmSubscriptionBillingPreview({
      preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH",
    });
    expect(result.chargeIds).toEqual(["charge-1"]);
    expect(mocks.typeFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.chargeUpsert).toHaveBeenCalledTimes(1);
    expect(mocks.chargeUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ membershipTypeId: "type-full", membershipAnnualFeeId: "fee-1" }),
    }));
  });

  it("checks only ACTIVE coverage and mints a NEW idempotency key after a void (#2147)", async () => {
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026,
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });

    // voidGeneration 0 (never voided) — key is byte-identical to the pre-#2147 shape.
    mocks.subscriptionFind.mockResolvedValue(seasonRow({ voidGeneration: 0 }));
    await confirmSubscriptionBillingPreview({
      preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH",
    });
    const keyV0 = (mocks.chargeUpsert.mock.calls[0][0] as { where: { idempotencyKey: string } }).where.idempotencyKey;
    // coveredAlready counts only ACTIVE (releasedAt IS NULL) claims — a released
    // claim must NOT suppress the re-bill.
    expect(mocks.coverageFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { subscriptionId: "subscription-1", releasedAt: null } }),
    );

    // Same member/amount but voidGeneration 1 after a void → a DIFFERENT key, so
    // the confirm upsert creates a NEW charge instead of no-op-ing onto the
    // released (VOIDED) one.
    mocks.subscriptionFind.mockResolvedValue(seasonRow({ voidGeneration: 1 }));
    await confirmSubscriptionBillingPreview({
      preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH",
    });
    const keyV1 = (mocks.chargeUpsert.mock.calls[1][0] as { where: { idempotencyKey: string } }).where.idempotencyKey;
    expect(keyV1).not.toBe(keyV0);
  });

  /** What the confirm's last read finds for the members a closed charge covered; the previews ask for paid or invoiced rows (`OR`) instead. */
  const closedCoverNow = (statusByMember: Record<string, string>) => mocks.subscriptionFindMany.mockImplementation(
    async ({ where }: { where: { OR?: unknown } }) => (where.OR ? [] : Object.entries(statusByMember).map(([memberId, status]) => ({ memberId, status }))));

  /** A kid whose closed family charge had only the kid's payment reversed (#4110). */
  function seedPartlyReversedClosedFamily() {
    mocks.fee.mockResolvedValue({ id: "fee-family", amountCents: 30_000, billingBasis: "PER_FAMILY", prorationRule: "NONE" });
    mocks.memberFindMany.mockResolvedValue([{
      id: "member-1", firstName: "Kid", lastName: "Member", email: "kid@example.test",
      role: "USER", seasonalMembershipAssignments: [{ membershipType: {
        id: "type-1", key: "FAMILY", name: "Family", subscriptionBehavior: "REQUIRED",
      } }],
      familyGroupMemberships: [{ familyGroupId: "family-1", familyGroup: { billingMembership: {
        familyGroupId: "family-1",
        member: { id: "parent-1", firstName: "Parent", lastName: "Member", email: "parent@example.test", active: true, archivedAt: null },
      } } }],
    }]);
    mocks.chargeFindMany.mockResolvedValue([{
      id: "charge-closed", createdAt: new Date("2026-06-01T00:00:00.000Z"),
      familyGroupId: "family-1", membershipTypeId: "type-1", billingBasis: "PER_FAMILY", status: "NOT_REQUIRED",
      coverage: [
        { memberName: "Parent Member", subscriptionStatusAtClose: "PAID", subscription: { memberId: "parent-1", status: "PAID", member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } } },
        { memberName: "Kid Member", subscriptionStatusAtClose: "PAID", subscription: { memberId: "member-1", status: "NOT_INVOICED", member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } } },
      ],
    }]);
    closedCoverNow({ "parent-1": "PAID", "member-1": "NOT_INVOICED" });
    mocks.chargeUpsert.mockResolvedValue({ id: "charge-rebill" });
  }

  it("confirming through a partly-reversed closed family invoices the family fee and leaves no OPEN warning behind (#4110 owner decision)", async () => {
    seedPartlyReversedClosedFamily();
    const preview = await buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z") });
    expect(preview.exceptions.map((item) => item.code)).toEqual(["CLOSED_FAMILY_PARTLY_REVERSED"]);

    const result = await confirmSubscriptionBillingPreview({
      preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: "officer-1",
    });

    expect(mocks.chargeUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ familyGroupId: "family-1", chargedAmountCents: 30_000, recipientMemberId: "parent-1" }),
    }));
    expect(mocks.exceptionUpsert).not.toHaveBeenCalled();
    expect(result).toEqual({ chargeIds: ["charge-rebill"], exceptionCount: 0 });
    // The officer's confirm bills the family, so a warning an earlier approval
    // left OPEN is superseded: its fingerprint is not kept out of the resolve.
    const warningFingerprint = preview.exceptions[0]!.fingerprint;
    const resolve = mocks.exceptionUpdateMany.mock.calls[0]![0] as { where: { fingerprint?: { notIn: string[] } } };
    expect(resolve.where.fingerprint?.notIn ?? []).not.toContain(warningFingerprint);
    // The officer's audit row records the warning they confirmed through (#4110 review F7).
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const [entry] = mocks.audit.mock.calls[0]! as [{ memberId: string; details: string }];
    expect(entry.memberId).toBe("officer-1");
    expect(JSON.parse(entry.details)).toMatchObject({
      source: "ANNUAL_BATCH",
      chargeCount: 1,
      exceptionCount: 0,
      totalCents: 30_000,
      acknowledgedWarnings: [{
        code: "CLOSED_FAMILY_PARTLY_REVERSED",
        familyGroupId: "family-1",
        context: { closedChargeId: "charge-closed", reversedMemberNames: ["Kid Member"] },
      }],
    });
    // #5190 PR 3: a batch with no age-ups writes the row exactly as before.
    expect(JSON.parse(entry.details)).not.toHaveProperty("ageUpTopUpCents");
    expect(JSON.parse(entry.details)).not.toHaveProperty("ageUpCreditCents");
  });

  it("bills nobody when the payment still standing under that charge is reversed too while the confirm runs (ALP-1303)", async () => {
    seedPartlyReversedClosedFamily();
    closedCoverNow({ "parent-1": "NOT_INVOICED", "member-1": "NOT_INVOICED" });
    const preview = await buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z") });

    await expect(confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH" }))
      .rejects.toThrow("Billing preview changed; refresh and confirm the current preview.");
    expect(mocks.chargeUpsert).not.toHaveBeenCalled();
  });

  // ALP-1330: under "Age today" the kid's brother turned 10 on 15 June and was
  // billed a personal part-season charge at the Youth fee; Child has no fee. An
  // invoice is linked to him after the confirm drew up the family's bill.
  it.each([
    ["the one his own charge raised: the family is billed", "xi-brother", true],
    ["another one, which may be the family's: nobody is billed", "xi-legacy", false],
  ])("a relative with a part-season charge gains an invoice while the confirm runs, %s", async (_what, linked, billed) => {
    seedPartlyReversedClosedFamily();
    mocks.chargeFindMany.mockResolvedValue([]);
    mocks.lockoutFind.mockResolvedValue({ requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" });
    mocks.fee.mockImplementation(async ({ membershipTypeId, ageTier }: { membershipTypeId: string; ageTier: string | null }) => {
      if (membershipTypeId === "type-1") return { id: "fee-family", amountCents: 30_000, billingBasis: "PER_FAMILY", prorationRule: "NONE" };
      return ageTier === "YOUTH" ? { id: "fee-youth", amountCents: 6_000, billingBasis: "PER_MEMBER", prorationRule: "NONE" } : null;
    });
    // The confirm's last read names the family; the previews read every family.
    mocks.familyGroupMemberFindMany.mockImplementation(async ({ where }: { where: { familyGroupId?: string } }) => [{
      familyGroupId: "family-1", memberId: "brother-1",
      member: {
        firstName: "Brother", lastName: "Member", role: "USER", dateOfBirth: new Date("2016-06-15T00:00:00.000Z"), ageTier: "CHILD",
        seasonalMembershipAssignments: [{ membershipType: { id: "type-2", key: "FULL", name: "Full", subscriptionBehavior: "BASED_ON_AGE_TIER" }, subscriptionCategory: null }],
        subscriptions: [{
          xeroInvoiceId: where.familyGroupId ? linked : null, xeroInvoiceNumber: null, status: "UNPAID",
          chargeCoverage: [{ chargeId: "charge-brother", charge: {
            billingBasis: "PER_MEMBER", familyGroupId: null, xeroInvoiceId: where.familyGroupId ? "xi-brother" : null, decisionDate: new Date("2026-06-15T00:00:00.000Z"),
          } }],
        }],
      },
    }]);
    const preview = await buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z") });
    expect(preview.entries).toEqual([expect.objectContaining({ billingBasis: "PER_FAMILY", familyGroupId: "family-1" })]);

    const confirming = confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH" });

    if (billed) expect((await confirming).chargeIds).toEqual(["charge-rebill"]);
    else await expect(confirming).rejects.toThrow("Billing preview changed; refresh and confirm the current preview.");
    expect(mocks.chargeUpsert).toHaveBeenCalledTimes(billed ? 1 : 0);
  });

  it("membership approval withholds a partly-reversed closed family: no charge, the warning OPEN for Finance, and counted (#4110 review F2)", async () => {
    seedPartlyReversedClosedFamily();

    const result = await queueApprovedMembershipSubscriptionCharges({
      memberIds: ["member-1"],
      approvedByMemberId: "approver-1",
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });

    // No officer saw the warning, so the family is not invoiced.
    expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    expect(mocks.operationCreate).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    // The warning is left OPEN for Finance, saying why it was not invoiced.
    expect(mocks.exceptionUpsert).toHaveBeenCalledTimes(1);
    const upsert = mocks.exceptionUpsert.mock.calls[0]![0] as {
      update: { status: string; message: string; source: string };
      create: { code: string; message: string; source: string; familyGroupId: string };
    };
    expect(upsert.update).toMatchObject({ status: "OPEN", source: "NEW_MEMBER_APPROVAL" });
    expect(upsert.create).toMatchObject({ code: "CLOSED_FAMILY_PARTLY_REVERSED", source: "NEW_MEMBER_APPROVAL", familyGroupId: "family-1" });
    expect(upsert.create.message).toContain("It was not invoiced on membership approval");
    // Counted, so the approver sees "requires Finance review".
    expect(result).toEqual({ chargeIds: [], exceptionCount: 1, billedInAppOnly: false });
    // The approver's audit row records it as withheld, not acknowledged.
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const details = JSON.parse((mocks.audit.mock.calls[0]![0] as { details: string }).details) as Record<string, unknown>;
    expect(details).toMatchObject({ source: "NEW_MEMBER_APPROVAL", chargeCount: 0, exceptionCount: 1, acknowledgedWarnings: [], totalCents: 0 });
  });

  it("membership approval withholds the family when the only standing payment is under an OLDER closed charge (review round 4 F-B)", async () => {
    seedPartlyReversedClosedFamily();
    const row = (memberId: string, memberName: string, status: string) => ({
      memberName, subscriptionStatusAtClose: "PAID",
      subscription: { memberId, status, member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } },
    });
    const closed = (id: string, createdAt: string, coverage: unknown[]) => ({
      id, createdAt: new Date(createdAt), familyGroupId: "family-1", membershipTypeId: "type-1",
      billingBasis: "PER_FAMILY", status: "NOT_REQUIRED", coverage,
    });
    // The parent's payment stands under the older charge; the newest covered
    // only the kid, who was reversed. Newest decides: re-bill, with the warning.
    mocks.chargeFindMany.mockResolvedValue([
      closed("charge-newer", "2026-06-01T00:00:00.000Z", [row("member-1", "Kid Member", "NOT_INVOICED")]),
      closed("charge-older", "2026-05-01T00:00:00.000Z", [row("parent-1", "Parent Member", "PAID")]),
    ]);

    const result = await queueApprovedMembershipSubscriptionCharges({
      memberIds: ["member-1"],
      approvedByMemberId: "approver-1",
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });

    expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    expect(mocks.exceptionUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ code: "CLOSED_FAMILY_PARTLY_REVERSED", source: "NEW_MEMBER_APPROVAL" }),
    }));
    expect(result).toEqual({ chargeIds: [], exceptionCount: 1, billedInAppOnly: false });
  });

  it("membership approval withholds a re-bill that sits beside a member's own Xero invoice (review round 5 item 2)", async () => {
    seedPartlyReversedClosedFamily();
    mocks.chargeFindMany.mockResolvedValue([{
      id: "charge-closed", createdAt: new Date("2026-06-01T00:00:00.000Z"),
      familyGroupId: "family-1", membershipTypeId: "type-1", billingBasis: "PER_FAMILY", status: "NOT_REQUIRED",
      coverage: [
        // The parent's payment at the close was reversed: the family is billed again.
        { memberName: "Parent Member", subscriptionStatusAtClose: "PAID", subscription: { memberId: "parent-1", status: "NOT_INVOICED", xeroInvoiceId: null, xeroInvoiceNumber: null, member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } } },
        // The kid, exempt at the close, holds Finance's difference invoice.
        { memberName: "Kid Member", subscriptionStatusAtClose: "NOT_REQUIRED", subscription: { memberId: "member-1", status: "UNPAID", xeroInvoiceId: "xi-diff", xeroInvoiceNumber: "INV-DIFF", member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } } },
      ],
    }]);
    // The kid's invoice is a bare live invoice the #2161 hold reads; as their
    // difference invoice it passes, and the re-bill is flagged beside it.
    mocks.familyGroupMemberFindMany.mockResolvedValue([{
      familyGroupId: "family-1", memberId: "member-1",
      member: {
        firstName: "Kid", lastName: "Member", role: "USER", dateOfBirth: null, ageTier: "ADULT",
        seasonalMembershipAssignments: [{ membershipType: { id: "type-1", key: "FAMILY", name: "Family", subscriptionBehavior: "REQUIRED" } }],
        subscriptions: [{ xeroInvoiceId: "xi-diff", xeroInvoiceNumber: "INV-DIFF", status: "UNPAID", chargeCoverage: [] }],
      },
    }]);

    const result = await queueApprovedMembershipSubscriptionCharges({
      memberIds: ["member-1"],
      approvedByMemberId: "approver-1",
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });

    expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    expect(mocks.exceptionUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ code: "CLOSED_FAMILY_REBILL_BESIDE_INVOICE", source: "NEW_MEMBER_APPROVAL" }),
    }));
    expect(result).toEqual({ chargeIds: [], exceptionCount: 1, billedInAppOnly: false });
  });

  it("freezes one component snapshot per line in the same transaction (#1932, E6)", async () => {
    mocks.fee.mockResolvedValue({
      id: "fee-1", amountCents: 12_000, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      components: [
        { label: "Base membership", amountCents: 9_000, prorate: true, xeroAccountCode: null, xeroItemCode: null, sortOrder: 0 },
        { label: "Work party fee", amountCents: 3_000, prorate: false, xeroAccountCode: "260", xeroItemCode: null, sortOrder: 1 },
      ],
    });
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026,
      decisionDate: new Date("2026-04-01T00:00:00.000Z"),
    });
    await confirmSubscriptionBillingPreview({
      preview,
      expectedConfirmationToken: preview.confirmationToken,
      source: "ANNUAL_BATCH",
    });
    expect(mocks.chargeUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        chargedAmountCents: 12_000,
        components: { create: [
          expect.objectContaining({ label: "Base membership", annualAmountCents: 9_000, chargedAmountCents: 9_000, prorated: true, xeroAccountCode: "203", xeroItemCode: "SUB", sortOrder: 0 }),
          expect.objectContaining({ label: "Work party fee", annualAmountCents: 3_000, chargedAmountCents: 3_000, prorated: false, xeroAccountCode: "260", sortOrder: 1 }),
        ] },
      }),
    }));
  });

  describe("BASED_ON_AGE_TIER tier-exempt members (#2041)", () => {
    it("creates a NOT_REQUIRED season row and no charge / no Xero op for an exempt tier", async () => {
      mocks.memberFindMany.mockResolvedValue([{
        id: "child-1", firstName: "Kid", lastName: "One", email: "kid@example.test",
        role: "USER", dateOfBirth: null, ageTier: "CHILD", billingFamilyGroupId: null,
        seasonalMembershipAssignments: [{ membershipType: {
          id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "BASED_ON_AGE_TIER",
        } }], familyGroupMemberships: [],
      }]);
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });
      expect(preview.exemptMemberIds).toEqual(["child-1"]);
      expect(preview.entries).toEqual([]);

      const result = await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
      });
      expect(result.chargeIds).toEqual([]);
      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
      expect(mocks.operationCreate).not.toHaveBeenCalled();
      expect(mocks.subscriptionCreateMany).toHaveBeenCalledWith({
        data: [{ memberId: "child-1", seasonYear: 2026, status: "NOT_REQUIRED" }], skipDuplicates: true,
      });
    });

    it("#2148: an exempt tier with NO fee row still confirms a NOT_REQUIRED season row (no charge, no Xero op)", async () => {
      mocks.fee.mockResolvedValue(null);
      mocks.memberFindMany.mockResolvedValue([{
        id: "child-1", firstName: "Kid", lastName: "One", email: "kid@example.test",
        role: "USER", dateOfBirth: null, ageTier: "CHILD", billingFamilyGroupId: null,
        seasonalMembershipAssignments: [{ membershipType: {
          id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "BASED_ON_AGE_TIER",
        } }], familyGroupMemberships: [],
      }]);
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });
      expect(preview.exceptions).toEqual([]);
      expect(preview.exemptMemberIds).toEqual(["child-1"]);

      const result = await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
      });
      expect(result.chargeIds).toEqual([]);
      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
      expect(mocks.operationCreate).not.toHaveBeenCalled();
      expect(mocks.subscriptionCreateMany).toHaveBeenCalledWith({
        data: [{ memberId: "child-1", seasonYear: 2026, status: "NOT_REQUIRED" }], skipDuplicates: true,
      });
    });

    it("never rewrites an already-PAID member (no row added, no charge) — history intact", async () => {
      mocks.memberFindMany.mockResolvedValue([{
        id: "paid-child", firstName: "Paid", lastName: "Kid", email: "paidkid@example.test",
        role: "USER", dateOfBirth: null, ageTier: "CHILD", billingFamilyGroupId: null,
        seasonalMembershipAssignments: [{ membershipType: {
          id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "BASED_ON_AGE_TIER",
        } }], familyGroupMemberships: [],
      }]);
      // Already PAID for the season (manual mark-paid): excluded from the sweep
      // entirely, so they are never listed exempt and never given a row again.
      mocks.subscriptionFindMany.mockResolvedValue([{ memberId: "paid-child" }]);
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });
      expect(preview.exemptMemberIds).toEqual([]);

      await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
      });
      expect(mocks.subscriptionCreateMany).not.toHaveBeenCalled();
      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
    });
  });

  describe("exception resolution provenance + preview reconciliation (#2148, D2)", () => {
    it("confirm stamps CONFIRM provenance when resolving superseded exceptions", async () => {
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 0 });
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });
      await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
      });
      expect(mocks.exceptionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: "RESOLVED", resolvedAt: expect.any(Date), resolvedVia: "CONFIRM" },
      }));
      // Whole-club ANNUAL_BATCH: no member-scoping OR filter, so every superseded
      // OPEN exception (including club-level null-member ones) is in range.
      const where = (mocks.exceptionUpdateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
      expect(where.OR).toBeUndefined();
    });

    it("a NEW_MEMBER_APPROVAL confirm scopes the resolve to its members OR the club-level null-member mapping code (constraint 4)", async () => {
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 0 });
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
        memberIds: ["member-1"],
      });
      await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "NEW_MEMBER_APPROVAL",
      });
      const where = (mocks.exceptionUpdateMany.mock.calls[0][0] as { where: { OR?: unknown[] } }).where;
      expect(where.OR).toEqual([
        { memberId: { in: expect.arrayContaining(["member-1"]) } },
        { code: "MISSING_XERO_ACCOUNT_MAPPING", memberId: null },
      ]);
    });

    it("reconcile auto-resolves whole-club with PREVIEW_RECONCILE provenance and reports the resolved count", async () => {
      // A fresh whole-club preview with no exceptions -> every OPEN row is superseded.
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 4 });
      const result = await reconcileSubscriptionBillingExceptions({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
        yearEndMonth: 3,
        format: CLUB_FORMAT_TEST,
        xeroInvoicingOff: false,
      });
      expect(result).toEqual({ resolvedCount: 4 });
      expect(mocks.exceptionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ seasonYear: 2026, status: "OPEN" }),
        data: { status: "RESOLVED", resolvedAt: expect.any(Date), resolvedVia: "PREVIEW_RECONCILE" },
      }));
      const where = (mocks.exceptionUpdateMany.mock.calls[0][0] as { where: { OR?: unknown; fingerprint?: unknown } }).where;
      // Whole-club scope: no member OR filter, so club-level null-member exceptions
      // are reconciled too (constraint 4). No genuine exception this run -> no
      // fingerprint exclusion, so all superseded OPEN rows resolve.
      expect(where.OR).toBeUndefined();
      expect(where.fingerprint).toBeUndefined();
    });

    it("reconcile preserves a still-genuine exception by excluding its fingerprint", async () => {
      mocks.fee.mockResolvedValue(null);
      // A non-exempt member with no fee -> the fresh preview regenerates a
      // MISSING_FEE_SCHEDULE; reconcile must NOT resolve that fingerprint.
      mocks.memberFindMany.mockResolvedValue([{
        id: "member-1", firstName: "Member", lastName: "One", email: "member@example.test",
        role: "USER", dateOfBirth: null, ageTier: "ADULT", billingFamilyGroupId: null,
        seasonalMembershipAssignments: [{ membershipType: {
          id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "REQUIRED",
        } }], familyGroupMemberships: [],
      }]);
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 0 });
      await reconcileSubscriptionBillingExceptions({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
        yearEndMonth: 3,
        format: CLUB_FORMAT_TEST,
        xeroInvoicingOff: false,
      });
      const where = (mocks.exceptionUpdateMany.mock.calls[0][0] as { where: { fingerprint?: { notIn: string[] } } }).where;
      expect(where.fingerprint?.notIn).toHaveLength(1);
    });

    // #5458: the refresh waits on the season key behind a confirm, and Prisma's
    // timeout counts that wait, so it takes the waiter budget, which outlasts a
    // confirm's whole hold, not the default 5 s.
    it("reconcile's transaction outlasts a confirm's hold on the season key", async () => {
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 0 });
      await reconcileSubscriptionBillingExceptions({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
        yearEndMonth: 3,
        format: CLUB_FORMAT_TEST,
        xeroInvoicingOff: false,
      });
      const options = mocks.transaction.mock.calls[0]![1] as { timeout?: number } | undefined;
      expect(options?.timeout).toBe(SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS);
      expect(SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS).toBeGreaterThan(SUBSCRIPTION_BILLING_CONFIRM_TIMEOUT_MS);
    });

    it("reconcile runs under the per-season advisory lock", async () => {
      mocks.exceptionUpdateMany.mockResolvedValue({ count: 0 });
      await reconcileSubscriptionBillingExceptions({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
        yearEndMonth: 3,
        format: CLUB_FORMAT_TEST,
        xeroInvoicingOff: false,
      });
      const execRaw = (mocks.client as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw;
      expect(execRaw).toHaveBeenCalledTimes(1);
    });
  });

  it("raises the interactive transaction timeout above Prisma's 5s default for whole-club batch runs (#1886)", async () => {
    const preview = await buildSubscriptionBillingPreview({
      seasonYear: 2026,
      decisionDate: new Date("2026-07-13T00:00:00.000Z"),
    });
    await confirmSubscriptionBillingPreview({
      preview,
      expectedConfirmationToken: preview.confirmationToken,
      source: "ANNUAL_BATCH",
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    const options = mocks.transaction.mock.calls[0][1] as { timeout?: number } | undefined;
    expect(options?.timeout).toBeGreaterThanOrEqual(60_000);
  });

  describe("subscription category decoupling", () => {
    beforeEach(() => {
      mocks.categoryFee.mockResolvedValue({
        id: "cat-fee-1", amountCents: 20_000, prorationRule: "NONE",
      });
      mocks.memberFindMany.mockResolvedValue([{
        id: "member-1", firstName: "Member", lastName: "One", email: "member@example.test",
        role: "USER",
        seasonalMembershipAssignments: [{
          membershipType: { id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "REQUIRED" },
          subscriptionCategory: { id: "cat-1", key: "couple", name: "Couple", isActive: true },
        }],
        familyGroupMemberships: [],
      }]);
    });

    // #4496 review, billing defect 1: the warning and the entry must key the
    // same way on the category axis, or membership approval invoices the full
    // flat fee for a family that should be held for Finance.
    it("membership approval withholds a partly-reversed closed CATEGORY family: no charge, the warning OPEN for Finance", async () => {
      const familyMembership = { familyGroupId: "family-1", familyGroup: { billingMembership: {
        familyGroupId: "family-1",
        member: { id: "parent-1", firstName: "Parent", lastName: "Member", email: "parent@example.test", active: true, archivedAt: null },
      } } };
      mocks.memberFindMany.mockResolvedValue([{
        id: "member-1", firstName: "Kid", lastName: "Member", email: "kid@example.test",
        role: "USER",
        seasonalMembershipAssignments: [{
          membershipType: { id: "type-1", key: "FULL", name: "Full", subscriptionBehavior: "REQUIRED" },
          subscriptionCategory: { id: "cat-1", key: "couple", name: "Couple", isActive: true },
        }],
        familyGroupMemberships: [familyMembership],
      }]);
      const coverageRow = (memberId: string, memberName: string, status: string) => ({
        memberName, subscriptionStatusAtClose: "PAID",
        subscription: { memberId, status, member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } },
      });
      mocks.chargeFindMany.mockResolvedValue([{
        id: "charge-closed", createdAt: new Date("2026-06-01T00:00:00.000Z"),
        familyGroupId: "family-1", membershipTypeId: null, subscriptionCategoryId: "cat-1",
        billingBasis: "PER_FAMILY", status: "NOT_REQUIRED",
        coverage: [coverageRow("parent-1", "Parent Member", "PAID"), coverageRow("member-1", "Kid Member", "NOT_INVOICED")],
      }]);

      const result = await queueApprovedMembershipSubscriptionCharges({
        memberIds: ["member-1"],
        approvedByMemberId: "approver-1",
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });

      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
      expect(mocks.operationCreate).not.toHaveBeenCalled();
      expect(mocks.exceptionUpsert).toHaveBeenCalledTimes(1);
      const upsert = mocks.exceptionUpsert.mock.calls[0]![0] as {
        create: { code: string; source: string; familyGroupId: string; subscriptionCategoryId: string | null; message: string };
      };
      expect(upsert.create).toMatchObject({
        code: "CLOSED_FAMILY_PARTLY_REVERSED", source: "NEW_MEMBER_APPROVAL",
        familyGroupId: "family-1", subscriptionCategoryId: "cat-1",
      });
      expect(upsert.create.message).toContain("This family's Couple charge");
      // The approval path reports whether Xero invoicing was off (#4986).
      expect(result).toEqual({ chargeIds: [], exceptionCount: 1, billedInAppOnly: false });
    });

    it("mints a charge on the category axis with membershipType* null and subscriptionCategory* populated", async () => {
      const preview = await buildSubscriptionBillingPreview({
        seasonYear: 2026,
        decisionDate: new Date("2026-07-13T00:00:00.000Z"),
      });
      expect(preview.entries).toHaveLength(1);
      await confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
      });
      expect(mocks.chargeUpsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({
          membershipAnnualFeeId: null,
          membershipTypeId: null,
          membershipTypeKey: null,
          membershipTypeName: null,
          subscriptionCategoryId: "cat-1",
          subscriptionCategoryKey: "couple",
          subscriptionCategoryName: "Couple",
          subscriptionCategoryFeeId: "cat-fee-1",
          billingBasis: "PER_FAMILY",
          chargedAmountCents: 20_000,
          // No per-covered-member membershipTypeId/Name — dropped from the
          // redesign (write-only, nothing ever read them back).
          coverage: {
            create: [{
              subscriptionId: "subscription-1", memberId: "member-1", memberName: "Member One",
            }],
          },
        }),
      }));
    });
  });

  describe("the family's holds are asked again just before its charge is written (ALP-1303)", () => {
    const CHANGED = "Billing preview changed; refresh and confirm the current preview.";
    const FAMILY_TYPE = { id: "type-family", key: "FAMILY", name: "Family", subscriptionBehavior: "REQUIRED" };
    const OWN_TYPE = { id: "type-own", key: "OWN", name: "Own", subscriptionBehavior: "REQUIRED" };
    const LIFE_TYPE = { id: "type-life", key: "LIFE", name: "Life", subscriptionBehavior: "NOT_REQUIRED" };
    const INVOICED = { xeroInvoiceId: "xi-1", xeroInvoiceNumber: "INV-1", status: "UNPAID", chargeCoverage: [] };

    const familyMember = (id: string, assignment: Record<string, unknown>) => ({
      id, firstName: id, lastName: "Member", email: `${id}@example.test`, role: "USER", ageTier: "ADULT",
      seasonalMembershipAssignments: [assignment],
      familyGroupMemberships: [{ familyGroupId: "family-1", familyGroup: { billingMembership: {
        familyGroupId: "family-1",
        member: { id: "member-1", firstName: "Billing", lastName: "Member", email: "billing@example.test", active: true, archivedAt: null },
      } } }],
    });

    /** A relative in the same family, and what their season row says. */
    const relative = (assignments: unknown[], subscription: Record<string, unknown>, role = "USER") => ({
      familyGroupId: "family-1", memberId: "relative-1",
      member: {
        firstName: "Relative", lastName: "Member", role, dateOfBirth: null, ageTier: "ADULT",
        seasonalMembershipAssignments: assignments, subscriptions: [subscription],
      },
    });
    const claim = (charge: { billingBasis: string; familyGroupId: string | null }, chargeId = "charge-other") =>
      ({ xeroInvoiceId: null, xeroInvoiceNumber: null, status: "NOT_INVOICED", chargeCoverage: [{ chargeId, charge }] });

    beforeEach(() => {
      mocks.memberFindMany.mockResolvedValue([familyMember("member-1", { membershipType: FAMILY_TYPE })]);
      mocks.fee.mockImplementation(async ({ membershipTypeId }: { membershipTypeId: string }) => ({
        id: `fee-${membershipTypeId}`, amountCents: 30_000, prorationRule: "NONE",
        billingBasis: membershipTypeId === OWN_TYPE.id ? "PER_MEMBER" : "PER_FAMILY",
      }));
    });

    /** Only a read scoped to this family sees them: both previews, which read every family, ran before they were saved. */
    const holdersSavedLater = (...rows: unknown[]) => mocks.familyGroupMemberFindMany.mockImplementation(
      async ({ where }: { where: { familyGroupId?: string } }) => (where.familyGroupId === "family-1" ? rows : []));

    async function previewAndConfirm() {
      const preview = await buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z") });
      expect(preview.entries.map((entry) => entry.familyGroupId)).toContain("family-1");
      return confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH" });
    }

    async function expectNobodyBilled() {
      await expect(previewAndConfirm()).rejects.toThrow(CHANGED);
      expect(mocks.chargeUpsert).not.toHaveBeenCalled();
      expect(mocks.operationCreate).not.toHaveBeenCalled();
    }

    it.each([
      ["an invoice, on a membership type that owes nothing", relative([{ membershipType: LIFE_TYPE }], INVOICED)],
      ["an invoice, on a family-billed type", relative([{ membershipType: { ...FAMILY_TYPE, id: "type-family-2" } }], INVOICED)],
      ["an invoice, on a subscription category", relative([{ membershipType: OWN_TYPE, subscriptionCategory: { id: "cat-1", isActive: true } }], INVOICED)],
      ["an invoice, and no membership type can be found for them", relative([], INVOICED)],
      ["another charge for this family", relative([{ membershipType: LIFE_TYPE }], claim({ billingBasis: "PER_FAMILY", familyGroupId: "family-1" }))],
    ])("bills nobody when a relative the charge does not cover turns up with %s", async (_what, row) => {
      holdersSavedLater(row);

      await expectNobodyBilled();
    });

    it("bills nobody when an officer marks the family as already invoiced meanwhile", async () => {
      mocks.familyMarkerFindMany.mockImplementation(async ({ where }: { where: { familyGroupId?: string } }) =>
        (where.familyGroupId === "family-1" ? [{ familyGroupId: "family-1", note: null, markedAt: new Date("2026-07-13T00:00:00.000Z"), markedBy: null }] : []));

      await expectNobodyBilled();
      expect(mocks.familyMarkerFindMany).toHaveBeenLastCalledWith(expect.objectContaining({
        where: { seasonYear: 2026, releasedAt: null, familyGroupId: "family-1" },
      }));
    });

    it("bills nobody when the family is billed through a subscription category", async () => {
      mocks.categoryFee.mockResolvedValue({ id: "cat-fee-1", amountCents: 20_000, prorationRule: "NONE" });
      mocks.memberFindMany.mockResolvedValue([familyMember("member-1", {
        membershipType: OWN_TYPE, subscriptionCategory: { id: "cat-1", key: "couple", name: "Couple", isActive: true },
      })]);
      holdersSavedLater(relative([{ membershipType: LIFE_TYPE }], INVOICED));

      await expectNobodyBilled();
    });

    it.each([
      ["their own invoice, on a type billed per member", relative([{ membershipType: OWN_TYPE }], INVOICED)],
      ["a charge of their own", relative([{ membershipType: OWN_TYPE }], claim({ billingBasis: "PER_MEMBER", familyGroupId: null }))],
      ["a charge for another family they belong to", relative([{ membershipType: LIFE_TYPE }], claim({ billingBasis: "PER_FAMILY", familyGroupId: "family-2" }))],
    ])("still bills the family when a relative turns up with %s", async (_what, row) => {
      holdersSavedLater(row);

      expect((await previewAndConfirm()).chargeIds).toEqual(["charge-1"]);
    });

    it("looks up the role-default type of a relative no preview read, and only then", async () => {
      mocks.typeFindMany.mockResolvedValue([{ ...OWN_TYPE, key: "FULL" }]);
      holdersSavedLater(relative([], INVOICED));

      expect((await previewAndConfirm()).chargeIds).toEqual(["charge-1"]);
      expect(mocks.typeFindMany).toHaveBeenCalledTimes(1);
    });

    describe("a family on two family-billed types, billed one charge for each", () => {
      beforeEach(() => {
        mocks.memberFindMany.mockResolvedValue([
          familyMember("member-1", { membershipType: FAMILY_TYPE }),
          familyMember("relative-1", { membershipType: { ...FAMILY_TYPE, id: "type-family-2" } }),
        ]);
        mocks.subscriptionFind.mockImplementation(async ({ where }: { where: { memberId_seasonYear: { memberId: string } } }) =>
          seasonRow({ id: `subscription-${where.memberId_seasonYear.memberId}`, memberId: where.memberId_seasonYear.memberId }));
        mocks.chargeUpsert.mockImplementation(async () => ({ id: mocks.chargeUpsert.mock.calls.length === 1 ? "charge-first" : "charge-second" }));
      });
      const firstCharge = claim({ billingBasis: "PER_FAMILY", familyGroupId: "family-1" }, "charge-first");
      const afterFirstCharge = (row: unknown) => mocks.familyGroupMemberFindMany.mockImplementation(
        async ({ where }: { where: { familyGroupId?: string } }) =>
          (where.familyGroupId === "family-1" && mocks.chargeUpsert.mock.calls.length > 0 ? [row] : []));

      it("this confirm's own first charge does not hold back the second", async () => {
        afterFirstCharge(relative([{ membershipType: FAMILY_TYPE }], firstCharge));

        expect((await previewAndConfirm()).chargeIds).toEqual(["charge-first", "charge-second"]);
      });

      it("an invoice that lands between the two refuses the whole confirm", async () => {
        afterFirstCharge(relative([{ membershipType: FAMILY_TYPE }], { ...firstCharge, xeroInvoiceId: "xi-1", xeroInvoiceNumber: "INV-1" }));

        await expect(previewAndConfirm()).rejects.toThrow(CHANGED);
        expect(mocks.chargeUpsert).toHaveBeenCalledTimes(1);
      });
    });

    describe("a family billed again after its charge was closed as already paid (#4110)", () => {
      const coverage = (memberId: string, statusAtClose: string) => ({
        memberName: memberId, subscriptionStatusAtClose: statusAtClose,
        subscription: { memberId, status: "NOT_INVOICED", member: { billingFamilyGroupId: null, familyGroupMemberships: [{ familyGroupId: "family-1" }] } },
      });
      const differenceInvoice = relative([{ membershipType: FAMILY_TYPE }], INVOICED);
      const closedCharge = (over: Record<string, unknown> = {}) => ({
        id: "charge-closed", createdAt: new Date("2026-06-01T00:00:00.000Z"), familyGroupId: "family-1",
        membershipTypeId: FAMILY_TYPE.id, subscriptionCategoryId: null, billingBasis: "PER_FAMILY", status: "NOT_REQUIRED",
        coverage: [coverage("member-1", "PAID"), coverage("relative-1", "NOT_REQUIRED")],
        ...over,
      });
      beforeEach(() => {
        mocks.chargeFindMany.mockResolvedValue([closedCharge()]);
        closedCoverNow({ "member-1": "NOT_INVOICED", "relative-1": "NOT_INVOICED" });
      });

      it("a difference invoice the officer was warned about does not hold it back", async () => {
        mocks.familyGroupMemberFindMany.mockResolvedValue([differenceInvoice]);

        expect((await previewAndConfirm()).chargeIds).toEqual(["charge-1"]);
        expect(mocks.familyGroupMemberFindMany).toHaveBeenCalledTimes(3);
      });

      it("one nobody was warned about refuses, so the officer sees the warning first", async () => {
        holdersSavedLater(differenceInvoice);

        await expectNobodyBilled();
      });

      it("one for a charge this family is not being billed for has no warning to show, and does not refuse", async () => {
        mocks.chargeFindMany.mockResolvedValue([closedCharge({ membershipTypeId: "type-family-2" })]);
        holdersSavedLater(relative([{ membershipType: { ...FAMILY_TYPE, id: "type-family-2" } }], INVOICED));

        expect((await previewAndConfirm()).chargeIds).toEqual(["charge-1"]);
      });

      it.each(["PAID", "NOT_REQUIRED"])("bills nobody when a member the closed charge covered is saved as %s meanwhile", async (status) => {
        closedCoverNow({ "member-1": "NOT_INVOICED", "relative-1": status });

        await expectNobodyBilled();
      });
    });

    it("asks nothing more for a member who is not billed through a family", async () => {
      mocks.memberFindMany.mockResolvedValue([{ ...familyMember("member-1", { membershipType: OWN_TYPE }), familyGroupMemberships: [] }]);
      const preview = await buildSubscriptionBillingPreview({ seasonYear: 2026, decisionDate: new Date("2026-07-13T00:00:00.000Z") });
      await confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH" });

      expect(mocks.chargeUpsert).toHaveBeenCalledTimes(1);
      expect(mocks.familyGroupMemberFindMany).toHaveBeenCalledTimes(2);
      expect(mocks.familyMarkerFindMany).toHaveBeenCalledTimes(2);
    });
  });
});
