import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * M6b (#4518, `INV-MONEY-058`): what the journal is told when Stripe fails a joiner's refund out of the group
 * organiser's card. A refund that failed after it was recorded reverses its cash and its answer (R13); one refused
 * before its own row was written frees what its key reserved. Both post in the transaction that changes the refund's
 * row. The journal's side, in exact cents: `member-money-group-refunds.realdb.test.ts`.
 */
const h = vi.hoisted(() => ({
  calls: [] as string[],
  alert: vi.fn(),
  journal: { inactive: "unusable-currency" as const, detail: "test" },
  postCash: vi.fn(),
  recordEntry: vi.fn(),
  known: { value: null as { paymentId: string; paymentTransactionId: string | null } | null },
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postCardRefundCash: h.postCash,
  resolveBookingMoneyPostingContext: vi.fn(async () => { h.calls.push("context"); return h.journal; }),
}));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: vi.fn(async () => { h.calls.push("payment row"); }),
  recordStripeRefundLedgerEntry: h.recordEntry,
}));
vi.mock("@/lib/booking-ledger-settlement-sync", () => ({ syncBookingLedgerSettlements: vi.fn(async () => undefined) }));
vi.mock("@/lib/card-refund-void-settle", () => ({ settleNoneNeededAfterFailure: vi.fn(async () => undefined) }));
vi.mock("@/lib/club-format-settings", async () => ({ getClubFormat: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: h.alert }));

const tx = {
  $executeRaw: vi.fn(async () => { h.calls.push("lock(1)"); return 1; }),
  paymentRefund: { findUnique: vi.fn(async () => h.known.value) },
  payment: {
    findUniqueOrThrow: vi.fn(async () => ({
      id: "pay-child", bookingId: "child-1", status: "REFUNDED", amountCents: 4_500, refundedAmountCents: 4_500, booking: { organiserSettled: true, parentBookingId: null },
    })),
    update: vi.fn(async () => ({})),
  },
  paymentRecoveryOperation: { count: vi.fn(async () => 1), findUnique: vi.fn(async () => null) },
};
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: async (fn: (client: unknown) => unknown) => { h.calls.push("transaction"); return fn(tx); } },
}));

import type Stripe from "stripe";
import { recordOrganiserChildRefundStatus } from "@/lib/organiser-child-refund-executor";
import { buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";

const key = buildOrganiserChildCancellationRefundKey("settle-1", "child-1");
const failed = (metadata: Record<string, string> = { organiserChildRefundKey: key }) =>
  ({ id: "re_1", status: "failed", amount: 4_500, created: 1_782_864_000, metadata }) as unknown as Stripe.Refund;
const row = { paymentId: "pay-child", stripePaymentIntentId: "pi_org" };

beforeEach(() => {
  h.calls.length = 0;
  vi.clearAllMocks();
  h.known.value = { paymentId: "pay-child", paymentTransactionId: null };
  h.recordEntry.mockImplementation(async () => { h.calls.push("refund row"); return { created: false, reversedCents: 4_500 }; });
  h.postCash.mockImplementation(async () => { h.calls.push("journal"); });
});

describe("M6b: a joiner's refund Stripe failed, in the journal", () => {
  it("reverses a recorded refund under lock(1) and the Payment row, after its row says it failed", async () => {
    expect(await recordOrganiserChildRefundStatus(row, failed())).toBe(4_500);
    expect(h.calls).toEqual(["context", "transaction", "lock(1)", "payment row", "refund row", "journal"]);
    expect(h.postCash).toHaveBeenCalledExactlyOnceWith(tx, h.journal, { paymentId: "pay-child", attemptKeys: new Map([["re_1", key]]) });
  });

  it("a refund that names no debt is still reversed, with no reservation to name", async () => {
    await recordOrganiserChildRefundStatus(row, failed({}));
    expect(h.postCash).toHaveBeenCalledExactlyOnceWith(tx, h.journal, { paymentId: "pay-child", attemptKeys: new Map() });
    expect(h.alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: "organiser-child-refund-failed-no-debt:re_1",
      alert: expect.objectContaining({ kind: "payment-recovery", bookingId: "child-1", paymentIntentId: "pi_org", amountCents: 4_500,
        errorMessage: expect.stringContaining("Do not also approve a refund request") }),
    }));
  });

  it("a refusal that came before the refund's row frees the reservation, and takes nothing back", async () => {
    h.known.value = null;
    expect(await recordOrganiserChildRefundStatus(row, failed(), { refusedBeforeItsRow: true })).toBe(0);
    expect(h.postCash).toHaveBeenCalledExactlyOnceWith(tx, h.journal, {
      paymentId: "pay-child", attemptKeys: new Map([["re_1", key]]), firstRecorded: new Set(["re_1"]),
    });
    expect(tx.payment.update).not.toHaveBeenCalled();
  });

  it("the second writer of one failure posts nothing", async () => {
    h.recordEntry.mockResolvedValue({ created: false, reversedCents: 0 });
    expect(await recordOrganiserChildRefundStatus(row, failed())).toBe(0);
    expect(h.postCash).not.toHaveBeenCalled();
  });

  it("a posting that fails rolls the reversal back: the write throws", async () => {
    h.postCash.mockRejectedValue(new Error("journal refused"));
    await expect(recordOrganiserChildRefundStatus(row, failed())).rejects.toThrow("journal refused");
  });
});
