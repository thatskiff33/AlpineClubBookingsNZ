/**
 * ALP-1047 review: the late capture's approval refuses before its claim when the capture's charge has no free cents
 * (`planLateCaptureApprovalRefund`). Which sentence it gives depends on what holds the charge: cash open card refund
 * rows owe (never refundable from here, so the treasurer) or a replaced capture's own refund still in flight, which
 * clears itself (#5171's hand-back sentence, `INV-SSOT`). The PostgreSQL side is
 * `late-capture-approval-refund-race.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readCardPlanHeldBack: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")), readCardPlanHeldBack: mocks.readCardPlanHeldBack }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: vi.fn(async () => undefined),
}));

import { unrowedReservedCentsByTransaction } from "@/lib/card-plan-held-back";
import { buildLateCaptureRefundStripeKeyPrefix } from "@/lib/payment-recovery-keys";
import {
  LATE_CAPTURE_APPROVAL_OWED_TO_ANOTHER_REFUND_MESSAGE,
  planLateCaptureApprovalRefund,
} from "@/lib/late-capture-refund-approval";
import { SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE } from "@/lib/manual-refund-task-settlement-refusal";

const CAPTURE = {
  id: "txn-late", paymentId: "payment-1", kind: "MODIFICATION", source: "STRIPE", status: "SUCCEEDED",
  amountCents: 5_000, refundedAmountCents: 0, stripePaymentIntentId: "pi_late",
  createdAt: new Date("2026-06-01T00:00:00.000Z"), insertionSeq: 2,
};
const store = {
  paymentTransaction: { findUnique: vi.fn(async () => CAPTURE) },
  paymentRefund: { findMany: vi.fn(async () => []) },
};
const heldBack = (superseded: number, owed: number) => ({
  superseded: { byTransaction: new Map(superseded ? [["txn-late", superseded]] : []), totalCents: superseded },
  byTransaction: new Map([["txn-late", superseded + owed]]),
  owedHeldCents: owed,
});
const plan = () => planLateCaptureApprovalRefund({
  task: { bookingId: "booking-1", paymentId: "payment-1", lateCaptureApprovalIntentId: "pi_late" },
  amountCents: 5_000,
  store: store as never,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the approval's refusal names what holds the capture's charge (ALP-1047 review)", () => {
  it("a replaced capture's own refund alone: the hand-back's 'try again once it completes' sentence", async () => {
    mocks.readCardPlanHeldBack.mockResolvedValueOnce(heldBack(5_000, 0));
    // MUTATION: drop the superseded branch and this answers the "never from here" sentence instead.
    await expect(plan()).rejects.toMatchObject({ status: 409, message: SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE });
  });

  it("cash an open card refund row owes: the treasurer sentence", async () => {
    mocks.readCardPlanHeldBack.mockResolvedValueOnce(heldBack(0, 1_000));
    await expect(plan()).rejects.toMatchObject({ status: 409, message: LATE_CAPTURE_APPROVAL_OWED_TO_ANOTHER_REFUND_MESSAGE });
  });

  it("both, where the owed cash alone already blocks it: the treasurer sentence", async () => {
    mocks.readCardPlanHeldBack.mockResolvedValueOnce(heldBack(2_000, 1_000));
    await expect(plan()).rejects.toMatchObject({ status: 409, message: LATE_CAPTURE_APPROVAL_OWED_TO_ANOTHER_REFUND_MESSAGE });
  });

  // ALP-1054 review (M-F1): the webhooks' automatic refund of this capture is this same refund under the same Stripe key
  // prefix. Its open reservation is not another door's cash, so the treasurer can still approve it.
  it("MUTATION: an open reservation of the webhooks' own refund of this capture does not refuse its approval", async () => {
    const ownPrefix = buildLateCaptureRefundStripeKeyPrefix("booking-1", "pi_late");
    const reservations = [{ stripeKey: `${ownPrefix}_txn-late_5000`, paymentTransactionId: "txn-late", amountCents: 5_000 }];
    // The hold-back's own rule over that reservation, past the prefix the approval passes as its own sender's.
    mocks.readCardPlanHeldBack.mockImplementationOnce(async (_store: unknown, _paymentId: string, sizedOn?: { ownSenderKeyPrefix?: string }) => {
      const byTransaction = unrowedReservedCentsByTransaction(reservations, sizedOn?.ownSenderKeyPrefix ? [sizedOn.ownSenderKeyPrefix] : []);
      return { superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction, owedHeldCents: byTransaction.get("txn-late") ?? 0 };
    });
    // MUTATION: pass no own-sender prefix from `planLateCaptureApprovalRefund` and this refuses with the treasurer sentence.
    await expect(plan()).resolves.toMatchObject({ kind: "late-capture-refund", allocation: [{ paymentTransactionId: "txn-late", amountCents: 5_000 }] });
  });

  it("control: nothing held, the whole capture is planned on its own charge", async () => {
    mocks.readCardPlanHeldBack.mockResolvedValueOnce(heldBack(0, 0));
    await expect(plan()).resolves.toMatchObject({ kind: "late-capture-refund", allocation: [{ paymentTransactionId: "txn-late", amountCents: 5_000 }] });
  });
});
