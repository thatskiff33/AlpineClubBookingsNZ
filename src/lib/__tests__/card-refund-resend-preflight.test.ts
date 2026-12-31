import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentSource, PaymentStatus } from "@prisma/client";
import type Stripe from "stripe";

const { list, record, updateMany, claimFindUnique, paymentFindUnique, closesFindMany, cancelledFindFirst, liveAnswered, lockPayment, transaction, holdRow, dashboardAnswerTable, migrationHistory, calls } = vi.hoisted(() => ({
  list: vi.fn(), record: vi.fn(), updateMany: vi.fn(), claimFindUnique: vi.fn(), paymentFindUnique: vi.fn(), closesFindMany: vi.fn(), cancelledFindFirst: vi.fn(), liveAnswered: vi.fn(), lockPayment: vi.fn(), transaction: vi.fn(), holdRow: vi.fn(),
  /** The payment's stored questions and answers: none, unless a case says so. */
  dashboardAnswerTable: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  migrationHistory: vi.fn(),
  /** The Payment row lock, the evidence read and the mark, in the order they ran. */
  calls: [] as string[],
}));
vi.mock("@/lib/card-refund-dashboard-answer-store", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-dashboard-answer-store")),
  liveAnsweredRefundIds: liveAnswered,
}));
vi.mock("@/lib/prisma", () => ({ prisma: { paymentRecoveryOperation: { updateMany, findUnique: claimFindUnique }, payment: { findUnique: paymentFindUnique }, $transaction: transaction } }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/recorded-card-refund-notes", () => ({ queueRecordedCardRefundNotes: vi.fn().mockResolvedValue({ queueOperationId: null }) }));
vi.mock("@/lib/stripe", () => ({ listRefundsForPaymentIntent: list }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  capturedStripeTransactions: ((await importOriginal()) as typeof import("@/lib/payment-transactions")).capturedStripeTransactions,
  recordStripeRefundsAgainstTransaction: record,
  lockPaymentForRefundedTotal: lockPayment,
  PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS: { maxWait: 10_000, timeout: 30_000 },
}));
import { closedAfterHold, heldOnAppRefund, heldOnRefundsBeyondDebts, heldOnUnexplainedRefund, lastErrorSuggestsStripeMayHaveRefunded, refundsToCheckIn, refundsToCheckSentence, saysWaitingWillNotHelp, UNEXPLAINED_REFUND_HOLD_REASON, unexplainedRefundsIn } from "@/lib/card-refund-hold-refunds";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { queueRecordedCardRefundNotes } from "@/lib/recorded-card-refund-notes";
import logger from "@/lib/logger";
import {
  AnotherRefundSizesSupersededRowError,
  AppRefundBeforeResendError,
  checkCardRefundResend,
  holdSupersededRowSizedOnAnotherRefund,
  preflightCardRefundResend,
  RefundsBeyondDebtsBeforeResendError,
  UnattributedCardRefundBeforeResendError,
} from "@/lib/card-refund-resend-preflight";
import { OtherCardChargeUnreadError } from "@/lib/card-refund-other-charge-unread";
import { unretryableRecoveryCause } from "@/lib/recovery-unretryable-cause";
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import * as dashboardAnswers from "@/lib/card-refund-dashboard-answer-store";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";

const arose = new Date("2026-06-30T12:00:00.750Z");
/** A card charge the payment took. */
const captured = (id: string, stripePaymentIntentId: string | null) => ({ id, stripePaymentIntentId, source: PaymentSource.STRIPE, status: PaymentStatus.SUCCEEDED });
const args = {
  operation: { id: "operation-test", paymentId: "payment-test", bookingId: "booking-test", createdAt: arose, attempts: 1, processingStartedAt: new Date("2026-07-01T00:00:00.000Z"), allocationPlan: [{ paymentTransactionId: "transaction-test", amountCents: 4000 }] },
  stripeKeyPrefix: "refund_test",
  plan: [{ paymentTransactionId: "transaction-test", amountCents: 4000 }],
  transactions: [captured("transaction-test", "pi_test")],
  holdRow,
};
function refund(overrides: Record<string, unknown> = {}): Stripe.Refund {
  return { id: "re_test", amount: 4000, currency: "nzd", status: "succeeded", charge: "ch_test", payment_intent: "pi_test", created: Math.floor(arose.getTime() / 1000), metadata: {}, ...overrides } as Stripe.Refund;
}
/** The operation's own row, as the evidence read finds it. */
const ownRow = (overrides: Record<string, unknown> = {}) => ({
  id: "operation-test", type: "REFUND_BOOKING_MODIFICATION", status: "PROCESSING", idempotencyKey: "row-test", stripeKeyPrefix: "refund_test", bookingId: "booking-test",
  allocationPlan: [{ paymentTransactionId: "transaction-test", amountCents: 4000 }], amountCents: 4000, paymentTransactionId: null, createdAt: arose, succeededAt: null, ...overrides,
});
const ledgerRow = (stripeRefundId: string, overrides: Record<string, unknown> = {}) => ({
  stripeRefundId, paymentTransactionId: "transaction-test", amountCents: 4000, status: "succeeded", createdAt: new Date("2026-07-01T00:00:00.000Z"), stripeCreatedAt: arose, ...overrides,
});
/** What the evidence read finds under the Payment row. */
const evidence = (recoveryOperations: unknown[], refunds: unknown[], refundedAmountCents = 0) => paymentFindUnique.mockResolvedValue({
  id: "payment-test", bookingId: "booking-test", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 10_000, refundedAmountCents, additionalAmountCents: 0, additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
  booking: { status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] }, recoveryOperations, refunds, dashboardRefundAnswers: [],
});

beforeEach(() => {
  calls.length = 0;
  updateMany.mockReset().mockImplementation(async () => (calls.push("mark"), { count: 1 }));
  holdRow.mockReset().mockImplementation(async () => (calls.push("held"), true));
  claimFindUnique.mockReset().mockResolvedValue({ id: "operation-test" });
  lockPayment.mockReset().mockImplementation(async () => void calls.push("lock"));
  paymentFindUnique.mockReset().mockImplementation(async () => (calls.push("read"), { recoveryOperations: [ownRow()], refunds: [], dashboardRefundAnswers: [] }));
  transaction.mockReset().mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({ paymentRecoveryOperation: { updateMany }, payment: { findUnique: paymentFindUnique }, manualRefundTask: { findMany: closesFindMany }, bookingEvent: { findFirst: cancelledFindFirst }, cardRefundDashboardAnswer: dashboardAnswerTable, $queryRaw: migrationHistory }));
  closesFindMany.mockReset().mockResolvedValue([]);
  cancelledFindFirst.mockReset().mockResolvedValue(null);
  liveAnswered.mockReset().mockResolvedValue([]);
  dashboardAnswerTable.findMany.mockReset().mockResolvedValue([]);
  dashboardAnswerTable.create.mockReset().mockResolvedValue({ id: "question" });
  // No migration history: every refund counts as new.
  migrationHistory.mockReset().mockResolvedValue([{ present: false }]);
  list.mockReset().mockResolvedValue([]);
  record.mockReset().mockResolvedValue({ readAsRefused: [], appliedCents: 4000, newlyCountedRefundIds: ["re_test"], payment: { id: "payment-test", source: "STRIPE" } });
  vi.mocked(queueRecordedCardRefundNotes).mockReset().mockResolvedValue({ queueOperationId: null });
});

describe("card refund preflight", () => {
  it.each(["succeeded", "pending", "requires_action", null])("records a dashboard refund (%s) and holds even a partial amount at the boundary", async (status) => {
    const dashboard = refund({ status, amount: 1000 });
    list.mockResolvedValue([dashboard]);
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(list).toHaveBeenCalledExactlyOnceWith("pi_test", { timeoutMs: 10_000, singlePage: true });
    expect(record).toHaveBeenCalledExactlyOnceWith({
      paymentId: "payment-test", paymentTransactionId: "transaction-test", refunds: [dashboard],
      fallbackPaymentIntentId: "pi_test",
    });
  });

  it.each([
    ["older dashboard refund", { created: Math.floor(arose.getTime() / 1000) - 1 }],
    ["app refund", { metadata: { bookingId: "booking-test", reason: "date_change_price_decrease" } }],
    ["failed refund", { status: "failed" }],
    ["canceled refund", { status: "canceled" }],
  ])("records but does not hold an %s", async (_name, overrides) => {
    list.mockResolvedValue([refund(overrides)]);
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("holds when another writer recorded an answer for this row whose mark is not on the plan it would send (INV-PAY-176)", async () => {
    list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease" } })]);
    liveAnswered.mockResolvedValue(["re_dash"]);
    await expect(checkCardRefundResend(args)).rejects.toMatchObject({ stripeRefundIds: ["re_dash"] });
    expect(liveAnswered).toHaveBeenCalledWith(expect.anything(), "operation-test");
  });

  it("does not hold on an answer whose mark is already on the plan", async () => {
    const plan = [{ paymentTransactionId: "transaction-test", amountCents: 4000, madeRefundId: "re_dash" }];
    list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease" } })]);
    liveAnswered.mockResolvedValue(["re_dash"]);
    await expect(checkCardRefundResend({ ...args, plan, transactions: [] })).resolves.toEqual(plan);
  });

  it("ignores unrelated Stripe tags as evidence of an app refund", async () => {
    list.mockResolvedValue([refund({ metadata: { comment: "manual refund" } })]);
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("does not revive a failure from a stale counted provider response", async () => {
    list.mockResolvedValue([refund()]);
    record.mockResolvedValue({ readAsRefused: ["re_test"], payment: { id: "payment-test", source: "STRIPE" }, appliedCents: 0, newlyCountedRefundIds: [] });
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
  });

  it("ignores a refund naming a different intent", async () => {
    list.mockResolvedValue([refund({ payment_intent: "pi_other" })]);
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
    expect(record).not.toHaveBeenCalled();
  });

  it("accepts expanded Stripe references", async () => {
    list.mockResolvedValue([refund({ charge: { id: "ch_test" }, payment_intent: { id: "pi_test" } })]);
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("checks every unsent charge and never checks a marked slice", async () => {
    const multi = {
      ...args,
      plan: [...args.plan, { paymentTransactionId: "transaction-second", amountCents: 2000 }, { paymentTransactionId: "transaction-made", amountCents: 1000, madeRefundId: "re_made" }],
      transactions: [...args.transactions, captured("transaction-second", "pi_second")],
    };
    list.mockImplementation(async (intent) => intent === "pi_second" ? [refund({ charge: "ch_second", payment_intent: "pi_second" })] : []);
    await expect(checkCardRefundResend(multi)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(list).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ paymentTransactionId: "transaction-second" }));
  });

  it("propagates a provider failure before any write", async () => {
    list.mockRejectedValue(new Error("read timeout"));
    await expect(checkCardRefundResend(args)).rejects.toThrow("read timeout");
    expect(record).not.toHaveBeenCalled();
  });

  it("holds on conclusive evidence before a later charge can replace the hold with a retryable error", async () => {
    const multi = {
      ...args,
      plan: [...args.plan, { paymentTransactionId: "transaction-second", amountCents: 2000 }],
      transactions: [...args.transactions, captured("transaction-second", "pi_second")],
    };
    list.mockImplementation(async (intent) => {
      if (intent === "pi_second") throw new Error("later charge timed out");
      return [refund()];
    });
    await expect(checkCardRefundResend(multi)).rejects.toMatchObject({
      constructor: UnattributedCardRefundBeforeResendError,
      stripeRefundIds: ["re_test"],
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
  });

  it("propagates a recording failure before a refund can be sent", async () => {
    list.mockResolvedValue([refund()]);
    record.mockRejectedValue(new Error("writer unavailable"));
    await expect(checkCardRefundResend(args)).rejects.toThrow("writer unavailable");
  });

  it("queues the existing accounting correction before holding the refund debt", async () => {
    list.mockResolvedValue([refund()]);
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(queueRecordedCardRefundNotes).toHaveBeenCalledExactlyOnceWith({
      payment: { id: "payment-test", source: "STRIPE" }, paymentIntentId: "pi_test",
      deltaCents: 4000, newlyCountedRefundIds: ["re_test"], refunds: [refund()],
    });
  });

  it("still holds the debt if its accounting note cannot be queued", async () => {
    list.mockResolvedValue([refund()]);
    vi.mocked(queueRecordedCardRefundNotes).mockRejectedValueOnce(new Error("note queue unavailable"));
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("fails closed when a charge has no intent", async () => {
    await expect(checkCardRefundResend({ ...args, transactions: [{ ...args.transactions[0]!, stripePaymentIntentId: null }] })).rejects.toThrow("INV-PAY-145");
    expect(list).not.toHaveBeenCalled();
  });

  it("sends nothing if recording cannot reconcile the payment", async () => {
    list.mockResolvedValue([refund()]);
    record.mockResolvedValue({ readAsRefused: [], payment: null });
    await expect(checkCardRefundResend(args)).rejects.toThrow("could not reconcile the payment");
    expect(queueRecordedCardRefundNotes).not.toHaveBeenCalled();
  });

  it("fails closed if a planned charge is missing", async () => {
    await expect(checkCardRefundResend({ ...args, transactions: [] })).rejects.toThrow("INV-PAY-145");
    expect(list).not.toHaveBeenCalled();
  });

  it.each(["succeeded", "pending", "requires_action", null])("marks exact slice evidence (%s), even with no other app metadata", async (status) => {
    list.mockResolvedValue([refund({ status, metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    const marked = [{ ...args.plan[0], madeRefundId: "re_test" }];
    await expect(checkCardRefundResend(args)).resolves.toEqual(marked);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({ where: {
      id: "operation-test", status: "PROCESSING", attempts: 1, processingStartedAt: args.operation.processingStartedAt,
      allocationPlan: { equals: args.operation.allocationPlan },
    }, data: { allocationPlan: marked } });
    // #5535: read and marked in one transaction under the Payment row, taken first, and the provider read before it.
    expect(calls).toEqual(["lock", "read", "mark"]);
    expect(lockPayment).toHaveBeenCalledExactlyOnceWith(expect.anything(), "payment-test");
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { maxWait: 10_000, timeout: 30_000 });
    expect(list.mock.invocationCallOrder[0]).toBeLessThan(transaction.mock.invocationCallOrder[0]!);
  });

  it("takes no lock when the plan names every refund the app made on the charge", async () => {
    const plan = [{ ...args.plan[0]!, madeRefundId: "re_test" }, { paymentTransactionId: "transaction-test", amountCents: 1000 }];
    list.mockResolvedValue([refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    await checkCardRefundResend({ ...args, plan, operation: { ...args.operation, allocationPlan: plan } }).catch(() => {});
    expect(transaction).not.toHaveBeenCalled();
  });

  describe("a refund under the slice's present key whose money another row may have used (#5535)", () => {
    const presentKey = refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!);
    const closed = (overrides: Record<string, unknown> = {}) =>
      ownRow({ id: "closed-row", status: "SUCCEEDED", idempotencyKey: "closed-row", stripeKeyPrefix: "closed_row", createdAt: new Date(arose.getTime() + 1), succeededAt: new Date("2026-07-01T00:01:00.000Z"), ...overrides });
    beforeEach(() => list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: presentKey } })]));

    it.each([
      ["another row is marked with it", [closed({ allocationPlan: [{ ...args.plan[0], madeRefundId: "re_test" }] })], [ledgerRow("re_test")]],
      ["a closed row counted it when it closed", [closed()], [ledgerRow("re_test")]],
      ["a closed row with no close time counted it", [closed({ succeededAt: null })], [ledgerRow("re_test")]],
    ])("holds when %s", async (_when, others, refunds) => {
      evidence([ownRow(), ...others], refunds);
      const checked = checkCardRefundResend(args);
      await expect(checked).rejects.toMatchObject({ constructor: AppRefundBeforeResendError, stripeRefundIds: ["re_test"] });
      await expect(checked).rejects.not.toThrow("Made outside the app");
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("names a dashboard refund that holds it too, each refund once", async () => {
      list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: presentKey } }), refund({ id: "re_dashboard" })]);
      liveAnswered.mockResolvedValue(["re_test"]);
      evidence([ownRow(), closed({ allocationPlan: [{ ...args.plan[0], madeRefundId: "re_test" }] })], [ledgerRow("re_test"), ledgerRow("re_dashboard")]);
      const checked = checkCardRefundResend(args);
      await expect(checked).rejects.toMatchObject({ constructor: AppRefundBeforeResendError, stripeRefundIds: ["re_test", "re_dashboard"] });
      // The officer is told which of the two the app did not make (INV-PAY-145).
      await expect(checked).rejects.toThrow(/^Stripe refunds to check: re_test, re_dashboard\. The app made .* Made outside the app, not by it: re_dashboard\. .*record which one it paid on Stuck States\.$/);
    });

    it.each([
      ["the row it would fill is still open, so that row still owes", [closed({ status: "FAILED", succeededAt: null })], [ledgerRow("re_test")]],
      ["the closed row closed before it was recorded", [closed({ succeededAt: new Date("2026-06-30T23:59:00.000Z") })], [ledgerRow("re_test")]],
      ["another recorded refund fills the closed row instead", [closed()], [ledgerRow("re_test"), ledgerRow("re_second", { createdAt: new Date("2026-07-01T00:00:01.000Z") })]],
    ])("marks when %s", async (_when, others, refunds) => {
      evidence([ownRow(), ...others], refunds);
      await expect(checkCardRefundResend(args)).resolves.toEqual([{ ...args.plan[0], madeRefundId: "re_test" }]);
    });

    it("retries, marking nothing, when it failed after this runner recorded it", async () => {
      evidence([ownRow()], [ledgerRow("re_test", { status: "failed" })]);
      const checked = checkCardRefundResend(args);
      await expect(checked).rejects.toThrow("failed while its evidence was being read");
      await expect(checked).rejects.not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
      expect(updateMany).not.toHaveBeenCalled();
      expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
    });

    it("still writes a mark that is safe when another refund holds the row", async () => {
      const second = { paymentTransactionId: "transaction-test", amountCents: 1500, stripeKeySuffix: "refused1", failedRefundIds: ["re_failed"] };
      const plan = [args.plan[0]!, second];
      const key = `${args.stripeKeyPrefix}_transaction-test_1500`;
      list.mockResolvedValue([
        refund({ metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: presentKey } }),
        refund({ id: "re_earlier", amount: 1500, metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: key } }),
      ]);
      evidence([ownRow({ allocationPlan: plan })], [ledgerRow("re_test"), ledgerRow("re_earlier", { amountCents: 1500 })]);
      await expect(checkCardRefundResend({ ...args, plan, operation: { ...args.operation, allocationPlan: plan } })).rejects.toMatchObject({ stripeRefundIds: ["re_earlier"] });
      expect(updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: { allocationPlan: [{ ...args.plan[0], madeRefundId: "re_test" }, second] } }));
    });
  });

  it("guards its first mark on the stored plan as read, not on the plan parsed from it (#4510 review F3)", async () => {
    // A stored slice can hold a key the parser does not keep; the row still holds it.
    const stored = [{ ...args.plan[0]!, laterField: "kept by the row" }];
    list.mockResolvedValue([refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    await expect(checkCardRefundResend({ ...args, operation: { ...args.operation, allocationPlan: stored } })).resolves.toEqual([{ ...args.plan[0], madeRefundId: "re_test" }]);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ allocationPlan: { equals: stored } }) }));
  });

  it("marks slices on two charges, the second compare-and-set on the plan the first wrote (#4510 review F5a)", async () => {
    const second = { paymentTransactionId: "transaction-second", amountCents: 2000 };
    const plan = [args.plan[0]!, second];
    const two = { ...args, plan, operation: { ...args.operation, allocationPlan: plan }, transactions: [...args.transactions, captured("transaction-second", "pi_second")] };
    list.mockImplementation(async (intent) => intent === "pi_second"
      ? [refund({ id: "re_second", amount: 2000, charge: "ch_second", payment_intent: "pi_second", metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, second) } })]
      : [refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    const first = [{ ...args.plan[0], madeRefundId: "re_test" }, second];
    const both = [first[0], { ...second, madeRefundId: "re_second" }];
    await expect(checkCardRefundResend(two)).resolves.toEqual(both);
    const where = { id: "operation-test", status: "PROCESSING", attempts: 1, processingStartedAt: args.operation.processingStartedAt };
    expect(updateMany.mock.calls).toEqual([
      [{ where: { ...where, allocationPlan: { equals: plan } }, data: { allocationPlan: first } }],
      [{ where: { ...where, allocationPlan: { equals: first } }, data: { allocationPlan: both } }],
    ]);
  });

  describe("a refused1 slice with a counted refund under its un-suffixed key (#4510 review F5b, #5535)", () => {
    const regenerated = { ...args.plan[0]!, stripeKeySuffix: "refused1" };
    const plan = [regenerated];
    const original = refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!);
    const input = { ...args, plan, operation: { ...args.operation, allocationPlan: plan } };
    const made = (id: string) => refund({ id, metadata: { bookingId: "booking-test", reason: "date_change_price_decrease", [REFUND_SLICE_KEY_METADATA]: original } });
    const own = (allocationPlan: unknown = plan) => ownRow({ allocationPlan });
    beforeEach(() => {
      expect(refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, regenerated)).toBe(`${original}_refused1`);
      evidence([own()], []);
    });

    it("never holds on one the ledger knows was refused, however Stripe's stale list shows it", async () => {
      list.mockResolvedValue([made("re_test")]);
      evidence([own()], [ledgerRow("re_test", { status: "failed" })]);
      await expect(checkCardRefundResend(input)).resolves.toEqual(plan);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ["an earlier generation", (key: string) => `${key}_refused1`, true],
      ["another debt of a longer prefix", (key: string) => `${key}_1_refused1`, false],
    ])("reads a refused2 slice's refund under the key of %s", async (_which, keyFor, holds) => {
      const twice = { ...args.plan[0]!, stripeKeySuffix: "refused2" };
      list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease", [REFUND_SLICE_KEY_METADATA]: keyFor(original) } })]);
      evidence([own([twice])], [ledgerRow("re_test")]);
      const checked = checkCardRefundResend({ ...input, plan: [twice], operation: { ...args.operation, allocationPlan: [twice] } });
      if (holds) await expect(checked).rejects.toMatchObject({ constructor: AppRefundBeforeResendError, stripeRefundIds: ["re_test"] });
      else await expect(checked).resolves.toEqual([twice]);
    });

    it.each([
      ["there is one", [made("re_test")], [ledgerRow("re_test")], ["re_test"]],
      ["there are two", [made("re_one"), made("re_two")], [ledgerRow("re_one"), ledgerRow("re_two")], ["re_one", "re_two"]],
      ["the ledger does not have it", [made("re_test")], [], ["re_test"]],
      ["its cents differ", [refund({ ...made("re_test"), amount: 3999 })], [ledgerRow("re_test", { amountCents: 3999 })], ["re_test"]],
    ])("holds for an officer when %s, after its note is queued", async (_when, refunds, ledger, held) => {
      list.mockResolvedValue(refunds);
      evidence([own()], ledger);
      const error = await checkCardRefundResend(input).then(() => null, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(AppRefundBeforeResendError);
      expect(error).toBeInstanceOf(UnattributedCardRefundBeforeResendError);
      expect(error).toMatchObject({ stripeRefundIds: held });
      const { message } = error as Error;
      // The refunds come first, so the shortened copy in the audit log keeps them.
      expect(message.startsWith(`Stripe ${held.length === 1 ? "refund" : "refunds"} to check: ${held.join(", ")}. The app made a refund that may already have paid this debt`)).toBe(true);
      expect(message).toContain("The app sent nothing and stopped automatic retries");
      expect(message).toContain("do not make a new Stripe dashboard refund");
      // Stripe refunds alone would hide a bank transfer made for another row, and pay the member twice.
      expect(message).toContain("Count everything the member has had back, in Stripe and by bank transfer, including a transfer made for another refund on Stuck States");
      expect(message).toContain("write what you paid in Comments on the member's record");
      // A transfer already made and recorded nowhere is recorded, or the next officer pays it again.
      expect(message).toMatch(/no card refund records that money yet, do not pay it again: record it with Paid another way\. .* Otherwise, if they have already had it all, .* never use Paid another way: /);
      expect(heldOnAppRefund(message)).toBe(true);
      expect(updateMany).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
      expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
    });

    /**
     * The slice was re-planned after `re_failed`, and the only other refund of its cents carries a key the row never
     * builds. A move the failed refund proves was this debt's needs no hold; an unproved one does.
     */
    it.each([
      ["a dashboard refund, which can only have answered this debt", { metadata: {} }, false],
      ["an earlier refund of its own", { metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: original } }, false],
      ["another row's refund", { metadata: { bookingId: "booking-test", [REFUND_SLICE_KEY_METADATA]: "another_row_transaction-test_4000" } }, true],
      ["an app refund with no slice key", { metadata: { bookingId: "booking-test", reason: "date_change_price_decrease" } }, true],
      ["a refund Stripe does not list", null, true],
    ])("re-planned after the failure of %s: holds on a refund no row explains only when the move is not proved", async (_what, failed, holds) => {
      const replanned = [{ ...regenerated, failedRefundIds: ["re_failed"] }];
      evidence([own(replanned), ownRow({ id: "another-row", idempotencyKey: "another-row", stripeKeyPrefix: "another_row", bookingId: "booking-test" })], [ledgerRow("re_test")]);
      const unexplained = refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease", [REFUND_SLICE_KEY_METADATA]: "a_row_nobody_knows_transaction-test_4000" } });
      list.mockResolvedValue([unexplained, ...(failed ? [refund({ id: "re_failed", status: "failed", ...failed })] : [])]);
      const checked = checkCardRefundResend({ ...input, plan: replanned, operation: { ...args.operation, allocationPlan: replanned } });
      if (holds) await expect(checked).rejects.toMatchObject({ constructor: AppRefundBeforeResendError, stripeRefundIds: ["re_test"] });
      else await expect(checked).resolves.toEqual(replanned);
    });

    it("sends nothing when the app's own records cannot be read", async () => {
      list.mockResolvedValue([made("re_test")]);
      paymentFindUnique.mockRejectedValue(new Error("connection lost"));
      await expect(checkCardRefundResend(input)).rejects.toThrow("connection lost");
      expect(updateMany).not.toHaveBeenCalled();
      expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["failed", "canceled"])("does not mark a matching %s refund", async (status) => {
    list.mockResolvedValue([refund({ status, metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("does not mark a stale succeeded listing the ledger reads refused", async () => {
    list.mockResolvedValue([refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    record.mockResolvedValue({ readAsRefused: ["re_test"], payment: { id: "payment-test" }, appliedCents: 0, newlyCountedRefundIds: [] });
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { bookingId: "booking-test", reason: "date_change_price_decrease" },
    { bookingId: "booking-test", reason: "date_change_price_decrease", refundSliceKey: "another_rows_key" },
  ])("leaves legacy and unmatched app refunds unmarked", async (metadata) => {
    list.mockResolvedValue([refund({ metadata })]);
    await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("keeps the outside-app hold for unmatched key evidence", async () => {
    list.mockResolvedValue([refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: "another_rows_key" } })]);
    await expect(checkCardRefundResend(args)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("never replaces an existing mark with matching evidence", async () => {
    const made = { ...args.plan[0]!, madeRefundId: "re_original" };
    const plan = [made, { paymentTransactionId: "transaction-test", amountCents: 1000 }];
    list.mockResolvedValue([refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease", [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, made) } })]);
    await expect(checkCardRefundResend({ ...args, plan, operation: { ...args.operation, allocationPlan: plan } })).resolves.toEqual(plan);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["Stripe lists nothing", {}, []],
    ["Stripe lists a refund that is not this row's", {}, [refund({ metadata: { bookingId: "booking-test", reason: "date_change_price_decrease" } })]],
    ["the row has no plan of its own", { allocationPlan: null }, []],
  ] as const)("sends nothing once the row is no longer this run's, and there is no mark to write: %s", async (_what, operation, refunds) => {
    const input = { ...args, operation: { ...args.operation, ...operation } };
    list.mockResolvedValue([...refunds]);
    await expect(checkCardRefundResend(input)).resolves.toEqual(args.plan);
    expect(claimFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: "operation-test", status: "PROCESSING", attempts: 1, processingStartedAt: args.operation.processingStartedAt }, select: { id: true },
    });
    expect(claimFindUnique.mock.invocationCallOrder[0]).toBeGreaterThan(list.mock.invocationCallOrder[0]!);
    claimFindUnique.mockResolvedValue(null);
    await expect(checkCardRefundResend(input)).rejects.toThrow("plan or claim changed");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses a concurrent plan or claim change: its compare-and-set loses", async () => {
    list.mockResolvedValue([refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })]);
    updateMany.mockResolvedValue({ count: 0 });
    await expect(checkCardRefundResend(args)).rejects.toThrow("plan or claim changed");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
  });

});

/*
  ALP-1129 (`INV-PAY-186`): the payment's debts taken together. An earlier 40.00 debt on another of the payment's
  charges has been paid twice: it closed on `re_marked`, and `re_app` had been made for it too. What is left over
  covers this row. The rule's own cases are `card-refund-debts-covered.test.ts`; here, what it is given and what it stops.
*/
describe("a debt the payment's other refunds already cover is held (ALP-1129)", () => {
  const earlier = new Date(arose.getTime() - 3_600_000);
  const paidTwice = ownRow({
    id: "paid-row", status: "SUCCEEDED", idempotencyKey: "paid-row", stripeKeyPrefix: "paid_row", createdAt: earlier, succeededAt: arose,
    allocationPlan: [{ paymentTransactionId: "transaction-other", amountCents: 4000, madeRefundId: "re_marked" }],
  });
  const both = { ...args, transactions: [...args.transactions, captured("transaction-other", "pi_other")] };
  const onOther = (id: string, over: Record<string, unknown> = {}) => refund({ id, charge: "ch_other", payment_intent: "pi_other", created: Math.floor(earlier.getTime() / 1000) + 60, ...over });
  const dashboard = onOther("re_app");
  const recorded = (id: string, over: Record<string, unknown> = {}) => ledgerRow(id, { paymentTransactionId: "transaction-other", stripeCreatedAt: new Date(earlier.getTime() + 60_000), ...over });
  const covered = () => evidence([paidTwice, ownRow()], [recorded("re_marked"), recorded("re_app")]);
  const lists = (byIntent: Record<string, Stripe.Refund[]>) => list.mockImplementation(async (intent: string) => byIntent[intent] ?? []);

  beforeEach(() => {
    covered();
    lists({ pi_other: [onOther("re_marked"), dashboard] });
  });

  it("MUTATION: lists and records the payment's other captured charge after the row's own, reads once under the Payment row in the app's one order of rows, and holds", async () => {
    transaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
      expect(list).toHaveBeenCalledTimes(2);
      return work({ paymentRecoveryOperation: { updateMany }, payment: { findUnique: async (query: unknown) => (calls.push("read"), paymentFindUnique(query)) }, manualRefundTask: { findMany: closesFindMany }, bookingEvent: { findFirst: cancelledFindFirst }, cardRefundDashboardAnswer: dashboardAnswerTable, $queryRaw: migrationHistory });
    });
    const error = await checkCardRefundResend(both).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(RefundsBeyondDebtsBeforeResendError);
    expect(error).toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(error).toMatchObject({ stripeRefundIds: ["re_app"] });
    expect(list.mock.calls.map(([intent]) => intent)).toEqual(["pi_test", "pi_other"]);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentTransactionId: "transaction-other", fallbackPaymentIntentId: "pi_other" }));
    // The row is held before the lock is let go: another worker's reading finds the refund used, and one that fails next finds the row held.
    expect(calls).toEqual(["lock", "read", "held"]);
    expect(holdRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentRecoveryOperation: { updateMany } }), (error as Error).message);
    expect(updateMany).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { maxWait: 10_000, timeout: 30_000 });
    expect(claimFindUnique).not.toHaveBeenCalled();
    // Which of two equal debts a refund is counted on first must not turn on how PostgreSQL returns them.
    expect(paymentFindUnique).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ include: expect.objectContaining({ recoveryOperations: expect.objectContaining({ orderBy: CARD_REFUND_OPERATION_ORDER_BY }) }) }));
  });

  it("MUTATION: a run whose claim another took holds nothing: that run asks for itself", async () => {
    holdRow.mockResolvedValueOnce(false);
    const checked = checkCardRefundResend(both);
    await expect(checked).rejects.toThrow("claim changed");
    await expect(checked).rejects.not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("MUTATION: an answer that could not be recorded fails the attempt on another charge, its note queued first, and holds on the row's own", async () => {
    const failing = vi.spyOn(dashboardAnswers, "settleListedDashboardRefunds").mockRejectedValue(new Error("connection reset"));
    const other = checkCardRefundResend(both);
    await expect(other).rejects.toThrow("connection reset");
    await expect(other).rejects.not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    expect(queueRecordedCardRefundNotes).toHaveBeenCalledTimes(1);
    lists({ pi_test: [refund()] });
    await expect(checkCardRefundResend(both)).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    failing.mockRestore();
  });

  it("MUTATION: reads what an officer's close kept, so the refund that debt was held on holds no later one", async () => {
    const byBank = ownRow({ id: "bank-row", status: "SUCCEEDED", idempotencyKey: "bank-row", stripeKeyPrefix: "bank_row", succeededAt: arose, lastError: closedAfterHold(refundsToCheckSentence(["re_app"]), "Closed.") });
    evidence([paidTwice, byBank, ownRow()], [recorded("re_marked"), recorded("re_app")]);
    const close = (amountCents: number, raisedAmountCents: number | null) => closesFindMany.mockResolvedValue([{ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("bank-row", { xeroRefundNote: "now" }), createdAt: arose, amountCents, raisedAmountCents }]);
    close(1_000, 5_000);
    await expect(checkCardRefundResend(both)).resolves.toEqual(args.plan);
    for (const [paid, raised] of [[4_000, 4_000], [4_000, null], [1_000, 1_000]] as const) {
      close(paid, raised);
      await expect(checkCardRefundResend(both)).rejects.toMatchObject({ stripeRefundIds: ["re_app"] });
    }
  });

  it("MUTATION: says which refunds to check first, why, what to count, never Paid another way where all is paid, and no amount", async () => {
    const { message } = (await checkCardRefundResend(both).then(() => null, (reason: unknown) => reason)) as Error;
    expect(message).toMatch(/^Stripe refund to check: re_app\. Refunds already made on this payment come to more than the other debts they were for, so some or all of this debt may already be paid \(INV-PAY-186\)\. The app sent nothing and stopped automatic retries\./);
    expect(message).toContain("Count everything the member has had back");
    expect(message).toMatch(/if they have already had it all, .* never use Paid another way: /);
    expect(message).toContain("Made outside the app, not by it: re_app. If that could have paid more than one debt, record which one it paid on Stuck States.");
    expect(message).not.toMatch(/\$|40\.00/);
    expect([refundsToCheckIn(message), heldOnRefundsBeyondDebts(message), heldOnAppRefund(message), saysWaitingWillNotHelp(message)]).toEqual([["re_app"], true, false, true]);
  });

  describe("a refund made by hand that nobody can explain (ALP-1242)", () => {
    const made = Math.floor(arose.getTime() / 1000) - 60;
    /** $25.00 by hand, a minute before this $40.00 was owed. */
    const byHand = (id: string, amount = 2_500) => {
      lists({ pi_test: [refund({ id, amount, created: made })] });
      return ledgerRow(id, { amountCents: amount, stripeCreatedAt: new Date(made * 1000) });
    };
    const failure = async (checking = args) => (await checkCardRefundResend(checking).then(() => null, (reason: unknown) => reason)) as Error;

    it("MUTATION: holds, asks one question about it in the same transaction before the row is written, and says which, how much, when and what each answer sends", async () => {
      evidence([ownRow()], [byHand("re_hand")]);
      dashboardAnswerTable.create.mockImplementation(async () => (calls.push("asked"), { id: "question" }));
      const error = await failure();
      expect(error).toBeInstanceOf(RefundsBeyondDebtsBeforeResendError);
      expect(calls).toEqual(["lock", "asked", "held"]);
      expect(dashboardAnswerTable.create).toHaveBeenCalledExactlyOnceWith({ data: { paymentId: "payment-test", paymentTransactionId: "transaction-test", stripeRefundId: "re_hand", amountCents: 2_500, answered: false, source: "automatic" } });
      expect(error.message).toBe(
        `Stripe refund to check: re_hand. ${UNEXPLAINED_REFUND_HOLD_REASON} Stripe refund re_hand is $25.00, made on 30 Jun 2026. The app has sent nothing of the $40.00 this card refund is for, and the member may still be owed it. On Stuck States, use Record the Stripe refund to say what it was for. If it was goodwill, the app then sends $40.00. If it repaid this card refund, the app sends only the $15.00 left. Do not pay the member another way before you answer. The app does not send a reminder.`,
      );
      expect([refundsToCheckIn(error.message), unexplainedRefundsIn(error.message), heldOnUnexplainedRefund(error.message), heldOnRefundsBeyondDebts(error.message), saysWaitingWillNotHelp(error.message), lastErrorSuggestsStripeMayHaveRefunded(error.message)])
        .toEqual([["re_hand"], ["re_hand"], true, false, true, false]);
    });

    it("MUTATION: asks no second question about one that has a live one", async () => {
      evidence([ownRow()], [byHand("re_hand")]);
      dashboardAnswerTable.findMany.mockResolvedValue([{ stripeRefundId: "re_hand", answered: false }]);
      expect(await failure()).toBeInstanceOf(RefundsBeyondDebtsBeforeResendError);
      expect(dashboardAnswerTable.create).not.toHaveBeenCalled();
    });

    it("is not held on one the app never tied to a card payment: it counts nowhere, and there is no charge to ask about", async () => {
      evidence([ownRow()], [{ ...byHand("re_hand"), paymentTransactionId: null }]);
      await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
      expect(dashboardAnswerTable.create).not.toHaveBeenCalled();
    });

    it("MUTATION: asks too about a hand-made one that came to more than its debt, which holds the row beside it", async () => {
      evidence([paidTwice, ownRow()], [recorded("re_marked"), recorded("re_twice"), byHand("re_hand")]);
      lists({ pi_test: [refund({ id: "re_hand", amount: 2_500, created: made })], pi_other: [onOther("re_marked"), onOther("re_twice")] });
      const { message } = await failure(both);
      expect(heldOnRefundsBeyondDebts(message)).toBe(true);
      expect(dashboardAnswerTable.create.mock.calls.map(([{ data }]) => data.stripeRefundId).sort()).toEqual(["re_hand", "re_twice"]);
    });

    it("MUTATION: with what an officer has already said another repaid taken off, says only this one is waited for and what each answer sends", async () => {
      evidence([ownRow()], [byHand("re_said", 1_000), byHand("re_hand")]);
      lists({ pi_test: [refund({ id: "re_said", amount: 1_000, created: made }), refund({ id: "re_hand", amount: 2_500, created: made })] });
      const said = [{ stripeRefundId: "re_said", answered: true, source: "officer", paymentRecoveryOperationId: "operation-test", sliceIndex: null }];
      paymentFindUnique.mockResolvedValue({ ...(await paymentFindUnique()), dashboardRefundAnswers: said });
      const { message } = await failure();
      expect([refundsToCheckIn(message).sort(), heldOnUnexplainedRefund(message), heldOnRefundsBeyondDebts(message)]).toEqual([["re_hand", "re_said"], true, false]);
      expect(message).not.toContain("Stripe refund re_said is");
      expect(message).toContain("nothing of the $30.00 this card refund is for");
      expect(message).toContain("If it was goodwill, the app then sends $30.00. If it repaid this card refund, the app sends only the $5.00 left.");
    });

    it("MUTATION: names what a row that stores no plan would send, from its charge's ledger", async () => {
      const superseded = ownRow({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentId: "payment-test", paymentTransactionId: "transaction-test", paymentTransaction: { id: "transaction-test", paymentId: "payment-test", amountCents: 4_000, refundedAmountCents: 1_000 } });
      evidence([superseded], [byHand("re_hand")]);
      expect((await failure({ ...args, operation: { ...args.operation, allocationPlan: null as never } })).message).toContain("nothing of the $30.00 this card refund is for");
    });

    it("MUTATION: on one that re-sends a refund Stripe failed, says who to ask where it was repaid, and promises no part of it", async () => {
      const plan = [{ paymentTransactionId: "transaction-test", amountCents: 4_000, failedRefundIds: ["re_failed"] }];
      evidence([ownRow({ allocationPlan: plan })], [byHand("re_hand")]);
      const { message } = await failure({ ...args, plan });
      expect(message).toContain("If it was goodwill, the app then sends $40.00. If it repaid this card refund, the app can't record that here, because this one re-sends a refund Stripe failed. If so, do not pay that amount again: tell whoever looks after the site, who can say what is still owed.");
      expect(message).not.toContain("$15.00");
    });

    it("MUTATION: promises no money the payment no longer holds: it names Paid another way for what is left, on each answer that would send more", async () => {
      const short = (refundedAmountCents: number) => {
        evidence([ownRow()], [byHand("re_hand")], refundedAmountCents);
        return failure().then(({ message }) => message);
      };
      const cannot = (cents: string, left: string) => `the app can't send the ${cents}, because this payment has only ${left} left to refund: after you answer, use Paid another way on Stuck States for what it still shows as owed.`;
      expect(await short(7_000)).toContain(`If it was goodwill, ${cannot("$40.00", "$30.00")} If it repaid this card refund, the app sends only the $15.00 left.`);
      expect(await short(9_000)).toContain(`If it was goodwill, ${cannot("$40.00", "$10.00")} If it repaid this card refund, ${cannot("$15.00", "$10.00")}`);
      expect(await short(6_000)).toContain("If it was goodwill, the app then sends $40.00.");
    });

    it("MUTATION: where the payment has nothing left for it, Stuck States does not list it, so it says who can close it and asks for no answer there", async () => {
      evidence([ownRow()], [byHand("re_hand")], 10_000);
      const { message } = await failure();
      expect(message).toContain("The app has sent nothing of the $40.00 this card refund is for, and can't: this payment has nothing left to refund for it. So Stuck States does not list this card refund, and you can't answer for it there.");
      expect(message).toContain("then tell whoever looks after the site, who can close it.");
      expect(message).not.toMatch(/goodwill|Paid another way/);
    });

    it("MUTATION: a replaced payment's refund whose charge paid another debt is promised no money: the row says what to do", async () => {
      const superseded = ownRow({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentId: "payment-test", paymentTransactionId: "transaction-test", paymentTransaction: { id: "transaction-test", paymentId: "payment-test", amountCents: 4_000, refundedAmountCents: 1_000 } });
      const checking = { ...both, operation: { ...args.operation, allocationPlan: null as never } };
      const hand = { ...byHand("re_hand"), paymentTransactionId: "transaction-other" };
      lists({ pi_other: [onOther("re_hand", { amount: 2_500, created: made })] });
      evidence([superseded], [hand, ledgerRow("re_early", { amountCents: 1_000, stripeCreatedAt: new Date(made * 1000 - 5_000) })]);
      expect((await failure(checking)).message).toContain("the app then sends $30.00");
      // Nobody can tell from the card refunds recorded where that $10.00 went.
      evidence([superseded], [hand]);
      const { message } = await failure(checking);
      expect(message).toContain("If it was goodwill, the app may not be able to send it: once you answer, do what this card refund says on Stuck States.");
      expect(message).not.toContain("then sends");
    });

    it("says nothing is sent where it repaid all of this one", async () => {
      evidence([ownRow()], [byHand("re_hand", 4_000)]);
      expect((await failure()).message).toContain("If it repaid this card refund, the app sends nothing and closes it.");
    });

    it("MUTATION: keeps the advice to count everything where others hold the row too, and asks about the hand-made one", async () => {
      evidence([paidTwice, ownRow()], [recorded("re_marked"), recorded("re_app"), byHand("re_hand")]);
      const own = { metadata: { ...cardRefundOperationRefundMetadata(paidTwice), [REFUND_SLICE_KEY_METADATA]: "paid_row_transaction-other_4000" } };
      lists({ pi_test: [refund({ id: "re_hand", amount: 2_500, created: made })], pi_other: [onOther("re_marked"), onOther("re_app", own)] });
      const { message } = await failure(both);
      expect([refundsToCheckIn(message).sort(), unexplainedRefundsIn(message), heldOnRefundsBeyondDebts(message)]).toEqual([["re_app", "re_hand"], ["re_hand"], true]);
      expect(message).toContain("Count everything the member has had back");
      expect(message).toContain("Stripe refund re_hand is $25.00, made on 30 Jun 2026. This card refund is for $40.00, and the member may still be owed some or all of it.");
      expect(message).not.toContain("the app then sends");
      expect(dashboardAnswerTable.create).toHaveBeenCalledTimes(1);
    });

    it("MUTATION: one made before the release that asks holds nothing, by the marker's second", async () => {
      evidence([ownRow()], [byHand("re_hand")]);
      const finished = (seconds: number) => migrationHistory.mockResolvedValueOnce([{ present: true }]).mockResolvedValueOnce([{ finished_at: new Date(seconds * 1000 + 999) }]);
      finished(made + 1);
      await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
      finished(made);
      expect(await failure()).toBeInstanceOf(RefundsBeyondDebtsBeforeResendError);
      // The marker never finished here: none can be shown to be new.
      const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      migrationHistory.mockResolvedValueOnce([{ present: true }]).mockResolvedValueOnce([]);
      await expect(checkCardRefundResend(args)).resolves.toEqual(args.plan);
      expect(logged).toHaveBeenCalledExactlyOnceWith({ migration: "20270115150000_card_refund_unexplained_hold_cutoff" }, expect.stringContaining("no card refund is held"));
      logged.mockRestore();
    });
  });

  it("does not say a refund the app made was made outside it", async () => {
    lists({ pi_other: [onOther("re_marked"), onOther("re_app", { metadata: { ...cardRefundOperationRefundMetadata(paidTwice), [REFUND_SLICE_KEY_METADATA]: "paid_row_transaction-other_4000" } })] });
    const checked = checkCardRefundResend(both);
    await expect(checked).rejects.toMatchObject({ constructor: RefundsBeyondDebtsBeforeResendError, stripeRefundIds: ["re_app"] });
    await expect(checked).rejects.not.toThrow("Made outside the app");
  });

  it("MUTATION: an uncaptured charge, and one that is not a card's, are not listed", async () => {
    const uncaptured = { ...captured("transaction-other", "pi_other"), status: PaymentStatus.FAILED };
    const bank = { ...captured("transaction-bank", null), source: PaymentSource.INTERNET_BANKING };
    await expect(checkCardRefundResend({ ...args, transactions: [...args.transactions, uncaptured, bank] })).resolves.toEqual(args.plan);
    expect(list).toHaveBeenCalledExactlyOnceWith("pi_test", expect.anything());
    expect(transaction).not.toHaveBeenCalled();
  });

  describe("a charge Stripe cannot list", () => {
    const cannotList = (intent: string, failure: Error) =>
      list.mockImplementation(async (asked: string) => {
        if (asked === intent) throw failure;
        return [];
      });
    const missing = (message = "No such payment_intent: 'pi_other'") => Object.assign(new Error(message), { type: "StripeInvalidRequestError", code: "resource_missing" });
    const failureOf = async (transactions = both.transactions) => (await checkCardRefundResend({ ...both, transactions }).then(() => null, (reason: unknown) => reason)) as Error;
    const causeOf = (error: unknown) => unretryableRecoveryCause({ type: "REFUND_BOOKING_MODIFICATION" }, error);

    it("MUTATION: another charge, for now, is a retry that sends nothing: it names that charge, not the row's own", async () => {
      cannotList("pi_other", new Error("read timeout"));
      const error = await failureOf();
      expect(error).toBeInstanceOf(OtherCardChargeUnreadError);
      expect(error).not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
      expect(error.message).toContain("another card charge of this payment, pi_other,");
      expect(error.message).toContain("Stripe said: read timeout. If the app has stopped trying, look at the refunds on pi_other in the Stripe dashboard first.");
      expect(await causeOf(error)).toBeNull();
      expect(transaction).not.toHaveBeenCalled();
    });

    it.each(["No such payment_intent: 'pi_other'", "No such payment_intent: 'pi_other'; a similar object exists in live mode, but a test mode key was used to make this request."])("MUTATION: another charge Stripe does not have stops the row at once, in its own words: %s", async (said) => {
      cannotList("pi_other", missing(said));
      const error = await failureOf();
      expect(await causeOf(error)).toBe(error.message);
      expect(error.message).toContain("Look for pi_other in the Stripe dashboard, in live and test mode.");
      expect(error.message).not.toContain("If the app has stopped trying");
      // Nothing was asked of Stripe, so it must not read as a refund Stripe may have made.
      expect(lastErrorSuggestsStripeMayHaveRefunded(error.message)).toBe(false);
    });

    it("MUTATION: the row's own charge fails as it always has, and is tried again", async () => {
      const failure = missing("No such payment_intent: 'pi_test'");
      cannotList("pi_test", failure);
      const error = await failureOf();
      expect(error).toBe(failure);
      expect(await causeOf(error)).toBeNull();
    });
  });

  it("MUTATION: reads no other charge once the row's own charge shows every slice made", async () => {
    lists({ pi_test: [refund({ metadata: { [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(args.stripeKeyPrefix, args.plan[0]!) } })], pi_other: [dashboard] });
    await expect(checkCardRefundResend(both)).resolves.toEqual([{ ...args.plan[0], madeRefundId: "re_test" }]);
    expect(list).toHaveBeenCalledExactlyOnceWith("pi_test", expect.anything());
    // One reading, the slice evidence's: the debts are not read for a row that sends nothing.
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "canceled"])("takes no lock where the only refund Stripe lists has %s", async (status) => {
    lists({ pi_other: [onOther("re_app", { status })] });
    await expect(checkCardRefundResend(both)).resolves.toEqual(args.plan);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("MUTATION: sends where the ledger reads the refund as failed, however Stripe's stale list shows it", async () => {
    evidence([paidTwice, ownRow()], [recorded("re_marked"), recorded("re_app", { status: "failed" })]);
    await expect(checkCardRefundResend(both)).resolves.toEqual(args.plan);
  });

  it("MUTATION: a refund the app knows and Stripe does not list is no cover", async () => {
    lists({ pi_other: [onOther("re_marked")] });
    await expect(checkCardRefundResend(both)).resolves.toEqual(args.plan);
  });

  it("sends nothing, and holds nothing, where the payment cannot be read", async () => {
    paymentFindUnique.mockResolvedValue(null);
    const checked = checkCardRefundResend(both);
    await expect(checked).rejects.toThrow("could not read the payment (INV-PAY-186)");
    await expect(checked).rejects.not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("MUTATION: gives the rule the row's plan as this run knows it: a row that stores none is held only while its charge has money left to refund", async () => {
    const chargeRefunded = (refundedAmountCents: number) => evidence([paidTwice, ownRow({
      type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentId: "payment-test", paymentTransactionId: "transaction-test",
      paymentTransaction: { paymentId: "payment-test", amountCents: 4000, refundedAmountCents },
    })], [recorded("re_marked"), recorded("re_app"), ...(refundedAmountCents ? [ledgerRow("re_whole")] : [])]);
    const planless = { ...both, operation: { ...args.operation, allocationPlan: null } };
    chargeRefunded(4000);
    await expect(checkCardRefundResend(planless)).resolves.toEqual(args.plan);
    chargeRefunded(0);
    await expect(checkCardRefundResend(planless)).rejects.toMatchObject({ stripeRefundIds: ["re_app"] });
  });

  describe("a cancellation of the booking since", () => {
    const cancelledAt = new Date("2026-07-01T06:00:00.000Z");
    const snapshot = (policyKeptCents: number) => ({ ledger: { keptCents: policyKeptCents, policyKeptCents } });
    it.each([
      ["kept nothing had counted what is left over, so this debt is sent", snapshot(0), false],
      ["kept part of the money exempts nothing", snapshot(3000), true],
      ["left no figures the app can read exempts nothing", { ledger: "lost" }, true],
      ["left no record at all exempts nothing", null, true],
    ])("that %s", async (_what, stored, holds) => {
      cancelledFindFirst.mockResolvedValue({ occurredAt: cancelledAt, snapshot: stored });
      const checked = checkCardRefundResend(both);
      if (holds) await expect(checked).rejects.toBeInstanceOf(RefundsBeyondDebtsBeforeResendError);
      else await expect(checked).resolves.toEqual(args.plan);
      expect(cancelledFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ bookingId: "booking-test", type: "CANCELLED" }) }));
    });
  });
});

/*
  #4858 (`INV-PAY-145`): a superseded intent's refund with no stored plan is sized on its charge's
  ledger, so another door's refund on that charge since the row was raised counts as its progress.
  Were that refund to fail later, it would be owed on a row of its own while this row re-sized with
  its headroom back. The runner holds the row instead, by the rule "Try the card again" refuses a
  re-arm by (`foreignRefundsSizingSupersededRow`): the owed figure's attribution, read from the
  ledger, against Stripe's listing of the charge.
*/
describe("a plan-less superseded row sized on another refund holds (#4858)", () => {
  const raised = new Date("2026-06-20T10:00:00.400Z");
  const superseded = {
    id: "superseded-row",
    type: "REFUND_SUPERSEDED_PAYMENT" as const,
    status: "PROCESSING",
    paymentId: "payment-test",
    bookingId: "booking-test",
    idempotencyKey: "payment_recovery_cancel_transaction-test_pi_test",
    stripeKeyPrefix: null,
    allocationPlan: null,
    amountCents: 6000,
    paymentTransactionId: "transaction-test",
    createdAt: raised,
    succeededAt: null,
  };
  const ownMetadata = cardRefundOperationRefundMetadata(superseded);
  const otherDoor = { bookingId: "booking-test", reason: "date_change_price_decrease" }; // An edit's inline refund (review F2).
  const madeAfter = new Date("2026-06-21T00:00:00.000Z");
  const ledgerRefund = (id: string, overrides: Record<string, unknown> = {}) => ({
    stripeRefundId: id, paymentTransactionId: "transaction-test", amountCents: 2000, status: "succeeded", createdAt: madeAfter, stripeCreatedAt: madeAfter, ...overrides,
  });
  const listed = (id: string, metadata: Record<string, string>) => refund({ id, amount: 2000, metadata, created: Math.floor(madeAfter.getTime() / 1000) });
  const paymentWith = (refunds: unknown[], recoveryOperations: unknown[] = [superseded]) =>
    paymentFindUnique.mockResolvedValue({ dashboardRefundAnswers: [], recoveryOperations, refunds });

  beforeEach(() => {
    paymentFindUnique.mockReset().mockResolvedValue({ recoveryOperations: [], refunds: [], dashboardRefundAnswers: [] });
  });

  it("MUTATION: another door's counted refund on its charge since it was raised holds it, with that refund named, on the outside-app hold's path", async () => {
    paymentWith([ledgerRefund("re_other")]);
    const held = holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [listed("re_other", otherDoor)] });
    await expect(held).rejects.toBeInstanceOf(AnotherRefundSizesSupersededRowError);
    await expect(held).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    await expect(held).rejects.toMatchObject({ stripeRefundIds: ["re_other"], message: expect.stringContaining("#4858") });
    expect(paymentFindUnique).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: "payment-test" } }));
  });

  it("MUTATION: a counted refund on its charge that Stripe did not list holds it: the app cannot show it is the row's own", async () => {
    paymentWith([ledgerRefund("re_unlisted")]);
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [] })).rejects.toMatchObject({ stripeRefundIds: ["re_unlisted"] });
  });

  it("MUTATION: not held while every refund attributed to it is its own request's", async () => {
    paymentWith([ledgerRefund("re_own")]);
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [listed("re_own", ownMetadata)] })).resolves.toBeUndefined();
  });

  it("MUTATION: not held, and nothing read, for a row with a stored plan: its slices are sent as written", async () => {
    paymentWith([ledgerRefund("re_other")]);
    const planned = { ...superseded, allocationPlan: [{ paymentTransactionId: "transaction-test", amountCents: 6000 }] };
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: planned, listed: [listed("re_other", otherDoor)] })).resolves.toBeUndefined();
    expect(paymentFindUnique).not.toHaveBeenCalled();
  });

  it("MUTATION: not held for another door's refund Stripe made before the row was raised", async () => {
    const before = new Date("2026-06-20T09:59:59.000Z");
    paymentWith([ledgerRefund("re_before", { createdAt: before, stripeCreatedAt: before })]);
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [listed("re_before", otherDoor)] })).resolves.toBeUndefined();
  });

  it("not held for another door's refund matched to a slice: a row that marked it owes it, not this one", async () => {
    const marking = {
      ...superseded,
      id: "cancellation-row",
      type: "REFUND_BOOKING_MODIFICATION",
      status: "SUCCEEDED",
      idempotencyKey: "booking_cancel_refund_recovery_booking-test",
      allocationPlan: [{ paymentTransactionId: "transaction-test", amountCents: 2000, madeRefundId: "re_marked" }],
      amountCents: 2000,
      createdAt: madeAfter,
      succeededAt: madeAfter,
    };
    paymentWith([ledgerRefund("re_marked")], [superseded, marking]);
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [listed("re_marked", otherDoor)] })).resolves.toBeUndefined();
  });

  it.each(["failed", "canceled"])("not held for another door's refund the ledger reads %s: it no longer counts", async (status) => {
    paymentWith([ledgerRefund("re_other", { status })]);
    await expect(holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [listed("re_other", otherDoor)] })).resolves.toBeUndefined();
  });

  it("a booking modification's refund with no plan is not the superseded runner's: nothing read", async () => {
    await expect(
      holdSupersededRowSizedOnAnotherRefund({ operation: { ...superseded, type: "REFUND_BOOKING_MODIFICATION" }, listed: [] }),
    ).resolves.toBeUndefined();
    expect(paymentFindUnique).not.toHaveBeenCalled();
  });

  it("fails closed (a retry, not a hold) if the payment cannot be read", async () => {
    paymentFindUnique.mockResolvedValue(null);
    const read = holdSupersededRowSizedOnAnotherRefund({ operation: superseded, listed: [] });
    await expect(read).rejects.toThrow("could not read the payment");
    await expect(read).rejects.not.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
  });

  it("the preflight hands back what Stripe listed on each charge it read, an empty list included", async () => {
    const second = { paymentTransactionId: "transaction-second", amountCents: 2000 };
    const other = refund({ id: "re_app", metadata: otherDoor });
    list.mockImplementation(async (intent) => (intent === "pi_test" ? [other] : []));
    paymentWith([]);
    const result = await preflightCardRefundResend({
      ...args,
      plan: [...args.plan, second],
      transactions: [...args.transactions, captured("transaction-second", "pi_second")],
    });
    expect(result.plan).toEqual([...args.plan, second]);
    expect([...result.listedByTransaction]).toEqual([["transaction-test", [other]], ["transaction-second", []]]);
  });
});
