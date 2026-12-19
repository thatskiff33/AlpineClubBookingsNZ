// ALP-921 (`INV-PAY-130`): an approved appeal's card refund row, written with the claim, settled after the inline
// attempt. Closed only when every slice was made, and only on the plan sent; a refusal or a throw leaves it owed,
// with the slices made before a throw marked and the error recorded. The writes themselves are the shared
// pre-persisted helpers' (`pre-persisted-refund-close.test.ts`, `pre-persisted-card-refund-refusal.test.ts`); the
// door's whole path runs on PostgreSQL in `appeal-card-refund-in-flight-cap.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const helpers = vi.hoisted(() => ({
  keepRefused: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
  markAttempt: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
  closeRow: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
  recordError: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
  closeDoorRow: vi.fn(async (lost: { idempotencyKey: string }, close: (key: string) => Promise<boolean>) => close(lost.idempotencyKey)),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/refused-card-refund-retry", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refused-card-refund-retry")),
  keepRefusedPrePersistedRefundOwed: helpers.keepRefused,
  markPrePersistedRefundAttempt: helpers.markAttempt,
}));
vi.mock("@/lib/pre-persisted-refund-close", () => ({
  closeDoorRow: helpers.closeDoorRow,
  closePrePersistedRefundRow: helpers.closeRow,
  recordPrePersistedRefundInlineError: helpers.recordError,
}));

import { buildRefundRequestRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { settleRefundRequestCardRefundRow } from "@/lib/refund-request-card-refund";
import { RefusedCardRefundError } from "@/lib/refused-card-refund-retry";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const a = { paymentTransactionId: "txn_a", amountCents: 3000 };
const b = { paymentTransactionId: "txn_b", amountCents: 2000 };
const plan = [a, b];
const key = buildRefundRequestRefundRecoveryIdempotencyKey("request_1");
const made = (slice: typeof a) => ({ slice, status: "succeeded", refundId: `re_${slice.paymentTransactionId}`, paymentIntentId: "pi_1" });
const settle = (attempt: Parameters<typeof settleRefundRequestCardRefundRow>[0]["attempt"]) =>
  settleRefundRequestCardRefundRow({ bookingId: "booking_1", refundRequestId: "request_1", plan, attempt, format: CLUB_FORMAT_TEST });

beforeEach(() => {
  vi.clearAllMocks();
  helpers.keepRefused.mockResolvedValue(null);
});

describe("settleRefundRequestCardRefundRow", () => {
  it("every slice made: the request's own row is closed on the plan sent, and nothing else is written", async () => {
    await settle({ refunds: [made(a), made(b)] });

    expect(helpers.closeDoorRow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ door: "refund-request", idempotencyKey: key, bookingId: "booking_1", amountCents: 5000, refundId: "re_txn_a", paymentIntentId: "pi_1" }),
      expect.any(Function),
    );
    // MUTATION: closing with no `sentPlan` (an unfenced close) would mark a row a later failure re-planned as paid.
    // MUTATION (#5877 M1): closing without Stripe's answers leaves the slices unmarked, and a newer appeal's row of the
    // same charge and amount then takes this refund as its own.
    expect(helpers.closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, sentPlan: plan, madeBy: [made(a), made(b)] });
    expect(helpers.markAttempt).not.toHaveBeenCalled();
    expect(helpers.recordError).not.toHaveBeenCalled();
  });

  it("a slice refused: the row is left owed, re-planned by the shared helper, never closed", async () => {
    helpers.keepRefused.mockResolvedValue(new RefusedCardRefundError("refused", true));
    const attempt = { refunds: [made(a), { ...made(b), status: "failed" }] };

    await settle(attempt);

    expect(helpers.keepRefused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookingId: "booking_1", idempotencyKey: key, plan, attempt }));
    // MUTATION: dropping the refusal's early return closes a row Stripe refused, and "Refunds owed" stops counting it.
    expect(helpers.closeRow).not.toHaveBeenCalled();
    expect(helpers.recordError).not.toHaveBeenCalled();
  });

  it("a throw with nothing refused: the slices made before it are marked and the error recorded; never closed", async () => {
    const error = new Error("stripe down");

    await settle({ error });

    // MUTATION: dropping the `!refused` guard re-plans a row the refusal just moved a second time.
    expect(helpers.markAttempt).toHaveBeenCalledExactlyOnceWith({ bookingId: "booking_1", idempotencyKey: key, plan, error });
    expect(helpers.recordError).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, message: "stripe down" });
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("a throw after a refusal: the refusal's re-plan stands, nothing is marked over it, the error is recorded", async () => {
    helpers.keepRefused.mockResolvedValue(new RefusedCardRefundError("refused", true));

    await settle({ error: new Error("timed out") });

    expect(helpers.markAttempt).not.toHaveBeenCalled();
    expect(helpers.recordError).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, message: "timed out" });
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("never throws: a write that fails leaves the row open for the runner's replay", async () => {
    helpers.keepRefused.mockRejectedValue(new Error("database gone"));

    await expect(settle({ refunds: [made(a), made(b)] })).resolves.toBeUndefined();
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });
});
