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
  task: { paymentId: "payment-1", lateCaptureApprovalIntentId: "pi_late" },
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

  it("control: nothing held, the whole capture is planned on its own charge", async () => {
    mocks.readCardPlanHeldBack.mockResolvedValueOnce(heldBack(0, 0));
    await expect(plan()).resolves.toMatchObject({ kind: "late-capture-refund", allocation: [{ paymentTransactionId: "txn-late", amountCents: 5_000 }] });
  });
});
