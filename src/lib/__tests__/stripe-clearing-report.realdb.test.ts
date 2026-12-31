/**
 * Real-PostgreSQL proof of the Stripe clearing report (#5069, Ledger M8 PR 1b).
 *
 * A card booking is captured (a real R06 through the receipt door) and refunded
 * from the Stripe dashboard (a real R12 through the one cash writer). Its
 * balance transactions are stored as evidence beside a manual payout. Three
 * claims:
 *
 *  1. The report matches the R06 and the R12 to their transactions by Stripe
 *     id, lists the fee and the payout it cannot attribute, and balances.
 *  2. It writes nothing: every table's content hash is the same after it.
 *  3. It reads one snapshot: a transaction committed by another connection
 *     while the report is reading is not in it.
 *  4. Once the Stripe fee and payout postings run (#4520, M8 PR 2), the fee and
 *     the paid manual payout are matched to their R16 and R17, nothing is
 *     listed, and the range is BALANCED.
 *
 * Ordinary Vitest runs skip the file. Sekreton's `kept-change-realdb` check runs
 * it against a disposable loopback PostgreSQL; it cleans its own `race-5069-`
 * rows.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent, readStripeGroupReceiptKeys } from "@/lib/member-money";
import { readStripeProviderFactCandidates } from "@/lib/member-money/internal/provider-facts";
import { enableStripeProviderPostings } from "@/lib/stripe-provider-posting-settings";
import { postBookingReceipts } from "@/lib/member-money/doors";
import { syncBookingLedgerSettlements } from "@/lib/booking-ledger-settlement-sync";
import { recordStripeRefundsAgainstTransaction } from "@/lib/payment-transactions";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseMemberMoneyEventsForTeardown } from "./support/booking-financial-history-teardown";
import { tableContentHashes } from "./support/table-content-hashes";

// DATABASE_URL must point at the race database before any import builds the Prisma client.
vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-5069-report-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const BOOKING = `${PREFIX}booking`;
const PAYMENT = `${BOOKING}-payment`;
const INTENT = `${PREFIX}intent`;
const REFUND = `${PREFIX}refund`;
const MANUAL_PAYOUT = `${PREFIX}payout-manual`;
const FROM = new Date("2026-06-30T00:00:00.000Z");
const TO = new Date("2026-07-02T00:00:00.000Z");
const AT = new Date("2026-07-01T00:00:00.000Z");

let db: PrismaClient;
let report: typeof import("@/lib/stripe-clearing-report");
let postings: typeof import("@/lib/stripe-provider-postings");

const evidence = (id: string, patch: Partial<Prisma.StripeBalanceTransactionEvidenceCreateManyInput>): Prisma.StripeBalanceTransactionEvidenceCreateManyInput => ({
  id: `${PREFIX}${id}`, type: "charge", reportingCategory: "charge", amountCents: 0, feeCents: 0, netCents: 0, currency: "nzd", feeDetails: [], stripeCreatedAt: AT, ...patch,
});

async function clean(): Promise<void> {
  await db.stripeBalanceTransactionEvidence.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await db.stripePayout.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await db.cronJobRun.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await releaseMemberMoneyEventsForTeardown(db, PREFIX);
  await db.groupBookingSettlement.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await db.groupBooking.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await cleanHistories(db, PREFIX);
  await db.stripeProviderPostingSettings.deleteMany({ where: { id: "default" } });
}

(RUN ? describe : describe.skip)("the Stripe clearing report, against PostgreSQL (#5069)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "Stripe clearing report");
    ({ prisma: db } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    report = await import("@/lib/stripe-clearing-report");
    postings = await import("@/lib/stripe-provider-postings");
    await clean();
    await seedHistoryFixtures(db, PREFIX);

    // A 10000c card booking: its R01, the capture's R06, then a 3000c dashboard refund's R12 (unapplied).
    await createHistoryBooking(db, names, BOOKING, { payment: { amountCents: 10_000, source: "STRIPE" } });
    const where = { bookingId: BOOKING, lodgeId: names.lodgeId };
    const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
    await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
      kind: "CHARGE", eventKey: memberMoneyEventKeys.bookingCharge(BOOKING), origin: "APP", source: { kind: "BOOKING", id: BOOKING, version: "1" }, reason: "Synthetic R01",
      obligations: [{ key: memberMoneyEventKeys.bookingCharge(BOOKING), kind: "CHARGE", debtor, faceCents: 10_000, evidence: {} }],
      legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 10_000, booking: where, debtor, obligationKey: memberMoneyEventKeys.bookingCharge(BOOKING), evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 10_000, booking: where, chargeIdentity: `booking:${BOOKING}:test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ] }));
    const row = await db.paymentTransaction.create({ data: { paymentId: PAYMENT, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: 10_000, stripePaymentIntentId: INTENT } });
    await db.$transaction((tx) => syncBookingLedgerSettlements({ paymentId: PAYMENT, store: tx }));
    await db.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: PAYMENT, decision: { paymentIntentId: INTENT, collect: true } }));
    await recordStripeRefundsAgainstTransaction({ paymentId: PAYMENT, paymentTransactionId: row.id, journal: context,
      refunds: [{ id: REFUND, amount: 3_000, currency: "nzd", status: "succeeded", created: AT.getTime() / 1000, payment_intent: INTENT, metadata: {} }] });

    // Stripe's side: the capture less its fee, the refund, and a manual payout of the rest.
    await db.stripeBalanceTransactionEvidence.createMany({ data: [
      evidence("txn-capture", { amountCents: 10_000, feeCents: 300, netCents: 9_700, sourceId: `${PREFIX}charge`, paymentIntentId: INTENT,
        feeDetails: [{ type: "stripe_fee", amount: 300, currency: "nzd", description: "Stripe processing fees", application: null }] }),
      evidence("txn-refund", { type: "refund", reportingCategory: "refund", amountCents: -3_000, netCents: -3_000, sourceId: REFUND, paymentIntentId: INTENT, stripeRefundId: REFUND }),
      evidence("txn-payout", { type: "payout", reportingCategory: "payout", amountCents: -6_700, netCents: -6_700, sourceId: MANUAL_PAYOUT, payoutId: MANUAL_PAYOUT }),
    ] });
    await db.stripePayout.create({ data: { id: MANUAL_PAYOUT, amountCents: 6_700, currency: "nzd", status: "PAID", automatic: false, stripeCreatedAt: AT } });
  }, 60_000);
  afterAll(async () => {
    if (!db) return;
    await clean();
  }, 60_000);

  it("matches the real R06 and R12 by Stripe id, lists the fee and the unattributable payout, balances, and writes nothing", async () => {
    const before = await tableContentHashes(db);
    const result = await report.readStripeClearingReport({ from: FROM, to: TO });
    expect(await tableContentHashes(db)).toEqual(before);

    const nzd = result.currencies.find((entry) => entry.currency === "NZD")!;
    const ours = nzd.listed.filter((item) => item.transactionId.startsWith(PREFIX));
    expect(ours).toEqual([
      expect.objectContaining({ transactionId: `${PREFIX}txn-capture`, category: "FEE_ON_JOURNALLED_ITEM", class: "MEMBER_CAPTURE_JOURNALLED", listedCents: -300 }),
      expect.objectContaining({ transactionId: `${PREFIX}txn-payout`, category: "PAYOUT_UNATTRIBUTABLE", listedCents: -6_700, reason: expect.stringContaining("not configured") }),
    ]);
    // The refund matched its R12 and the capture its R06: neither is listed, and neither disagrees.
    expect(nzd.proof.disagreements.filter((d) => d.transactionIds.some((id) => id.startsWith(PREFIX)))).toEqual([]);
    expect(nzd.journalOnlyLegs.map((leg) => leg.eventKey)).not.toContain(memberMoneyEventKeys.capture(INTENT));
    expect(nzd.journalOnlyLegs.map((leg) => leg.eventKey)).not.toContain(memberMoneyEventKeys.refund(REFUND));
    expect(nzd.proof.differenceCents).toBe(0);
    expect(result.payouts.find((payout) => payout.id === MANUAL_PAYOUT)).toMatchObject({ attributable: false, automatic: false });
    // Balanced arithmetic is not a clean bill: an unattributable payout aside, only BALANCED or INCOMPLETE may follow.
    expect(result.verdict).not.toBe("DIFFERENCE");
  });

  it("matches the fee and the paid manual payout to their R16 and R17 once posted, lists nothing, and is BALANCED (#4520)", async () => {
    // The job ships off. This capture was posted at the frozen clock, the same instant as the payout.
    // Enabling names that instant, which is refused unless some capture is on or before it. The booking
    // receipt is dated by the database clock, later than that instant, so this earlier capture is the bound.
    await db.$transaction((tx) => postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: "2026-06-01T00:00:00.000Z" }), {
      kind: "RECEIPT", eventKey: memberMoneyEventKeys.capture(`${PREFIX}bound`), origin: "STRIPE", reason: "Bound for the payout start",
      source: { kind: "PROVIDER_FACT", id: `${PREFIX}bound`, version: "test" },
      legs: [
        { type: "amount", account: "STRIPE_CLEARING", side: "DEBIT", amountCents: 1, evidence: {} },
        { type: "amount", account: "EXTERNAL_CONTROL", side: "CREDIT", amountCents: 1, evidence: {} },
      ],
    }));
    await enableStripeProviderPostings(db, AT);
    const posted = await postings.postStripeProviderFacts();
    expect(posted).toMatchObject({ outcome: "posted" });
    // A good sweep that began after the range ended vouches for it; removed again so the next case reads its own runs.
    const goodRun = { id: `${PREFIX}run-good`, jobName: "stripe-balance-evidence", status: "SUCCESS", startedAt: new Date(TO.getTime() + 3_600_000), resultSummary: { outcome: "swept", refusedCount: 0 } };
    await db.cronJobRun.create({ data: goodRun });
    try {
      // From the first stored evidence, which is this suite's: earlier days hold none, so a range from them is INCOMPLETE.
      const result = await report.readStripeClearingReport({ from: AT, to: TO });
      const nzd = result.currencies.find((entry) => entry.currency === "NZD")!;
      expect(nzd.listed.filter((item) => item.transactionId.startsWith(PREFIX))).toEqual([]);
      expect(nzd.journal).toMatchObject({ feesCents: expect.any(Number), payoutsCents: expect.any(Number) });
      expect(nzd.proof.disagreements).toEqual([]);
      expect({ verdict: result.verdict, warnings: result.warnings, only: nzd.journalOnlyLegs }).toEqual({ verdict: "BALANCED", warnings: [], only: [] });
    } finally {
      await db.cronJobRun.delete({ where: { id: goodRun.id } });
    }
  });

  it("reads the sweep's record from its runs: a refused transaction makes the range INCOMPLETE; a refused read is not a good sweep", async () => {
    const run = (id: string, startedAt: Date, resultSummary: Prisma.InputJsonValue) =>
      ({ id: `${PREFIX}${id}`, jobName: "stripe-balance-evidence", status: "SUCCESS", startedAt, resultSummary });
    const swept = new Date(AT.getTime() + 3_600_000);
    const denied = new Date(AT.getTime() + 7_200_000);
    await db.cronJobRun.createMany({ data: [
      run("run-swept", swept, { outcome: "swept", refusedCount: 1, refused: [{ id: `${PREFIX}txn-bad`, problem: "amount 1 less fee 0 is not net 2" }] }),
      run("run-denied", denied, { outcome: "permission-denied", message: "The provided key does not have access to charges" }),
    ] });
    const result = await report.readStripeClearingReport({ from: FROM, to: TO });
    expect(result.verdict).not.toBe("BALANCED");
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`${PREFIX}txn-bad`)]));
    expect(result.coverage.lastGoodSweepAt).not.toBe(denied.toISOString());
  });

  it("reads one snapshot: a transaction another connection commits mid-read is not in the report", async () => {
    const late = evidence("txn-late", { type: "adjustment", reportingCategory: "other_adjustment", amountCents: -100, netCents: -100, stripeCreatedAt: new Date(AT.getTime() + 60_000) });
    // The report's own transaction, with its first evidence read followed at once by a committed insert elsewhere.
    const racing = new Proxy(db, {
      get(target, name, receiver) {
        if (name !== "$transaction") return Reflect.get(target, name, receiver);
        return (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) => target.$transaction((tx) => work(new Proxy(tx, {
          get(inner, field, innerReceiver) {
            const delegate = Reflect.get(inner, field, innerReceiver);
            if (field !== "stripeBalanceTransactionEvidence") return delegate;
            return { findMany: async (args: unknown) => {
              const rows = await (delegate as { findMany: (a: unknown) => Promise<unknown> }).findMany(args);
              await db.stripeBalanceTransactionEvidence.create({ data: late });
              return rows;
            }, aggregate: (args: unknown) => (delegate as { aggregate: (a: unknown) => unknown }).aggregate(args) };
          },
        })), options as never);
      },
    });
    const result = await report.readStripeClearingReport({ from: FROM, to: TO }, racing);
    expect(await db.stripeBalanceTransactionEvidence.count({ where: { id: late.id } })).toBe(1);
    expect(result.currencies.flatMap((entry) => entry.listed).map((item) => item.transactionId)).not.toContain(late.id);
    // The coverage was read after the insert, in the same snapshot, and does not see it either.
    expect(result.coverage.newest).not.toBe(late.stripeCreatedAt instanceof Date ? late.stripeCreatedAt.toISOString() : late.stripeCreatedAt);
  });

  it("matches each of a group's card receipts by its own evidence, posts each fee once, and counts them as capture clearing (#4518, ALP-1367)", async () => {
    const groupId = `${PREFIX}group`;
    const settlementId = `${PREFIX}settlement`;
    const [first, second, bank, unposted] = ["first", "second", "bank", "unposted"].map((name) => `${PREFIX}group-intent-${name}`) as [string, string, string, string];
    const groupKeys = new Map([[first, memberMoneyEventKeys.groupReceipt(settlementId)], [second, memberMoneyEventKeys.groupCardReceipt(settlementId, second)]]);
    await db.groupBooking.create({ data: { id: groupId, organiserBookingId: BOOKING,
      organiserMemberId: names.memberId, joinCode: groupId, paymentMode: "ORGANISER_PAYS" } });
    // The settlement points at a payment the journal does not hold: no reader may answer from it.
    await db.groupBookingSettlement.create({ data: { id: settlementId, groupBookingId: groupId,
      source: "STRIPE", stripePaymentIntentId: unposted, amountCents: 4500, status: "PENDING", paidAt: AT } });
    await db.stripeBalanceTransactionEvidence.createMany({ data: ([[first, 5000, 190], [second, 4500, 170], [bank, 700, 30], [unposted, 4500, 170]] as const).map(([paymentIntentId, amountCents, feeCents]) =>
      evidence(`txn-${paymentIntentId}`, { amountCents, feeCents, netCents: amountCents - feeCents, paymentIntentId,
        feeDetails: [{ type: "stripe_fee", amount: feeCents, currency: "nzd", description: "Group processing fee", application: null }] })) });
    // As with the synthetic R06 above, exercise matching using the real R15 keys, cash legs and evidence.
    const receipt = (source: string, eventKey: string, account: "STRIPE_CLEARING" | "BANK", stripePaymentIntentId: string, amountCents: number) => db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
      kind: "RECEIPT", eventKey: eventKey as never, origin: "STRIPE", reason: "Synthetic R15 group cash", source: { kind: "PROVIDER_FACT", id: source, version: eventKey },
      legs: [
        { type: "amount", account, side: "DEBIT", amountCents, evidence: { stripePaymentIntentId } },
        { type: "amount", account: "EXTERNAL_CONTROL", side: "CREDIT", amountCents, evidence: {} },
      ],
    }));
    await receipt(settlementId, groupKeys.get(first)!, "STRIPE_CLEARING", first, 5000);
    await receipt(settlementId, groupKeys.get(second)!, "STRIPE_CLEARING", second, 4500);
    // A bank receipt is no card payment's, whatever its evidence names.
    await receipt(`${PREFIX}bank-settlement`, memberMoneyEventKeys.groupReceipt(`${PREFIX}bank-settlement`), "BANK", bank, 700);
    const all = [first, second, bank, unposted];
    const keys = await readStripeGroupReceiptKeys(db, [...all, INTENT]);
    expect(keys).toEqual(groupKeys);
    const candidates = await readStripeProviderFactCandidates(db, { limit: 1000, currency: "NZD", payoutsFrom: null });
    const found = candidates.facts.flatMap((fact) => fact.paymentIntentId ?? []);
    for (const intent of all) expect([intent, found.includes(intent)]).toEqual([intent, keys.has(intent)]);

    const nzdOf = async () => (await report.readStripeClearingReport({ from: FROM, to: TO })).currencies.find((entry) => entry.currency === "NZD")!;
    const before = await nzdOf();
    const listed = (nzd: typeof before, intent: string) => nzd.listed.filter((item) => item.transactionId === `${PREFIX}txn-${intent}`);
    for (const [intent, feeCents] of [[first, 190], [second, 170]] as const) {
      expect(listed(before, intent)).toEqual([expect.objectContaining({ class: "MEMBER_CAPTURE_JOURNALLED", category: "FEE_ON_JOURNALLED_ITEM", listedCents: -feeCents })]);
      expect(before.journalOnlyLegs.map((leg) => leg.eventKey)).not.toContain(groupKeys.get(intent));
    }
    for (const intent of [bank, unposted]) expect(listed(before, intent)).toEqual([expect.objectContaining({ class: "MEMBER_CAPTURE_NOT_JOURNALLED" })]);
    expect(before.journal.capturesCents).toBeGreaterThanOrEqual(19500);
    expect(before.journal.otherCents).toBe(0);
    await postings.postStripeProviderFacts();
    await postings.postStripeProviderFacts();
    for (const intent of all) {
      const feeKey = memberMoneyEventKeys.stripeFee(`${PREFIX}txn-${intent}`);
      expect([intent, await db.memberMoneyEvent.count({ where: { eventKey: feeKey } })]).toEqual([intent, keys.has(intent) ? 1 : 0]);
      expect(await db.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.capture(intent) } })).toBe(0);
    }
    const after = await nzdOf();
    expect([...listed(after, first), ...listed(after, second)]).toEqual([]);
    expect(after.proof.disagreements).toEqual([]);
    expect(after.proof.differenceCents).toBe(0);
  });

});
