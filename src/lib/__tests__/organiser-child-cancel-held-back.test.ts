import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * ALP-1060 (`INV-PAY-117`, `INV-PAY-150`): the organiser's cancel of a card-settled group plans each child's refund
 * past what the child payment's card plan leaves alone, read once under the planner's `lock(1)`, as a joiner's own
 * cancel nets it (`cancelCashHeldBackCents`, ALP-1048): the superseded hold-back alone, because the base already
 * counts every child refund owed (`organiserChildCommittedRefundCents`). The same plan against PostgreSQL:
 * `organiser-child-refund.realdb.test.ts`.
 */
const heldBack = vi.hoisted(() => ({ readCardPlanHeldBack: vi.fn() }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")),
  readCardPlanHeldBack: heldBack.readCardPlanHeldBack,
}));

// The R05 each debt posts has its own suite (`organiser-child-refund-obligation.test.ts`).
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ inactive: "unusable-currency", detail: "test" })),
}));

const calls: string[] = [];
const created: Array<{ amountCents: number; paymentId: string }> = [];
const tx = {
  $executeRaw: vi.fn(async () => { calls.push("lock(1)"); }),
  groupBookingSettlement: {
    findUnique: vi.fn(async () => ({ id: "settle-1", stripePaymentIntentId: "pi_settle", amountCents: 20_000, status: "SUCCEEDED", refundPlan: null })),
    update: vi.fn(async () => ({})),
  },
  booking: {
    findMany: vi.fn(async () => [
      { id: "child-1", status: "PAID", finalPriceCents: 10_000, payment: { id: "pay-1", status: "SUCCEEDED", source: "STRIPE", amountCents: 10_000, refundedAmountCents: 0, changeFeeCents: 0 } },
    ]),
  },
  paymentRefund: { aggregate: vi.fn(async () => { calls.push("refunds"); return { _sum: { amountCents: null } }; }) },
  paymentRecoveryOperation: {
    findMany: vi.fn(async () => [] as unknown[]),
    findUnique: vi.fn(async () => null),
    create: vi.fn(async ({ data }: { data: { amountCents: number; paymentId: string } }) => {
      created.push({ amountCents: data.amountCents, paymentId: data.paymentId });
      return { id: "debt-1", ...data };
    }),
  },
  manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
};
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) } }));

import { planOrganiserCancelChildRefunds } from "@/lib/organiser-child-refund";

/** $5 a live superseded capture on the child's payment still has to refund, and $7 an open card refund row owes. */
function heldBackOnTheChild() {
  heldBack.readCardPlanHeldBack.mockImplementation(async () => {
    calls.push("held back");
    return {
      superseded: { byTransaction: new Map([["txn-1", 500]]), totalCents: 500, owedAgainByTransaction: new Map() },
      byTransaction: new Map([["txn-1", 1200]]),
      owedHeldCents: 700,
    };
  });
}

const plan = () => planOrganiserCancelChildRefunds({
  settlementId: "settle-1",
  organiserBookingId: "organiser-1",
  activeChildStatuses: ["PAID"],
  daysUntilCheckIn: 300,
  policy: [{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
  actorMemberId: null,
});

beforeEach(() => {
  calls.length = 0;
  created.length = 0;
  heldBack.readCardPlanHeldBack.mockReset();
});

describe("ALP-1060: the organiser's per-child card plan sizes past the card plan's hold-back", () => {
  // MUTATION: drop `heldBackCents` from the base in `planOrganiserCancelChildRefunds` and the debt is 10000; net the
  // whole hold-back (`organiserCard: false`) and it is 8800, counting the owed card refund the base already counts.
  it("nets the superseded capture's hold-back alone, read under lock(1), from the child's refundable base", async () => {
    heldBackOnTheChild();

    expect(Object.fromEntries(await plan())).toEqual({ "child-1": 9_500 });
    expect(created).toEqual([{ amountCents: 9_500, paymentId: "pay-1" }]);
    expect(heldBack.readCardPlanHeldBack.mock.calls).toEqual([[tx, "pay-1"]]);
    // MUTATION: read the hold-back after the committed refunds and a refund recorded in between could be missed.
    expect(calls.indexOf("lock(1)")).toBeLessThan(calls.indexOf("held back"));
    expect(calls.indexOf("held back")).toBeLessThan(calls.indexOf("refunds"));
  });

  it("an empty hold-back changes nothing: the whole remaining payment is tiered", async () => {
    heldBack.readCardPlanHeldBack.mockImplementation(async () => ({
      superseded: { byTransaction: new Map(), totalCents: 0, owedAgainByTransaction: new Map() },
      byTransaction: new Map(),
      owedHeldCents: 0,
    }));

    expect(Object.fromEntries(await plan())).toEqual({ "child-1": 10_000 });
  });
});
