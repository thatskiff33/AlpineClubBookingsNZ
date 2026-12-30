// #4992 / INV-PAY-146: the edit reserves its own-card debt before commit.
// Provider attempts consume that exact plan; a planning failure keeps the debt.
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  plan: vi.fn(), refund: vi.fn(), enqueue: vi.fn(), reserveOrganiser: vi.fn(),
  close: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), keepRefused: vi.fn(), markAttempt: vi.fn(),
  lockPayment: vi.fn(), heldBack: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { paymentRecoveryOperation: { updateMany: h.updateMany, findUnique: h.findUnique } } }));
vi.mock("@/lib/logger", () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  planStripeRefundAllocation: h.plan,
  refundPaymentTransactions: h.refund,
  lockPaymentForRefundedTotal: h.lockPayment,
}));
// #4872 (`INV-PAY-150`): the freeze reads the superseded-capture hold-back under the Payment row.
vi.mock("@/lib/superseded-capture-hold-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-capture-hold-back")),
  readSupersededCaptureHeldBack: h.heldBack,
}));
// ALP-1033: no open card refund row owes a charge of these payments; the card plan's hold-back is the superseded one alone.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
  (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));
vi.mock("@/lib/organiser-child-refund", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/organiser-child-refund")),
  reserveOrganiserChildModificationRefund: h.reserveOrganiser,
}));
vi.mock("@/lib/payment-recovery", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-recovery")),
  enqueueBookingModificationRefundRecovery: h.enqueue,
  markBookingModificationRefundRecoverySucceeded: h.close,
}));

vi.mock("@/lib/refused-card-refund-retry", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refused-card-refund-retry")),
  keepRefusedPrePersistedRefundOwed: h.keepRefused,
  markPrePersistedRefundAttempt: h.markAttempt,
}));

import { executeBookingModificationRefund, reserveModificationRefundDebts } from "@/lib/booking-modification-settlement";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { GlobalLockNotHeldError } from "@/lib/global-lock-held";
import logger from "@/lib/logger";
import { NoRefundPaymentIntentError } from "@/lib/payment-recovery";
import {
  BOOKING_MODIFICATION_REFUND_DOORS,
  type BookingModificationRefundDoor,
  bookingModificationRefundReasonForKeyPrefix,
  buildBookingModificationRefundMetadata,
} from "@/lib/payment-recovery-keys";
import { STRIPE_REFUND_EXCEEDS_CAPTURED_MESSAGE } from "@/lib/payment-transaction-status";
import { RefusedCardRefundError } from "@/lib/refused-card-refund-retry";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const plan = [{ paymentTransactionId: "txn-1", amountCents: 4000 }];
const tx = {} as Prisma.TransactionClient;
const heldBackByTransaction = new Map([["txn-held", 1500]]);
const args = () => ({ door: "dateChange" as const, plan: null, bookingId: "booking-1",
  payment: { id: "pay-1" } as never, bookingModificationId: "mod-1", pendingRefundAmountCents: 4000,
  journal: { inactive: "unusable-currency" as const, detail: "test" }, actorMemberId: "member-1" });
const execute = (ownCardRefund: { plan: typeof plan | null } | null = { plan }) => executeBookingModificationRefund({
  format: CLUB_FORMAT_TEST, bookingId: "booking-1", door: "dateChange", failureMessage: "refund failed",
  result: { pendingRefundAmountCents: 4000, paymentId: "pay-1", bookingModificationId: "mod-1", organiserChildRefund: null, ownCardRefund } as never,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.plan.mockResolvedValue({ slices: plan, plannedAmountCents: 4000, totalRefundableCents: 4000 });
  h.lockPayment.mockResolvedValue(undefined);
  h.heldBack.mockResolvedValue({ byTransaction: heldBackByTransaction });
  h.reserveOrganiser.mockResolvedValue(null);
  h.enqueue.mockResolvedValue({ created: true });
  h.close.mockResolvedValue({ count: 1 });
  h.findUnique.mockResolvedValue({ id: "op-1", status: "PROCESSING", attempts: 1 });
  h.keepRefused.mockResolvedValue(null);
  h.markAttempt.mockResolvedValue(undefined);
  h.refund.mockResolvedValue({ refunds: [{ slice: plan[0], refundId: "re-1", paymentIntentId: "pi-1", amountCents: 4000, status: "succeeded" }] });
});

describe("reserveModificationRefundDebts", () => {
  it("reserves the frozen allocation with the edit's transaction and original key", async () => {
    expect(await reserveModificationRefundDebts(tx, args())).toEqual({ plan });
    expect(h.reserveOrganiser).toHaveBeenCalledWith(tx, args());
    expect(h.plan).toHaveBeenCalledWith({ paymentId: "pay-1", amountCents: 4000, store: tx, heldBackByTransaction });
    // #4872: the Payment row is held and the hold-back read on the edit's own transaction, before the plan.
    expect(h.lockPayment).toHaveBeenCalledWith(tx, "pay-1");
    expect(h.heldBack).toHaveBeenCalledWith(tx, "pay-1");
    expect(h.lockPayment.mock.invocationCallOrder[0]).toBeLessThan(h.plan.mock.invocationCallOrder[0]!);
    expect(h.enqueue).toHaveBeenCalledWith({ bookingId: "booking-1", paymentId: "pay-1", bookingModificationId: "mod-1",
      amountCents: 4000, allocationPlan: plan, stripeKeyPrefix: "mod_dates_refund_booking-1_mod-1", store: tx });
    expect(h.refund).not.toHaveBeenCalled();
  });

  it.each([
    ["no own-card debt (credit or Internet Banking)", { pendingRefundAmountCents: 0 }],
    ["no payment", { payment: null }],
    ["organiser-paid child", { plan: { amountCents: 4000, settlement: {} } }],
  ])("does not reserve an own-card row for %s", async (_label, changes) => {
    expect(await reserveModificationRefundDebts(tx, { ...args(), ...changes } as never)).toBeNull();
    expect(h.reserveOrganiser).toHaveBeenCalledOnce();
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(["shortfall", "planning error"])("keeps the whole debt without a plan after a %s", async (kind) => {
    if (kind === "shortfall") h.plan.mockResolvedValue({ slices: [], plannedAmountCents: 0, totalRefundableCents: 0 });
    else h.plan.mockRejectedValue(new Error(STRIPE_REFUND_EXCEEDS_CAPTURED_MESSAGE));
    expect(await reserveModificationRefundDebts(tx, args())).toEqual({ plan: null });
    expect(h.enqueue).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 4000, store: tx }));
    expect(h.enqueue.mock.calls[0]![0]).not.toHaveProperty("allocationPlan");
    expect(h.refund).not.toHaveBeenCalled();
  });

  it.each([
    new Prisma.PrismaClientKnownRequestError("transaction aborted", { code: "P2028", clientVersion: "test" }),
    new Prisma.PrismaClientUnknownRequestError("database disconnected", { clientVersion: "test" }),
  ])("propagates database planning errors so the edit rolls back", async (error) => {
    h.plan.mockRejectedValue(error);
    await expect(reserveModificationRefundDebts(tx, args())).rejects.toBe(error);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // MUTATION: drop the rethrow and the edit commits with a row saved without a plan (`{ plan: null }`).
  it("ALP-1033: a hold-back read refused for want of lock(1) rolls the edit back, never a row saved without a plan", async () => {
    const refused = new GlobalLockNotHeldError("readCardPlanHeldBack");
    vi.mocked(readCardPlanHeldBack).mockRejectedValueOnce(refused);
    await expect(reserveModificationRefundDebts(tx, args())).rejects.toBe(refused);
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // MUTATION: log the missing plan at warn and the over-promise (ALP-1035) has no error left to show it.
  it("ALP-1033: a plan short beside cash other open card refunds owe is logged as a fault, never as an expected wait", async () => {
    vi.mocked(readCardPlanHeldBack).mockResolvedValueOnce({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: new Map([["txn-1", 4000]]), owedHeldCents: 4000 });
    h.plan.mockResolvedValue({ slices: [], plannedAmountCents: 0, totalRefundableCents: 0 });
    const ownCardRefund = await reserveModificationRefundDebts(tx, args());
    expect(ownCardRefund).toEqual({ plan: null });
    expect(h.enqueue.mock.calls[0]![0]).not.toHaveProperty("allocationPlan");
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(expect.objectContaining({ err: expect.objectContaining({ message: STRIPE_REFUND_EXCEEDS_CAPTURED_MESSAGE }) }), expect.any(String));
    expect(await execute(ownCardRefund)).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(expect.anything(), "refund failed");
    expect(h.refund).not.toHaveBeenCalled();
  });

  it.each([
    new Prisma.PrismaClientKnownRequestError("debt insert failed", { code: "P2002", clientVersion: "test" }),
    new Error("unexpected failure"),
  ])("propagates a failed debt write so the edit cannot commit without it", async (error) => {
    h.enqueue.mockRejectedValue(error);
    await expect(reserveModificationRefundDebts(tx, args())).rejects.toBe(error);
  });

  // #5212 (`INV-PAY-160`): the settlement never promises a card refund on a
  // payment with no Stripe intent, so a reserve that finds none is a
  // disagreement - the edit rolls back rather than commit a refund payable
  // with no debt behind it.
  it("rolls the edit back when the payment has no Stripe intent to owe the refund on", async () => {
    const error = new NoRefundPaymentIntentError();
    h.enqueue.mockRejectedValue(error);
    await expect(reserveModificationRefundDebts(tx, args())).rejects.toBe(error);
  });

  it("never asks Stripe for a refund no debt was reserved for", async () => {
    expect(await execute(null)).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(h.refund).not.toHaveBeenCalled();
    // No debt row exists, so the door's "debt stays owed" failure message
    // would point an operator the wrong way.
    expect(vi.mocked(logger.error)).toHaveBeenLastCalledWith(
      expect.anything(), expect.stringContaining("No card refund debt was reserved for this edit"));
    expect(vi.mocked(logger.error)).not.toHaveBeenCalledWith(expect.anything(), "refund failed");
  });

  // INV-SSOT (#4992): the runner replays the row under the prefix the reserve
  // stored, so the inline attempt must send under exactly that prefix and the
  // reason the runner rebuilds from it; a drift would make Stripe refund twice.
  it.each(Object.keys(BOOKING_MODIFICATION_REFUND_DOORS) as BookingModificationRefundDoor[])(
    "%s: the inline send uses the exact prefix and reason the reserve stored for the runner",
    async (door) => {
      const ownCardRefund = await reserveModificationRefundDebts(tx, { ...args(), door });
      const stored = h.enqueue.mock.calls[0]![0].stripeKeyPrefix as string;
      await executeBookingModificationRefund({
        format: CLUB_FORMAT_TEST, bookingId: "booking-1", door, failureMessage: "refund failed",
        result: { pendingRefundAmountCents: 4000, paymentId: "pay-1", bookingModificationId: "mod-1", organiserChildRefund: null, ownCardRefund } as never,
      });
      const inline = h.refund.mock.calls[0]![0];
      expect(inline.idempotencyKeyPrefix).toBe(stored);
      expect(inline.metadata).toEqual(
        buildBookingModificationRefundMetadata("booking-1", bookingModificationRefundReasonForKeyPrefix(stored)));
      expect(stored.startsWith(BOOKING_MODIFICATION_REFUND_DOORS[door].prefix)).toBe(true);
    },
  );
});

describe("executeBookingModificationRefund consumes the pre-persisted plan", () => {
  it("closes only on the allocation it sent and preserves the own-card email outcome", async () => {
    expect(await execute()).toEqual({ stripeRefundId: "re-1", refundDestination: "own" });
    expect(h.refund).toHaveBeenCalledWith(expect.objectContaining({ allocation: plan, idempotencyKeyPrefix: "mod_dates_refund_booking-1_mod-1" }));
    // ALP-1006: the close marks each slice with the refund that made it.
    expect(h.close).toHaveBeenCalledWith({ idempotencyKey: "payment_recovery_modification_refund_mod-1", sentPlan: plan,
      madeBy: [expect.objectContaining({ slice: plan[0], refundId: "re-1" })], store: expect.anything() });
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // #4070, ALP-1006 fix round (`INV-SSOT`): no answer from Stripe is not a refund made. The rule is the shared
  // settle's now, not this door's copy: the row is left open for the runner, unsettled, and the member told pending.
  it("MUTATION: an empty answer to the plan sent leaves the row open for the runner, never closed", async () => {
    h.refund.mockResolvedValue({ refunds: [] });
    expect(await execute()).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.keepRefused).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.objectContaining({ door: "booking-modification" }), expect.stringContaining("no answer"));
  });

  it("a lost close leaves the pre-persisted row for replay without planning or enqueueing", async () => {
    h.close.mockResolvedValue({ count: 0 });
    expect((await execute()).refundDestination).toBe("own");
    expect(h.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "payment_recovery_modification_refund_mod-1" } }));
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("a failed close still reports the refund Stripe made and leaves recovery open", async () => {
    h.close.mockRejectedValue(new Error("close failed"));
    expect(await execute()).toEqual({ stripeRefundId: "re-1", refundDestination: "own" });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([null, { plan: null }])("a planning-failed row is pending and never attempted or planned again", async (ownCardRefund) => {
    expect(await execute(ownCardRefund)).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(h.refund).not.toHaveBeenCalled();
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
  });

  it("a refusal re-plans the pre-persisted row on the plan it sent and never closes it", async () => {
    const refused = { refunds: [{ slice: plan[0], refundId: "re-1", paymentIntentId: "pi-1", amountCents: 4000, status: "failed" }] };
    h.refund.mockResolvedValue(refused);
    h.keepRefused.mockResolvedValue(new RefusedCardRefundError("refused", true));
    expect(await execute()).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(h.keepRefused).toHaveBeenCalledWith(expect.objectContaining({
      bookingId: "booking-1", idempotencyKey: "payment_recovery_modification_refund_mod-1", plan, attempt: refused,
    }));
    expect(h.close).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("a partial failure marks the made slices on the row's own key and leaves it open", async () => {
    const error = new Error("second slice timed out");
    h.refund.mockRejectedValue(error);
    expect(await execute()).toEqual({ stripeRefundId: undefined, refundDestination: "own_card_pending" });
    expect(h.keepRefused).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "payment_recovery_modification_refund_mod-1", plan, attempt: { error } }));
    expect(h.markAttempt).toHaveBeenCalledWith({ bookingId: "booking-1", idempotencyKey: "payment_recovery_modification_refund_mod-1", plan, error });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // ALP-1006: the edit records why its inline refund failed on its own open row, as the cancellation and the
  // appeal do, so the health surfaces name the error before the runner's first attempt.
  it("a throw records its message on the row while it is still PENDING", async () => {
    h.refund.mockRejectedValue(new Error("second slice timed out"));
    await execute();
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { idempotencyKey: "payment_recovery_modification_refund_mod-1", status: "PENDING" },
      data: { lastError: "second slice timed out" },
    });
  });

  it("a throw after a refusal leaves the re-plan to the refusal and marks nothing twice", async () => {
    h.refund.mockRejectedValue(new Error("partial"));
    h.keepRefused.mockResolvedValue(new RefusedCardRefundError("refused", true));
    expect((await execute()).refundDestination).toBe("own_card_pending");
    expect(h.markAttempt).not.toHaveBeenCalled();
  });
});
