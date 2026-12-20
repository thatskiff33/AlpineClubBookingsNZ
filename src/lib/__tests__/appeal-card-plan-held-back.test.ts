/**
 * ALP-1024 (`INV-PAY-118`, `INV-PAY-150`): what an approved appeal's card plan leaves alone on each charge - a live
 * superseded capture's hold-back plus what open card refund rows still owe out of the charge (a plan-less row placed
 * where the runner will derive it), capped at what it holds. The realdb proof is
 * `door-card-refund-attribution-more.realdb.test.ts` (the duplicate capture's door).
 */
import { describe, expect, it } from "vitest";

import { cardPlanHeldBackByTransaction } from "@/lib/card-plan-held-back";
import { type CardRefundOperationRow } from "@/lib/open-card-refund-owed";
import { planCardRefundFromLedger } from "@/lib/payment-transactions";
import { supersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";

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

const owedPayment = (recoveryOperations: CardRefundOperationRow[], amountCents = 55_000) => ({
  status: "SUCCEEDED" as const,
  amountCents,
  refundedAmountCents: 0,
  recoveryOperations,
  refunds: [],
});

/** The pure figure with no superseded hold-back, the shape most cases need. */
const heldFor = (recoveryOperations: CardRefundOperationRow[], charges: Parameters<typeof cardPlanHeldBackByTransaction>[0]["charges"], superseded = new Map<string, number>()) =>
  cardPlanHeldBackByTransaction({ supersededByTransaction: superseded, payment: owedPayment(recoveryOperations, charges.reduce((sum, row) => sum + row.amountCents, 0)), charges });

/** An open row owing `cents` out of one charge, by its stored plan. */
const owing = (id: string, transactionId: string, cents: number, createdMinute = 10) =>
  row({ id, idempotencyKey: `refund_request_refund_${id}`, amountCents: cents, createdAt: new Date(at.getTime() + createdMinute * 60_000), allocationPlan: [{ paymentTransactionId: transactionId, amountCents: cents }] });

describe("cardPlanHeldBackByTransaction (ALP-1024)", () => {
  it("the duplicate capture's in-flight refund holds its charge: an equal appeal plans onto the first charge", () => {
    const first = charge("txn-first", 40_000, 0);
    const duplicate = charge("txn-dup", 15_000, 5);
    const doorRow = row({ amountCents: 15_000, allocationPlan: [{ paymentTransactionId: "txn-dup", amountCents: 15_000 }] });
    const held = heldFor([doorRow], [first, duplicate]);
    expect(Object.fromEntries(held)).toEqual({ "txn-dup": 15_000 });
    // Newest first, the plan would otherwise take the duplicate the door's row is already sending back.
    expect(planCardRefundFromLedger([first, duplicate], 15_000).slices).toEqual([{ paymentTransactionId: "txn-dup", amountCents: 15_000 }]);
    expect(planCardRefundFromLedger([first, duplicate], 15_000, held).slices).toEqual([{ paymentTransactionId: "txn-first", amountCents: 15_000 }]);
  });

  it("sums both parts on a charge, capped at what the charge still holds", () => {
    const charges = [charge("txn-a", 10_000, 0, 2_000)];
    expect(heldFor([owing("op-1", "txn-a", 6_000)], charges, new Map([["txn-a", 5_000]])).get("txn-a")).toBe(8_000);
    expect(heldFor([owing("op-1", "txn-a", 2_000)], charges, new Map([["txn-a", 1_000]])).get("txn-a")).toBe(3_000);
  });

  it("keeps a superseded hold-back on a charge no open row names, and a slice naming no charge holds nothing", () => {
    const held = heldFor([owing("op-1", "txn-gone", 9_000)], [charge("txn-a", 10_000, 0)], new Map([["txn-s", 4_000]]));
    expect(Object.fromEntries(held)).toEqual({ "txn-s": 4_000 });
  });

  it("review F1: two open rows owing out of one charge hold their sum, and the appeal plans around both", () => {
    // Older charge B holds $200, newer charge A $300. A cancellation row owes $100 and an edit row $150, both out of A.
    const chargeB = charge("txn-b", 20_000, 0);
    const chargeA = charge("txn-a", 30_000, 5);
    const cancellation = row({ id: "op-cancel", idempotencyKey: "booking_cancellation_refund_b1", amountCents: 10_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 10_000 }] });
    const edit = row({ id: "op-edit", idempotencyKey: "booking_modification_refund_m1", amountCents: 15_000, createdAt: new Date(at.getTime() + 60_000), allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 15_000 }] });
    const held = heldFor([cancellation, edit], [chargeB, chargeA]);
    expect(Object.fromEntries(held)).toEqual({ "txn-a": 25_000 });
    // A $250 appeal takes the $50 of A nobody owes, then $200 of B.
    expect(planCardRefundFromLedger([chargeB, chargeA], 25_000, held).slices).toEqual([
      { paymentTransactionId: "txn-a", amountCents: 5_000 },
      { paymentTransactionId: "txn-b", amountCents: 20_000 },
    ]);
  });

  it("review F2: a plan-less open row is held where the runner will derive it, newest charge first", () => {
    // A $150 row with no stored plan yet: the runner will plan it onto newer charge A ($300). A $300 appeal planned
    // onto all of A would leave one of the two refused by the journal (`C1_source_cap`); it takes $150 of A and B's $200.
    const chargeB = charge("txn-b", 20_000, 0);
    const chargeA = charge("txn-a", 30_000, 5);
    const planless = row({ id: "op-planless", idempotencyKey: "booking_modification_refund_m2", amountCents: 15_000 });
    const held = heldFor([planless], [chargeB, chargeA]);
    expect(Object.fromEntries(held)).toEqual({ "txn-a": 15_000 });
    expect(planCardRefundFromLedger([chargeB, chargeA], 30_000, held).slices).toEqual([
      { paymentTransactionId: "txn-a", amountCents: 15_000 },
      { paymentTransactionId: "txn-b", amountCents: 15_000 },
    ]);
  });

  it("review F2: plan-less rows are placed in turn, after the superseded hold-back, as the runner sizes each", () => {
    // A ($300, newest) is $250 superseded-owned: the first $100 row lands $50 on A and $50 on B, the second $120 on B.
    const chargeB = charge("txn-b", 20_000, 0);
    const chargeA = charge("txn-a", 30_000, 5);
    const first = row({ id: "op-1", idempotencyKey: "booking_modification_refund_m3", amountCents: 10_000 });
    const second = row({ id: "op-2", idempotencyKey: "booking_modification_refund_m4", amountCents: 12_000, createdAt: new Date(at.getTime() + 60_000) });
    const held = heldFor([second, first], [chargeB, chargeA], new Map([["txn-a", 25_000]]));
    expect(Object.fromEntries(held)).toEqual({ "txn-a": 30_000, "txn-b": 17_000 });
  });

  it("money re-review R1: a plan-less row is placed after what stored plans owe, not onto a charge they will empty", () => {
    // Charges C ($100, oldest), B ($200) and A ($300, newest). An in-flight door's stored plan owes all of A, and a
    // plan-less row owes $150. Once the door sends, the runner derives that row onto B: placed on A instead, B would
    // be left unheld, a $150 appeal would plan all of it there, and B would be promised $300 against $200.
    const chargeC = charge("txn-c", 10_000, 0);
    const chargeB = charge("txn-b", 20_000, 5);
    const chargeA = charge("txn-a", 30_000, 10);
    const charges = [chargeC, chargeB, chargeA];
    const door = row({ id: "op-door", amountCents: 30_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 30_000 }] });
    const planless = row({ id: "op-planless", idempotencyKey: "booking_modification_refund_m5", amountCents: 15_000, createdAt: new Date(at.getTime() + 60_000) });
    const held = heldFor([door, planless], charges);
    // MUTATION: start the placement from the superseded hold-back alone and B is unheld (`{ "txn-a": 30_000 }`).
    expect(Object.fromEntries(held)).toEqual({ "txn-a": 30_000, "txn-b": 15_000 });
    // The $150 appeal takes the $50 of B nobody owes, then C's $100.
    expect(planCardRefundFromLedger(charges, 15_000, held).slices).toEqual([
      { paymentTransactionId: "txn-b", amountCents: 5_000 },
      { paymentTransactionId: "txn-c", amountCents: 10_000 },
    ]);
  });

  it("a superseded intent's own row is held back once, by the superseded-capture hold-back alone", () => {
    const superseded = charge("txn-s", 6_000, 3);
    const charges = [charge("txn-a", 40_000, 0), superseded];
    const r = row({ id: "op-r", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_txn-s", amountCents: 6_000, paymentTransactionId: "txn-s" });
    const heldBack = supersededCaptureHeldBack({ owning: [{ ...r, paymentId: "pay-1", type: "REFUND_SUPERSEDED_PAYMENT" }], owedAgainByIntent: new Map() }, charges);
    expect(heldBack.byTransaction.get("txn-s")).toBe(6_000);
    const held = cardPlanHeldBackByTransaction({ supersededByTransaction: heldBack.byTransaction, payment: owedPayment([r]), charges });
    expect(Object.fromEntries(held)).toEqual({ "txn-s": 6_000 });
  });

  it("a superseded capture's refund owed again is in both readings: the charge's cap holds it once", () => {
    // R refunded all $60.00 of the superseded charge, then Stripe failed that refund later: $60.00 is back on the
    // charge, owed again by its own failed-later row, which the superseded reading counts too (`owedAgainByIntent`).
    const superseded = charge("txn-s", 6_000, 3);
    const charges = [charge("txn-a", 40_000, 0), superseded];
    const owedAgain = row({ id: "op-again", idempotencyKey: "card_refund_failed_later_re_s", status: "FAILED", amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-s", amountCents: 6_000 }] });
    const heldBack = supersededCaptureHeldBack({ owning: [], owedAgainByIntent: new Map([["pi_txn-s", 6_000]]) }, charges);
    expect(heldBack.byTransaction.get("txn-s")).toBe(6_000);
    expect(Object.fromEntries(heldFor([owedAgain], charges))).toEqual({ "txn-s": 6_000 });
    expect(Object.fromEntries(cardPlanHeldBackByTransaction({ supersededByTransaction: heldBack.byTransaction, payment: owedPayment([owedAgain]), charges }))).toEqual({ "txn-s": 6_000 });
  });
});
