import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * M6b (#4518, `INV-MONEY-058`): every debt a joiner is owed out of the group organiser's card posts its R05 in the
 * transaction that writes the debt, for the same cents, named by the debt's own key. The journal's side of it, in
 * exact cents: `member-money-group-refunds.test.ts` and `member-money-group-refunds.realdb.test.ts`.
 */
const h = vi.hoisted(() => ({
  calls: [] as string[],
  postRefundObligation: vi.fn(),
  lockBookingRow: vi.fn(),
  resolveContext: vi.fn(),
  heldBack: vi.fn(),
}));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")),
  readCardPlanHeldBack: h.heldBack,
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postRefundObligation: h.postRefundObligation,
  lockBookingRowForOwnerRead: h.lockBookingRow,
  resolveBookingMoneyPostingContext: h.resolveContext,
}));

const journal = { inactive: "unusable-currency" as const, detail: "test" };
const settlement = { id: "settle-1", stripePaymentIntentId: "pi_settle", amountCents: 9_000 };
const payment = { id: "pay-1", status: "SUCCEEDED", amountCents: 4_500, refundedAmountCents: 0 };
const child = (id: string, paymentId: string) => ({
  id, status: "PAID", finalPriceCents: 4_500,
  payment: { ...payment, id: paymentId, source: "STRIPE", changeFeeCents: 0 },
});
const existing = vi.fn(async (): Promise<unknown> => null);
const tx = {
  $executeRaw: vi.fn(async () => { h.calls.push("lock(1)"); }),
  groupBookingSettlement: {
    findUnique: vi.fn(async () => ({ ...settlement, status: "SUCCEEDED", refundPlan: null })),
    update: vi.fn(async () => ({})),
  },
  booking: { findMany: vi.fn(async () => [child("child-1", "pay-1"), child("child-2", "pay-2")]) },
  paymentRefund: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
  paymentRecoveryOperation: {
    findMany: vi.fn(async () => [] as unknown[]),
    findUnique: existing,
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      h.calls.push(`row ${String(data.bookingId)}`);
      return { id: "debt-1", ...data };
    }),
  },
  manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
};
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: async (fn: (client: typeof tx) => unknown) => { h.calls.push("transaction"); return fn(tx); } },
}));

import {
  planOrganiserCancelChildRefunds,
  reserveOrganiserChildAppealRefund,
  reserveOrganiserChildModificationRefund,
  reserveOrganiserChildRefund,
} from "@/lib/organiser-child-refund";
import { buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";

const db = tx as never;

beforeEach(() => {
  h.calls.length = 0;
  vi.clearAllMocks();
  existing.mockResolvedValue(null);
  h.resolveContext.mockImplementation(async () => { h.calls.push("context"); return journal; });
  h.lockBookingRow.mockImplementation(async (_tx: unknown, id: string) => { h.calls.push(`booking ${id}`); });
  h.postRefundObligation.mockImplementation(async (_tx: unknown, _context: unknown, door: { bookingId: string }) => { h.calls.push(`R05 ${door.bookingId}`); });
  h.heldBack.mockResolvedValue({
    superseded: { byTransaction: new Map(), totalCents: 0, owedAgainByTransaction: new Map() }, byTransaction: new Map(), owedHeldCents: 0,
  });
});

describe("M6b: the R05 of an organiser child's refund debt", () => {
  it("an edit's debt is owed under the edit's own modification", async () => {
    await reserveOrganiserChildModificationRefund(db, {
      plan: { settlement, amountCents: 1_234 }, bookingId: "child-1", payment, bookingModificationId: "mod-1", journal, actorMemberId: "member-1",
    });
    expect(h.postRefundObligation.mock.calls).toEqual([[tx, journal, {
      bookingId: "child-1", scope: "modification", id: "mod-1", amountCents: 1_234, origin: "APP", actorMemberId: "member-1",
      debtorRead: "booking-row", concession: undefined,
    }]]);
    expect(h.calls).toEqual(["row child-1", "R05 child-1"]);
  });

  it("an approved appeal's debt is owed under its request, with the concession", async () => {
    await reserveOrganiserChildAppealRefund(db, {
      settlement, refundRequestId: "request-1", childBookingId: "child-1", childPayment: payment, amountCents: 700, journal, actorMemberId: "officer-1",
    });
    expect(h.postRefundObligation.mock.calls).toEqual([[tx, journal, {
      bookingId: "child-1", scope: "refund-request", id: "request-1", amountCents: 700, origin: "OFFICER", actorMemberId: "officer-1",
      debtorRead: "booking-row", concession: true,
    }]]);
  });

  // MUTATION: post the asked-for amount rather than the row's and the debt is 4500.
  it("a cancellation's debt posts what the row owes after the clamp, not what was asked", async () => {
    tx.paymentRefund.aggregate.mockResolvedValueOnce({ _sum: { amountCents: 6_000 as never } });
    const debt = await reserveOrganiserChildRefund(db, {
      key: buildOrganiserChildCancellationRefundKey("settle-1", "child-1"), settlement, childBookingId: "child-1", childPayment: payment,
      amountCents: 4_500, overCap: "clamp", posting: { journal, origin: "APP", actorMemberId: null },
    });
    expect(debt?.amountCents).toBe(3_000);
    expect(h.postRefundObligation).toHaveBeenCalledExactlyOnceWith(tx, journal,
      expect.objectContaining({ scope: "cancellation", id: "child-1", amountCents: 3_000 }));
  });

  it("a debt already under the key is returned as it is and posts nothing again", async () => {
    existing.mockResolvedValue({ id: "debt-0", amountCents: 4_500 });
    await reserveOrganiserChildModificationRefund(db, {
      plan: { settlement, amountCents: 1_234 }, bookingId: "child-1", payment, bookingModificationId: "mod-1", journal, actorMemberId: null,
    });
    expect(h.postRefundObligation).not.toHaveBeenCalled();
  });

  it("a refused posting rolls the door back: the reservation throws", async () => {
    h.postRefundObligation.mockRejectedValue(new Error("the journal refused it"));
    await expect(reserveOrganiserChildModificationRefund(db, {
      plan: { settlement, amountCents: 1_234 }, bookingId: "child-1", payment, bookingModificationId: "mod-1", journal, actorMemberId: null,
    })).rejects.toThrow("the journal refused it");
  });

  // MUTATION: resolve the context inside the transaction, or drop the booking row lock, and the order fails.
  it("the group cancel resolves the journal before its transaction and takes each booking row before its debt posts", async () => {
    await planOrganiserCancelChildRefunds({
      settlementId: "settle-1", organiserBookingId: "organiser-1", activeChildStatuses: ["PAID"], daysUntilCheckIn: 300,
      policy: [{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      actorMemberId: "organiser-member",
    });
    expect(h.calls).toEqual(["context", "transaction", "lock(1)", "booking child-1", "row child-1", "R05 child-1", "booking child-2", "row child-2", "R05 child-2"]);
    expect(h.postRefundObligation.mock.calls.map(([, , door]) => door)).toEqual(["child-1", "child-2"].map((id) =>
      expect.objectContaining({ bookingId: id, scope: "cancellation", id, amountCents: 4_500, actorMemberId: "organiser-member" })));
  });
});
