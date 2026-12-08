/**
 * THE ONE WRITER of the club's tax schedule (#4632, ALP-757): a change to
 * today's treatment starts tomorrow at the earliest; a past treatment change is
 * allowed only over a closed range no booking or subscription anchors in; a
 * change that leaves every date's treatment alone (a GST return record) is
 * allowed for any period; Xero is read, before the transaction, only when the
 * module is on and a treatment changes; and every save and delete writes its
 * audit row in the same Serializable transaction. The frozen clock's club
 * today is 2026-07-01, so the earliest change date is 2026-07-02.
 *
 * The table is an in-memory fake that applies each write, so a sequence of
 * saves is judged against the schedule the earlier ones left.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireCalendarDate } from "@/lib/club-time";
import type { XeroTaxRateOption } from "@/lib/xero-tax-rate-options";

type Row = {
  id: string;
  gstRegistered: boolean;
  taxRateBasisPoints: number;
  xeroTaxType: string | null;
  effectiveFrom: Date;
  returnFrequency: string | null;
  accountingBasis: string | null;
};

const h = vi.hoisted(() => {
  const rows: Row[] = [];
  const sorted = () => [...rows].sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime()).map((row) => ({ ...row }));
  const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();
  const clubTaxSettings = {
    findMany: vi.fn(async () => sorted()),
    create: vi.fn(async ({ data }: { data: Row }) => {
      rows.push({ ...data });
    }),
    upsert: vi.fn(async ({ where, create, update }: { where: { id: string }; create: Row; update: Partial<Row> }) => {
      const existing = rows.find((row) => row.id === where.id);
      if (existing) Object.assign(existing, update);
      else rows.push({ ...create });
    }),
    updateMany: vi.fn(async ({ where, data }: { where: { effectiveFrom: Date }; data: Partial<Row> }) => {
      const existing = rows.find((row) => sameDay(row.effectiveFrom, where.effectiveFrom) && row.id !== "default");
      if (existing) Object.assign(existing, data);
    }),
    deleteMany: vi.fn(async ({ where }: { where: { effectiveFrom: Date } }) => {
      const index = rows.findIndex((row) => sameDay(row.effectiveFrom, where.effectiveFrom) && row.id !== "default");
      if (index >= 0) rows.splice(index, 1);
    }),
  };
  const tx = {
    clubTaxSettings,
    booking: { count: vi.fn(async () => 0) },
    membershipSubscriptionCharge: { count: vi.fn(async () => 0) },
    memberSubscription: { count: vi.fn(async () => 0) },
    xeroSyncOperation: { count: vi.fn(async (_args?: { where: unknown }) => 0) },
    memberMoneyLine: { count: vi.fn(async (_args?: { where: unknown }) => 0) },
    auditLog: { create: vi.fn() },
  };
  return {
    rows,
    tx,
    prisma: {
      clubTaxSettings,
      $transaction: vi.fn(async (callback: (client: unknown) => unknown, _options?: unknown) => callback(tx)),
    },
    flags: { xeroIntegration: true },
    readXeroTaxRates: vi.fn(),
  };
});
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/module-settings", () => ({ loadEffectiveModuleFlagsStrict: async () => h.flags }));
vi.mock("@/lib/xero-tax-rates", () => ({ readXeroTaxRates: h.readXeroTaxRates }));

import {
  deleteClubTaxPeriod,
  earliestClubTaxChangeDate,
  saveClubTaxPeriod,
  type ClubTaxPeriodInput,
} from "@/lib/club-tax-settings-write";

const ACTOR = "member-full-admin";
const request = new Request("https://club.example.com/api/admin/club-tax", { method: "PUT" });
const date = (value: string) => requireCalendarDate(value);
const instant = (value: string) => new Date(`${value}T00:00:00.000Z`);
const RATES: XeroTaxRateOption[] = [
  { taxType: "OUTPUT2", name: "15% GST on Income", rateBasisPoints: 1500, active: true, revenue: true, expenses: false },
  { taxType: "TAX009", name: "17% GST on Income", rateBasisPoints: 1700, active: true, revenue: true, expenses: false },
];

function seed(...rows: Array<Omit<Partial<Row>, "effectiveFrom"> & { id: string; effectiveFrom: string }>) {
  for (const row of rows) {
    h.rows.push({
      gstRegistered: true,
      taxRateBasisPoints: 1500,
      xeroTaxType: "OUTPUT2",
      returnFrequency: null,
      accountingBasis: null,
      ...row,
      effectiveFrom: instant(row.effectiveFrom),
    });
  }
}

const registered = (effectiveFrom: string, overrides: Partial<ClubTaxPeriodInput> = {}): ClubTaxPeriodInput => ({
  gstRegistered: true,
  taxRateBasisPoints: 1500,
  xeroTaxType: "OUTPUT2",
  effectiveFrom: date(effectiveFrom),
  returnFrequency: "TWO_MONTHLY",
  accountingBasis: "PAYMENTS",
  ...overrides,
});
const unregistered = (effectiveFrom: string): ClubTaxPeriodInput => ({
  gstRegistered: false,
  taxRateBasisPoints: 1500,
  xeroTaxType: "OUTPUT2",
  effectiveFrom: date(effectiveFrom),
  returnFrequency: "MONTHLY",
  accountingBasis: "INVOICE",
});

const save = (input: ClubTaxPeriodInput, replacing: string | null = null) =>
  saveClubTaxPeriod({ input, replacing: replacing === null ? null : date(replacing), actingMemberId: ACTOR, request });
const remove = (effectiveFrom: string) => deleteClubTaxPeriod({ effectiveFrom: date(effectiveFrom), actingMemberId: ACTOR, request });

/** The stored schedule, as the dates and the columns a test reads. */
async function stored() {
  return (await h.prisma.clubTaxSettings.findMany()).map(
    ({ id, effectiveFrom, gstRegistered, taxRateBasisPoints, xeroTaxType, returnFrequency, accountingBasis }) => ({
      default: id === "default",
      from: effectiveFrom.toISOString().slice(0, 10),
      gstRegistered,
      taxRateBasisPoints,
      xeroTaxType,
      returnFrequency,
      accountingBasis,
    }));
}

function lastAudit(): Record<string, unknown> {
  const calls = h.tx.auditLog.create.mock.calls;
  return (calls.at(-1)![0] as { data: Record<string, unknown> }).data;
}

function nothingWritten() {
  for (const write of ["create", "upsert", "updateMany", "deleteMany"] as const) {
    expect(h.prisma.clubTaxSettings[write]).not.toHaveBeenCalled();
  }
  expect(h.tx.auditLog.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.rows.splice(0);
  h.flags.xeroIntegration = true;
  h.readXeroTaxRates.mockResolvedValue(RATES);
  h.tx.booking.count.mockResolvedValue(0);
  h.tx.membershipSubscriptionCharge.count.mockResolvedValue(0);
  h.tx.memberSubscription.count.mockResolvedValue(0);
  h.tx.xeroSyncOperation.count.mockResolvedValue(0);
  h.tx.memberMoneyLine.count.mockResolvedValue(0);
});

describe("a change to today's treatment", () => {
  it("starts tomorrow in club time at the earliest, and refuses today", async () => {
    await expect(earliestClubTaxChangeDate()).resolves.toBe("2026-07-02");
    await expect(save(unregistered("2026-07-01"))).resolves.toEqual({ refused: "not-future", earliest: "2026-07-02" });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("stores an unregistered period with no rate, code or return record, plus its audit row, Serializable", async () => {
    const outcome = await save(unregistered("2026-07-02"));
    expect(outcome).toEqual({
      changed: true,
      period: {
        gstRegistered: false,
        taxRateBasisPoints: 0,
        xeroTaxType: null,
        effectiveFrom: "2026-07-02",
        returnFrequency: null,
        accountingBasis: null,
      },
    });
    // An unregistered period names no code, so Xero is not asked.
    expect(h.readXeroTaxRates).not.toHaveBeenCalled();
    const data = h.prisma.clubTaxSettings.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ gstRegistered: false, taxRateBasisPoints: 0, returnFrequency: null, accountingBasis: null, updatedByMemberId: ACTOR });
    expect(data).toHaveProperty("xeroTaxType", null);
    expect(data.id).not.toBe("default");
    expect(data.effectiveFrom).toEqual(instant("2026-07-02"));
    expect(h.prisma.$transaction.mock.calls[0]![1]).toEqual({ isolationLevel: "Serializable" });
    expect(lastAudit()).toMatchObject({
      action: "CLUB_TAX_PERIOD_SAVED",
      category: "admin",
      severity: "important",
      entityType: "ClubTaxSettings",
      entityId: "2026-07-02",
    });
  });

  it("with Xero on, reads Xero fresh, before the transaction, and saves a code Xero carries at the period's rate", async () => {
    h.readXeroTaxRates.mockImplementation(async () => {
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
      return RATES;
    });
    const outcome = await save(registered("2026-08-01", { taxRateBasisPoints: 1700, xeroTaxType: "TAX009" }));
    expect(outcome).toMatchObject({ changed: true });
    expect(h.readXeroTaxRates).toHaveBeenCalledWith({ fresh: true });
    expect(h.prisma.clubTaxSettings.create.mock.calls[0]![0].data).toMatchObject({
      taxRateBasisPoints: 1700,
      xeroTaxType: "TAX009",
      returnFrequency: "TWO_MONTHLY",
      accountingBasis: "PAYMENTS",
    });
  });

  it("with Xero on, refuses a code Xero does not carry, a missing code, and an unreadable Xero, writing nothing", async () => {
    await expect(save(registered("2026-08-01", { taxRateBasisPoints: 1700, xeroTaxType: "OUTPUT2" })))
      .resolves.toEqual({ refused: "xero-code", message: expect.stringMatching(/is 15%, not 17%/) });
    await expect(save(registered("2026-08-01", { taxRateBasisPoints: 1700, xeroTaxType: "  " })))
      .resolves.toEqual({ refused: "xero-code-missing" });
    h.readXeroTaxRates.mockRejectedValue(new Error("not connected"));
    await expect(save(registered("2026-08-01", { taxRateBasisPoints: 1700, xeroTaxType: "TAX009" })))
      .resolves.toEqual({ refused: "xero-unreadable" });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("with Xero off, never reads Xero, ignores the code sent, and stores the previous registered period's code", async () => {
    h.flags.xeroIntegration = false;
    seed({ id: "default", effectiveFrom: "2010-10-01", xeroTaxType: "OUTPUT3" }, { id: "p1", effectiveFrom: "2026-07-05", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });
    const outcome = await save(registered("2026-08-01", { taxRateBasisPoints: 1700, xeroTaxType: "ANYTHING" }));
    expect(outcome).toMatchObject({ changed: true, period: { xeroTaxType: "OUTPUT3", taxRateBasisPoints: 1700 } });
    expect(h.readXeroTaxRates).not.toHaveBeenCalled();
  });

  it("with Xero off, refuses stale when the period its code came from changed before the transaction", async () => {
    h.flags.xeroIntegration = false;
    seed({ id: "default", effectiveFrom: "2010-10-01", xeroTaxType: "OUTPUT3" }, { id: "p1", effectiveFrom: "2026-07-05", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });
    // Another admin's save lands between this one's plan and its transaction.
    h.prisma.$transaction.mockImplementationOnce(async (callback: (client: unknown) => unknown) => {
      h.rows.find((row) => row.id === "default")!.xeroTaxType = "OUTPUT2";
      return callback(h.tx);
    });
    await expect(save(registered("2026-08-01", { taxRateBasisPoints: 1700 }))).resolves.toEqual({ refused: "stale" });
    nothingWritten();
  });

  it("re-checks the date inside the transaction, so a Xero read that crosses club midnight cannot start a period today", async () => {
    // Club midnight in Auckland (NZST, UTC+12) falls at 12:00 UTC on the frozen day.
    h.readXeroTaxRates.mockImplementation(async () => {
      vi.setSystemTime(new Date("2026-07-01T12:00:01.000Z"));
      return RATES;
    });
    try {
      await expect(save(registered("2026-07-02", { taxRateBasisPoints: 1700, xeroTaxType: "TAX009" })))
        .resolves.toEqual({ refused: "not-future", earliest: "2026-07-03" });
      nothingWritten();
    } finally {
      vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    }
  });
});

describe("recording the club's history (ALP-757)", () => {
  it("records registered 2010, unregistered 2020 and registered again 2026 on a club with no bookings", async () => {
    h.flags.xeroIntegration = false;
    // The baseline, never written, is edited in place: same treatment, now with its return record.
    await expect(save(registered("2010-10-01"), "2010-10-01")).resolves.toMatchObject({ changed: true });
    // The re-registration first: it repeats the treatment in force, so it changes no date's treatment.
    await expect(save(registered("2026-04-01", { returnFrequency: "SIX_MONTHLY", accountingBasis: "INVOICE" }))).resolves.toMatchObject({ changed: true });
    // Then the gap: a closed past range, and nothing anchors in it.
    await expect(save(unregistered("2020-04-01"))).resolves.toMatchObject({ changed: true });
    expect(await stored()).toEqual([
      { default: true, from: "2010-10-01", gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2", returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS" },
      { default: false, from: "2020-04-01", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null, returnFrequency: null, accountingBasis: null },
      { default: false, from: "2026-04-01", gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2", returnFrequency: "SIX_MONTHLY", accountingBasis: "INVOICE" },
    ]);
    // The gap's anchors were counted from club midnight to club midnight (NZST, UTC+12; NZDT, UTC+13).
    expect(h.tx.booking.count).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.tx.booking.count.mock.calls[0])).toContain('"gte":"2020-03-31T11:00:00.000Z","lt":"2026-03-31T11:00:00.000Z"');
    expect(lastAudit()).toMatchObject({ action: "CLUB_TAX_PERIOD_SAVED" });
    expect((lastAudit().metadata as Record<string, unknown>).changedRanges).toEqual([{ from: "2020-04-01", until: "2026-04-01" }]);
  });

  it("refuses the same gap while it would still run on into today", async () => {
    await expect(save(unregistered("2020-04-01"))).resolves.toEqual({ refused: "not-future", earliest: "2026-07-02" });
    nothingWritten();
  });

  it("refuses a past treatment change any booking or subscription anchors in, with the counts", async () => {
    seed({ id: "p1", effectiveFrom: "2026-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    h.tx.booking.count.mockResolvedValue(3);
    h.tx.memberSubscription.count.mockResolvedValue(2);
    await expect(save(unregistered("2020-04-01"))).resolves.toEqual({
      refused: "charges-in-range",
      from: "2020-04-01",
      until: "2026-04-01",
      bookings: 3,
      subscriptionCharges: 0,
      subscriptions: 2,
      xeroOperations: 0,
      stripeFeeInputGst: 0,
    });
    nothingWritten();
  });

  it("refuses a past treatment change only a subscription charge anchors in", async () => {
    seed({ id: "p1", effectiveFrom: "2026-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    h.tx.membershipSubscriptionCharge.count.mockResolvedValue(1);
    await expect(save(unregistered("2020-04-01"))).resolves.toEqual({
      refused: "charges-in-range",
      from: "2020-04-01",
      until: "2026-04-01",
      bookings: 0,
      subscriptionCharges: 1,
      subscriptions: 0,
      xeroOperations: 0,
      stripeFeeInputGst: 0,
    });
    nothingWritten();
  });

  it("refuses a past treatment change a Stripe fee already posted as input GST is dated in, even with no booking", async () => {
    seed({ id: "p1", effectiveFrom: "2026-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    h.tx.memberMoneyLine.count.mockResolvedValue(1);
    await expect(save(unregistered("2020-04-01"))).resolves.toMatchObject({
      refused: "charges-in-range",
      from: "2020-04-01",
      until: "2026-04-01",
      bookings: 0,
      stripeFeeInputGst: 1,
    });
    // The fee's own club date (`@db.Date`), not the booking's club-midnight instant.
    expect(h.tx.memberMoneyLine.count).toHaveBeenCalledWith({
      where: {
        account: "INPUT_GST",
        journal: {
          event: {
            eventKey: { startsWith: "stripe-fee:" },
            effectiveDate: { gte: instant("2020-04-01"), lt: instant("2026-04-01") },
          },
        },
      },
    });
    nothingWritten();
  });

  it("refuses a past treatment change an entrance fee or credit grant's Xero operation anchors in", async () => {
    seed({ id: "p1", effectiveFrom: "2026-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    h.tx.xeroSyncOperation.count.mockResolvedValue(1);
    await expect(save(unregistered("2020-04-01"))).resolves.toMatchObject({ refused: "charges-in-range", bookings: 0, xeroOperations: 1 });
    expect(h.tx.xeroSyncOperation.count.mock.calls[0]![0]).toMatchObject({
      where: { queueType: { in: ["ENTRANCE_FEE_INVOICE", "ADMIN_GRANT_CREDIT_NOTE"] } },
    });
    nothingWritten();
  });

  it("edits a past period's return record whatever was made in it, without reading Xero", async () => {
    seed({ id: "default", effectiveFrom: "2010-10-01" }, { id: "p1", effectiveFrom: "2020-04-01", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });
    h.tx.booking.count.mockResolvedValue(500);
    const outcome = await save(registered("2010-10-01", { returnFrequency: "SIX_MONTHLY", accountingBasis: "HYBRID" }), "2010-10-01");
    expect(outcome).toMatchObject({ changed: true, period: { returnFrequency: "SIX_MONTHLY", accountingBasis: "HYBRID" } });
    expect(h.tx.booking.count).not.toHaveBeenCalled();
    expect(h.readXeroTaxRates).not.toHaveBeenCalled();
    expect(h.prisma.clubTaxSettings.upsert).toHaveBeenCalledTimes(1);
    expect(lastAudit()).toMatchObject({
      metadata: {
        before: { returnFrequency: null, accountingBasis: null, effectiveFrom: "2010-10-01" },
        after: { returnFrequency: "SIX_MONTHLY", accountingBasis: "HYBRID", effectiveFrom: "2010-10-01" },
        changedRanges: [],
      },
    });
  });

  it("edits a later period in place, by its start date", async () => {
    seed({ id: "p1", effectiveFrom: "2020-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    await expect(save(registered("2020-04-01"), "2020-04-01")).resolves.toMatchObject({ changed: true });
    expect(h.prisma.clubTaxSettings.updateMany.mock.calls[0]![0]).toMatchObject({
      where: { effectiveFrom: instant("2020-04-01"), id: { not: "default" } },
      data: { returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS" },
    });
  });

  it("refuses moving the baseline later while a booking anchors in the dates it leaves", async () => {
    h.tx.booking.count.mockResolvedValue(1);
    await expect(save(registered("2015-01-01"), "2010-10-01")).resolves.toEqual({
      refused: "charges-in-range",
      from: "2010-10-01",
      until: "2015-01-01",
      bookings: 1,
      subscriptionCharges: 0,
      subscriptions: 0,
      xeroOperations: 0,
      stripeFeeInputGst: 0,
    });
    h.tx.booking.count.mockResolvedValue(0);
    await expect(save(registered("2015-01-01"), "2010-10-01")).resolves.toMatchObject({ changed: true });
    expect((await stored()).map((row) => row.from)).toEqual(["2015-01-01"]);
  });

  it("requires a registered period's return frequency and accounting basis", async () => {
    await expect(save(registered("2026-08-01", { returnFrequency: null }))).resolves.toEqual({ refused: "return-record-missing" });
    await expect(save(registered("2026-08-01", { accountingBasis: null }))).resolves.toEqual({ refused: "return-record-missing" });
    nothingWritten();
  });

  it("refuses a period repeating the one it follows, an edit that changes nothing, a taken date and a period before the baseline", async () => {
    seed({ id: "p1", effectiveFrom: "2020-04-01", returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS" });
    await expect(save(registered("2026-08-01"))).resolves.toEqual({ refused: "unchanged" });
    await expect(save(registered("2020-04-01"), "2020-04-01")).resolves.toEqual({ refused: "unchanged" });
    await expect(save(unregistered("2020-04-01"))).resolves.toEqual({ refused: "date-taken" });
    await expect(save(registered("2001-01-01", { returnFrequency: "MONTHLY" }))).resolves.toEqual({ refused: "out-of-order" });
    await expect(save(registered("2021-01-01"), "2010-10-01")).resolves.toEqual({ refused: "out-of-order" });
    await expect(save(registered("2021-01-01"), "2019-01-01")).resolves.toEqual({ refused: "not-found" });
    nothingWritten();
  });
});

describe("deleteClubTaxPeriod", () => {
  it("deletes a scheduled period, never the baseline row, and audits it", async () => {
    seed({ id: "default", effectiveFrom: "2010-10-01" }, { id: "later", effectiveFrom: "2026-08-01", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });
    const outcome = await remove("2026-08-01");
    expect(outcome).toMatchObject({ changed: true, period: { effectiveFrom: "2026-08-01", gstRegistered: false } });
    expect(h.prisma.clubTaxSettings.deleteMany).toHaveBeenCalledWith({
      where: { effectiveFrom: instant("2026-08-01"), id: { not: "default" } },
    });
    expect(lastAudit()).toMatchObject({ action: "CLUB_TAX_PERIOD_DELETED", category: "admin", severity: "important" });
  });

  it("refuses the baseline, even when it is in the future", async () => {
    seed({ id: "default", effectiveFrom: "2026-09-01" });
    await expect(remove("2026-09-01")).resolves.toEqual({ refused: "baseline" });
    nothingWritten();
  });

  it("refuses a delete that changes today's treatment, before opening a transaction", async () => {
    seed({ id: "p1", effectiveFrom: "2020-04-01", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null });
    await expect(remove("2020-04-01")).resolves.toEqual({ refused: "not-future", earliest: "2026-07-02" });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("deletes a past period that repeats its neighbour's treatment, whatever was made in it", async () => {
    seed({ id: "p1", effectiveFrom: "2020-04-01", returnFrequency: "MONTHLY", accountingBasis: "INVOICE" });
    h.tx.booking.count.mockResolvedValue(40);
    await expect(remove("2020-04-01")).resolves.toMatchObject({ changed: true });
    expect(h.tx.booking.count).not.toHaveBeenCalled();
  });

  it("refuses a past delete that changes the treatment of dates a booking anchors in", async () => {
    seed(
      { id: "p1", effectiveFrom: "2020-04-01", gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null },
      { id: "p2", effectiveFrom: "2026-04-01" },
    );
    h.tx.booking.count.mockResolvedValue(2);
    await expect(remove("2020-04-01")).resolves.toMatchObject({ refused: "charges-in-range", from: "2020-04-01", until: "2026-04-01", bookings: 2 });
    nothingWritten();
  });

  it("answers not-found for a date with no period", async () => {
    await expect(remove("2026-08-01")).resolves.toEqual({ refused: "not-found" });
  });
});
