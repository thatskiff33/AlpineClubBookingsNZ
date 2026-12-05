import type { PrismaClient } from "@prisma/client";
import { LineAmountTypes, type LineItem } from "xero-node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent } from "@/lib/member-money";
import { releaseCombinedGroupInvoiceManifest } from "@/lib/member-money/doors";
import { readBookingChargeLegs } from "@/lib/member-money/internal/booking-journal-read";
import { bookingChargeIdentity } from "@/lib/member-money/internal/booking-charges";
import {
  coverPrimaryConflictAfterRelease,
  readCoverablePrimaryConflictPage,
  recordPrimaryInvoiceManifest,
  recordPrimaryInvoiceUpdateManifest,
  sweepCoverablePrimaryConflicts,
} from "@/lib/member-money/internal/primary-invoice-manifest";
import { releaseExportCoverage, writeExportManifest } from "@/lib/member-money/internal/store";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { groupSettlementInvoiceCreateKey } from "@/lib/xero-group-settlement-invoice-outbox";
import { sanitizeForJson } from "@/lib/xero-sync";
import { cleanHistories, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { createGroupHistory, GROUP_CHILD_CENTS, groupHistory, type GroupHistory } from "./support/booking-ledger-group-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

/**
 * #5478 (Ledger M13): a group child's own primary invoice, raised while the
 * organiser's combined group invoice still covers the child's stay charge,
 * against real PostgreSQL. The recorder plans ALREADY_COVERED against that
 * cover instead of meeting the partial unique index and recording nothing, and
 * the conflict's successor covers the charge once the combined cover is
 * released, from whichever of the recorder and the release commits second.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5478-` rows.
 *
 * DATABASE_URL must point at the race database before any import builds the Prisma client.
 */
const APP_NAME = vi.hoisted(() => {
  // This file's sessions carry their own application_name, so the barrier counts only this test's waits.
  const name = "race-5478-recorders";
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    const url = new URL(process.env.CONCURRENCY_RACE_DATABASE_URL);
    url.searchParams.set("application_name", name);
    process.env.DATABASE_URL = url.toString();
  }
  return name;
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-5478-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const STAY_LINES: LineItem[] = [{ description: "Joiner - adult", quantity: 2, unitAmount: GROUP_CHILD_CENTS / 200, accountCode: "200" }];

let db: PrismaClient;

/** A one-child organiser-pays group whose child's stay charge is posted (R01), and the ids this case uses. */
async function groupWithPostedChild(key: string) {
  const g: GroupHistory = groupHistory(PREFIX, key, "STRIPE", 1);
  await createGroupHistory(db, names, g);
  const child = g.children[0]!;
  const booking = { bookingId: child, lodgeId: names.lodgeId };
  const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
  const chargeKey = memberMoneyEventKeys.bookingCharge(child);
  await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: "CHARGE", eventKey: chargeKey, origin: "APP", source: { kind: "BOOKING", id: child, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: chargeKey, kind: "CHARGE", debtor, faceCents: GROUP_CHILD_CENTS, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: GROUP_CHILD_CENTS, booking, debtor, obligationKey: chargeKey, evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: GROUP_CHILD_CENTS, booking, chargeIdentity: bookingChargeIdentity(child),
        taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
  const [leg] = await readBookingChargeLegs(db, child);
  return {
    g,
    child,
    primaryKey: buildXeroBookingInvoiceCorrelationKey(child),
    combinedKey: groupSettlementInvoiceCreateKey(g.settlement, 0),
    combinedInvoice: `${PREFIX}${key}-group-invoice`,
    childInvoice: `${PREFIX}${key}-child-invoice`,
    taxCode: leg!.taxCode,
  };
}
type Case = Awaited<ReturnType<typeof groupWithPostedChild>>;

/** The organiser's combined invoice covering the child's stay, as its recorder writes it. */
const combinedRow = (c: Case) => ({
  documentRole: "COMBINED_GROUP_INVOICE" as const,
  legacyKey: c.combinedKey,
  bookingId: c.g.organiser,
  settlementId: c.g.settlement,
  outcome: "COVERED" as const,
  reason: null,
  payloadHash: "c".repeat(64),
  frozenMapping: { source: "BUILT", children: [{ bookingId: c.child }] },
  lineTotalCents: GROUP_CHILD_CENTS,
  providerInvoiceId: c.combinedInvoice,
  coverage: [{ account: "BOOKING_REVENUE" as const, chargeIdentity: bookingChargeIdentity(c.child), coveredCents: GROUP_CHILD_CENTS, taxCode: c.taxCode }],
});
const writeCombined = (c: Case) => db.$transaction((tx) => writeExportManifest(tx, combinedRow(c)));
/** What the void handler calls once Xero holds the combined invoice void. */
const releaseCombined = (c: Case) => releaseCombinedGroupInvoiceManifest({ settlementId: c.g.settlement, invoiceId: c.combinedInvoice, reason: "VOIDED" });

/** The child's primary invoice CREATE, completed: the row the release's retry re-plans from. */
async function storeChildCreate(c: Case): Promise<void> {
  await db.xeroSyncOperation.create({ data: {
    direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: c.child, status: "SUCCEEDED",
    idempotencyKey: c.primaryKey, correlationKey: c.primaryKey, xeroObjectId: c.childInvoice,
    requestPayload: sanitizeForJson({ invoices: [{ lineItems: STAY_LINES, lineAmountTypes: "Inclusive" }] }) as object,
  } });
}
const recordPrimary = (c: Case) => recordPrimaryInvoiceManifest(
  { kind: "REPLAY", bookingId: c.child, storedLines: STAY_LINES, storedLineAmountTypes: "Inclusive" }, c.childInvoice);

/** Every page of the sweep's work set. */
async function readAllCoverablePrimaryConflicts() {
  const rows: Awaited<ReturnType<typeof readCoverablePrimaryConflictPage>> = [];
  for (let page = await readCoverablePrimaryConflictPage(null); page.length > 0; page = await readCoverablePrimaryConflictPage(page.at(-1)!.id)) {
    rows.push(...page);
  }
  return rows;
}

async function manifestsOf(c: Case) {
  return db.memberMoneyExportManifest.findMany({
    where: { bookingId: c.child, documentRole: "PRIMARY_BOOKING_INVOICE" },
    orderBy: { legacyKey: "asc" },
    select: { id: true, legacyKey: true, outcome: true, reason: true, providerInvoiceId: true },
  });
}
async function generations(c: Case) {
  return (await db.memberMoneyExportCoverage.findMany({
    where: { chargeIdentity: bookingChargeIdentity(c.child) },
    orderBy: { coverageGeneration: "asc" },
    select: { documentRole: true, coverageGeneration: true },
  }));
}

(RUN ? describe : describe.skip)("a group child's primary invoice under live combined cover - real PostgreSQL (#5478)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Primary invoice under combined cover");
    ({ prisma: db } = await import("@/lib/prisma"));
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);

  afterAll(async () => {
    if (db) await cleanHistories(db, PREFIX);
  }, 60_000);

  it("records ALREADY_COVERED, with no coverage, while the combined invoice covers the child's stay", async () => {
    const c = await groupWithPostedChild("live");
    await writeCombined(c);
    await recordPrimary(c);
    expect(await manifestsOf(c)).toEqual([
      expect.objectContaining({ legacyKey: c.primaryKey, outcome: "CONFLICT", reason: "ALREADY_COVERED", providerInvoiceId: c.childInvoice }),
    ]);
    expect(await generations(c)).toEqual([{ documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 }]);
  });

  it("covers at generation 1 when the combined invoice was released first", async () => {
    const c = await groupWithPostedChild("released");
    await writeCombined(c);
    await releaseCombined(c);
    await recordPrimary(c);
    expect(await manifestsOf(c)).toEqual([expect.objectContaining({ legacyKey: c.primaryKey, outcome: "COVERED", reason: null })]);
    expect(await generations(c)).toEqual([
      { documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 },
      { documentRole: "PRIMARY_BOOKING_INVOICE", coverageGeneration: 1 },
    ]);
  });

  it("conflict first, then the combined invoice's release: the conflict's successor covers, and an update stands on it", async () => {
    const c = await groupWithPostedChild("then-release");
    await writeCombined(c);
    await storeChildCreate(c);
    await recordPrimary(c);
    await releaseCombined(c);
    const rows = await manifestsOf(c);
    expect(rows).toEqual([
      expect.objectContaining({ legacyKey: c.primaryKey, outcome: "CONFLICT", reason: "ALREADY_COVERED" }),
      expect.objectContaining({ legacyKey: `${c.primaryKey}|after-release`, outcome: "COVERED", providerInvoiceId: c.childInvoice }),
    ]);
    expect(await generations(c)).toEqual([
      { documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 },
      { documentRole: "PRIMARY_BOOKING_INVOICE", coverageGeneration: 1 },
    ]);

    // The update of the child's invoice stands on the successor; the database's own rule agrees.
    const updateKey = `${PREFIX}then-release-update`;
    await recordPrimaryInvoiceUpdateManifest({ bookingId: c.child, legacyKey: updateKey, providerInvoiceId: c.childInvoice,
      lines: STAY_LINES, lineAmountTypes: LineAmountTypes.Inclusive, providerTotal: GROUP_CHILD_CENTS / 100 });
    const update = await db.memberMoneyExportManifest.findUnique({
      where: { documentRole_legacyKey: { documentRole: "PRIMARY_BOOKING_INVOICE_UPDATE", legacyKey: updateKey } },
      select: { outcome: true, frozenMapping: true },
    });
    expect(update).toMatchObject({ outcome: "COVERED", frozenMapping: { primaryManifestId: rows[1]!.id } });
  });

  it("keeps the conflict while the combined invoice carries money and keeps its cover", async () => {
    const c = await groupWithPostedChild("money");
    await writeCombined(c);
    await storeChildCreate(c);
    await recordPrimary(c);
    await coverPrimaryConflictAfterRelease(c.child);
    expect(await manifestsOf(c)).toEqual([expect.objectContaining({ outcome: "CONFLICT", reason: "ALREADY_COVERED" })]);
    expect(await generations(c)).toEqual([{ documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 }]);
  });

  // The race is forced, not hoped for: the combined writer's transaction holds
  // its uncommitted coverage row while the primary recorder plans (its precheck
  // reads no committed cover) and inserts, so the recorder's insert waits on the
  // partial unique index and meets it once the combined writer commits.
  it("a primary recorder racing the combined invoice's write retries and records ALREADY_COVERED", async () => {
    const c = await groupWithPostedChild("race");
    let commitCombined!: () => void;
    const held = new Promise<void>((resolve) => { commitCombined = resolve; });
    let combinedWrote!: () => void;
    const wrote = new Promise<void>((resolve) => { combinedWrote = resolve; });
    const combined = db.$transaction(async (tx) => {
      const result = await writeExportManifest(tx, combinedRow(c));
      combinedWrote();
      await held;
      return result;
    }, { timeout: 30_000 });
    await wrote;
    const transactions = vi.spyOn(db, "$transaction");
    const primary = recordPrimary(c);
    let waited = false;
    try {
      for (let polls = 0; !waited && polls < 200; polls += 1) {
        const rows = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = ${APP_NAME} AND wait_event_type = 'Lock'`;
        waited = rows[0]!.n > 0;
        if (!waited) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      commitCombined();
    }
    await expect(combined).resolves.toBe("WRITTEN");
    await primary;
    expect(waited).toBe(true);
    // Two attempts of step 1 (the first lost on the index), then step 2 found the cover still live.
    expect(transactions).toHaveBeenCalledTimes(3);
    transactions.mockRestore();
    expect(await manifestsOf(c)).toEqual([expect.objectContaining({ outcome: "CONFLICT", reason: "ALREADY_COVERED", providerInvoiceId: c.childInvoice })]);
    expect(await generations(c)).toEqual([{ documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 }]);

  });

  // A crash between the combined invoice's release and its retry of the children, or an old-colour release,
  // leaves the conflict behind released cover: the payments cycle's sweep covers it.
  it("the sweep covers a conflict whose blocking cover was released with no retry, and leaves a blocked one", async () => {
    const healed = await groupWithPostedChild("sweep-healed");
    const blocked = await groupWithPostedChild("sweep-blocked");
    for (const c of [healed, blocked]) {
      await writeCombined(c);
      await storeChildCreate(c);
      await recordPrimary(c);
    }
    const combinedId = (await db.memberMoneyExportManifest.findUniqueOrThrow({
      where: { documentRole_legacyKey: { documentRole: "COMBINED_GROUP_INVOICE", legacyKey: healed.combinedKey } }, select: { id: true } })).id;
    await db.$transaction((tx) => releaseExportCoverage(tx, combinedId, "VOIDED"));
    const conflictIds = async () => (await readAllCoverablePrimaryConflicts()).filter((row) => row.bookingId.startsWith(PREFIX)).map((row) => row.bookingId).sort();
    expect(await conflictIds()).toEqual(expect.arrayContaining([healed.child, blocked.child]));

    await expect(sweepCoverablePrimaryConflicts()).resolves.toMatchObject({ covered: 1, failed: false });
    expect((await manifestsOf(healed)).map((m) => m.outcome)).toEqual(["CONFLICT", "COVERED"]);
    expect((await manifestsOf(blocked)).map((m) => m.outcome)).toEqual(["CONFLICT"]);
    // The healed conflict leaves the work set; the blocked one stays for the next run.
    const remaining = await conflictIds();
    expect(remaining).toContain(blocked.child);
    expect(remaining).not.toContain(healed.child);
  });
});
