// ALP-1006, ALP-1012 (`INV-PAY-130`, `INV-SSOT`): the one settle of a pre-persisted door's card refund row after its
// inline attempt - every pre-persisted door's. Closed only when every slice was made, only on
// the plan sent, each slice marked with the refund that made it; a refusal or a throw leaves it owed, with the slices
// made before a throw marked and the error recorded. The writes themselves are the shared pre-persisted helpers'
// (`pre-persisted-refund-close.test.ts`, `pre-persisted-card-refund-refusal.test.ts`); the doors' whole paths run on
// PostgreSQL in `appeal-card-refund-in-flight-cap.realdb.test.ts`, `door-card-refund-attribution.realdb.test.ts` and
// `door-card-refund-attribution-more.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const helpers = vi.hoisted(() => ({
  keepRefused: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
  markAttempt: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
  closeRow: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
  recordError: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
  closeDoorRow: vi.fn(async (lost: { idempotencyKey: string }, close: (key: string) => Promise<boolean>) => close(lost.idempotencyKey)),
  logError: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { client: "root" } }));
vi.mock("@/lib/logger", () => ({ default: { error: helpers.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/refused-card-refund-retry", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refused-card-refund-retry")),
  keepRefusedPrePersistedRefundOwed: helpers.keepRefused,
  markPrePersistedRefundAttempt: helpers.markAttempt,
}));
vi.mock("@/lib/pre-persisted-refund-close", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/pre-persisted-refund-close")),
  closeDoorRow: helpers.closeDoorRow,
  closePrePersistedRefundRow: helpers.closeRow,
  recordPrePersistedRefundInlineError: helpers.recordError,
}));

import {
  buildBookingCancellationRefundIdempotencyKey,
  buildBookingModificationRefundRecoveryIdempotencyKey,
  buildCapacityClaimFailedRefundRecoveryIdempotencyKey,
  buildDuplicateCaptureRefundRecoveryIdempotencyKey,
  buildEditFinancialReviewRefundRecoveryIdempotencyKey,
  buildLateCaptureApprovalRefundRecoveryIdempotencyKey,
  buildPaymentIntentCancelRecoveryIdempotencyKey,
  buildRefundRequestRefundRecoveryIdempotencyKey,
} from "@/lib/payment-recovery-keys";
import logger from "@/lib/logger";
import { inlineCardRefundFailure, settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import { settleRefundRequestCardRefundRow } from "@/lib/refund-request-card-refund";
import { type RefundAttempt, RefusedCardRefundError } from "@/lib/refused-card-refund-retry";
import { isSettledPrePersistedDoorKey, SETTLED_PRE_PERSISTED_DOORS, type SettledPrePersistedDoor } from "@/lib/settled-pre-persisted-doors";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const a = { paymentTransactionId: "txn_a", amountCents: 3000 };
const b = { paymentTransactionId: "txn_b", amountCents: 2000 };
const plan = [a, b];
// ALP-1006 fix round: the settle builds the row's key itself, with the door's own builder.
const key = buildBookingCancellationRefundIdempotencyKey("booking_1");
const root = { client: "root" };
const made = (slice: typeof a) => ({ slice, status: "succeeded", refundId: `re_${slice.paymentTransactionId}`, paymentIntentId: "pi_1" });
const settle = (attempt: RefundAttempt, extra: Partial<Parameters<typeof settlePrePersistedCardRefundRow>[0]> = {}) =>
  settlePrePersistedCardRefundRow({ door: "cancellation", bookingId: "booking_1", rowKeyOf: "booking_1", plan, attempt, format: CLUB_FORMAT_TEST, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  helpers.keepRefused.mockResolvedValue(null);
});

describe("settlePrePersistedCardRefundRow", () => {
  it("every slice made: the row is closed on the plan sent, each slice marked, and nothing else is written", async () => {
    expect(await settle({ refunds: [made(a), made(b)] }, { context: { paymentId: "pay_1" } })).toEqual({ outcome: "made", closed: true, refundId: "re_txn_a" });

    expect(helpers.closeDoorRow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ door: "cancellation", idempotencyKey: key, bookingId: "booking_1", amountCents: 5000, refundId: "re_txn_a", paymentIntentId: "pi_1", context: { paymentId: "pay_1" } }),
      expect.any(Function),
    );
    // MUTATION: closing with no `sentPlan` (an unfenced close) would mark a row a later failure re-planned as paid.
    // MUTATION (#5877 M1, ALP-1006): closing without Stripe's answers leaves the slices unmarked, and a newer appeal's
    // row of the same charge and amount then takes this refund as its own.
    expect(helpers.closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, sentPlan: plan, madeBy: [made(a), made(b)], store: root });
    expect(helpers.markAttempt).not.toHaveBeenCalled();
    expect(helpers.recordError).not.toHaveBeenCalled();
  });

  it("the door's close wrapper runs the marking close on its own store, and its answer is the close's", async () => {
    const tx = { client: "tx" };
    const closeRow = vi.fn(async () => ({ count: 0 }));
    const close = vi.fn(async (write: (store: never) => Promise<boolean>) => write(tx as never));

    expect(await settle({ refunds: [made(a), made(b)] }, { closeRow, close, amountCents: 4900 })).toEqual({ outcome: "made", closed: false, refundId: "re_txn_a" });

    expect(close).toHaveBeenCalledOnce();
    expect(closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, sentPlan: plan, madeBy: [made(a), made(b)], store: tx });
    expect(helpers.closeDoorRow).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 4900 }), expect.any(Function));
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("a slice refused: the row is left owed, re-planned by the shared helper, never closed", async () => {
    const refused = new RefusedCardRefundError("refused", true);
    helpers.keepRefused.mockResolvedValue(refused);
    const attempt = { refunds: [made(a), { ...made(b), status: "failed" }] };

    expect(await settle(attempt)).toEqual({ outcome: "refused", refused });

    expect(helpers.keepRefused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookingId: "booking_1", idempotencyKey: key, plan, attempt }));
    // MUTATION: dropping the refusal's early return closes a row Stripe refused, and "Refunds owed" stops counting it.
    expect(helpers.closeRow).not.toHaveBeenCalled();
    expect(helpers.recordError).not.toHaveBeenCalled();
  });

  it("a slice refused at a door that records refusals (the cancellation): the refusal's message is recorded too", async () => {
    helpers.keepRefused.mockResolvedValue(new RefusedCardRefundError("Stripe refused $20.00", true));
    const recordInlineError = vi.fn(async () => undefined);

    await settle({ refunds: [made(a), { ...made(b), status: "failed" }] }, { recordInlineError, recordRefusal: true });

    expect(recordInlineError).toHaveBeenCalledExactlyOnceWith("Stripe refused $20.00");
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("a throw with nothing refused: the slices made before it are marked and the error recorded; never closed", async () => {
    const error = new Error("stripe down");

    expect(await settle({ error })).toEqual({ outcome: "threw", error, refused: null, message: "stripe down" });

    // MUTATION: dropping the `!refused` guard re-plans a row the refusal just moved a second time.
    expect(helpers.markAttempt).toHaveBeenCalledExactlyOnceWith({ bookingId: "booking_1", idempotencyKey: key, plan, error });
    // ALP-1006: every door records it - the edit used not to.
    expect(helpers.recordError).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, message: "stripe down" });
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("a throw after a refusal: the refusal's re-plan stands, nothing is marked over it, the error is recorded", async () => {
    const refused = new RefusedCardRefundError("refused", true);
    helpers.keepRefused.mockResolvedValue(refused);
    const error = new Error("timed out");

    // ALP-1012: the door reads what threw and the refusal before it from the outcome.
    expect(await settle({ error })).toEqual({ outcome: "threw", error, refused, message: "timed out" });

    expect(helpers.markAttempt).not.toHaveBeenCalled();
    expect(helpers.recordError).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, message: "timed out" });
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });

  it("a failed error record is logged, and the settle still says the attempt threw", async () => {
    helpers.recordError.mockRejectedValueOnce(new Error("database gone"));

    expect(await settle({ error: new Error("stripe down") })).toMatchObject({ outcome: "threw" });
    expect(helpers.logError).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: key }), expect.stringContaining("inline card refund failure"));
  });

  // ALP-1006 fix round (`INV-SSOT`): "Stripe gave no answer is not a refund made" is the settle's rule, for every
  // door - it used to live only in the edit door, and the cancellation and the appeal would have closed the row
  // SUCCEEDED with nothing marked. The row is left open for the runner, whose replay of the same keys Stripe answers.
  it.each(Object.keys(SETTLED_PRE_PERSISTED_DOORS) as SettledPrePersistedDoor[])(
    "MUTATION: %s - an empty answer to a plan it sent is not a refund made: the row is left open, unsettled, nothing written",
    async (door) => {
      expect(await settle({ refunds: [] }, { door })).toEqual({ outcome: "unsettled" });

      expect(helpers.closeDoorRow).not.toHaveBeenCalled();
      expect(helpers.closeRow).not.toHaveBeenCalled();
      expect(helpers.markAttempt).not.toHaveBeenCalled();
      expect(helpers.recordError).not.toHaveBeenCalled();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.objectContaining({ door }), expect.stringContaining("no answer"));
    },
  );

  // ALP-1012: the options the four doors moved onto the settle need, each defaulting to what the first three do.
  it("MUTATION: `untouchedOnly` (the late capture) closes only a row no worker has touched; omitted, the close is plan-fenced only", async () => {
    await settle({ refunds: [made(a), made(b)] }, { untouchedOnly: true });
    expect(helpers.closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, sentPlan: plan, madeBy: [made(a), made(b)], store: root, untouchedOnly: true });

    helpers.closeRow.mockClear();
    await settle({ refunds: [made(a), made(b)] });
    expect(helpers.closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: key, sentPlan: plan, madeBy: [made(a), made(b)], store: root });
  });

  it("MUTATION: `alertOfficers: false` (a door that raises its own failure alert) reaches the refusal's re-plan; omitted, the re-plan alerts", async () => {
    const attempt = { refunds: [made(a), { ...made(b), status: "failed" }] };
    await settle(attempt, { alertOfficers: false });
    expect(helpers.keepRefused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alertOfficers: false }));

    helpers.keepRefused.mockClear();
    await settle(attempt);
    expect(helpers.keepRefused).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ alertOfficers: false }));
  });

  it("MUTATION: `refusalBeforeThrowInMessage` (the capacity race) records the refusal ahead of the throw, as one message", async () => {
    const refused = new RefusedCardRefundError("Stripe refused $20.00.", true);
    helpers.keepRefused.mockResolvedValue(refused);
    const recordInlineError = vi.fn(async () => undefined);
    const error = new Error("timed out");

    expect(await settle({ error }, { recordInlineError, refusalBeforeThrowInMessage: true })).toEqual({
      outcome: "threw", error, refused, message: "Stripe refused $20.00. timed out",
    });
    expect(recordInlineError).toHaveBeenCalledExactlyOnceWith("Stripe refused $20.00. timed out");

    // With no refusal before it, only the throw's own message.
    helpers.keepRefused.mockResolvedValue(null);
    recordInlineError.mockClear();
    await settle({ error }, { recordInlineError, refusalBeforeThrowInMessage: true });
    expect(recordInlineError).toHaveBeenCalledExactlyOnceWith("timed out");
  });

  it("MUTATION: the lost-close alert names the door's own capture when the door names it (the capacity race's plan may lead with another)", async () => {
    await settle({ refunds: [made(a), made(b)] }, { paymentIntentId: "pi_arriving" });
    expect(helpers.closeDoorRow).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_arriving", refundId: "re_txn_a" }), expect.any(Function));
  });

  it("the door's failure: what the attempt threw, else the refusal kept owed, else nothing (made, or no answer)", async () => {
    const error = new Error("stripe down");
    const refused = new RefusedCardRefundError("refused", true);
    expect(inlineCardRefundFailure({ error }, { outcome: "threw", error, refused, message: "stripe down" })).toBe(error);
    expect(inlineCardRefundFailure({ refunds: [made(a)] }, { outcome: "refused", refused })).toBe(refused);
    expect(inlineCardRefundFailure({ refunds: [made(a)] }, { outcome: "made", closed: true, refundId: "re_txn_a" })).toBeNull();
    expect(inlineCardRefundFailure({ refunds: [] }, { outcome: "unsettled" })).toBeNull();
  });

  it("never throws: a write that fails leaves the row open for the runner's replay", async () => {
    helpers.keepRefused.mockRejectedValue(new Error("database gone"));

    await expect(settle({ refunds: [made(a), made(b)] })).resolves.toEqual({ outcome: "unsettled" });
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });
});

// ALP-1006 fix round: the door's close marks because of `door`, the runner marks because the row's key starts with a
// settled door's prefix. The settle takes the id the door's key is built from, never a key, and builds the key with
// that door's own builder - so a door cannot close a row under another door's (or no settled door's) prefix, which
// the runner would then close unmarked. ALP-1012: the key is byte for byte the one the door's enqueue wrote with its
// builder in `payment-recovery-keys.ts` - for the doors keyed by booking and intent, in the builder's own order.
describe("the settle builds each door's row key with the door's own builder", () => {
  const builders: Record<SettledPrePersistedDoor, (rowKeyOf: string, bookingId: string) => string> = {
    "refund-request": (requestId) => buildRefundRequestRefundRecoveryIdempotencyKey(requestId),
    cancellation: (bookingId) => buildBookingCancellationRefundIdempotencyKey(bookingId),
    "booking-modification": (modificationId) => buildBookingModificationRefundRecoveryIdempotencyKey(modificationId),
    "edit-review": (taskId) => buildEditFinancialReviewRefundRecoveryIdempotencyKey(taskId),
    "duplicate-capture": (paymentIntentId, bookingId) => buildDuplicateCaptureRefundRecoveryIdempotencyKey(bookingId, paymentIntentId),
    "capacity-race": (paymentIntentId, bookingId) => buildCapacityClaimFailedRefundRecoveryIdempotencyKey(bookingId, paymentIntentId),
    "late-capture-approval": (paymentIntentId) => buildLateCaptureApprovalRefundRecoveryIdempotencyKey(paymentIntentId),
  };

  it.each(Object.keys(builders) as SettledPrePersistedDoor[])("MUTATION: %s - the key closed is the door's own, and one the runner marks", async (door) => {
    await settle({ refunds: [made(a), made(b)] }, { door, rowKeyOf: "row_1" });

    const built = builders[door]("row_1", "booking_1");
    expect(SETTLED_PRE_PERSISTED_DOORS[door].rowKey("row_1", "booking_1")).toBe(built);
    expect(built.startsWith(SETTLED_PRE_PERSISTED_DOORS[door].prefix)).toBe(true);
    expect(isSettledPrePersistedDoorKey(built)).toBe(true);
    expect(helpers.closeDoorRow).toHaveBeenCalledWith(expect.objectContaining({ door, idempotencyKey: built }), expect.any(Function));
    expect(helpers.closeRow).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: built }));
  });

  it("a key cannot be handed to the settle: only the id its door's builder takes", () => {
    // @ts-expect-error - the settle builds the key; a door cannot pass one under another prefix.
    void (() => settlePrePersistedCardRefundRow({ door: "cancellation", bookingId: "b", idempotencyKey: "duplicate_capture_b_pi", plan, attempt: { refunds: [] }, format: CLUB_FORMAT_TEST }));
    // ALP-1012: every pre-persisted door is settled; a recovery row of no door's (cancelling an intent) is not.
    expect(isSettledPrePersistedDoorKey(buildPaymentIntentCancelRecoveryIdempotencyKey("txn_1", "pi_1"))).toBe(false);
  });
});

describe("settleRefundRequestCardRefundRow", () => {
  it("settles the request's own row as the refund appeal door, marking each slice on close", async () => {
    await settleRefundRequestCardRefundRow({ bookingId: "booking_1", refundRequestId: "request_1", plan, attempt: { refunds: [made(a), made(b)] }, format: CLUB_FORMAT_TEST });

    const appealKey = buildRefundRequestRefundRecoveryIdempotencyKey("request_1");
    expect(helpers.closeDoorRow).toHaveBeenCalledWith(
      expect.objectContaining({ door: "refund-request", idempotencyKey: appealKey, context: { refundRequestId: "request_1" } }),
      expect.any(Function),
    );
    expect(helpers.closeRow).toHaveBeenCalledExactlyOnceWith({ idempotencyKey: appealKey, sentPlan: plan, madeBy: [made(a), made(b)], store: root });
  });

  it("MUTATION (ALP-1006 fix round): an empty answer leaves the appeal's row open for the runner, never closed", async () => {
    await settleRefundRequestCardRefundRow({ bookingId: "booking_1", refundRequestId: "request_1", plan, attempt: { refunds: [] }, format: CLUB_FORMAT_TEST });

    expect(helpers.closeDoorRow).not.toHaveBeenCalled();
    expect(helpers.closeRow).not.toHaveBeenCalled();
  });
});
