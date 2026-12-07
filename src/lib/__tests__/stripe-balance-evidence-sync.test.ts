/**
 * The Stripe balance evidence sweep over the Stripe test transport and an
 * in-memory stand-in for the two evidence tables (#5069). What PostgreSQL itself
 * decides (the primary key under a race, the guarded update) is proven again on
 * a real database in `stripe-balance-evidence-sync.realdb.test.ts`.
 */
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StripePayoutStatus } from "@prisma/client";
import { StripeFake } from "@/test/providers/stripe-fake";
import { stripeTransport } from "@/test/providers/stripe-transport";
import { getStripe } from "@/lib/stripe";
import { resetStripeClientForTests, setStripeClientForTests } from "@/lib/stripe-test-client-override";
import { isPayoutStatusAdvance, STRIPE_EVIDENCE_OVERLAP_MS, syncStripeBalanceEvidence } from "@/lib/stripe-balance-evidence-sync";

const { getOperationalStripeSecretKey } = vi.hoisted(() => ({ getOperationalStripeSecretKey: vi.fn(async (): Promise<string | undefined> => undefined) }));
vi.mock("@/lib/stripe-config", () => ({ getOperationalStripeSecretKey }));

type Row = { id: string; stripeCreatedAt: Date };
type Head = { id: string; status: StripePayoutStatus; failureBalanceTransactionId?: string | null };

/** The two tables, as far as the sweep uses them, with every call logged in order. */
function memoryTables(log: string[]) {
  const evidence = new Map<string, Row>();
  const payouts = new Map<string, Head>();
  const insert = <T extends { id: string }>(table: Map<string, T>, data: T[]) => {
    log.push("write");
    let count = 0;
    for (const row of data) if (!table.has(row.id)) { table.set(row.id, structuredClone(row)); count += 1; }
    return { count };
  };
  const db = {
    stripeBalanceTransactionEvidence: {
      aggregate: async () => ({ _max: { stripeCreatedAt: [...evidence.values()].reduce<Date | null>((max, row) => (!max || row.stripeCreatedAt > max ? row.stripeCreatedAt : max), null) } }),
      createMany: async ({ data }: { data: Row[] }) => insert(evidence, data),
    },
    stripePayout: {
      findMany: async ({ where }: { where: { status?: { in: StripePayoutStatus[] }; id?: { in: string[] } } }) =>
        [...payouts.values()].filter((head) => (!where.status || where.status.in.includes(head.status)) && (!where.id || where.id.in.includes(head.id))),
      createMany: async ({ data }: { data: Head[] }) => insert(payouts, data),
      updateMany: async ({ where, data }: { where: { id: string; status: StripePayoutStatus }; data: Partial<Head> }) => {
        log.push("write");
        const head = payouts.get(where.id);
        if (!head || head.status !== where.status) return { count: 0 };
        Object.assign(head, data);
        return { count: 1 };
      },
    },
  };
  return { evidence, payouts, db: db as unknown as NonNullable<Parameters<typeof syncStripeBalanceEvidence>[0]>["db"] };
}

const NOW = new Date("2026-07-01T00:00:00.000Z");
let fake: StripeFake;
let log: string[];

beforeEach(async () => {
  fake = new StripeFake();
  log = [];
  setStripeClientForTests(stripeTransport(fake).client);
  const stripe = await getStripe();
  // Every Stripe read is logged beside the writes, so their order can be checked.
  for (const [resource, method] of [["balanceTransactions", "list"], ["payouts", "list"], ["payouts", "retrieve"]] as const) {
    const target = stripe[resource] as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = target[method]!.bind(target);
    vi.spyOn(target, method).mockImplementation((...args: unknown[]) => { log.push(`stripe ${resource}.${method}`); return original(...args); });
  }
});
afterEach(() => { resetStripeClientForTests(); vi.restoreAllMocks(); });

describe("syncStripeBalanceEvidence", () => {
  it("runs nothing for a club with Stripe unconfigured: no Stripe call and no database read", async () => {
    resetStripeClientForTests();
    const untouchable = new Proxy({}, { get: () => { throw new Error("the sweep touched the database"); } });
    expect(await syncStripeBalanceEvidence({ now: NOW, db: untouchable as never })).toEqual({ outcome: "skipped", reason: "stripe-not-configured" });
    expect(getOperationalStripeSecretKey).toHaveBeenCalledOnce();
    expect(log).toEqual([]);
  });

  it("stores each transaction and payout once, reading every Stripe page before the first write", async () => {
    const tables = memoryTables(log);
    const intent = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", intent.id, 5000);
    fake.refund("refund", intent.id, 2000);
    const payout = fake.payout("payout", { automatic: true });

    const first = await syncStripeBalanceEvidence({ now: NOW, db: tables.db });
    expect(first).toMatchObject({ outcome: "swept", since: new Date(NOW.getTime() - STRIPE_EVIDENCE_OVERLAP_MS).toISOString(),
      transactionsRead: 3, transactionsInserted: 3, payoutsRead: 1, payoutsInserted: 1, refused: [] });
    const lastStripe = log.map((entry) => entry.startsWith("stripe")).lastIndexOf(true);
    expect(lastStripe).toBeGreaterThan(-1);
    expect(log.indexOf("write")).toBeGreaterThan(lastStripe);
    expect(tables.payouts.get(payout.id)).toMatchObject({ status: "PENDING", automatic: true, amountCents: 2810 });
    expect(tables.evidence.get("txn-1")).toMatchObject({ paymentIntentId: intent.id, payoutId: null, feeCents: 190 });
    expect(tables.evidence.get("txn-3")).toMatchObject({ type: "payout", payoutId: payout.id });

    // Ingested again: nothing new, and the open payout was read afresh.
    log.length = 0;
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ transactionsInserted: 0, payoutsInserted: 0, payoutStatusesMoved: 0 });
    expect(log).toContain("stripe payouts.retrieve");
    expect(tables.evidence.size).toBe(3);
  });

  it("starts the window 7 days before the newest stored transaction, or at an explicit --since", async () => {
    const tables = memoryTables(log);
    const newest = new Date("2026-06-20T03:00:00.000Z");
    tables.evidence.set("txn-old", { id: "txn-old", stripeCreatedAt: newest });
    const list = vi.mocked((await getStripe()).balanceTransactions.list);
    await syncStripeBalanceEvidence({ now: NOW, db: tables.db });
    expect(list.mock.calls[0]![0]).toMatchObject({ created: { gte: (newest.getTime() - STRIPE_EVIDENCE_OVERLAP_MS) / 1000 } });
    const since = new Date("2026-01-01T00:00:00.000Z");
    expect(await syncStripeBalanceEvidence({ since, now: NOW, db: tables.db })).toMatchObject({ since: since.toISOString() });
    expect(list.mock.calls[1]![0]).toMatchObject({ created: { gte: since.getTime() / 1000 } });
  });

  it("moves a payout forward when Stripe has, records a failure's transaction, and never moves one back", async () => {
    const tables = memoryTables(log);
    const intent = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", intent.id, 5000);
    const payout = fake.payout("payout", { automatic: true });
    await syncStripeBalanceEvidence({ now: NOW, db: tables.db });
    fake.settlePayout(payout.id, "paid");
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ payoutStatusesMoved: 1, payoutStatusClaimsLost: 0 });
    expect(tables.payouts.get(payout.id)?.status).toBe("PAID");

    // PAID is no longer refreshed by itself; the failure transaction names the payout, so it is read again.
    const returned = fake.failPayout(payout.id);
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ payoutStatusesMoved: 1 });
    expect(tables.payouts.get(payout.id)).toMatchObject({ status: "FAILED", failureBalanceTransactionId: returned.id });

    // A stale read of an earlier status changes nothing.
    vi.spyOn(await getStripe(), "payouts", "get").mockReturnValue({
      list: async () => ({ data: [{ ...payout, object: "payout", status: "in_transit" }], has_more: false }),
      retrieve: async () => ({ ...payout, object: "payout", status: "in_transit" }),
    } as never);
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ payoutStatusesMoved: 0, payoutStatusClaimsLost: 0 });
    expect(tables.payouts.get(payout.id)?.status).toBe("FAILED");
  });

  it("leaves a stored payout Stripe no longer has for this key as stored, and counts it", async () => {
    const tables = memoryTables(log);
    tables.payouts.set("payout-other-account", { id: "payout-other-account", status: "PENDING" });
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ outcome: "swept", payoutsNotFound: 1, payoutStatusesMoved: 0 });
    expect(tables.payouts.get("payout-other-account")?.status).toBe("PENDING");
  });

  it("refuses a transaction that does not add up, and stores the rest", async () => {
    const tables = memoryTables(log);
    const intent = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", intent.id, 5000);
    fake.stripeFee(100);
    const stripe = await getStripe();
    const list = vi.mocked(stripe.balanceTransactions.list);
    const real = list.getMockImplementation()!;
    list.mockImplementationOnce(((params: Stripe.BalanceTransactionListParams) =>
      (real(params) as Promise<Stripe.ApiList<Stripe.BalanceTransaction>>).then((page) => ({ ...page, data: page.data.map((txn) => txn.id === "txn-1" ? { ...txn, net: txn.net + 1 } : txn) }))) as never);
    const result = await syncStripeBalanceEvidence({ now: NOW, db: tables.db });
    expect(result).toMatchObject({ transactionsRead: 2, transactionsInserted: 1, refused: [{ id: "txn-1", problem: expect.stringContaining("is not net") }] });
    expect([...tables.evidence.keys()]).toEqual(["txn-2"]);
  });

  it("reports a key without read access as permission denied and writes nothing", async () => {
    const tables = memoryTables(log);
    vi.mocked((await getStripe()).balanceTransactions.list).mockImplementationOnce(() => {
      throw new Stripe.errors.StripePermissionError({ message: "The provided key does not have the required permissions for this endpoint" });
    });
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db })).toMatchObject({ outcome: "permission-denied", message: expect.stringContaining("permissions") });
    expect(log).not.toContain("write");
  });

  it("gives up before any write when the read runs past its time budget, and names how many requests it made", async () => {
    const tables = memoryTables(log);
    const intent = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", intent.id, 5000);
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db, readBudgetMs: 0 }))
      .toEqual({ outcome: "read-budget-exceeded", since: new Date(NOW.getTime() - STRIPE_EVIDENCE_OVERLAP_MS).toISOString(), budgetMs: 0, requestsMade: 0 });
    expect(log).toEqual([]);
    expect(tables.evidence.size).toBe(0);
  });

  it("stops between pages, not after them: a budget spent mid-read stores nothing it read", async () => {
    const tables = memoryTables(log);
    const intent = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", intent.id, 5000);
    const list = vi.mocked((await getStripe()).balanceTransactions.list);
    const real = list.getMockImplementation()!;
    // The first page says there is more, and takes a moment: the budget runs out before the second request.
    list.mockImplementationOnce((async (params: Stripe.BalanceTransactionListParams) => {
      const page = await (real(params) as Promise<Stripe.ApiList<Stripe.BalanceTransaction>>);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ...page, has_more: true };
    }) as never);
    expect(await syncStripeBalanceEvidence({ now: NOW, db: tables.db, readBudgetMs: 20 })).toMatchObject({ outcome: "read-budget-exceeded", requestsMade: 1 });
    expect(log).not.toContain("write");
    expect(tables.evidence.size).toBe(0);
  });

  it("fails loudly on any other Stripe failure, before writing", async () => {
    const tables = memoryTables(log);
    vi.mocked((await getStripe()).balanceTransactions.list).mockImplementationOnce(() => {
      throw new Stripe.errors.StripeConnectionError({ message: "socket hang up" });
    });
    await expect(syncStripeBalanceEvidence({ now: NOW, db: tables.db })).rejects.toThrow("socket hang up");
    expect(log).not.toContain("write");
  });
});

describe("isPayoutStatusAdvance: the moves STATE_MACHINES.md draws, and no others", () => {
  const ALL: StripePayoutStatus[] = ["PENDING", "IN_TRANSIT", "PAID", "FAILED", "CANCELED"];
  const ALLOWED = new Set([
    "PENDING>IN_TRANSIT", "PENDING>PAID", "PENDING>FAILED", "PENDING>CANCELED",
    "IN_TRANSIT>PAID", "IN_TRANSIT>FAILED", "IN_TRANSIT>CANCELED",
    "PAID>FAILED",
  ]);
  it.each(ALL.flatMap((from) => ALL.map((to) => [from, to] as const)))("%s -> %s", (from, to) => {
    expect(isPayoutStatusAdvance(from, to)).toBe(ALLOWED.has(`${from}>${to}`));
  });
});
