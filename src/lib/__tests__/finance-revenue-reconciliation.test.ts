import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockListFinanceSnapshots,
  mockBookingGuestNightAggregate,
  mockMemberSubscriptionCount,
  mockGetAccountMapping,
  mockGetResolvedAccountMapping,
} = vi.hoisted(() => ({
  mockListFinanceSnapshots: vi.fn(),
  mockBookingGuestNightAggregate: vi.fn(),
  mockMemberSubscriptionCount: vi.fn(),
  mockGetAccountMapping: vi.fn(),
  mockGetResolvedAccountMapping: vi.fn(),
}));

vi.mock("@/lib/finance-sync-storage", () => ({
  DEFAULT_FINANCE_SNAPSHOT_SCOPE: "default",
  listFinanceSnapshots: mockListFinanceSnapshots,
}));

vi.mock("@/lib/finance-booking-metrics", () => ({
  FINANCE_REALIZED_BOOKING_STATUSES: ["CONFIRMED", "PAID", "COMPLETED"],
}));

vi.mock("@/lib/xero-mappings", () => ({
  getAccountMapping: mockGetAccountMapping,
  getResolvedAccountMapping: mockGetResolvedAccountMapping,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    bookingGuestNight: { aggregate: mockBookingGuestNightAggregate },
    memberSubscription: { count: mockMemberSubscriptionCount },
  },
}));

const ACCOUNT_CODE_DEFAULTS: Record<string, string> = {
  hutFeesIncome: "200",
  hutFeeRefunds: "200",
  subscriptionIncome: "203",
};

/** A resolved mapping as `getResolvedAccountMapping` returns it. */
function resolvedMapping(
  key: string,
  configured: Record<string, string>,
  itemCodes: Record<string, string> = {}
) {
  return {
    code: configured[key] ?? ACCOUNT_CODE_DEFAULTS[key] ?? null,
    itemCode: itemCodes[key] ?? null,
    codeExplicitlyConfigured: key in configured,
  };
}

import { buildFinanceRevenueReconciliation } from "@/lib/finance-revenue-reconciliation";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

function incomePayload(lineItems: Array<[string, string]>, total: string) {
  return {
    reportDate: "2026-04-30",
    reportTitles: ["Profit and Loss", "For the month ended 30 April 2026"],
    fields: [{ fieldId: "period", description: "Period", value: "April 2026" }],
    rows: [
      {
        rowType: "Section",
        title: "Income",
        cells: [],
        rows: [
          ...lineItems.map(([label, amount]) => ({
            rowType: "Row",
            title: null,
            cells: [{ value: label }, { value: amount }],
            rows: [],
          })),
          {
            rowType: "SummaryRow",
            title: null,
            cells: [{ value: "Total Income" }, { value: total }],
            rows: [],
          },
        ],
      },
    ],
  };
}

function pnlSnapshot(payload: unknown) {
  return {
    id: "snap-1",
    snapshotType: "PROFIT_AND_LOSS_MONTHLY",
    scope: "default",
    asOfDate: new Date("2026-04-30T00:00:00.000Z"),
    periodStart: new Date("2026-04-01T00:00:00.000Z"),
    periodEnd: new Date("2026-04-30T00:00:00.000Z"),
    rowCount: 3,
    currency: "NZD",
    sourceUpdatedAt: new Date("2026-04-30T08:00:00.000Z"),
    payload,
    syncRunId: "run-1",
    createdAt: new Date("2026-04-30T08:00:00.000Z"),
    updatedAt: new Date("2026-04-30T08:00:00.000Z"),
  };
}

/** Income payload whose line rows carry a Xero account-id cell attribute. */
function incomePayloadWithAccounts(
  lineItems: Array<[string, string, string | null]>,
  total: string
) {
  return {
    reportDate: "2026-04-30",
    reportTitles: ["Profit and Loss", "For the month ended 30 April 2026"],
    fields: [{ fieldId: "period", description: "Period", value: "April 2026" }],
    rows: [
      {
        rowType: "Section",
        title: "Income",
        cells: [],
        rows: [
          ...lineItems.map(([label, amount, accountId]) => ({
            rowType: "Row",
            title: null,
            cells: [
              {
                value: label,
                attributes: accountId
                  ? [{ id: "account", value: accountId }]
                  : [],
              },
              { value: amount },
            ],
            rows: [],
          })),
          {
            rowType: "SummaryRow",
            title: null,
            cells: [{ value: "Total Income" }, { value: total }],
            rows: [],
          },
        ],
      },
    ],
  };
}

type SectionLine = [label: string, amount: string, accountId: string];

/**
 * A whole profit and loss in Xero's shape: account sections, each a list of
 * account rows carrying their AccountID, then a summary row.
 */
function profitAndLossPayload(
  sections: Array<{ title: string; lines: SectionLine[]; total: string }>
) {
  return {
    reportDate: "2026-04-30",
    reportTitles: ["Profit and Loss", "For the month ended 30 April 2026"],
    fields: [{ fieldId: "period", description: "Period", value: "April 2026" }],
    rows: sections.map(({ title, lines, total }) => ({
      rowType: "Section",
      title,
      cells: [],
      rows: [
        ...lines.map(([label, amount, accountId]) => ({
          rowType: "Row",
          title: null,
          cells: [
            { value: label, attributes: [{ id: "account", value: accountId }] },
            { value: amount },
          ],
          rows: [],
        })),
        {
          rowType: "SummaryRow",
          title: null,
          cells: [{ value: `Total ${title}` }, { value: total }],
          rows: [],
        },
      ],
    })),
  };
}

/** A CHART_OF_ACCOUNTS snapshot mapping AccountID -> GL code. */
function chartSnapshot(accounts: Array<{ accountId: string; code: string }>) {
  return {
    id: "chart-1",
    snapshotType: "CHART_OF_ACCOUNTS",
    scope: "default",
    asOfDate: new Date("2026-04-30T00:00:00.000Z"),
    periodStart: null,
    periodEnd: new Date("2026-04-30T00:00:00.000Z"),
    rowCount: accounts.length,
    currency: null,
    sourceUpdatedAt: new Date("2026-04-30T08:00:00.000Z"),
    payload: { accountCount: accounts.length, accounts },
    syncRunId: "run-1",
    createdAt: new Date("2026-04-30T08:00:00.000Z"),
    updatedAt: new Date("2026-04-30T08:00:00.000Z"),
  };
}

/** Aggregate mock that returns the member sum when filtered on isMember. */
function mockHutFees(totalCents: number, memberCents: number) {
  mockBookingGuestNightAggregate.mockImplementation(async (args: any) => {
    const isMember = args?.where?.bookingGuest?.isMember === true;
    return { _sum: { priceCents: isMember ? memberCents : totalCents } };
  });
}

describe("finance revenue reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMemberSubscriptionCount.mockResolvedValue(12);
    mockGetAccountMapping.mockImplementation(
      async (key: string) => ACCOUNT_CODE_DEFAULTS[key] ?? null
    );
    mockGetResolvedAccountMapping.mockImplementation(async (key: string) =>
      resolvedMapping(key, {})
    );
  });

  it("ties when booking hut fees match the Xero hut-fee income line", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      pnlSnapshot(
        incomePayload(
          [
            ["Hut Fees", "10,000.00"],
            ["Membership Subscriptions", "5,000.00"],
          ],
          "15,000.00"
        )
      ),
    ]);
    mockHutFees(1_000_000, 600_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    expect(result.overallStatus).toBe("TIES");
    expect(result.periods).toHaveLength(1);
    const period = result.periods[0];
    expect(period.periodLabel).toBe("April 2026");
    expect(period.xeroHutFeesIncomeCents).toBe(1_000_000);
    expect(period.xeroSubscriptionIncomeCents).toBe(500_000);
    expect(period.xeroTotalIncomeCents).toBe(1_500_000);
    expect(period.bookingHutFeesCents).toBe(1_000_000);
    expect(period.bookingMemberHutFeesCents).toBe(600_000);
    expect(period.bookingNonMemberHutFeesCents).toBe(400_000);
    expect(period.paidSubscriptionCount).toBe(12);
    expect(period.varianceCents).toBe(0);
    expect(period.status).toBe("TIES");
  });

  it("leaves a soft-deleted booking's nights out of booking hut fees (#3745)", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      pnlSnapshot(incomePayload([["Hut Fees", "10,000.00"]], "10,000.00")),
    ]);
    // The database adds a deleted booking's $600 of nights unless the booking
    // filter leaves deleted bookings out. Deliberate defence-in-depth: a
    // deleted booking is always CANCELLED (INV-ADDPAY-030), so only a direct
    // database edit gives one a listed status.
    mockBookingGuestNightAggregate.mockImplementation(async (args: any) => {
      const booking = args.where.bookingGuest.booking;
      const deletedNights = booking.deletedAt === null ? 0 : 60_000;
      return { _sum: { priceCents: 1_000_000 + deletedNights } };
    });

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    expect(result.periods[0].bookingHutFeesCents).toBe(1_000_000);
    expect(result.periods[0].status).toBe("TIES");
  });

  it("flags a material variance as not tying", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      pnlSnapshot(incomePayload([["Hut Fees", "10,000.00"]], "10,000.00")),
    ]);
    mockHutFees(800_000, 500_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    const period = result.periods[0];
    expect(period.varianceCents).toBe(200_000);
    expect(period.status).toBe("DOES_NOT_TIE");
    expect(result.overallStatus).toBe("DOES_NOT_TIE");
  });

  it("stays within tolerance for small timing differences", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      pnlSnapshot(incomePayload([["Hut Fees", "10,000.00"]], "10,000.00")),
    ]);
    // $40 gap, under the $50 / 1% tolerance.
    mockHutFees(996_000, 500_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    expect(result.periods[0].varianceCents).toBe(4_000);
    expect(result.periods[0].status).toBe("TIES");
  });

  it("reports Xero unavailable when no hut-fee income line can be identified", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      pnlSnapshot(incomePayload([["Sundry Sales", "10,000.00"]], "10,000.00")),
    ]);
    mockHutFees(1_000_000, 600_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    const period = result.periods[0];
    expect(period.xeroHutFeesIncomeCents).toBeNull();
    expect(period.varianceCents).toBeNull();
    expect(period.status).toBe("XERO_UNAVAILABLE");
    // Booking-system figures are still reported for context.
    expect(period.bookingHutFeesCents).toBe(1_000_000);
    expect(result.overallStatus).toBe("XERO_UNAVAILABLE");
  });

  it("returns no periods when there are no profit-and-loss snapshots", async () => {
    mockListFinanceSnapshots.mockResolvedValue([]);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    expect(result.periods).toHaveLength(0);
    expect(result.overallStatus).toBe("XERO_UNAVAILABLE");
  });

  it("keeps the latest snapshot per calendar month", async () => {
    mockListFinanceSnapshots.mockResolvedValue([
      {
        ...pnlSnapshot(incomePayload([["Hut Fees", "10,000.00"]], "10,000.00")),
        id: "snap-apr-30",
        asOfDate: new Date("2026-04-30T00:00:00.000Z"),
      },
      {
        ...pnlSnapshot(incomePayload([["Hut Fees", "9,000.00"]], "9,000.00")),
        id: "snap-apr-29",
        asOfDate: new Date("2026-04-29T00:00:00.000Z"),
      },
    ]);
    mockHutFees(1_000_000, 600_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    // Both snapshots are April 2026; only the newest (30th) is kept.
    expect(result.periods).toHaveLength(1);
    expect(result.periods[0].xeroHutFeesIncomeCents).toBe(1_000_000);
  });

  it("matches hut-fee and subscription income by GL code when the chart of accounts is available", async () => {
    mockListFinanceSnapshots.mockImplementation(async (args?: { snapshotType?: string }) => {
      if (args?.snapshotType === "CHART_OF_ACCOUNTS") {
        return [
          chartSnapshot([
            { accountId: "acc-hut", code: "200" },
            { accountId: "acc-subs", code: "203" },
            { accountId: "acc-subs-reversal", code: "204" },
          ]),
        ];
      }
      return [
        pnlSnapshot(
          incomePayloadWithAccounts(
            [
              ["Hut Fees", "5,000.00", "acc-hut"],
              ["Annual Subs", "300.00", "acc-subs"],
              [
                "Annual Subs Reversal - Cancelled Memberships",
                "-600.00",
                "acc-subs-reversal",
              ],
            ],
            "4,700.00"
          )
        ),
      ];
    });
    mockHutFees(500_000, 300_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    const period = result.periods[0];
    expect(period.incomeMatchStrategy).toBe("GL_CODE");
    expect(mockGetAccountMapping).toHaveBeenCalledWith("hutFeesIncome");
    expect(mockGetAccountMapping).toHaveBeenCalledWith("subscriptionIncome");
    // Hut fees: only the GL code 200 account.
    expect(period.xeroHutFeesIncomeCents).toBe(500_000);
    // Subscription income: only the GL code 203 account ("Annual Subs"), NOT the
    // separate reversal account (code 204). Label matching would have done the
    // opposite — see the fallback test below.
    expect(period.xeroSubscriptionIncomeCents).toBe(30_000);
    expect(period.varianceCents).toBe(0);
    expect(period.status).toBe("TIES");
  });

  it("falls back to label matching when no chart-of-accounts snapshot is available", async () => {
    mockListFinanceSnapshots.mockImplementation(async (args?: { snapshotType?: string }) => {
      if (args?.snapshotType === "CHART_OF_ACCOUNTS") {
        return [];
      }
      return [
        pnlSnapshot(
          incomePayloadWithAccounts(
            [
              ["Hut Fees", "5,000.00", "acc-hut"],
              ["Annual Subs", "300.00", "acc-subs"],
              [
                "Annual Subs Reversal - Cancelled Memberships",
                "-600.00",
                "acc-subs-reversal",
              ],
            ],
            "4,700.00"
          )
        ),
      ];
    });
    mockHutFees(500_000, 300_000);

    const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
      now: new Date("2026-04-30T10:00:00.000Z"),
    });

    const period = result.periods[0];
    expect(period.incomeMatchStrategy).toBe("LABEL");
    // "Hut Fees" still matches the hut-fee keyword.
    expect(period.xeroHutFeesIncomeCents).toBe(500_000);
    // But only the reversal line matches the subscription keywords ("membership");
    // "Annual Subs" is missed. This brittleness is why GL-code matching is preferred.
    expect(period.xeroSubscriptionIncomeCents).toBe(-60_000);
    expect(mockGetAccountMapping).not.toHaveBeenCalled();
    // Label matching cannot find a refund account, so it does not claim one.
    expect(period.refundAccount).toBe("NOT_IDENTIFIED");
    expect(period.xeroHutFeeRefundsCents).toBeNull();
  });

  /**
   * Gross income versus refunds (#5564). The booking nights are net of refunds
   * (a cancelled booking's nights leave the sum), so Xero is compared net too,
   * however the club codes its refunds. Each case pairs a tie with a genuine
   * $1,000 gap that must still be reported.
   */
  describe("hut-fee refunds", () => {
    const CHART = chartSnapshot([
      { accountId: "acc-200", code: "200" },
      { accountId: "acc-205", code: "205" },
      { accountId: "acc-210", code: "210" },
      { accountId: "acc-480", code: "480" },
      { accountId: "acc-4000", code: "4000" },
      { accountId: "acc-subs", code: "203" },
    ]);

    function withMappings(
      codes: Record<string, string>,
      itemCodes: Record<string, string> = {}
    ) {
      mockGetAccountMapping.mockImplementation(
        async (key: string) => codes[key] ?? ACCOUNT_CODE_DEFAULTS[key] ?? null
      );
      mockGetResolvedAccountMapping.mockImplementation(async (key: string) =>
        resolvedMapping(key, codes, itemCodes)
      );
    }

    function withProfitAndLoss(payload: unknown) {
      mockListFinanceSnapshots.mockImplementation(
        async (args?: { snapshotType?: string }) =>
          args?.snapshotType === "CHART_OF_ACCOUNTS"
            ? [CHART]
            : [pnlSnapshot(payload)]
      );
    }

    async function reconcile(bookingCents: number) {
      mockHutFees(bookingCents, 0);
      const result = await buildFinanceRevenueReconciliation(CLUB_FORMAT_TEST, {
        now: new Date("2026-04-30T10:00:00.000Z"),
      });
      return result.periods[0];
    }

    // $10,000 invoiced, $2,000 refunded on a refund credit note posted to the
    // same account: Xero's line is already the net $8,000.
    const NET_ON_ONE_ACCOUNT = (accountId: string) =>
      profitAndLossPayload([
        { title: "Income", lines: [["Hut Fees", "8,000.00", accountId]], total: "8,000.00" },
      ]);

    it("takes the shared default code 200 as already net, and does not subtract refunds twice", async () => {
      withProfitAndLoss(NET_ON_ONE_ACCOUNT("acc-200"));

      const ties = await reconcile(800_000);
      expect(ties).toMatchObject({
        refundAccount: "SAME_ACCOUNT_AS_INCOME",
        xeroHutFeesIncomeCents: 800_000,
        xeroHutFeeRefundsCents: null,
        xeroNetHutFeesCents: 800_000,
        varianceCents: 0,
        status: "TIES",
      });

      const gap = await reconcile(900_000);
      expect(gap).toMatchObject({ varianceCents: -100_000, status: "DOES_NOT_TIE" });
    });

    it("takes refunds mapped to the club's own income account as already net", async () => {
      withMappings({ hutFeesIncome: "205", hutFeeRefunds: "205" });
      withProfitAndLoss(NET_ON_ONE_ACCOUNT("acc-205"));

      expect(await reconcile(800_000)).toMatchObject({
        refundAccount: "SAME_ACCOUNT_AS_INCOME",
        xeroNetHutFeesCents: 800_000,
        status: "TIES",
      });
      expect(await reconcile(700_000)).toMatchObject({
        varianceCents: 100_000,
        status: "DOES_NOT_TIE",
      });
    });

    it("takes a separate revenue refund account off gross income", async () => {
      withMappings({ hutFeeRefunds: "210" });
      withProfitAndLoss(
        profitAndLossPayload([
          {
            title: "Income",
            lines: [
              ["Hut Fees", "10,000.00", "acc-200"],
              ["Hut Fee Refunds", "-2,000.00", "acc-210"],
            ],
            total: "8,000.00",
          },
        ])
      );

      const ties = await reconcile(800_000);
      expect(ties).toMatchObject({
        refundAccount: "SEPARATE_ACCOUNT",
        xeroHutFeesIncomeCents: 1_000_000,
        xeroHutFeeRefundsCents: 200_000,
        xeroNetHutFeesCents: 800_000,
        varianceCents: 0,
        status: "TIES",
      });

      const gap = await reconcile(700_000);
      expect(gap).toMatchObject({ varianceCents: 100_000, status: "DOES_NOT_TIE" });
    });

    it("takes a separate expense refund account off gross income", async () => {
      withMappings({ hutFeeRefunds: "480" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Hut Fees", "10,000.00", "acc-200"]], total: "10,000.00" },
          {
            title: "Less Operating Expenses",
            lines: [["Hut Fee Refunds", "2,000.00", "acc-480"]],
            total: "2,000.00",
          },
        ])
      );

      const ties = await reconcile(800_000);
      expect(ties).toMatchObject({
        refundAccount: "SEPARATE_ACCOUNT",
        xeroHutFeesIncomeCents: 1_000_000,
        xeroHutFeeRefundsCents: 200_000,
        xeroNetHutFeesCents: 800_000,
        varianceCents: 0,
        status: "TIES",
      });

      // Without the refund the gross $10,000 would have looked like a $2,000
      // gap; a real one of $1,000 still shows.
      const gap = await reconcile(900_000);
      expect(gap).toMatchObject({ varianceCents: -100_000, status: "DOES_NOT_TIE" });
    });

    it("subtracts refunds left on code 200 when hut-fee income has moved to another account", async () => {
      // Hut Fees Income re-mapped to 205; Hut Fee Refunds still on its default
      // 200, so refund credit notes post to 200 and are a separate account.
      withMappings({ hutFeesIncome: "205" });
      withProfitAndLoss(
        profitAndLossPayload([
          {
            title: "Income",
            lines: [
              ["Hut Fees", "10,000.00", "acc-205"],
              ["Sales", "-2,000.00", "acc-200"],
            ],
            total: "8,000.00",
          },
        ])
      );

      expect(await reconcile(800_000)).toMatchObject({
        refundAccount: "SEPARATE_ACCOUNT",
        xeroHutFeeRefundsCents: 200_000,
        xeroNetHutFeesCents: 800_000,
        status: "TIES",
      });
      expect(await reconcile(1_000_000)).toMatchObject({
        varianceCents: -200_000,
        status: "DOES_NOT_TIE",
      });
    });

    it("reports a refund-only month against the bookings rather than as unavailable", async () => {
      withMappings({ hutFeeRefunds: "480" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Annual Subs", "300.00", "acc-subs"]], total: "300.00" },
          {
            title: "Less Operating Expenses",
            lines: [["Hut Fee Refunds", "500.00", "acc-480"]],
            total: "500.00",
          },
        ])
      );

      expect(await reconcile(0)).toMatchObject({
        xeroHutFeesIncomeCents: null,
        xeroHutFeeRefundsCents: 50_000,
        xeroNetHutFeesCents: -50_000,
        varianceCents: -50_000,
        status: "DOES_NOT_TIE",
      });
    });

    it("sizes the tolerance on the net figure, so large gross income cannot hide a gap", async () => {
      withMappings({ hutFeeRefunds: "480" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Hut Fees", "100,000.00", "acc-200"]], total: "100,000.00" },
          {
            title: "Less Operating Expenses",
            lines: [["Hut Fee Refunds", "95,000.00", "acc-480"]],
            total: "95,000.00",
          },
        ])
      );

      // Net $5,000 against $4,500 booked: $500 is inside 1% of the $100,000
      // gross, but well outside the $50 band the net figure allows.
      expect(await reconcile(450_000)).toMatchObject({
        varianceCents: 50_000,
        status: "DOES_NOT_TIE",
      });
    });

    it("finds hut-fee income and refunds on Other Income accounts", async () => {
      withMappings({ hutFeesIncome: "205", hutFeeRefunds: "210" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Annual Subs", "300.00", "acc-subs"]], total: "300.00" },
          {
            title: "Other Income",
            lines: [
              ["Hut Fees", "10,000.00", "acc-205"],
              ["Hut Fee Refunds", "-2,000.00", "acc-210"],
            ],
            total: "8,000.00",
          },
        ])
      );

      expect(await reconcile(800_000)).toMatchObject({
        xeroHutFeesIncomeCents: 1_000_000,
        xeroHutFeeRefundsCents: 200_000,
        xeroSubscriptionIncomeCents: 30_000,
        status: "TIES",
      });
    });

    it("still reports Xero unavailable when neither hut-fee account has a row", async () => {
      withMappings({ hutFeeRefunds: "480" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Annual Subs", "300.00", "acc-subs"]], total: "300.00" },
        ])
      );

      expect(await reconcile(500_000)).toMatchObject({
        xeroNetHutFeesCents: null,
        varianceCents: null,
        status: "XERO_UNAVAILABLE",
      });
    });

    // Hut Fees Income moved to 4000; Hut Fee Refunds left unset, so refunds
    // post to the default 200, which also holds $500 of other sales. $1,000
    // invoiced and $200 refunded leaves 200 at +$300: a credit, not a refund.
    const CREDIT_ON_REFUND_ACCOUNT = () =>
      profitAndLossPayload([
        {
          title: "Income",
          lines: [
            ["Hut Fees", "1,000.00", "acc-4000"],
            ["Sales", "300.00", "acc-200"],
          ],
          total: "1,300.00",
        },
      ]);

    it("never ties when the refund account has a credit balance, even when the sums match", async () => {
      withMappings({ hutFeesIncome: "4000" });
      withProfitAndLoss(CREDIT_ON_REFUND_ACCOUNT());

      // A genuine $500 booking was never invoiced (bookings $1,300): netting the
      // credit in would show 0 and hide the true -$500 gap.
      expect(await reconcile(130_000)).toMatchObject({
        refundAccount: "SEPARATE_ACCOUNT",
        xeroHutFeeRefundsCents: -30_000,
        xeroNetHutFeesCents: 130_000,
        varianceCents: 0,
        refundAccountHasCredit: true,
        status: "DOES_NOT_TIE",
      });
    });

    it("flags the refund account's credit balance when every booking was invoiced", async () => {
      withMappings({ hutFeesIncome: "4000" });
      withProfitAndLoss(CREDIT_ON_REFUND_ACCOUNT());

      expect(await reconcile(80_000)).toMatchObject({
        xeroHutFeeRefundsCents: -30_000,
        varianceCents: 50_000,
        refundAccountHasCredit: true,
        status: "DOES_NOT_TIE",
      });
    });

    it("nets nothing when refund lines take a Xero item's own account", async () => {
      // An item code with the account left on its default: posting sends no
      // account code, so Xero uses the item's account, which the app cannot see.
      withMappings({ hutFeesIncome: "205" }, { hutFeeRefunds: "REFUND" });
      withProfitAndLoss(
        profitAndLossPayload([
          {
            title: "Income",
            lines: [
              ["Hut Fees", "10,000.00", "acc-205"],
              ["Sales", "-2,000.00", "acc-200"],
            ],
            total: "8,000.00",
          },
        ])
      );

      expect(await reconcile(1_000_000)).toMatchObject({
        refundAccount: "ITEM_ACCOUNT_UNKNOWN",
        xeroHutFeesIncomeCents: 1_000_000,
        xeroHutFeeRefundsCents: null,
        xeroNetHutFeesCents: 1_000_000,
        refundAccountHasCredit: false,
        status: "TIES",
      });
    });

    it("reads an explicitly configured refund account even when an item code is set", async () => {
      withMappings({ hutFeeRefunds: "480" }, { hutFeeRefunds: "REFUND" });
      withProfitAndLoss(
        profitAndLossPayload([
          { title: "Income", lines: [["Hut Fees", "10,000.00", "acc-200"]], total: "10,000.00" },
          {
            title: "Less Operating Expenses",
            lines: [["Hut Fee Refunds", "2,000.00", "acc-480"]],
            total: "2,000.00",
          },
        ])
      );

      expect(await reconcile(800_000)).toMatchObject({
        refundAccount: "SEPARATE_ACCOUNT",
        xeroNetHutFeesCents: 800_000,
        status: "TIES",
      });
    });

    it("still reads refunds when the month has no income section", async () => {
      withMappings({ hutFeeRefunds: "480" });
      withProfitAndLoss(
        profitAndLossPayload([
          {
            title: "Less Operating Expenses",
            lines: [["Hut Fee Refunds", "500.00", "acc-480"]],
            total: "500.00",
          },
        ])
      );

      expect(await reconcile(0)).toMatchObject({
        xeroHutFeesIncomeCents: null,
        xeroHutFeeRefundsCents: 50_000,
        xeroNetHutFeesCents: -50_000,
        xeroTotalIncomeCents: null,
        varianceCents: -50_000,
        status: "DOES_NOT_TIE",
      });
    });
  });
});
