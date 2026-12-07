/**
 * Real-PostgreSQL proof of the Stripe balance evidence sweep (#5069, Ledger M8
 * PR 1b), with the app's own Stripe client served by `StripeFake` through the
 * test transport. What the unit suite cannot show, because PostgreSQL decides it:
 *
 *  1. Evidence ingested twice is one row, and two sweeps racing insert each
 *     transaction and payout once (the primary key, `skipDuplicates`).
 *  2. A payout status claimed on a stale read loses, and changes nothing; two
 *     claims from the same status at once, one wins.
 *  3. A club with Stripe unconfigured runs nothing.
 *  4. Every Stripe call comes before the first write.
 *
 * Ordinary Vitest runs skip the file. Sekreton's `kept-change-realdb` check runs
 * it against a disposable loopback PostgreSQL; it cleans its own `race-5069-`
 * rows (as the table owner, which keeps DELETE on the insert-only table).
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StripeFake } from "@/test/providers/stripe-fake";
import { stripeTransport } from "@/test/providers/stripe-transport";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-5069-sync-";
const NOW = new Date("2026-07-01T00:00:00.000Z");

let prisma: PrismaClient;
let sweep: typeof import("@/lib/stripe-balance-evidence-sync");
let override: typeof import("@/lib/stripe-test-client-override");
let getStripe: (typeof import("@/lib/stripe"))["getStripe"];

const ours = { id: { startsWith: P } };
const counts = async () => ({
  evidence: await prisma.stripeBalanceTransactionEvidence.count({ where: ours }),
  payouts: await prisma.stripePayout.count({ where: ours }),
});

async function clean(): Promise<void> {
  await prisma.stripeBalanceTransactionEvidence.deleteMany({ where: ours });
  await prisma.stripePayout.deleteMany({ where: ours });
}

/** A capture, a refund and an automatic payout of the rest: three transactions and one payout. */
function stripeWithActivity(): StripeFake {
  const fake = new StripeFake(P);
  const intent = fake.createIntent("intent", "member-a", 5000);
  fake.capture("capture", intent.id, 5000);
  fake.refund("refund", intent.id, 2000);
  fake.payout("payout", { automatic: true });
  return fake;
}

(RUN ? describe : describe.skip)("the Stripe balance evidence sweep, against PostgreSQL (#5069)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Stripe balance evidence sweep");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    sweep = await import("@/lib/stripe-balance-evidence-sync");
    override = await import("@/lib/stripe-test-client-override");
    ({ getStripe } = await import("@/lib/stripe"));
    await clean();
  }, 60_000);
  beforeEach(clean);
  afterEach(() => override.resetStripeClientForTests());
  afterAll(async () => {
    if (!prisma) return;
    await clean();
  });

  it("stores evidence ingested twice once, and two sweeps racing insert each row once", async () => {
    const fake = stripeWithActivity();
    override.setStripeClientForTests(stripeTransport(fake).client);
    const first = await sweep.syncStripeBalanceEvidence({ now: NOW });
    expect(first).toMatchObject({ outcome: "swept", transactionsInserted: 3, payoutsInserted: 1 });
    expect(await sweep.syncStripeBalanceEvidence({ now: NOW })).toMatchObject({ transactionsInserted: 0, payoutsInserted: 0 });
    expect(await counts()).toEqual({ evidence: 3, payouts: 1 });
    expect(await prisma.stripeBalanceTransactionEvidence.findUnique({ where: { id: `${P}txn-1` } })).toMatchObject({
      type: "charge", amountCents: 5000, feeCents: 190, netCents: 4810, currency: "nzd", paymentIntentId: `${P}intent-1`, payoutId: null,
      feeDetails: [expect.objectContaining({ type: "stripe_fee", amount: 165 }), expect.objectContaining({ type: "tax", amount: 25 })],
    });

    await clean();
    const racing = await Promise.all([sweep.syncStripeBalanceEvidence({ now: NOW }), sweep.syncStripeBalanceEvidence({ now: NOW })]);
    const inserted = racing.map((result) => (result.outcome === "swept" ? [result.transactionsInserted, result.payoutsInserted] : [NaN, NaN]));
    expect(inserted[0]![0]! + inserted[1]![0]!).toBe(3);
    expect(inserted[0]![1]! + inserted[1]![1]!).toBe(1);
    expect(await counts()).toEqual({ evidence: 3, payouts: 1 });
  });

  it("a payout status claimed on a stale read loses and changes nothing; of two claims at once, one wins", async () => {
    const fake = stripeWithActivity();
    override.setStripeClientForTests(stripeTransport(fake).client);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    const id = `${P}payout-1`;
    const head = await prisma.stripePayout.findUniqueOrThrow({ where: { id } });
    const as = (status: typeof head.status) => ({ ...head, status, failureBalanceTransactionId: null });

    // Two sweeps that both read PENDING claim at once: exactly one moves it.
    const claims = await Promise.all([sweep.claimPayoutStatus(prisma, "PENDING", as("IN_TRANSIT")), sweep.claimPayoutStatus(prisma, "PENDING", as("IN_TRANSIT"))]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A sweep whose read of PENDING is now stale cannot write its PAID over IN_TRANSIT.
    expect(await sweep.claimPayoutStatus(prisma, "PENDING", as("PAID"))).toBe(false);
    expect((await prisma.stripePayout.findUniqueOrThrow({ where: { id } })).status).toBe("IN_TRANSIT");

    // The sweep itself moves it on from what is stored.
    fake.settlePayout(id, "paid");
    expect(await sweep.syncStripeBalanceEvidence({ now: NOW })).toMatchObject({ payoutStatusesMoved: 1, payoutStatusClaimsLost: 0 });
    expect((await prisma.stripePayout.findUniqueOrThrow({ where: { id } })).status).toBe("PAID");
  });

  it("runs nothing for a club with Stripe unconfigured", async () => {
    // No test client and no stored key: `getStripe` would throw if anything reached it.
    const before = await prisma.stripeBalanceTransactionEvidence.count();
    expect(await sweep.syncStripeBalanceEvidence({ now: NOW })).toEqual({ outcome: "skipped", reason: "stripe-not-configured" });
    expect(await prisma.stripeBalanceTransactionEvidence.count()).toBe(before);
    await expect(getStripe()).rejects.toThrow("not configured");
  });

  it("makes every Stripe call before its first database write", async () => {
    const fake = stripeWithActivity();
    const client = stripeTransport(fake).client;
    override.setStripeClientForTests(client);
    const order: string[] = [];
    const stripe = await getStripe();
    for (const [resource, method] of [["balanceTransactions", "list"], ["payouts", "list"], ["payouts", "retrieve"]] as const) {
      const target = stripe[resource] as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = target[method]!.bind(target);
      target[method] = (...args: unknown[]) => { order.push("stripe"); return original(...args); };
    }
    // The real client, with each write logged as it is issued.
    const logged = (delegate: "stripeBalanceTransactionEvidence" | "stripePayout") => new Proxy(prisma[delegate], {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => { if (/^(create|update|upsert|delete)/.test(String(name))) order.push("write"); return value.apply(target, args); };
      },
    });
    const db = { stripeBalanceTransactionEvidence: logged("stripeBalanceTransactionEvidence"), stripePayout: logged("stripePayout") };
    // A second sweep, with the payout still open, also reads it afresh before writing.
    await sweep.syncStripeBalanceEvidence({ now: NOW, db: db as never });
    order.length = 0;
    await sweep.syncStripeBalanceEvidence({ now: NOW, db: db as never });
    expect(order.filter((entry) => entry === "stripe")).toHaveLength(3);
    expect(order.lastIndexOf("stripe")).toBeLessThan(order.indexOf("write"));
  });
});
