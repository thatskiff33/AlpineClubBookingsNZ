// #5631: how an old whole-group card refund is shared between its joiners when
// it was paid back by bank. The saved split stands while every joiner can take
// its share; otherwise the whole refund is divided by current booking value.
// The database is a table of joiners here; the close that writes the answer is
// proven on PostgreSQL in `card-refund-group-settle.realdb.test.ts`.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The planner reads only the client it is handed.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { deserializeRefundPlan, readPerChildRefundPlan, refundPlanDividedFrom, serializeDividedRefundPlan } from "@/lib/group-settlement-refund-plan";
import { planLegacyGroupRefundSplit } from "@/lib/legacy-group-refund-split";

type Joiner = {
  status?: string;
  /** The booking's price now. */
  value: number;
  fee?: number;
  paid?: number;
  refunded?: number;
  /** Open hand-backs promised on the payment. */
  promised?: number;
  ownCancellation?: boolean;
  noPayment?: boolean;
};

const SETTLEMENT = "settle-1";

function db(joiners: Record<string, Joiner>, options: { groupStatus?: string; postedOn?: string } = {}) {
  const locked: string[] = [];
  const of = (paymentId: string) => joiners[paymentId.replace("pay-", "")]!;
  const client = {
    $executeRaw: async (_sql: TemplateStringsArray, paymentId: string) => { locked.push(paymentId); return 1; },
    booking: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const joiner = joiners[where.id];
        return joiner
          ? {
              status: joiner.status ?? "CANCELLED",
              parentBookingId: "organiser",
              finalPriceCents: joiner.value,
              payment: joiner.noPayment ? null : { id: `pay-${where.id}`, changeFeeCents: joiner.fee ?? 0 },
            }
          : null;
      },
    },
    groupBooking: { findUnique: async () => ({ status: options.groupStatus ?? "OPEN" }) },
    payment: { findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({ amountCents: of(where.id).paid ?? 1_000_000, refundedAmountCents: of(where.id).refunded ?? 0 }) },
    manualRefundTask: {
      findMany: async () => [],
      aggregate: async ({ where }: { where: { paymentId: string } }) => ({ _sum: { amountCents: of(where.paymentId).promised ?? 0 } }),
    },
    bookingEvent: { findFirst: async ({ where }: { where: { bookingId: string } }) => (joiners[where.bookingId]!.ownCancellation ? { snapshot: { refundMethod: "card" } } : null) },
    paymentRefund: { aggregate: async () => ({ _sum: { amountCents: 0 } }) },
    paymentRecoveryOperation: { findMany: async () => [] },
    bookingLedgerLine: {
      findFirst: async ({ where }: { where: { postingKey: { in: string[] } } }) =>
        options.postedOn && where.postingKey.in.some((key) => key.includes(options.postedOn!)) ? { bookingId: options.postedOn } : null,
    },
  };
  return { client: client as never, locked };
}

const plan = (joiners: Record<string, Joiner>, refundPlan: Record<string, number>, options?: Parameters<typeof db>[1]) =>
  planLegacyGroupRefundSplit(db(joiners, options).client, { id: SETTLEMENT, stripePaymentIntentId: "pi_1", refundPlan }, { lock: true });

const sum = (shares: Iterable<number>) => [...shares].reduce((total, cents) => total + cents, 0);

describe("the saved split", () => {
  it("stands while every joiner can take exactly its saved share, whatever the bookings are worth now", async () => {
    const split = await plan({ a: { value: 9_000 }, b: { value: 1 }, c: { value: 0 } }, { a: 100, b: 700, c: 50 });
    expect(split).toEqual({ kind: "saved", shares: new Map([["a", 100], ["b", 700], ["c", 50]]) });
  });
});

describe("the division", () => {
  it.each<[string, Record<string, Joiner>, Record<string, number>, [string, number][], [string, string][]]>([
    ["a booking that is gone", { a: { value: 6_000 }, b: { value: 3_000 } }, { a: 1_000, b: 1_000, gone: 1_000 }, [["a", 2_000], ["b", 1_000]], [["gone", "gone"]]],
    ["a booking back in use", { a: { value: 100 }, b: { value: 100, status: "PAID" } }, { a: 400, b: 600 }, [["a", 1_000]], [["b", "not-cancelled"]]],
    ["a booking its own member cancelled", { a: { value: 100 }, b: { value: 100, ownCancellation: true } }, { a: 400, b: 600 }, [["a", 1_000]], [["b", "own-cancellation"]]],
    ["a booking with no payment", { a: { value: 100 }, b: { value: 100, noPayment: true } }, { a: 400, b: 600 }, [["a", 1_000]], [["b", "no-payment"]]],
    ["a booking worth nothing now", { a: { value: 100 }, b: { value: 0 } }, { a: 400, b: 600, gone: 1 }, [["a", 1_001]], [["b", "worth-nothing"], ["gone", "gone"]]],
    ["a change fee in a joiner's value", { a: { value: 1_000, fee: 1_000 }, b: { value: 1_000 } }, { a: 1, b: 1, gone: 2_998 }, [["a", 2_000], ["b", 1_000]], [["gone", "gone"]]],
    ["a joiner an edit already refunded", { a: { value: 500, paid: 1_000, refunded: 500 }, b: { value: 1_000, paid: 1_000 } }, { a: 250, b: 500 }, [["a", 250], ["b", 500]], []],
  ])("covers %s", async (_name, joiners, saved, shares, leftOut) => {
    const split = await plan(joiners, saved);
    if (split.kind !== "divided") throw new Error(`expected a division, got ${split.kind}`);
    expect([...split.shares]).toEqual(shares);
    expect(split.division.savedPlan).toEqual(saved);
    expect(split.division.leftOut.map((row) => [row.bookingId, row.reason])).toEqual(leftOut);
  });

  it("gives a tied cent to the lower booking id, however the saved split is ordered", async () => {
    const joiners = { a: { value: 100 }, b: { value: 100 }, c: { value: 100 } };
    for (const saved of [{ a: 1, b: 1, c: 1, gone: 97 }, { gone: 97, c: 1, b: 1, a: 1 }]) {
      const split = await plan(joiners, saved);
      expect("shares" in split && [...split.shares]).toEqual([["a", 34], ["b", 33], ["c", 33]]);
    }
  });

  it("MUTATION: always adds up to the refund, each share within a cent of its exact proportion", async () => {
    // A fixed linear congruential sequence: many shapes, the same every run.
    let seed = 5_631;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let run = 0; run < 400; run += 1) {
      const joiners: Record<string, Joiner> = {};
      const saved: Record<string, number> = { gone: 1 + next(50_000) };
      for (let index = 0; index <= next(9); index += 1) {
        joiners[`j${index}`] = { value: 1 + next(90_000) };
        saved[`j${index}`] = 1 + next(40_000);
      }
      joiners.j0 ??= { value: 7 };
      saved.j0 ??= 3;
      const total = sum(Object.values(saved));
      const worth = sum(Object.values(joiners).map((joiner) => joiner.value));
      const split = await plan(joiners, saved);
      if (split.kind !== "divided") throw new Error(`expected a division, got ${split.kind}`);
      expect(sum(split.shares.values())).toBe(total);
      for (const { valueCents, shareCents } of split.division.joiners) {
        expect(Number.isInteger(shareCents)).toBe(true);
        expect(Math.abs(shareCents - (total * valueCents) / worth)).toBeLessThan(1);
      }
    }
  });

  it("locks each joiner's payment once, in booking-id order, and none for a reading", async () => {
    const joiners = { b: { value: 1 }, a: { value: 1 } };
    for (const [lock, expected] of [[true, ["pay-a", "pay-b"]], [false, []]] as const) {
      const { client, locked } = db(joiners);
      await planLegacyGroupRefundSplit(client, { id: SETTLEMENT, stripePaymentIntentId: "pi_1", refundPlan: { b: 1, a: 1 } }, { lock });
      expect(locked).toEqual(expected);
    }
  });
});

describe("what is refused, never clamped or shared out again", () => {
  it.each<[string, Record<string, Joiner>, Parameters<typeof db>[1], RegExp]>([
    ["nobody left to take it", {}, {}, /still worth anything/],
    ["bookings all worth nothing now", { a: { value: 0, refunded: 1 } }, {}, /still worth anything/],
    ["a share above what the payment took", { a: { value: 100, paid: 999 } }, {}, /booking a's share would be 10\.00 and its payment has 9\.99/],
    ["a share above what an earlier refund left", { a: { value: 100, paid: 1_500, refunded: 600 } }, {}, /9\.00 left/],
    ["a share above what an open hand-back leaves", { a: { value: 100, paid: 1_500, promised: 501 } }, {}, /9\.99 left/],
    ["a joiner whose ledger already holds the refund line", { a: { value: 100 } }, { postedOn: "a" }, /ledger already holds/],
  ])("%s", async (_name, joiners, options, reason) => {
    expect(await plan(joiners, { a: 400, gone: 600 }, options)).toEqual({ kind: "refused", reason: expect.stringMatching(reason) });
  });

  it("waits while the group's cancellation has not finished with a joiner", async () => {
    expect(await plan({ a: { value: 100 }, b: { value: 100, status: "PAID" } }, { a: 1, b: 1 }, { groupStatus: "CANCELLED" })).toEqual({ kind: "group-cancelling" });
  });
});

describe("the plan a division stores", () => {
  const stored = serializeDividedRefundPlan(new Map([["a", 700]]), { a: 400, b: 300 });

  it("reads as the divided shares to every plan reader, and keeps the saved split beside them", () => {
    expect(deserializeRefundPlan(stored)).toEqual(new Map([["a", 700]]));
    expect(readPerChildRefundPlan(stored)).toBeNull();
    expect(refundPlanDividedFrom(stored)).toEqual(new Map([["a", 400], ["b", 300]]));
  });

  it.each([null, undefined, [], "x", { a: 400 }, { perChildRefunds: { a: 400 } }])("an undivided plan %j was divided from nothing", (value) => {
    expect(refundPlanDividedFrom(value)).toBeNull();
  });
});
