/**
 * ALP-1024 (`INV-PAY-118`, `INV-PAY-150`): what an approved appeal's card plan leaves alone on each charge - a live
 * superseded capture's hold-back plus what open card refund rows still owe out of the charge, capped at what it holds.
 * The realdb proof is `door-card-refund-attribution-more.realdb.test.ts` (the duplicate capture's door).
 */
import { describe, expect, it } from "vitest";

import { appealCardPlanHeldBackByTransaction } from "@/lib/edit-refund-hand-back";
import { type CardRefundOperationRow } from "@/lib/open-card-refund-owed";
import { openCardRefundOwedByTransaction } from "@/lib/open-card-refund-owed-by-charge";
import { planCardRefundFromLedger } from "@/lib/payment-transactions";
import { supersededCaptureHeldBack, type SupersededHoldBackCharge } from "@/lib/superseded-capture-hold-back";

const at = new Date(Date.UTC(2026, 5, 20));

function charge(id: string, amountCents: number, createdMinute: number, refundedAmountCents = 0) {
  return {
    id,
    paymentId: "pay-1",
    status: "SUCCEEDED" as const,
    stripePaymentIntentId: `pi_${id}`,
    amountCents,
    refundedAmountCents,
    source: "STRIPE" as const,
    createdAt: new Date(at.getTime() + createdMinute * 60_000),
    insertionSeq: createdMinute,
  };
}

function row(overrides: Partial<CardRefundOperationRow>): CardRefundOperationRow {
  return {
    id: "op",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "PENDING",
    idempotencyKey: "duplicate_capture_b1_pi_dup",
    amountCents: 0,
    allocationPlan: null,
    paymentTransactionId: null,
    createdAt: at,
    succeededAt: null,
    ...overrides,
  };
}

const owedPayment = (recoveryOperations: CardRefundOperationRow[]) => ({
  status: "SUCCEEDED" as const,
  amountCents: 55_000,
  refundedAmountCents: 0,
  recoveryOperations,
  refunds: [],
});

describe("appealCardPlanHeldBackByTransaction (ALP-1024)", () => {
  it("the duplicate capture's in-flight refund holds its charge: an equal appeal plans onto the first charge", () => {
    const first = charge("txn-first", 40_000, 0);
    const duplicate = charge("txn-dup", 15_000, 5);
    const doorRow = row({ amountCents: 15_000, allocationPlan: [{ paymentTransactionId: "txn-dup", amountCents: 15_000 }] });
    const held = appealCardPlanHeldBackByTransaction(new Map(), openCardRefundOwedByTransaction(owedPayment([doorRow])), [first, duplicate]);
    expect(Object.fromEntries(held)).toEqual({ "txn-dup": 15_000 });
    // Newest first, the plan would otherwise take the duplicate the door's row is already sending back.
    expect(planCardRefundFromLedger([first, duplicate], 15_000).slices).toEqual([{ paymentTransactionId: "txn-dup", amountCents: 15_000 }]);
    expect(planCardRefundFromLedger([first, duplicate], 15_000, held).slices).toEqual([{ paymentTransactionId: "txn-first", amountCents: 15_000 }]);
  });

  it("sums both parts on a charge, capped at what the charge still holds", () => {
    const charges = [charge("txn-a", 10_000, 0, 2_000)];
    const held = appealCardPlanHeldBackByTransaction(new Map([["txn-a", 5_000]]), new Map([["txn-a", 6_000]]), charges);
    expect(held.get("txn-a")).toBe(8_000);
    expect(appealCardPlanHeldBackByTransaction(new Map([["txn-a", 1_000]]), new Map([["txn-a", 2_000]]), charges).get("txn-a")).toBe(3_000);
  });

  it("keeps a superseded hold-back on a charge no open row names, and a slice naming no charge holds nothing", () => {
    const held = appealCardPlanHeldBackByTransaction(new Map([["txn-s", 4_000]]), new Map([["txn-gone", 9_000]]), [charge("txn-a", 10_000, 0)]);
    expect(Object.fromEntries(held)).toEqual({ "txn-s": 4_000 });
  });

  it("a superseded intent's own row is held back once, by the superseded-capture hold-back alone", () => {
    const superseded = charge("txn-s", 6_000, 3);
    const charges: SupersededHoldBackCharge[] = [charge("txn-a", 40_000, 0), superseded];
    const r = row({ id: "op-r", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_txn-s", amountCents: 6_000, paymentTransactionId: "txn-s" });
    const heldBack = supersededCaptureHeldBack({ owning: [{ ...r, paymentId: "pay-1", type: "REFUND_SUPERSEDED_PAYMENT" }], owedAgainByIntent: new Map() }, charges);
    expect(heldBack.byTransaction.get("txn-s")).toBe(6_000);
    const held = appealCardPlanHeldBackByTransaction(heldBack.byTransaction, openCardRefundOwedByTransaction(owedPayment([r])), charges);
    expect(Object.fromEntries(held)).toEqual({ "txn-s": 6_000 });
  });

  it("a superseded capture's refund owed again is in both readings: the charge's cap holds it once", () => {
    // R refunded all $60.00 of the superseded charge, then Stripe failed that refund later: $60.00 is back on the
    // charge, owed again by its own failed-later row, which the superseded reading counts too (`owedAgainByIntent`).
    const superseded = charge("txn-s", 6_000, 3);
    const charges: SupersededHoldBackCharge[] = [charge("txn-a", 40_000, 0), superseded];
    const owedAgain = row({ id: "op-again", idempotencyKey: "card_refund_failed_later_re_s", status: "FAILED", amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-s", amountCents: 6_000 }] });
    const heldBack = supersededCaptureHeldBack({ owning: [], owedAgainByIntent: new Map([["pi_txn-s", 6_000]]) }, charges);
    const open = openCardRefundOwedByTransaction(owedPayment([owedAgain]));
    expect([heldBack.byTransaction.get("txn-s"), open.get("txn-s")]).toEqual([6_000, 6_000]);
    expect(Object.fromEntries(appealCardPlanHeldBackByTransaction(heldBack.byTransaction, open, charges))).toEqual({ "txn-s": 6_000 });
  });
});
