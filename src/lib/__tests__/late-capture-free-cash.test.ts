/**
 * ALP-1051 (`INV-PAY-178`): the late capture's free-cash read, against a mocked database. A redelivery whose slice key
 * already holds an open refund reservation (the first attempt claimed the slice and may have been answered by Stripe)
 * skips the check, so the refund is re-sent under that key and finishes; with no reservation the check runs and a
 * slice over cash another row owes does not fit. The webhook's wiring is `late-capture-own-charge-refund-dispute.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  findCharge: vi.fn(),
  reservationOpen: vi.fn(),
  readHeldBack: vi.fn(),
  lockPayment: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $executeRaw: mocks.executeRaw, paymentTransaction: { findUniqueOrThrow: mocks.findCharge } }),
  },
}));
vi.mock("@/lib/member-money", () => ({ isRefundReservationOpen: mocks.reservationOpen }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")),
  readCardPlanHeldBack: mocks.readHeldBack,
}));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: mocks.lockPayment,
}));

import { unrowedReservedCentsByTransaction } from "@/lib/card-plan-held-back";
import { lateCaptureSliceFitsFreeCash } from "@/lib/late-capture-free-cash";

const SLICE = { paymentTransactionId: "txn-late", amountCents: 5000 };
/** The sender's Stripe key prefix, and the slice's key under it (`refundSliceStripeIdempotencyKey`). */
const PREFIX = "late_cancel_refund_booking-1_pi_late";
const KEY = `${PREFIX}_txn-late_5000`;
const CHARGE = {
  id: "txn-late", paymentId: "payment-1", kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 5000,
  refundedAmountCents: 0, stripePaymentIntentId: "pi_late", createdAt: new Date("2026-06-30T00:00:00.000Z"), insertionSeq: 1,
};
/** Another door's open card refund row owes 2000 of the charge. */
const OWED_ELSEWHERE = { byTransaction: new Map([["txn-late", 2000]]) };

describe("lateCaptureSliceFitsFreeCash (ALP-1051)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findCharge.mockResolvedValue(CHARGE);
    mocks.readHeldBack.mockResolvedValue(OWED_ELSEWHERE);
  });

  it("a replay whose Stripe key holds an open reservation skips the check: it fits, though another row now owes on the charge", async () => {
    mocks.reservationOpen.mockResolvedValue(true);

    await expect(lateCaptureSliceFitsFreeCash("payment-1", SLICE, PREFIX)).resolves.toBe(true);

    expect(mocks.reservationOpen).toHaveBeenCalledWith(expect.anything(), KEY);
    expect(mocks.readHeldBack).not.toHaveBeenCalled();
    expect(mocks.findCharge).not.toHaveBeenCalled();
  });

  it("with no reservation the check runs, under lock(1) then the Payment row, and a slice over owed cash does not fit", async () => {
    mocks.reservationOpen.mockResolvedValue(false);

    await expect(lateCaptureSliceFitsFreeCash("payment-1", SLICE, PREFIX)).resolves.toBe(false);

    expect(mocks.executeRaw).toHaveBeenCalled();
    expect(mocks.lockPayment).toHaveBeenCalledWith(expect.anything(), "payment-1");
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockPayment.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.readHeldBack).toHaveBeenCalledWith(expect.anything(), "payment-1", { ownSenderKeyPrefix: PREFIX });
  });

  it("with no reservation and nothing owed elsewhere, the slice fits", async () => {
    mocks.reservationOpen.mockResolvedValue(false);
    mocks.readHeldBack.mockResolvedValue({ byTransaction: new Map() });

    await expect(lateCaptureSliceFitsFreeCash("payment-1", SLICE, PREFIX)).resolves.toBe(true);
    expect(mocks.readHeldBack).toHaveBeenCalled();
  });

  // ALP-1054 review (C-F3): a stale key of this same sender (an earlier attempt for another amount, which the
  // reservation step releases as SUPERSEDED_KEY) is not another door's cash; another sender's reservation still is.
  it("MUTATION: a stale reservation under the sender's own prefix for another amount is not counted against the slice", async () => {
    mocks.reservationOpen.mockResolvedValue(false);
    const reservations = [{ stripeKey: `${PREFIX}_txn-late_4000`, paymentTransactionId: "txn-late", amountCents: 4000 }];
    // The hold-back's own rule over these reservations, past the prefix the check passes as its own sender's.
    mocks.readHeldBack.mockImplementation(async (_tx: unknown, _paymentId: string, sizedOn?: { ownSenderKeyPrefix?: string }) => ({
      byTransaction: unrowedReservedCentsByTransaction(reservations, sizedOn?.ownSenderKeyPrefix ? [sizedOn.ownSenderKeyPrefix] : []),
    }));

    // MUTATION: pass no own-sender prefix from `lateCaptureSliceFitsFreeCash` and the stale 4000 holds the charge.
    await expect(lateCaptureSliceFitsFreeCash("payment-1", SLICE, PREFIX)).resolves.toBe(true);
    // Control: the same reservation under another sender's prefix is held back, and the slice does not fit.
    await expect(lateCaptureSliceFitsFreeCash("payment-1", SLICE, "late_cancel_refund_repair_booking-1")).resolves.toBe(false);
  });
});
