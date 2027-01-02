import type { PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { releaseExportCoverage } from "@/lib/member-money/internal/store";
import { postBookingReceipts, postRefundObligation, recordRefundNoteManifest } from "@/lib/member-money/doors";
import { memberMoneyEventKeys, postMemberMoneyEvent } from "@/lib/member-money";
import { syncBookingLedgerSettlements } from "@/lib/booking-ledger-settlement-sync";
import { hutFeeRefundLine } from "@/lib/xero-hut-fee-line-codes";
import { BASELINE_XERO_TAX_RENDERING } from "@/lib/xero-tax-rendering";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

/**
 * #5553 (Ledger M13): two refund credit notes for the same refund debt record
 * their REFUND_NOTE manifests at the same moment, against real PostgreSQL. Both
 * prechecks see no cover; one commits COVERED and the other's coverage insert
 * meets the unique coverage key. The loser retries once in a fresh transaction,
 * sees the winner and records CONFLICT `ALREADY_COVERED`, so neither note is
 * left with no manifest and the debt is covered once.
 *
 * The race is forced, not hoped for: a third session holds the coverage table
 * in EXCLUSIVE mode (reads pass, inserts wait) until both recorders have read
 * no cover and are waiting to insert theirs.
 *
 * #5724: and a second note recorded after the first. It covers the debt at the
 * next coverage generation once the first note's cover is released, and is
 * `ALREADY_COVERED` while that cover stands. No app code releases refund cover
 * yet, so the test releases it itself (`releaseExportCoverage`).
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5553-` rows.
 *
 * DATABASE_URL must point at the race database before any import builds the Prisma client.
 */
const APP_NAME = vi.hoisted(() => {
  // This file's sessions carry their own application_name, so the barrier counts only this test's waiting inserts.
  const name = "race-5553-recorders";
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
const PREFIX = "race-5553-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const BOOKING_ID = `${PREFIX}booking`;
const REFUND_REQUEST_ID = `${PREFIX}request`;
const CHARGED = 10_000;
const KEPT = 2_000;
const OWED = CHARGED - KEPT;

let db: PrismaClient;

/** A paid card booking cancelled keeping a fee, and the refund request's R05 for what is owed back. */
async function refundRequestOwed(bookingId = BOOKING_ID, requestId = REFUND_REQUEST_ID): Promise<string> {
  await createHistoryBooking(db, names, bookingId, { payment: { amountCents: CHARGED, source: "STRIPE" } });
  const where = { bookingId, lodgeId: names.lodgeId };
  const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
  const chargeIdentity = `booking:${bookingId}:test`;
  const chargeKey = memberMoneyEventKeys.bookingCharge(bookingId);
  await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: "CHARGE", eventKey: chargeKey, origin: "APP", source: { kind: "BOOKING", id: bookingId, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: chargeKey, kind: "CHARGE", debtor, faceCents: CHARGED, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: CHARGED, booking: where, debtor, obligationKey: chargeKey, evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: CHARGED, booking: where, chargeIdentity, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
  const paymentId = `${bookingId}-payment`;
  const capture = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED",
    amountCents: CHARGED, stripePaymentIntentId: `${bookingId}-capture` } });
  await db.$transaction((tx) => syncBookingLedgerSettlements({ paymentId, store: tx }));
  await db.$transaction((tx) => postBookingReceipts(tx, context, { paymentId, decision: { paymentIntentId: capture.stripePaymentIntentId!, collect: true } }));
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postMemberMoneyEvent(tx, context, { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.cancellation(bookingId, 0), origin: "APP",
      source: { kind: "BOOKING", id: bookingId, version: "cancel" }, reason: "Synthetic R04",
      legs: [
        { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: CHARGED, booking: where, chargeIdentity, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: KEPT, booking: where, chargeIdentity, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: OWED, booking: where, debtor, evidence: {} },
      ] });
  });
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postRefundObligation(tx, context, { bookingId, scope: "refund-request", id: requestId, amountCents: OWED, origin: "APP", debtorRead: "booking-row" });
  });
  return memberMoneyEventKeys.refundObligation("refund-request", requestId);
}

/**
 * Wait until `count` of this file's sessions (its application_name) are queued
 * on a lock of the coverage table; another file's waiting insert never counts.
 */
async function untilWaitingOnCoverage(observer: Client, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const { rows } = await observer.query<{ waiting: number }>(
      `SELECT count(DISTINCT l.pid)::int AS waiting FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE c.relname = 'MemberMoneyExportCoverage' AND NOT l.granted AND a.application_name = $1
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [APP_NAME],
    );
    if (rows[0]!.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`fewer than ${count} recorders reached the coverage insert`);
}

(RUN ? describe : describe.skip)("a refund note that loses the export-manifest race still records its manifest - real PostgreSQL (#5553)", { timeout: 120_000 }, () => {
  let blocker: Client;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Refund-note manifest race");
    ({ prisma: db } = await import("@/lib/prisma"));
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
    blocker = new Client({ connectionString: RACE_DB_URL });
    await blocker.connect();
  }, 60_000);

  afterAll(async () => {
    await blocker?.end();
    if (db) await cleanHistories(db, PREFIX);
  }, 60_000);

  it("two notes recording the same refund debt at once: one covers it, the loser retries and records ALREADY_COVERED", async () => {
    const debt = await refundRequestOwed();
    const line = hutFeeRefundLine("Refund - Booking", OWED, { code: "200", itemCode: null, codeExplicitlyConfigured: false }, BASELINE_XERO_TAX_RENDERING);
    const record = (key: string) => recordRefundNoteManifest({
      paymentId: `${BOOKING_ID}-payment`, bookingId: BOOKING_ID, creditNoteId: `${PREFIX}cn-${key}`,
      source: { kind: "BUILT", lines: [line], legacyKey: `${PREFIX}note-${key}`, door: { refundRequestId: REFUND_REQUEST_ID }, taxRendering: BASELINE_XERO_TAX_RENDERING },
    });

    // The recorder's transactions run on this same client: two first attempts and exactly one retry prove the loser
    // met the unique key and retried, rather than reading the winner's row through the ordinary precheck.
    const transactions = vi.spyOn(db, "$transaction");

    // Both recorders plan and precheck while inserts into the coverage table wait; then both insert at once.
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE "MemberMoneyExportCoverage" IN EXCLUSIVE MODE`);
    const both = Promise.all([record("a"), record("b")]);
    try {
      await untilWaitingOnCoverage(blocker, 2);
    } finally {
      await blocker.query("COMMIT");
    }
    await both;
    expect(transactions).toHaveBeenCalledTimes(3);
    transactions.mockRestore();

    const manifests = await db.memberMoneyExportManifest.findMany({
      where: { bookingId: BOOKING_ID, documentRole: "REFUND_NOTE" },
      select: { outcome: true, reason: true, providerInvoiceId: true, coverage: { select: { account: true, chargeIdentity: true, coveredCents: true } } },
    });
    expect(manifests.map((m) => m.providerInvoiceId).sort()).toEqual([`${PREFIX}cn-a`, `${PREFIX}cn-b`]);
    expect(manifests.map((m) => m.outcome).sort()).toEqual(["CONFLICT", "COVERED"]);
    const loser = manifests.find((m) => m.outcome === "CONFLICT");
    const winner = manifests.find((m) => m.outcome === "COVERED");
    expect(loser).toMatchObject({ reason: "ALREADY_COVERED", coverage: [] });
    expect(winner!.coverage).toEqual([{ account: "REFUND_PAYABLE", chargeIdentity: debt, coveredCents: OWED }]);
  });

  describe("a replacement note recorded after an earlier one (#5724)", () => {
    /** A debt of its own, and a recorder for the notes that answer it. */
    async function debtWithNotes(name: string) {
      const bookingId = `${PREFIX}${name}`;
      const requestId = `${PREFIX}${name}-request`;
      const debt = await refundRequestOwed(bookingId, requestId);
      const line = hutFeeRefundLine("Refund - Booking", OWED, { code: "200", itemCode: null, codeExplicitlyConfigured: false }, BASELINE_XERO_TAX_RENDERING);
      const record = (note: string) => recordRefundNoteManifest({
        paymentId: `${bookingId}-payment`, bookingId, creditNoteId: `${bookingId}-cn-${note}`,
        source: { kind: "BUILT", lines: [line], legacyKey: `${bookingId}-note-${note}`, door: { refundRequestId: requestId }, taxRendering: BASELINE_XERO_TAX_RENDERING },
      });
      const manifest = (note: string) => db.memberMoneyExportManifest.findUniqueOrThrow({
        where: { documentRole_legacyKey: { documentRole: "REFUND_NOTE", legacyKey: `${bookingId}-note-${note}` } },
        select: { id: true, outcome: true, reason: true, coverage: { select: { chargeIdentity: true, coveredCents: true, coverageGeneration: true } } },
      });
      const liveCover = async () => (await db.memberMoneyExportCoverage.findMany({
        where: { documentRole: "REFUND_NOTE", chargeIdentity: debt, manifest: { release: { is: null } } }, select: { manifestId: true },
      })).map((row) => row.manifestId);
      return { debt, record, manifest, liveCover };
    }

    it("covers the debt at the next generation once the first note's cover is released, leaving one live cover", async () => {
      const { debt, record, manifest, liveCover } = await debtWithNotes("released");
      await record("a");
      const first = await manifest("a");
      expect(first).toMatchObject({ outcome: "COVERED", coverage: [{ coverageGeneration: 0 }] });
      await db.$transaction((tx) => releaseExportCoverage(tx, first.id, "VOIDED"));

      await record("b");

      const second = await manifest("b");
      expect(second).toMatchObject({ outcome: "COVERED", reason: null, coverage: [{ chargeIdentity: debt, coveredCents: OWED, coverageGeneration: 1 }] });
      expect(await liveCover()).toEqual([second.id]);
    });

    it("is ALREADY_COVERED, with no cover of its own, while the first note's cover stands", async () => {
      const { record, manifest, liveCover } = await debtWithNotes("standing");
      await record("a");
      await record("b");

      expect(await manifest("b")).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED", coverage: [] });
      expect(await liveCover()).toEqual([(await manifest("a")).id]);
    });
  });
});
