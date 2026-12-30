// #4130: the payments cron's organiser-child refund read-back is bounded as the
// card-refund read-back after it is (#4104): each read times out with no retries,
// and the sweep stops when its time budget is spent.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refundFindMany: vi.fn(),
  refundUpdateMany: vi.fn(async () => ({ count: 1 })),
  transaction: vi.fn(async () => {
    throw new Error("deadlock");
  }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { paymentRefund: { findMany: mocks.refundFindMany, updateMany: mocks.refundUpdateMany }, $transaction: mocks.transaction },
}));

// Only the writer's dead route reads the club's format; resolved before its transaction.
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn(async () => ({})) }));
// #4518 (M6b): the journal's context is a settings read too, resolved before the transaction; its postings are
// proved in `card-refund-group-settle.test.ts` and on PostgreSQL.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: async () => ({}),
  postCardRefundCash: vi.fn(async () => {}),
}));

import type Stripe from "stripe";

import { READ_BACK_TIMEOUT_MS } from "@/lib/card-refund-status-sync";
import { reconcilePendingOrganiserChildRefunds } from "@/lib/organiser-child-refund-read-back";

const row = (stripeRefundId: string) => ({ stripeRefundId, paymentId: "pay-child", status: "pending", stripePaymentIntentId: "pi_org" });
const unchanged = (id: string) => ({ id, status: "pending" }) as Stripe.Refund;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.refundFindMany.mockResolvedValue([row("re_a"), row("re_b")]);
});

describe("reconcilePendingOrganiserChildRefunds (#4130)", () => {
  it("bounds every read with the shared read-back timeout and no retries", async () => {
    const retrieveRefund = vi.fn(async (id: string) => unchanged(id));
    expect(await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never })).toEqual({ checked: 2, reversed: 0 });
    expect(retrieveRefund).toHaveBeenNthCalledWith(1, "re_a", { timeoutMs: READ_BACK_TIMEOUT_MS });
    expect(retrieveRefund).toHaveBeenNthCalledWith(2, "re_b", { timeoutMs: READ_BACK_TIMEOUT_MS });
  });

  it("asks only for organiser children's refund rows: no transaction of their own, on an organiser-settled booking (INV-SSOT, ALP-889)", async () => {
    await reconcilePendingOrganiserChildRefunds({ retrieveRefund: vi.fn(async (id: string) => unchanged(id)) as never });
    expect(mocks.refundFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentTransactionId: null, payment: { booking: { organiserSettled: true } } }),
      }),
    );
  });

  it("reads the least recently read first, and stamps each one it read unchanged or could not read", async () => {
    const retrieveRefund = vi.fn(async (id: string) => {
      if (id === "re_b") throw new Error("timeout");
      return unchanged(id);
    });
    await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never });
    expect(mocks.refundFindMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { updatedAt: "asc" } }));
    for (const id of ["re_a", "re_b"]) {
      expect(mocks.refundUpdateMany).toHaveBeenCalledWith({ where: { stripeRefundId: id, status: "pending" }, data: { updatedAt: expect.any(Date) } });
    }
  });

  it("a row whose record step throws is stamped and the sweep goes on to the next one", async () => {
    const retrieveRefund = vi.fn(async (id: string) => (id === "re_a" ? ({ id, status: "failed" } as Stripe.Refund) : unchanged(id)));
    expect(await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never })).toEqual({ checked: 2, reversed: 0 });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(retrieveRefund).toHaveBeenCalledWith("re_b", { timeoutMs: READ_BACK_TIMEOUT_MS });
    expect(mocks.refundUpdateMany).toHaveBeenCalledWith({ where: { stripeRefundId: "re_a", status: "pending" }, data: { updatedAt: expect.any(Date) } });
  });

  // ALP-889: the shared writer's re-read under the locks. Each case is a row
  // that is no longer this child's refund out of the combined payment. The
  // refund names a debt on this payment throughout, so only the re-read stops
  // the row being written (a first-seen refusal alone may insert one).
  const mine = { paymentId: "pay-child", paymentTransactionId: null };
  it.each([
    { name: "gone", known: null, organiserSettled: true },
    { name: "on another payment", known: { ...mine, paymentId: "pay-other" }, organiserSettled: true },
    { name: "with a transaction of its own", known: { ...mine, paymentTransactionId: "txn" }, organiserSettled: true },
    { name: "on a booking the organiser no longer settles", known: mine, organiserSettled: false },
  ])(
    "records a moved refund through the shared writer: lock(1), then the Payment row, then a re-read that writes nothing for a row $name (ALP-889)",
    async ({ known, organiserSettled }) => {
      const executed: string[] = [];
      const tx = {
        $executeRaw: vi.fn(async (sql: TemplateStringsArray) => {
          executed.push(sql.join("?"));
          return 1;
        }),
        paymentRefund: { findUnique: vi.fn(async () => known), createMany: vi.fn(), updateMany: vi.fn() },
        paymentRecoveryOperation: { count: vi.fn(async () => 1), findUnique: vi.fn(), updateMany: vi.fn() },
        payment: {
          findUniqueOrThrow: vi.fn(async () => ({
            id: "pay-child",
            status: "PARTIALLY_REFUNDED",
            amountCents: 5_000,
            refundedAmountCents: 2_000,
            booking: { organiserSettled, parentBookingId: "org" },
          })),
          update: vi.fn(),
        },
      };
      mocks.transaction.mockImplementationOnce((async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) as never);
      const retrieveRefund = vi.fn(async (id: string) => (id === "re_a" ? ({ id, status: "failed", amount: 2_000, currency: "nzd", created: 1, metadata: { organiserChildRefundKey: "organiser_child_refund_mod_1" } } as unknown as Stripe.Refund) : unchanged(id)));

      expect(await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never })).toEqual({ checked: 2, reversed: 0 });
      expect(executed).toEqual(["SELECT pg_advisory_xact_lock(1)", 'SELECT 1 FROM "Payment" WHERE "id" = ? FOR NO KEY UPDATE']);
      expect(tx.paymentRefund.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { stripeRefundId: "re_a" } }));
      // Never written afresh from Stripe's copy, and nothing taken back out.
      expect(tx.paymentRefund.createMany).not.toHaveBeenCalled();
      expect(tx.paymentRefund.updateMany).not.toHaveBeenCalled();
      expect(tx.payment.update).not.toHaveBeenCalled();
      expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
      // Not stamped as a failed record step: the writer returned, it did not throw.
      expect(mocks.refundUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: { stripeRefundId: "re_a", status: "pending" } }));
    },
  );

  it("reads nothing once its time budget is spent", async () => {
    const retrieveRefund = vi.fn(async (id: string) => unchanged(id));
    expect(await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never }, 25, 0)).toEqual({ checked: 0, reversed: 0 });
    expect(retrieveRefund).not.toHaveBeenCalled();
  });

  it("a slow read that spends the budget stops the sweep before the next one", async () => {
    const now = vi.spyOn(performance, "now");
    let clock = 0;
    now.mockImplementation(() => clock);
    const retrieveRefund = vi.fn(async (id: string) => {
      clock += 5_000;
      return unchanged(id);
    });
    expect(await reconcilePendingOrganiserChildRefunds({ retrieveRefund: retrieveRefund as never }, 25, 5_000)).toEqual({ checked: 1, reversed: 0 });
    expect(retrieveRefund).toHaveBeenCalledTimes(1);
    now.mockRestore();
  });
});
