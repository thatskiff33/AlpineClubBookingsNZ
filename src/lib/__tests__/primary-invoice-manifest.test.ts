import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

/**
 * #5478: a group child's own primary invoice, raised while the organiser's
 * combined group invoice still covers the child's components, records a
 * visible ALREADY_COVERED conflict instead of meeting the unique coverage index
 * and recording nothing; its successor covers once that cover is released. The
 * recorder never throws, and logs each outcome by what happened.
 */

const mocks = vi.hoisted(() => {
  const tx = {
    memberMoneyLine: { findMany: vi.fn() },
    memberMoneyExportCoverage: { findMany: vi.fn(), findFirst: vi.fn(), createMany: vi.fn() },
    memberMoneyExportManifest: { findUnique: vi.fn(), createMany: vi.fn() },
    xeroSyncOperation: { findMany: vi.fn() },
  };
  return {
    tx,
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    manifests: { findUnique: vi.fn() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: mocks.$transaction, $queryRaw: mocks.$queryRaw, memberMoneyExportManifest: mocks.manifests },
}));
vi.mock("@/lib/logger", () => ({ default: mocks.logger }));

import type { LineItem } from "xero-node";
import { LineAmountTypes } from "xero-node";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { sanitizeForJson } from "@/lib/xero-sync";
import {
  coverPrimaryConflictAfterRelease,
  recordPrimaryInvoiceManifest,
  recordPrimaryInvoiceUpdateManifest,
  sweepCoverablePrimaryConflicts,
} from "@/lib/member-money/internal/primary-invoice-manifest";

const TAX = "GST_INCLUSIVE_1500BP";
const BOOKING = "child-a";
const KEY = buildXeroBookingInvoiceCorrelationKey(BOOKING);
const SUCCESSOR_KEY = `${KEY}|after-release`;
const STAY = `booking:${BOOKING}:charge`;
const lines: LineItem[] = [{ description: "Ana One - adult", quantity: 1, unitAmount: 90, accountCode: "200" }];
const replay = { kind: "REPLAY" as const, bookingId: BOOKING, storedLines: lines, storedLineAmountTypes: "Inclusive" };
const stayLeg = { account: "BOOKING_REVENUE", chargeIdentity: STAY, side: "CREDIT", amountCents: 9000, grossCents: 9000, netCents: 9000,
  taxCents: 0, taxCode: TAX, bookingId: BOOKING, lodgeId: "lodge-1" };
const combinedCover = { account: "BOOKING_REVENUE", chargeIdentity: STAY, documentRole: "COMBINED_GROUP_INVOICE",
  manifest: { settlementId: "settle-1", providerInvoiceId: "inv-group" } };
const uniqueError = () => new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });
const storedRequest = { invoices: [{ lineItems: sanitizeForJson(lines), lineAmountTypes: "Inclusive" }] };
/** A completed CREATE: its `xeroObjectId` names the invoice. */
const createRow = (xeroObjectId: string) => ({ requestPayload: storedRequest, xeroObjectId });
/**
 * A CREATE not yet completed (RUNNING), or one that FAILED or was resolved by
 * hand: no `xeroObjectId`, but its request records the invoice it linked, as
 * `persistPrimaryInvoiceLink` writes it beside the payment's link.
 */
const linkingRow = (invoiceId: string, payload: object = storedRequest) =>
  ({ requestPayload: { ...payload, primaryInvoiceBilledFee: { xeroInvoiceId: invoiceId } }, xeroObjectId: null });

/** Committed manifests by key; a transaction's writes are kept only when it commits. */
let committed = new Map<string, Record<string, unknown>>();
let staged = committed;
const coverageWrites: Record<string, unknown>[][] = [];

beforeEach(() => {
  vi.clearAllMocks();
  committed = new Map();
  coverageWrites.length = 0;
  mocks.$transaction.mockImplementation(async (fn: (client: typeof mocks.tx) => Promise<unknown>) => {
    staged = new Map(committed);
    const result = await fn(mocks.tx);
    committed = staged;
    return result;
  });
  mocks.tx.memberMoneyLine.findMany.mockResolvedValue([stayLeg]);
  mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([]);
  mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue(null);
  mocks.tx.memberMoneyExportCoverage.createMany.mockImplementation(async (args: { data: Record<string, unknown>[] }) => {
    coverageWrites.push(args.data);
    return { count: args.data.length };
  });
  mocks.tx.memberMoneyExportManifest.findUnique.mockImplementation(async (args: { where: { documentRole_legacyKey: { legacyKey: string } } }) => {
    const row = staged.get(args.where.documentRole_legacyKey.legacyKey);
    return row ? { ...row, release: null } : null;
  });
  mocks.tx.memberMoneyExportManifest.createMany.mockImplementation(async (args: { data: Record<string, unknown>[] }) => {
    for (const row of args.data) staged.set(row.legacyKey as string, row);
    return { count: args.data.length };
  });
  mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([]);
  mocks.$queryRaw.mockResolvedValue([]);
  mocks.manifests.findUnique.mockImplementation(async (args: { where: { documentRole_legacyKey: { legacyKey: string } } }) =>
    committed.get(args.where.documentRole_legacyKey.legacyKey) ?? null);
});

const loggedWith = (level: "info" | "warn" | "error", words: RegExp) =>
  mocks.logger[level].mock.calls.some((call) => typeof call[1] === "string" && words.test(call[1]));

describe("recordPrimaryInvoiceManifest against live combined cover (#5478)", () => {
  it("covers the booking's stay when no other invoice covers it", async () => {
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ documentRole: "PRIMARY_BOOKING_INVOICE", outcome: "COVERED", providerInvoiceId: "inv-a" });
    expect(coverageWrites).toEqual([[expect.objectContaining({ chargeIdentity: STAY, coveredCents: 9000, coverageGeneration: 0 })]]);
  });

  it("records ALREADY_COVERED, with no coverage, while the combined group invoice covers the child's stay, and names that invoice", async () => {
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect([...committed.values()]).toEqual([expect.objectContaining({
      legacyKey: KEY, outcome: "CONFLICT", reason: "ALREADY_COVERED", providerInvoiceId: "inv-a", frozenMapping: expect.objectContaining({ componentTaxCodes: [] }),
    })]);
    expect(coverageWrites).toEqual([]);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: BOOKING, providerInvoiceId: "inv-a", coveringRole: "COMBINED_GROUP_INVOICE", coveringInvoiceId: "inv-group" }),
      expect.stringMatching(/ALREADY_COVERED/),
    );
    expect(loggedWith("info", /first row stands/)).toBe(false);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("reads the live cover of exactly the components it plans to cover", async () => {
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(mocks.tx.memberMoneyExportCoverage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ manifest: { release: { is: null } }, OR: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY }] }),
    }));
  });

  it("holds a built plan to the billed lines first: a conflict of another reason is never re-read as cover", async () => {
    const plan = {
      outcome: "COVERED" as const, legacyKey: KEY, payloadHash: "a".repeat(64), lineTotalCents: 9000, lines,
      coverage: [{ account: "BOOKING_REVENUE" as const, chargeIdentity: STAY, coveredCents: 9000, taxCode: TAX }],
      frozenMapping: { source: "BUILT", componentTaxCodes: [] },
    };
    await recordPrimaryInvoiceManifest({ kind: "BUILT", bookingId: BOOKING, plan, billedLines: [{ ...lines[0]!, unitAmount: 80 }] }, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
    expect(mocks.tx.memberMoneyExportCoverage.findMany).not.toHaveBeenCalled();
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
  });

  it("retries a COVERED plan that lost its coverage race and records ALREADY_COVERED behind the winner", async () => {
    mocks.tx.memberMoneyExportCoverage.createMany.mockRejectedValueOnce(uniqueError());
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([]).mockResolvedValue([combinedCover]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED" });
    expect(mocks.$transaction.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("logs a race lost twice once, from the retry, and never as the first row standing", async () => {
    mocks.tx.memberMoneyExportCoverage.createMany.mockRejectedValue(uniqueError());
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.size).toBe(0);
    expect(loggedWith("warn", /lost its coverage race twice/)).toBe(true);
    expect(loggedWith("info", /first row stands/)).toBe(false);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("logs another run's row recorded at the same moment as the first row standing", async () => {
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
    mocks.tx.memberMoneyExportManifest.createMany.mockRejectedValueOnce(uniqueError());
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(loggedWith("info", /at the same moment; the first row stands/)).toBe(true);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("covers through its successor when the combined cover is released between its conflict and its step 2", async () => {
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue({ coverageGeneration: 0 });
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED" });
    expect(committed.get(SUCCESSOR_KEY)).toMatchObject({ outcome: "COVERED", reason: null, providerInvoiceId: "inv-a", lineTotalCents: 9000 });
    expect(coverageWrites).toEqual([[expect.objectContaining({ manifestId: committed.get(SUCCESSOR_KEY)!.id, coverageGeneration: 1 })]]);
  });

  it("covers a just-built invoice from its CREATE while that operation is still RUNNING (no xeroObjectId yet)", async () => {
    const plan = {
      outcome: "COVERED" as const, legacyKey: KEY, payloadHash: "a".repeat(64), lineTotalCents: 9000, lines,
      coverage: [{ account: "BOOKING_REVENUE" as const, chargeIdentity: STAY, coveredCents: 9000, taxCode: TAX }],
      frozenMapping: { source: "BUILT", componentTaxCodes: [] },
    };
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([linkingRow("inv-a")]);
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue({ coverageGeneration: 0 });
    await recordPrimaryInvoiceManifest({ kind: "BUILT", bookingId: BOOKING, plan, billedLines: lines }, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED" });
    expect(committed.get(SUCCESSOR_KEY)).toMatchObject({ outcome: "COVERED", providerInvoiceId: "inv-a", lineTotalCents: 9000 });
    expect(coverageWrites).toEqual([[expect.objectContaining({ chargeIdentity: STAY, coverageGeneration: 1 })]]);
  });

  it("keeps the conflict when no CREATE of the booking linked that invoice (one linked an earlier invoice)", async () => {
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([linkingRow("inv-earlier"), createRow("inv-earlier")]);
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.get(KEY)).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED" });
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
    expect(coverageWrites).toEqual([]);
  });
});

describe("coverPrimaryConflictAfterRelease (#5478)", () => {
  const conflictRecorded = async () => {
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    vi.clearAllMocks();
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([]);
    mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue({ coverageGeneration: 0 });
  };

  it("re-plans from the CREATE operation naming the conflict's invoice and covers at the next generation", async () => {
    await conflictRecorded();
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    await expect(coverPrimaryConflictAfterRelease(BOOKING)).resolves.toBe("COVERED");
    expect(mocks.tx.xeroSyncOperation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", correlationKey: KEY },
    }));
    expect(committed.get(SUCCESSOR_KEY)).toMatchObject({ outcome: "COVERED", providerInvoiceId: "inv-a", bookingId: BOOKING,
      frozenMapping: expect.objectContaining({ source: "STORED_REQUEST", lineAmountTypes: LineAmountTypes.Inclusive }) });
    expect(coverageWrites).toEqual([[expect.objectContaining({ chargeIdentity: STAY, coverageGeneration: 1 })]]);
  });

  it("re-plans from the CREATE whose request records it linked the invoice, after that operation FAILED or was resolved by hand", async () => {
    await conflictRecorded();
    // An earlier attempt's request billed other lines and linked nothing; it is never read.
    const other = { invoices: [{ lineItems: sanitizeForJson([{ ...lines[0]!, unitAmount: 80 }]), lineAmountTypes: "Inclusive" }] };
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([{ requestPayload: other, xeroObjectId: null }, linkingRow("inv-a")]);
    await expect(coverPrimaryConflictAfterRelease(BOOKING)).resolves.toBe("COVERED");
    expect(committed.get(SUCCESSOR_KEY)).toMatchObject({ outcome: "COVERED", providerInvoiceId: "inv-a", lineTotalCents: 9000 });
  });

  it("writes nothing while another invoice still covers the components (the combined invoice carries money)", async () => {
    await conflictRecorded();
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    await expect(coverPrimaryConflictAfterRelease(BOOKING)).resolves.toBe("UNCHANGED");
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
  });

  it("says FAILED, logged, when the re-plan throws, so a sweep can count it", async () => {
    await conflictRecorded();
    mocks.tx.xeroSyncOperation.findMany.mockRejectedValue(new Error("down"));
    await expect(coverPrimaryConflictAfterRelease(BOOKING)).resolves.toBe("FAILED");
    expect(mocks.logger.error).toHaveBeenCalledOnce();
  });

  it("says UNCHANGED, never FAILED, when another writer took the successor's key first", async () => {
    await conflictRecorded();
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    mocks.tx.memberMoneyExportCoverage.createMany.mockRejectedValue(uniqueError());
    await expect(coverPrimaryConflictAfterRelease(BOOKING)).resolves.toBe("UNCHANGED");
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("writes nothing for a booking with no ALREADY_COVERED conflict, or none whose invoice a CREATE names", async () => {
    await coverPrimaryConflictAfterRelease("child-none");
    expect(mocks.tx.xeroSyncOperation.findMany).not.toHaveBeenCalled();
    await conflictRecorded();
    await coverPrimaryConflictAfterRelease(BOOKING);
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it("adds nothing once the successor is written", async () => {
    await conflictRecorded();
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    await coverPrimaryConflictAfterRelease(BOOKING);
    await coverPrimaryConflictAfterRelease(BOOKING);
    expect(coverageWrites).toHaveLength(1);
  });
});

describe("recordPrimaryInvoiceUpdateManifest on a primary covered after release (#5478)", () => {
  it("stands on the conflict's successor", async () => {
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    await recordPrimaryInvoiceUpdateManifest({
      bookingId: BOOKING, legacyKey: "booking:child-a:invoice-update:1", providerInvoiceId: "inv-a",
      lines, lineAmountTypes: LineAmountTypes.Inclusive, providerTotal: 90,
    });
    expect(committed.get("booking:child-a:invoice-update:1")).toMatchObject({
      documentRole: "PRIMARY_BOOKING_INVOICE_UPDATE", outcome: "COVERED",
      frozenMapping: expect.objectContaining({ primaryManifestId: committed.get(SUCCESSOR_KEY)!.id }),
    });
  });

  it("stays unmatched on a conflict with no successor", async () => {
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    await recordPrimaryInvoiceUpdateManifest({
      bookingId: BOOKING, legacyKey: "booking:child-a:invoice-update:1", providerInvoiceId: "inv-a",
      lines, lineAmountTypes: LineAmountTypes.Inclusive, providerTotal: 90,
    });
    expect(committed.get("booking:child-a:invoice-update:1")).toMatchObject({ outcome: "CONFLICT", reason: "PRIMARY_UNMATCHED" });
  });
});

describe("sweepCoverablePrimaryConflicts (#5478)", () => {
  const statement = (call: unknown[]) => Prisma.sql(call[0] as TemplateStringsArray, ...call.slice(1));

  it("covers a conflict whose blocking cover a crash or an old-colour release left released without a retry", async () => {
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    // Steps 1 and 2 of the recorder saw the cover live; it is released after, and no retry ran.
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue({ coverageGeneration: 0 });
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    expect(committed.has(SUCCESSOR_KEY)).toBe(false);
    mocks.$queryRaw.mockResolvedValueOnce([{ id: "primary-a", bookingId: BOOKING }]);
    await expect(sweepCoverablePrimaryConflicts()).resolves.toEqual({ checked: 1, covered: 1, failures: 0, truncated: false, failed: false });
    expect(committed.get(SUCCESSOR_KEY)).toMatchObject({ outcome: "COVERED", providerInvoiceId: "inv-a" });
  });

  it("reads only unreleased primary ALREADY_COVERED conflicts with no successor, from its start to the end, then from the beginning up to its start", async () => {
    mocks.$queryRaw.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ id: `m-${String(i + 100).padStart(3, "0")}`, bookingId: "child-none" })))
      .mockResolvedValue([]);
    await expect(sweepCoverablePrimaryConflicts("m-050")).resolves.toEqual({ checked: 100, covered: 0, failures: 0, truncated: false, failed: false });
    const [first, second, wrapped] = mocks.$queryRaw.mock.calls.map(statement);
    expect(first!.sql).toMatch(/m\."outcome" = 'CONFLICT'/);
    expect(first!.sql).toMatch(/m\."reason" = 'ALREADY_COVERED'/);
    expect(first!.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM "MemberMoneyExportCoverageRelease" r WHERE r\."manifestId" = m\."id"\)/);
    expect(first!.sql).toMatch(/s\."legacyKey" = m\."legacyKey" \|\| \?/);
    expect(first!.sql).toMatch(/m\."id" > \?/);
    expect(first!.values).toEqual(["PRIMARY_BOOKING_INVOICE", "|after-release", "m-050", 100]);
    expect(second!.values).toEqual(["PRIMARY_BOOKING_INVOICE", "|after-release", "m-199", 100]);
    expect(wrapped!.sql).toMatch(/m\."id" <= \?/);
    expect(wrapped!.sql).not.toMatch(/m\."id" > \?/);
    expect(wrapped!.values).toEqual(["PRIMARY_BOOKING_INVOICE", "|after-release", "m-050", 100]);
    expect(mocks.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it("reaches a conflict before its start on the wrap, so rows that stay blocked never starve the rest", async () => {
    mocks.tx.xeroSyncOperation.findMany.mockResolvedValue([createRow("inv-a")]);
    mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValueOnce([combinedCover]).mockResolvedValueOnce([combinedCover]).mockResolvedValue([]);
    mocks.tx.memberMoneyExportCoverage.findFirst.mockResolvedValue({ coverageGeneration: 0 });
    await recordPrimaryInvoiceManifest(replay, "inv-a");
    mocks.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "m-001", bookingId: BOOKING }]);
    await expect(sweepCoverablePrimaryConflicts("m-900")).resolves.toMatchObject({ checked: 1, covered: 1 });
  });

  it("stops at its cap and says so", async () => {
    mocks.$queryRaw.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ id: `m-${i}`, bookingId: "child-none" })));
    await expect(sweepCoverablePrimaryConflicts()).resolves.toMatchObject({ truncated: true, failed: false });
    expect(mocks.$queryRaw).toHaveBeenCalledTimes(10);
  });

  it("counts a conflict whose re-plan threw, and warns once a run with the count", async () => {
    await (async () => {
      mocks.tx.memberMoneyExportCoverage.findMany.mockResolvedValue([combinedCover]);
      await recordPrimaryInvoiceManifest(replay, "inv-a");
      vi.clearAllMocks();
    })();
    mocks.tx.xeroSyncOperation.findMany.mockRejectedValue(new Error("down"));
    mocks.$queryRaw.mockResolvedValueOnce([{ id: "m-1", bookingId: BOOKING }, { id: "m-2", bookingId: BOOKING }]).mockResolvedValue([]);
    await expect(sweepCoverablePrimaryConflicts("m-0")).resolves.toEqual({ checked: 2, covered: 0, failures: 2, truncated: false, failed: false });
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ failures: 2 }), expect.any(String));
  });

  it("never throws: a failed read says so", async () => {
    mocks.$queryRaw.mockRejectedValue(new Error("down"));
    await expect(sweepCoverablePrimaryConflicts()).resolves.toEqual({ checked: 0, covered: 0, failures: 0, truncated: false, failed: true });
    expect(mocks.logger.error).toHaveBeenCalledOnce();
  });
});
