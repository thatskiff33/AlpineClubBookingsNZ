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
import { isCoverableConflict, releaseExportCoverage, writeExportManifest } from "@/lib/member-money/internal/store";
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
 * What is truly raced, on two sessions: the primary recorder against the
 * combined invoice's write (the recorder's insert waits on the partial unique
 * index), and the primary recorder against the combined invoice's release (the
 * release's transaction held open, uncommitted, while the recorder runs both
 * its steps). The successor's writers (the recorder's step 2, the release's
 * retry and the sweep) are sequenced here, not raced: each writes the
 * successor under one manifest key in its own transaction, so two at once meet
 * that key's unique index and the loser writes nothing
 * (`coverPrimaryConflictAfterRelease` logs the first row standing); racing
 * them would only re-prove that index.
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

/**
 * The child's primary invoice CREATE, as the sender leaves it when the recorder
 * runs: still RUNNING, no `xeroObjectId` (set only on completion), its request
 * holding the lines it sent and the invoice it linked (`persistPrimaryInvoiceLink`).
 * `SUCCEEDED` is the same row once completed.
 */
async function storeChildCreate(c: Case, status: "RUNNING" | "SUCCEEDED" = "RUNNING"): Promise<void> {
  await db.xeroSyncOperation.create({ data: {
    direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: c.child, status,
    idempotencyKey: c.primaryKey, correlationKey: c.primaryKey, xeroObjectId: status === "SUCCEEDED" ? c.childInvoice : null,
    requestPayload: sanitizeForJson({
      invoices: [{ lineItems: STAY_LINES, lineAmountTypes: "Inclusive" }],
      primaryInvoiceBilledFee: { xeroInvoiceId: c.childInvoice },
    }) as object,
  } });
}
const recordPrimary = (c: Case) => recordPrimaryInvoiceManifest(
  { kind: "REPLAY", bookingId: c.child, storedLines: STAY_LINES, storedLineAmountTypes: "Inclusive" }, c.childInvoice);

/** Every page of the sweep's work set. */
async function readAllCoverablePrimaryConflicts() {
  const rows: Awaited<ReturnType<typeof readCoverablePrimaryConflictPage>> = [];
  for (let page = await readCoverablePrimaryConflictPage({}); page.length > 0; page = await readCoverablePrimaryConflictPage({ after: page.at(-1)!.id })) {
    rows.push(...page);
  }
  return rows;
}

/** A later edit's charge on the child's stay: the stay charge's live gross grows by `cents`. */
async function postStayIncrease(c: Case, cents: number): Promise<void> {
  const booking = { bookingId: c.child, lodgeId: names.lodgeId };
  const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
  const eventKey = memberMoneyEventKeys.modification(`${c.child}-edit-1`);
  // A second charge of a posted component is written under the global key, as every edit's writer holds it.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postMemberMoneyEvent(tx, context, {
      kind: "CHARGE", eventKey, origin: "APP", source: { kind: "BOOKING", id: c.child, version: "2" }, reason: "Synthetic edit",
      obligations: [{ key: eventKey, kind: "CHARGE", debtor, faceCents: cents, evidence: {} }],
      legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: cents, booking, debtor, obligationKey: eventKey, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: cents, booking, chargeIdentity: bookingChargeIdentity(c.child),
          taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ] });
  });
}

/** The combined manifest's id, to release it as a bare release row with no retry (a crash, or an old colour). */
async function combinedManifestId(c: Case): Promise<string> {
  return (await db.memberMoneyExportManifest.findUniqueOrThrow({
    where: { documentRole_legacyKey: { documentRole: "COMBINED_GROUP_INVOICE", legacyKey: c.combinedKey } }, select: { id: true } })).id;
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

  it("conflict first, then the combined invoice's release while the child's CREATE is still RUNNING: the successor covers, and an update stands on it", async () => {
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
    const combinedId = await combinedManifestId(healed);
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
  it("the recorder's own step 2 covers from a RUNNING CREATE when the cover is released between its two steps", async () => {
    const c = await groupWithPostedChild("step-2");
    await writeCombined(c);
    await storeChildCreate(c);
    const combinedId = await combinedManifestId(c);
    // Release the combined cover as a bare row (no retry of the children) right after step 1 commits.
    const original = db.$transaction.bind(db);
    let calls = 0;
    const transactions = vi.spyOn(db, "$transaction").mockImplementation((async (...args: Parameters<typeof db.$transaction>) => {
      const result = await (original as (...a: unknown[]) => Promise<unknown>)(...args);
      calls += 1;
      if (calls === 1) await original((tx) => releaseExportCoverage(tx, combinedId, "VOIDED"));
      return result;
    }) as typeof db.$transaction);
    try {
      await recordPrimary(c);
    } finally {
      transactions.mockRestore();
    }
    expect(await manifestsOf(c)).toEqual([
      expect.objectContaining({ legacyKey: c.primaryKey, outcome: "CONFLICT", reason: "ALREADY_COVERED" }),
      expect.objectContaining({ legacyKey: `${c.primaryKey}|after-release`, outcome: "COVERED", providerInvoiceId: c.childInvoice }),
    ]);
  });

  it("a CREATE that FAILED after linking the invoice still gives the plan; one that linked another invoice does not", async () => {
    const failed = await groupWithPostedChild("failed-create");
    await writeCombined(failed);
    await storeChildCreate(failed);
    await db.xeroSyncOperation.updateMany({ where: { correlationKey: failed.primaryKey }, data: { status: "FAILED" } });
    await recordPrimary(failed);
    await releaseCombined(failed);
    expect((await manifestsOf(failed)).map((m) => m.outcome)).toEqual(["CONFLICT", "COVERED"]);

    const other = await groupWithPostedChild("other-invoice");
    await writeCombined(other);
    await storeChildCreate({ ...other, childInvoice: `${other.childInvoice}-earlier` });
    await recordPrimary(other);
    await releaseCombined(other);
    expect((await manifestsOf(other)).map((m) => m.outcome)).toEqual(["CONFLICT"]);
  });

  // Two sessions: the release's transaction is held open, uncommitted, while the recorder runs both its steps on
  // another session. The recorder sees the cover still live and records the conflict; the release, committing
  // second, sees that conflict and covers it.
  it("a primary recorder racing the combined invoice's release: whichever commits second covers", async () => {
    const c = await groupWithPostedChild("release-race");
    await writeCombined(c);
    await storeChildCreate(c);
    const original = db.$transaction.bind(db);
    let releaseHeld!: () => void;
    const held = new Promise<void>((resolve) => { releaseHeld = resolve; });
    let commitRelease!: () => void;
    const barrier = new Promise<void>((resolve) => { commitRelease = resolve; });
    let first = true;
    const transactions = vi.spyOn(db, "$transaction").mockImplementation((async (fn: unknown, options?: unknown) => {
      if (!first || typeof fn !== "function") return (original as (...a: unknown[]) => Promise<unknown>)(fn, options);
      first = false;
      return original(async (tx) => {
        const result = await (fn as (t: typeof tx) => Promise<unknown>)(tx);
        releaseHeld();
        await barrier;
        return result;
      }, { timeout: 30_000 });
    }) as typeof db.$transaction);
    try {
      const release = releaseCombined(c);
      await held;
      await recordPrimary(c);
      // The recorder ran both steps while the release was uncommitted: the conflict only.
      expect(await manifestsOf(c)).toEqual([expect.objectContaining({ legacyKey: c.primaryKey, outcome: "CONFLICT", reason: "ALREADY_COVERED" })]);
      commitRelease();
      await expect(release).resolves.toBe(true);
    } finally {
      commitRelease();
      transactions.mockRestore();
    }
    expect(await manifestsOf(c)).toEqual([
      expect.objectContaining({ legacyKey: c.primaryKey, outcome: "CONFLICT" }),
      expect.objectContaining({ legacyKey: `${c.primaryKey}|after-release`, outcome: "COVERED", providerInvoiceId: c.childInvoice }),
    ]);
    expect(await generations(c)).toEqual([
      { documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 },
      { documentRole: "PRIMARY_BOOKING_INVOICE", coverageGeneration: 1 },
    ]);
  });

  // #5478 review item 6: what the ledger holds when the child's invoice or its charges change before the release.
  it("keeps the conflict, visible, when the child's stay charge changed before the release (4500c billed, now 7500c)", async () => {
    const c = await groupWithPostedChild("charge-changed");
    expect(GROUP_CHILD_CENTS).toBe(4500);
    await writeCombined(c);
    await storeChildCreate(c);
    await recordPrimary(c);
    await postStayIncrease(c, 3000);
    await releaseCombined(c);
    // The invoice as created bills 4500c of a 7500c stay charge: no successor claims it whole.
    expect((await manifestsOf(c)).map((m) => [m.outcome, m.reason])).toEqual([["CONFLICT", "ALREADY_COVERED"]]);
    expect(await generations(c)).toEqual([{ documentRole: "COMBINED_GROUP_INVOICE", coverageGeneration: 0 }]);
    expect((await readAllCoverablePrimaryConflicts()).map((row) => row.bookingId)).toContain(c.child);
  });

  it("an update sent before the successor exists stays PRIMARY_UNMATCHED; a later update stands on the successor", async () => {
    const c = await groupWithPostedChild("early-update");
    await writeCombined(c);
    await storeChildCreate(c);
    await recordPrimary(c);
    const update = (n: number) => recordPrimaryInvoiceUpdateManifest({ bookingId: c.child, legacyKey: `${PREFIX}early-update-${n}`,
      providerInvoiceId: c.childInvoice, lines: STAY_LINES, lineAmountTypes: LineAmountTypes.Inclusive, providerTotal: GROUP_CHILD_CENTS / 100 });
    const updateRow = (n: number) => db.memberMoneyExportManifest.findUnique({
      where: { documentRole_legacyKey: { documentRole: "PRIMARY_BOOKING_INVOICE_UPDATE", legacyKey: `${PREFIX}early-update-${n}` } },
      select: { outcome: true, reason: true, frozenMapping: true },
    });
    await update(1);
    await releaseCombined(c);
    await update(2);
    const successor = (await manifestsOf(c))[1]!;
    expect(successor).toMatchObject({ outcome: "COVERED" });
    expect(await updateRow(1)).toMatchObject({ outcome: "CONFLICT", reason: "PRIMARY_UNMATCHED" });
    expect(await updateRow(2)).toMatchObject({ outcome: "COVERED", frozenMapping: { primaryManifestId: successor.id } });
  });

  // INV-SSOT: the sweep's SQL work set is isCoverableConflict's rule; this holds them to the same rows.
  it("reads exactly the conflicts isCoverableConflict calls coverable", async () => {
    const blocked = await groupWithPostedChild("rule-blocked");
    const succeeded = await groupWithPostedChild("rule-successor");
    const releasedConflict = await groupWithPostedChild("rule-released");
    const covered = await groupWithPostedChild("rule-covered");
    for (const c of [blocked, succeeded, releasedConflict]) {
      await writeCombined(c);
      await storeChildCreate(c);
      await recordPrimary(c);
    }
    await releaseCombined(succeeded);
    const conflictId = (await manifestsOf(releasedConflict))[0]!.id;
    await db.$transaction((tx) => releaseExportCoverage(tx, conflictId, "VOIDED"));
    await recordPrimary(covered);
    // A conflict for another reason: the stored lines bill half the child's stay charge.
    const otherReason = await groupWithPostedChild("rule-other-reason");
    await recordPrimaryInvoiceManifest(
      { kind: "REPLAY", bookingId: otherReason.child, storedLines: [{ ...STAY_LINES[0]!, quantity: 1 }], storedLineAmountTypes: "Inclusive" }, otherReason.childInvoice);
    expect((await manifestsOf(otherReason))[0]).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
    // A combined invoice's own ALREADY_COVERED conflict is its recorder's to re-plan, never this sweep's.
    const combinedConflict = await groupWithPostedChild("rule-combined-conflict");
    await db.$transaction((tx) => writeExportManifest(tx, { ...combinedRow(combinedConflict), outcome: "CONFLICT", reason: "ALREADY_COVERED", coverage: [] }));
    const workSet = new Set((await readAllCoverablePrimaryConflicts()).map((row) => row.bookingId));
    for (const c of [blocked, succeeded, releasedConflict, covered, otherReason]) {
      const coverable = await db.$transaction((tx) => isCoverableConflict(tx, "PRIMARY_BOOKING_INVOICE", c.primaryKey));
      expect({ child: c.child, inWorkSet: workSet.has(c.child) }).toEqual({ child: c.child, inWorkSet: coverable });
    }
    expect(workSet.has(blocked.child)).toBe(true);
    expect(workSet.has(succeeded.child)).toBe(false);
    expect(workSet.has(combinedConflict.g.organiser)).toBe(false);
  });
});
