/**
 * Whether Xero can carry the club's tax treatment (#4632): the one test a
 * period's code must pass (`xeroTaxCodeProblem`), the picker's list of usable
 * rates, and the health check's three cases against the period in force today.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_TAX_SETTINGS_DEFAULTS, type ClubTaxPeriod } from "@/lib/club-tax-settings";
import { requireCalendarDate } from "@/lib/club-time";
import { usableXeroTaxRates, xeroTaxCodeProblem, type XeroTaxRateOption } from "@/lib/xero-tax-rate-options";

const mocks = vi.hoisted(() => ({
  schedule: vi.fn(),
  rates: vi.fn(),
  organisation: vi.fn(),
  openMismatches: vi.fn(),
  mappings: vi.fn(),
}));
const openingCreditsRow = vi.hoisted(() => vi.fn());
// #5235: the chart of accounts as last stored, of any age, or null (`readLastStoredChartOfAccounts`,
// whose own test holds that an expired chart is still read and a failed read is null).
const storedChart = vi.hoisted(() => vi.fn());
const accountMappingRows = vi.hoisted(() => vi.fn());
// #5235 review: the earliest refundable booking, whose anchor decides which periods a refund note can carry.
const refundableBooking = vi.hoisted(() => vi.fn(async () => null as unknown));
// #5917: the oldest grant credit note still to be sent, whose operation's anchor a goodwill line can carry.
const unsentGrantNote = vi.hoisted(() => vi.fn(async () => null as unknown));
// #4988: the health check asks whether the Opening Credits account is mapped,
// and reads every stored account mapping to see whether another shares its account.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroAccountMapping: { findUnique: openingCreditsRow, findMany: accountMappingRows },
    booking: { findFirst: refundableBooking },
    xeroSyncOperation: { findFirst: unsentGrantNote },
  },
}));
vi.mock("@/lib/xero-admin-cache", () => ({ readLastStoredChartOfAccounts: storedChart }));
vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/club-tax-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-tax-settings")),
  loadClubTaxSchedule: mocks.schedule,
}));
vi.mock("@/lib/xero-tax-rates", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-tax-rates")),
  readXeroTaxRatesForMappingsOrNull: mocks.rates,
}));
vi.mock("@/lib/xero-organisation", () => ({ getXeroConnectedOrganisation: mocks.organisation }));
vi.mock("@/lib/xero-tax-override-safeguard", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-tax-override-safeguard")),
  countOpenXeroTaxOverrideMismatches: mocks.openMismatches,
}));
vi.mock("@/lib/xero-tax-category-mappings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-tax-category-mappings")),
  loadXeroTaxCategoryMappings: mocks.mappings,
}));

import { readXeroTaxHealth } from "@/lib/xero-tax-health";

const rate = (overrides: Partial<XeroTaxRateOption>): XeroTaxRateOption => ({
  taxType: "OUTPUT2",
  name: "15% GST on Income",
  rateBasisPoints: 1500,
  active: true,
  revenue: true,
  expenses: false,
  ...overrides,
});
const period = (overrides: Partial<ClubTaxPeriod> = {}): ClubTaxPeriod => ({ ...CLUB_TAX_SETTINGS_DEFAULTS, ...overrides });
const unregistered = period({ gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });

describe("xeroTaxCodeProblem", () => {
  const rates = [
    rate({}),
    rate({ taxType: "OUTPUT3", name: "Old GST", active: false }),
    rate({ taxType: "INPUT2", name: "GST on Expenses", revenue: false, expenses: true }),
    rate({ taxType: "TAX005", name: "12.5% GST", rateBasisPoints: 1250 }),
  ];

  it("accepts an active revenue code at the period's own rate", () => {
    expect(xeroTaxCodeProblem(rates, period())).toBeNull();
    expect(xeroTaxCodeProblem(rates, period({ taxRateBasisPoints: 1250, xeroTaxType: "TAX005" }))).toBeNull();
  });

  it("has nothing to check for a club that is not registered", () => {
    expect(xeroTaxCodeProblem([], unregistered)).toBeNull();
  });

  it.each([
    ["missing", period({ xeroTaxType: "NOPE" }), /no tax rate with the code NOPE/],
    ["inactive", period({ xeroTaxType: "OUTPUT3" }), /not active/],
    ["not on revenue", period({ xeroTaxType: "INPUT2" }), /cannot be used on revenue/],
    ["at another rate", period({ xeroTaxType: "TAX005" }), /is 12\.5%, not 15%/],
  ])("refuses a code that is %s", (_label, candidate, message) => {
    expect(xeroTaxCodeProblem(rates, candidate)).toMatch(message);
  });

  it("offers only active revenue rates at the chosen rate", () => {
    expect(usableXeroTaxRates(rates, 1500).map((option) => option.taxType)).toEqual(["OUTPUT2"]);
    expect(usableXeroTaxRates(rates, 1250).map((option) => option.taxType)).toEqual(["TAX005"]);
  });
});

describe("readXeroTaxHealth", () => {
  beforeEach(() => {
    mocks.schedule.mockResolvedValue([period()]);
    mocks.rates.mockResolvedValue([rate({})]);
    mocks.organisation.mockResolvedValue({ paysTax: true });
    mocks.openMismatches.mockResolvedValue(0);
    mocks.mappings.mockResolvedValue({ tenantId: "tenant-connected", rows: [] });
    openingCreditsRow.mockReset();
    openingCreditsRow.mockResolvedValue(null);
    accountMappingRows.mockReset();
    accountMappingRows.mockResolvedValue([]);
    storedChart.mockReset();
    storedChart.mockResolvedValue(null);
  });

  it("is clean when Xero agrees with the period in force today", async () => {
    await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
  });

  it("flags a code in force that Xero no longer carries", async () => {
    mocks.rates.mockResolvedValue([rate({ active: false })]);
    expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/not active/)]);
  });

  it("flags a rate that differs", async () => {
    mocks.rates.mockResolvedValue([rate({ rateBasisPoints: 1250 })]);
    expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/12\.5%, not 15%/)]);
  });

  it("flags an organisation whose PaysTax disagrees with the registered flag, either way", async () => {
    mocks.organisation.mockResolvedValue({ paysTax: false });
    expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/does not pay tax/)]);
    mocks.schedule.mockResolvedValue([unregistered]);
    mocks.organisation.mockResolvedValue({ paysTax: true });
    expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/not GST-registered.*pays tax/)]);
  });

  it("judges the period in force today, not the baseline or a scheduled one", async () => {
    // The frozen clock's club today is 2026-07-01.
    mocks.schedule.mockResolvedValue([
      period(),
      { ...unregistered, effectiveFrom: requireCalendarDate("2026-06-01") },
      period({ effectiveFrom: requireCalendarDate("2026-08-01"), xeroTaxType: "GONE" }),
    ]);
    mocks.organisation.mockResolvedValue({ paysTax: false });
    await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
  });

  it("reports the GST-override pause while any flagged invoice is uncleared, even when Xero cannot be read (#5208)", async () => {
    mocks.openMismatches.mockResolvedValue(2);
    expect((await readXeroTaxHealth()).problems).toEqual([
      "Xero changed the GST on 2 invoices and credit notes after the app sent it. Until someone in finance checks them and resumes, "
        + "new invoices and credit notes go to Xero without the club's own GST figures and Xero works the GST out itself.",
    ]);
    mocks.openMismatches.mockResolvedValue(1);
    mocks.rates.mockResolvedValue(null);
    mocks.organisation.mockResolvedValue({ paysTax: null });
    await expect(readXeroTaxHealth()).resolves.toEqual({ checked: false, problems: [expect.stringMatching(/^Xero changed the GST on 1 invoice or credit note after/)] });
  });

  it("says it did not check when Xero could not be read at all", async () => {
    mocks.rates.mockResolvedValue(null);
    mocks.organisation.mockResolvedValue({ paysTax: null });
    await expect(readXeroTaxHealth()).resolves.toEqual({ checked: false, problems: [] });
  });

  it("flags a mapped tax category whose rate was removed in Xero, or that no longer fits it (#5209)", async () => {
    mocks.rates.mockResolvedValue([rate({}), rate({ taxType: "NOWTAXED", name: "Now taxed", rateBasisPoints: 1500 })]);
    mocks.mappings.mockResolvedValue({
      tenantId: "tenant-connected",
      rows: [
        { category: "EXEMPT", taxType: "GONE", currentTenant: true },
        { category: "ZERO_RATED", taxType: "NOWTAXED", currentTenant: true },
      ],
    });
    expect((await readXeroTaxHealth()).problems).toEqual([
      expect.stringMatching(/^Exempt: Xero has no tax rate with the code GONE/),
      expect.stringMatching(/^Zero rated: .* is not 0%/),
    ]);
  });

  it("flags a mapping chosen in another Xero organisation, even when Xero's rates cannot be read (#5209)", async () => {
    mocks.rates.mockResolvedValue(null);
    mocks.mappings.mockResolvedValue({
      tenantId: "tenant-connected",
      rows: [{ category: "EXEMPT", taxType: "EXEMPTOUTPUT", currentTenant: false }],
    });
    expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/^Exempt: mapped in a different Xero organisation/)]);
  });

  describe("Opening Credits mapped while Exempt has no usable rate (#4988, #5375 item 3)", () => {
    const OPENING_CREDITS_PROBLEM =
      "Opening Credits is mapped and the club is, or is scheduled to be, GST-registered, but the Exempt tax category has no usable Xero tax rate, so spent opening credits wait, or will wait, in the Xero queue. On a card booking, the booking's Xero invoice operation fails instead; retry it from the Xero Operations list once Exempt is mapped. A Full Admin maps Exempt to a 0% rate on the Xero setup screen, or unmaps the Opening Credits account under Account Mappings.";
    const exemptRate = rate({ taxType: "EXEMPTOUTPUT", name: "Exempt", rateBasisPoints: 0 });

    beforeEach(() => {
      openingCreditsRow.mockResolvedValue({ code: "2100" });
      mocks.rates.mockResolvedValue([rate({}), exemptRate]);
    });

    it("MUTATION: is a health problem for a registered club that has not mapped Exempt", async () => {
      expect((await readXeroTaxHealth()).problems).toEqual([OPENING_CREDITS_PROBLEM]);
      expect(openingCreditsRow).toHaveBeenCalledWith({ where: { key: "openingCredits" }, select: { code: true } });
    });

    it("is a health problem for a club that is only scheduled to register", async () => {
      // The frozen clock's club today is 2026-07-01: unregistered today, registered from 1 August.
      mocks.schedule.mockResolvedValue([
        period(),
        { ...unregistered, effectiveFrom: requireCalendarDate("2026-06-01") },
        period({ effectiveFrom: requireCalendarDate("2026-08-01") }),
      ]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      expect((await readXeroTaxHealth()).problems).toEqual([OPENING_CREDITS_PROBLEM]);
    });

    it("is reported beside the category's own fault when the mapped rate stopped being usable", async () => {
      mocks.rates.mockResolvedValue([rate({}), { ...exemptRate, rateBasisPoints: 1500 }]);
      mocks.mappings.mockResolvedValue({
        tenantId: "tenant-connected",
        rows: [{ category: "EXEMPT", taxType: "EXEMPTOUTPUT", currentTenant: true }],
      });
      expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/^Exempt: .* is not 0%/), OPENING_CREDITS_PROBLEM]);
    });

    it("is clean once Exempt is mapped to a usable rate", async () => {
      mocks.mappings.mockResolvedValue({
        tenantId: "tenant-connected",
        rows: [{ category: "EXEMPT", taxType: "EXEMPTOUTPUT", currentTenant: true }],
      });
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
    });

    it("is not a problem while Opening Credits is unmapped, or the club is not registered now or later", async () => {
      openingCreditsRow.mockResolvedValue({ code: "  " });
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
      openingCreditsRow.mockResolvedValue({ code: "2100" });
      mocks.schedule.mockResolvedValue([unregistered]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
    });

    it("says nothing about a mapped rate it could not check, and nothing while Xero is not connected", async () => {
      mocks.rates.mockResolvedValue(null);
      mocks.mappings.mockResolvedValue({
        tenantId: "tenant-connected",
        rows: [{ category: "EXEMPT", taxType: "EXEMPTOUTPUT", currentTenant: true }],
      });
      expect((await readXeroTaxHealth()).problems).toEqual([]);
      mocks.mappings.mockResolvedValue({ tenantId: null, rows: [] });
      expect((await readXeroTaxHealth()).problems).toEqual([]);
    });
  });

  describe("Opening Credits stored on the Xero account another mapping uses (#4988, #5391)", () => {
    // The mapping screen's own rule and remedy (`xero-opening-credits-mapping-save.test.ts` pins the refusal),
    // with the health line's ending: here nothing was refused, the mappings are saved.
    const SHARED_ACCOUNT_PROBLEM =
      "Opening Credits cannot use the same Xero account as Hut Fee Refunds. Choose an account for Opening Credits that no other mapping uses, or change the other mapping first. The saved account mappings share that account now; change one of them under Account Mappings.";
    const shared = [
      { key: "hutFeesIncome", code: "201" },
      { key: "hutFeeRefunds", code: "2100" },
      { key: "openingCredits", code: "2100" },
    ];

    beforeEach(() => {
      accountMappingRows.mockResolvedValue(shared);
    });

    it("MUTATION: is a health problem once the stored mappings share the Opening Credits account, naming the other role", async () => {
      expect((await readXeroTaxHealth()).problems).toEqual([SHARED_ACCOUNT_PROBLEM]);
      expect(accountMappingRows).toHaveBeenCalledWith({ select: { key: true, code: true } });
    });

    it("never says a save was refused: the mappings it reports are stored", async () => {
      const [problem] = (await readXeroTaxHealth()).problems;
      expect(problem).not.toMatch(/No account mapping was saved/);
    });

    it("counts a role that only has its application default, compared without case or spaces", async () => {
      // No stored row for Hut Fees Income or Hut Fee Refunds: both sit on their default account, 200.
      accountMappingRows.mockResolvedValue([{ key: "openingCredits", code: " 200 " }]);
      expect((await readXeroTaxHealth()).problems).toEqual([
        expect.stringMatching(/^Opening Credits cannot use the same Xero account as .*Hut Fee Refunds.*\. Choose an account/),
      ]);
    });

    it("is reported for a club that is not GST-registered too, as the save is refused for one", async () => {
      mocks.schedule.mockResolvedValue([unregistered]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      expect((await readXeroTaxHealth()).problems).toEqual([SHARED_ACCOUNT_PROBLEM]);
    });

    it("is reported after the Exempt line when both apply", async () => {
      openingCreditsRow.mockResolvedValue({ code: "2100" });
      expect((await readXeroTaxHealth()).problems).toEqual([
        expect.stringMatching(/^Opening Credits is mapped and the club is, or is scheduled to be, GST-registered/),
        SHARED_ACCOUNT_PROBLEM,
      ]);
    });

    it("is clean while Opening Credits has an account to itself, or none", async () => {
      accountMappingRows.mockResolvedValue([
        { key: "hutFeesIncome", code: "201" },
        { key: "hutFeeRefunds", code: "202" },
        { key: "openingCredits", code: "2100" },
      ]);
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
      accountMappingRows.mockResolvedValue([
        { key: "hutFeeRefunds", code: "2100" },
        { key: "openingCredits", code: null },
      ]);
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
    });

    it("MUTATION: says nothing while Xero is not connected, and does not read the account mappings", async () => {
      mocks.mappings.mockResolvedValue({ tenantId: null, rows: [] });
      expect((await readXeroTaxHealth()).problems).toEqual([]);
      expect(accountMappingRows).not.toHaveBeenCalled();
    });
  });

  describe("Hut Fee Refunds mapped to an expense account the code in force cannot sit on (#5235)", () => {
    const REFUND_ACCOUNT_PROBLEM =
      "Hut Fee Refunds is mapped to an expense account. Xero's tax rate OUTPUT2 (15% GST on Income), which refund credit notes carry, cannot be used on expenses, so Xero would reject them. Map Hut Fee Refunds to a revenue account, or ask your accountant which account and tax rate refunds should use.";
    const CHART = [
      { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
      { code: "429", name: "General Expenses", type: "OVERHEADS", class: "EXPENSE" },
    ];
    // #5917: a goodwill line on an expense account carries Sales tax on expenses, so it needs that rate.
    const EXPENSES_RATE = rate({ taxType: "INPUT2", name: "15% GST on Expenses", revenue: false, expenses: true });
    const mapExpenses = (taxType: string | null) =>
      mocks.mappings.mockResolvedValue({
        tenantId: "tenant-connected",
        rows: taxType === null ? [] : [{ category: "SALES_TAX_ON_EXPENSES", taxType, currentTenant: true }],
      });
    const EXPENSES_UNMAPPED = "It is not mapped in the connected Xero organisation.";
    const EXPENSES_UNFIT = "Sales tax on expenses: Xero's tax rate OUTPUT2 (15% GST on Income) cannot be used on expenses.";
    const goodwillTail = (reason: string) =>
      ` A goodwill line on an expense account carries the Sales tax on expenses tax category, which has no usable Xero tax rate. ${reason} Until a Full Admin maps Sales tax on expenses to a rate Xero allows on expenses, on the Xero setup screen, goodwill credit notes cannot be sent to Xero.`;
    // #5563: with no goodwill account chosen, a goodwill note's line is the refund line, so it is judged too.
    const goodwillFallbackProblem = (code: string, reason = EXPENSES_UNMAPPED) =>
      `Goodwill & Write-Offs has no account chosen, so goodwill credit notes use the Hut Fee Refunds account, ${code}, which is an expense account.${goodwillTail(reason)}`;
    const goodwillMappedProblem = (reason = EXPENSES_UNMAPPED) =>
      `Goodwill & Write-Offs is mapped to account 429, which is an expense account.${goodwillTail(reason)}`;
    // #5917 review: an account the stored chart cannot class stops every goodwill note at the send.
    const goodwillUnclassedProblem = (lead: string) =>
      `${lead} which the stored Xero chart of accounts does not list with a class, so whether a goodwill line on it is income or an expense, and so its tax, cannot be decided, and goodwill credit notes are not sent to Xero. Refresh the chart of accounts on the Xero setup screen, and choose an account it lists if this one has gone.`;
    type StoredMapping = { code: string | null; itemCode?: string | null };
    /** The stored mapping rows by key; a key not named is unset. */
    const storeMappings = (rows: Record<string, StoredMapping | null>) =>
      openingCreditsRow.mockImplementation(async ({ where }: { where: { key: string } }) => {
        const row = rows[where.key];
        return row ? { itemCode: null, ...row } : null;
      });
    /** The stored Hut Fee Refunds row; every other key is unset. */
    const storeRefundMapping = (row: StoredMapping | null) => storeMappings({ hutFeeRefunds: row });

    beforeEach(() => {
      storedChart.mockResolvedValue(CHART);
      storeRefundMapping({ code: "429" });
      // The refund cases: goodwill's own tax is usable, so only refunds are judged.
      mapExpenses("INPUT2");
      mocks.rates.mockResolvedValue([rate({}), EXPENSES_RATE]);
    });

    it("MUTATION: is a health problem for a registered club whose code cannot be used on expenses", async () => {
      expect((await readXeroTaxHealth()).problems).toEqual([REFUND_ACCOUNT_PROBLEM]);
    });

    it("is clean when Xero lets the code in force sit on an expense account", async () => {
      mocks.rates.mockResolvedValue([rate({ expenses: true }), EXPENSES_RATE]);
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
    });

    it("is clean on a revenue account, and on the default while no code is stored", async () => {
      storeRefundMapping({ code: "200" });
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
      storeRefundMapping(null);
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
    });

    it("has nothing to check for a club that is not registered, and reads neither the mapping nor the chart", async () => {
      mocks.schedule.mockResolvedValue([unregistered]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      mapExpenses(null);
      await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
      expect(openingCreditsRow).not.toHaveBeenCalledWith(expect.objectContaining({ where: { key: "hutFeeRefunds" } }));
      expect(storedChart).not.toHaveBeenCalled();
    });

    it("says nothing about what it cannot place: no stored chart, a code the chart does not list, or unread rates", async () => {
      storedChart.mockResolvedValue(null);
      expect((await readXeroTaxHealth()).problems).toEqual([]);
      storedChart.mockResolvedValue(CHART);
      storeRefundMapping({ code: "777" });
      // The refund line is not placed; the goodwill line falling back to it cannot be coded, which is said.
      expect((await readXeroTaxHealth()).problems).toEqual([
        goodwillUnclassedProblem("Goodwill & Write-Offs has no account chosen, so goodwill credit notes use the Hut Fee Refunds account, 777,"),
      ]);
      storeRefundMapping({ code: "429" });
      mocks.rates.mockResolvedValue(null);
      expect((await readXeroTaxHealth()).problems).toEqual([]);
    });

    it("judges the account the refund line names: none when a Xero item supplies it", async () => {
      // An organisation whose account 200, the default, is an expense account.
      storedChart.mockResolvedValue([{ code: "200", name: "Refunds", type: "EXPENSE", class: "EXPENSE" }]);
      storeRefundMapping(null);
      expect((await readXeroTaxHealth()).problems).toEqual([REFUND_ACCOUNT_PROBLEM]);
      // With an item code and no chosen account, the line carries no account code: Xero takes it from the item.
      storeRefundMapping({ code: null, itemCode: "REFUND-ITEM" });
      expect((await readXeroTaxHealth()).problems).toEqual([]);
    });

    it("#5235 review: judges every registered period a refundable booking can still anchor to, not only today's", async () => {
      // Registered on OUTPUT2 until 1 June 2026, unregistered from then (today is 1 July 2026).
      const unregisteredFromJune = period({ gstRegistered: false, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-06-01") });
      mocks.schedule.mockResolvedValue([period(), unregisteredFromJune]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      // No refundable booking from before June: only today's unregistered period is reachable.
      refundableBooking.mockResolvedValue(null);
      expect((await readXeroTaxHealth()).problems).toEqual([]);
      // A booking made in May, its stay still to come, is refunded under May's OUTPUT2.
      refundableBooking.mockResolvedValue({ createdAt: new Date("2026-05-10T00:00:00.000Z"), parentBooking: null });
      expect((await readXeroTaxHealth()).problems).toEqual([REFUND_ACCOUNT_PROBLEM]);
      const where = (refundableBooking.mock.calls[0] as unknown as [{ where: unknown }])[0].where;
      expect(where).toMatchObject({
        OR: [{ checkOut: { gte: new Date("2026-07-01T00:00:00.000Z") } }, { payment: { status: { in: ["SUCCEEDED", "PARTIALLY_REFUNDED"] } } }],
      });
    });

    it("#5235 review: judges a registration scheduled after today", async () => {
      const registersInAugust = period({ effectiveFrom: requireCalendarDate("2026-08-01") });
      mocks.schedule.mockResolvedValue([unregistered, registersInAugust]);
      mocks.organisation.mockResolvedValue({ paysTax: false });
      expect((await readXeroTaxHealth()).problems).toContain(REFUND_ACCOUNT_PROBLEM);
    });

    it("leaves a code Xero no longer has to the code's own problem", async () => {
      mocks.rates.mockResolvedValue([rate({ taxType: "OTHER" }), EXPENSES_RATE]);
      expect((await readXeroTaxHealth()).problems).toEqual([expect.stringMatching(/no tax rate with the code OUTPUT2/)]);
    });

    describe("a goodwill line on an expense account, which carries Sales tax on expenses (#5563, #5917)", () => {
      beforeEach(() => {
        refundableBooking.mockResolvedValue(null);
        unsentGrantNote.mockResolvedValue(null);
        // Refunds stay on the default revenue account; goodwill has an expense account of its own.
        storeMappings({ goodwillWriteOffs: { code: "429" } });
        mapExpenses(null);
      });

      it("MUTATION: warns while Sales tax on expenses is unmapped, naming the goodwill account, and clears once it is mapped", async () => {
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
        mapExpenses("INPUT2");
        await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
      });

      it("MUTATION: warns when Sales tax on expenses is mapped to a rate Xero refuses on expenses, beside the category's own fault", async () => {
        mapExpenses("OUTPUT2");
        expect((await readXeroTaxHealth()).problems).toEqual([EXPENSES_UNFIT, goodwillMappedProblem(EXPENSES_UNFIT)]);
      });

      it("MUTATION: no longer reports goodwill on an expense account as a rejection of the income rate", async () => {
        // The #5563 warning fired whenever the income code could not sit on expenses; that code is no longer sent there.
        mapExpenses("INPUT2");
        mocks.rates.mockResolvedValue([rate({ expenses: false }), EXPENSES_RATE]);
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("is clean for goodwill on an income account, whatever Sales tax on expenses is", async () => {
        storeMappings({ goodwillWriteOffs: { code: "200" } });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("judges goodwill falling back to an expense Hut Fee Refunds account, naming that account", async () => {
        // A club whose income code Xero allows on expenses may keep refunds there.
        storeMappings({ hutFeeRefunds: { code: "429" } });
        mocks.rates.mockResolvedValue([rate({ expenses: true }), EXPENSES_RATE]);
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillFallbackProblem("429")]);
        // With an item and no chosen account, the line names no account to judge.
        storeMappings({ hutFeeRefunds: { code: null, itemCode: "REFUND-ITEM" } });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("is judged on the goodwill account, not on the refunds account it no longer falls back to", async () => {
        // Refunds on an expense account, goodwill on a code the chart does not list: the goodwill line cannot be coded.
        storeMappings({ hutFeeRefunds: { code: "429" }, goodwillWriteOffs: { code: "777" } });
        expect((await readXeroTaxHealth()).problems).toEqual([
          REFUND_ACCOUNT_PROBLEM,
          goodwillUnclassedProblem("Goodwill & Write-Offs is mapped to account 777,"),
        ]);
        // Both on expense accounts: each is reported under its own mapping.
        storeMappings({ hutFeeRefunds: { code: "429" }, goodwillWriteOffs: { code: "429" } });
        expect((await readXeroTaxHealth()).problems).toEqual([REFUND_ACCOUNT_PROBLEM, goodwillMappedProblem()]);
      });

      it("says nothing about what it cannot place: no stored chart, or a mapped rate it could not read", async () => {
        storedChart.mockResolvedValue(null);
        expect((await readXeroTaxHealth()).problems).toEqual([]);
        storedChart.mockResolvedValue(CHART);
        mapExpenses("INPUT2");
        mocks.rates.mockResolvedValue(null);
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("still warns of an unmapped category while Xero's rates cannot be read", async () => {
        mocks.rates.mockResolvedValue(null);
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
      });

      it("says nothing while Xero is not connected", async () => {
        mocks.mappings.mockResolvedValue({ tenantId: null, rows: [] });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
        expect(storedChart).not.toHaveBeenCalled();
      });

      it("MUTATION: warns of a goodwill account the stored chart cannot class, whatever Sales tax on expenses is", async () => {
        storeMappings({ goodwillWriteOffs: { code: "777" } });
        mapExpenses("INPUT2");
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillUnclassedProblem("Goodwill & Write-Offs is mapped to account 777,")]);
        // An unregistered club's goodwill notes carry no tax, so the class decides nothing.
        mocks.schedule.mockResolvedValue([unregistered]);
        mocks.organisation.mockResolvedValue({ paysTax: false });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("MUTATION: judges a grant note still queued or failed under an earlier registration (#5917 review)", async () => {
        // Registered on OUTPUT2 until 1 June 2026, unregistered from then, and no refundable booking.
        const unregisteredFromJune = period({ gstRegistered: false, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-06-01") });
        mocks.schedule.mockResolvedValue([period(), unregisteredFromJune]);
        mocks.organisation.mockResolvedValue({ paysTax: false });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
        // A grant approved in May whose note has not reached Xero is still sent under May's OUTPUT2.
        unsentGrantNote.mockResolvedValue({ createdAt: new Date("2026-05-10T00:00:00.000Z") });
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
        const query = (unsentGrantNote.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];
        expect(query).toEqual({
          where: {
            queueType: "ADMIN_GRANT_CREDIT_NOTE",
            status: { in: ["PENDING", "RUNNING", "WAITING_PAYMENT", "FAILED", "PARTIAL"] },
            manuallyResolvedAt: null,
            requestPayload: { path: ["mappingKey"], equals: "goodwillWriteOffs" },
          },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        });
      });

      it("MUTATION: does not let an unsent grant on another account, such as an old age-up credit, widen the goodwill reach (#5917 review)", async () => {
        const unregisteredFromJune = period({ gstRegistered: false, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-06-01") });
        mocks.schedule.mockResolvedValue([period(), unregisteredFromJune]);
        mocks.organisation.mockResolvedValue({ paysTax: false });
        // The queue holds one unsent grant from May, on the age-up account: the read answers it only if it asks for every account.
        const queued = [{ createdAt: new Date("2026-05-10T00:00:00.000Z"), mappingKey: "ageUpCredit" }];
        unsentGrantNote.mockImplementation((async (query: { where: { requestPayload?: { equals: string } } }) => {
          const wanted = query.where.requestPayload?.equals;
          return queued.find((row) => wanted === undefined || row.mappingKey === wanted) ?? null;
        }) as never);
        expect((await readXeroTaxHealth()).problems).toEqual([]);
        queued.push({ createdAt: new Date("2026-05-20T00:00:00.000Z"), mappingKey: "goodwillWriteOffs" });
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
      });

      it("does not let a queued grant note widen the refund line's reach", async () => {
        const unregisteredFromJune = period({ gstRegistered: false, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-06-01") });
        mocks.schedule.mockResolvedValue([period(), unregisteredFromJune]);
        mocks.organisation.mockResolvedValue({ paysTax: false });
        storeMappings({ hutFeeRefunds: { code: "429" }, goodwillWriteOffs: { code: "200" } });
        unsentGrantNote.mockResolvedValue({ createdAt: new Date("2026-05-10T00:00:00.000Z") });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
      });

      it("judges the codes a goodwill note can still carry: an earlier booking's, and a registration scheduled after today", async () => {
        // Registered on OUTPUT2 until 1 June 2026, unregistered from then: a grant made today carries no tax.
        const unregisteredFromJune = period({ gstRegistered: false, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-06-01") });
        mocks.schedule.mockResolvedValue([period(), unregisteredFromJune]);
        mocks.organisation.mockResolvedValue({ paysTax: false });
        expect((await readXeroTaxHealth()).problems).toEqual([]);
        expect(storedChart).not.toHaveBeenCalled();
        // A legacy grant spent on a booking made in May is noted under May's OUTPUT2.
        refundableBooking.mockResolvedValue({ createdAt: new Date("2026-05-10T00:00:00.000Z"), parentBooking: null });
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
        // A grant approved once the club registers in August carries August's code.
        refundableBooking.mockResolvedValue(null);
        mocks.schedule.mockResolvedValue([unregistered, period({ effectiveFrom: requireCalendarDate("2026-08-01") })]);
        expect((await readXeroTaxHealth()).problems).toEqual([goodwillMappedProblem()]);
      });
    });
  });

  it("does not judge mappings while Xero is not connected (#5209)", async () => {
    mocks.mappings.mockResolvedValue({ tenantId: null, rows: [{ category: "EXEMPT", taxType: "GONE", currentTenant: false }] });
    await expect(readXeroTaxHealth()).resolves.toEqual({ checked: true, problems: [] });
  });
});
