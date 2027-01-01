/**
 * ALP-1024, ALP-1033 (`INV-PAY-118`, `INV-PAY-150`): what a new card plan leaves alone on each charge - a live
 * superseded capture's hold-back plus what open card refund rows still owe out of the charge (a plan-less row placed
 * where the runner will derive it), capped at what it holds. The realdb proofs are in
 * `door-card-refund-attribution-more.realdb.test.ts`: an appeal beside the duplicate capture's door, then a
 * cancellation, an edit, an edit review and the runner. ALP-1054 adds what a refund with no row has reserved and not
 * recorded (`late-capture-in-flight-hold-back.realdb.test.ts`).
 */
import { describe, expect, it } from "vitest";

import { cardPlanHeldBack, cardPlanHeldBackByTransaction, cardPlanHeldBackCents, readCardPlanHeldBack, readUnrowedReservedCentsOnCharge, unrowedReservedCentsByTransaction } from "@/lib/card-plan-held-back";
import { type CardRefundOperationRow } from "@/lib/open-card-refund-owed";
import { cardRefundOwedBesideSupersededHeldBack, NO_SUPERSEDED_HELD_BACK } from "@/lib/open-card-refund-owed-by-charge";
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
  dashboardRefundAnswers: [],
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

// #5535 (`INV-PAY-176`): a match undone after its row closed. The dashboard refund took that cash out of the charge the
// row's slice names, so what the debt will be paid from is on the payment's other charges.
describe("cardPlanHeldBackByTransaction: a match undone after its card refund closed", () => {
  const undone = (transactionId: string, cents: number) =>
    row({
      id: "op-undone",
      idempotencyKey: "card_refund_still_owed_answer-ans1",
      amountCents: cents,
      allocationPlan: [{ paymentTransactionId: transactionId, amountCents: cents, undoneRefundId: "re_dash" }],
    });
  const older = charge("txn-older", 20_000, 0);

  it("MUTATION: holds the debt on the charges that still have cash, so a cancellation never plans it as free", () => {
    const emptied = charge("txn-emptied", 10_000, 5, 10_000);
    const held = heldFor([undone("txn-emptied", 10_000)], [older, emptied]);
    // MUTATION: place nothing beyond the slice's own charge and nothing of the older charge is held: $200 is then planned back while $100 is owed.
    expect(Object.fromEntries(held)).toEqual({ "txn-emptied": 0, "txn-older": 10_000 });
    expect(planCardRefundFromLedger([older, emptied], 20_000, held).plannedAmountCents).toBe(10_000);
  });

  it("holds each cent once: its own charge as far as that charge covers it, the rest elsewhere", () => {
    const partly = charge("txn-partly", 10_000, 5, 7_000);
    expect(Object.fromEntries(heldFor([undone("txn-partly", 8_000)], [older, partly]))).toEqual({ "txn-partly": 3_000, "txn-older": 5_000 });
    const covers = charge("txn-covers", 10_000, 5, 2_000);
    expect(Object.fromEntries(heldFor([undone("txn-covers", 8_000)], [older, covers]))).toEqual({ "txn-covers": 8_000 });
  });

  // $120.00 came in by bank transfer and $80.00 by card; the dashboard refund took all the card charge. $80.00 is owed.
  it("MUTATION: what its own charge cannot take is held on the bank transfers, so a 50% cancellation is sized on $40.00", () => {
    const bank = { ...charge("txn-bank", 12_000, 0), source: "INTERNET_BANKING" as const, stripePaymentIntentId: null };
    const emptied = charge("txn-emptied", 8_000, 5, 8_000);
    const superseded = { byTransaction: new Map<string, number>(), totalCents: 0 };
    const held = cardPlanHeldBack({ superseded, payment: owedPayment([undone("txn-emptied", 8_000)], 20_000), charges: [bank, emptied] });
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-emptied": 0, "txn-bank": 8_000 });
    // MUTATION: hold nothing on the bank transfer and this reads 0: 50% of $120.00 beside the $80.00 owed is $140.00, not $100.00.
    expect(20_000 - 8_000 - cardPlanHeldBackCents(held)).toBe(4_000);
    // In the order its close takes them: a bank transfer first, never past its own cash, then the oldest card charge, and
    // a late capture's, the newest, last of all. A transfer that was never paid holds nothing.
    const older = charge("txn-older", 5_000, 1);
    const late = charge("txn-late", 5_000, 10);
    expect(Object.fromEntries(heldFor([undone("txn-emptied", 8_000)], [bank, older, emptied, late]))).toEqual({ "txn-emptied": 0, "txn-bank": 8_000 });
    const spent = { ...bank, refundedAmountCents: 10_000 };
    expect(Object.fromEntries(heldFor([undone("txn-emptied", 8_000)], [spent, older, emptied, late]))).toEqual({ "txn-emptied": 0, "txn-bank": 2_000, "txn-older": 5_000, "txn-late": 1_000 });
    const unpaid = { ...bank, id: "txn-unpaid", status: "PENDING" as const, insertionSeq: 9 };
    expect(Object.fromEntries(heldFor([undone("txn-emptied", 8_000)], [{ ...bank, refundedAmountCents: 7_000 }, unpaid, emptied]))).toEqual({ "txn-emptied": 0, "txn-bank": 5_000 });
  });

  it("a plan-less row is placed past it", () => {
    const emptied = charge("txn-emptied", 10_000, 5, 10_000);
    const newest = charge("txn-newest", 12_000, 10);
    const planless = row({ id: "op-planless", idempotencyKey: "booking_modification_refund_m9", amountCents: 6_000 });
    // The $100, paid another way, takes the oldest card charge; the plan-less $60 is sent by card, newest first.
    expect(Object.fromEntries(heldFor([planless, undone("txn-emptied", 10_000)], [older, emptied, newest]))).toEqual({ "txn-emptied": 0, "txn-older": 10_000, "txn-newest": 6_000 });
  });

  // T1 and T2 took $100.00 each; a dashboard refund of $100.00 came out of T1, and an officer said it did not pay the
  // $100.00 still open on T1. A cancellation may send back the $100.00 of T2 only if nobody is owed it.
  const paysNone = { stripeRefundId: "re_dash", answered: true, source: "officer" as const, paymentRecoveryOperationId: null, sliceIndex: null };
  const undoneQuestion = { stripeRefundId: "re_dash", answered: false, source: "undo" as const, paymentRecoveryOperationId: null, sliceIndex: null };
  const setAsideHeld = (over: { answer?: typeof paysNone | typeof undoneQuestion; status?: string; refundCents?: number; onCharge?: string; supersededCents?: number; row?: Partial<CardRefundOperationRow> } = {}) => {
    const refundCents = over.refundCents ?? 10_000;
    const charges = [charge("txn-1", 10_000, 0, refundCents), charge("txn-2", 10_000, 5)];
    const madeAt = new Date(at.getTime() + 20 * 60_000);
    const payment = {
      ...owedPayment([{ ...owing("op-1", "txn-1", 10_000), ...over.row }], 20_000),
      refundedAmountCents: refundCents,
      dashboardRefundAnswers: [over.answer ?? paysNone],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: over.onCharge ?? "txn-1", amountCents: refundCents, status: over.status ?? "succeeded", createdAt: madeAt, stripeCreatedAt: madeAt }],
    };
    return Object.fromEntries(cardPlanHeldBackByTransaction({ supersededByTransaction: new Map(over.supersededCents ? [["txn-1", over.supersededCents]] : []), payment, charges }));
  };

  it.each([["undone while its row is open", undoneQuestion], ["answered as paying none", paysNone]])("MUTATION: a refund %s holds the debt on the payment's other charge", (_label, answer) => {
    expect(setAsideHeld({ answer })).toEqual({ "txn-1": 0, "txn-2": 10_000 });
  });

  it("MUTATION: a $90.00 refund that paid none of the $100.00 leaves $10.00 held on its charge and $90.00 on the other", () => {
    expect(setAsideHeld({ refundCents: 9_000 })).toEqual({ "txn-1": 1_000, "txn-2": 9_000 });
  });

  it("MUTATION: $40.00 of it paid another way, the $60.00 left on a row of its own, raised after the refund, is still held", () => {
    const rest = { idempotencyKey: "card_refund_still_owed_task-1", amountCents: 6_000, createdAt: new Date(at.getTime() + 60 * 60_000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 6_000 }] };
    expect(setAsideHeld({ row: rest })).toEqual({ "txn-1": 0, "txn-2": 6_000 });
  });

  it("MUTATION: holds nothing elsewhere for a refund that failed, one off another charge, or a whole-group refund's row", () => {
    expect(setAsideHeld({ status: "failed" })).toEqual({ "txn-1": 0 });
    expect(setAsideHeld({ onCharge: "txn-other" })).toEqual({ "txn-1": 0 });
    expect(setAsideHeld({ supersededCents: 5_000, row: { idempotencyKey: "group_settlement_refund_recovery_set-1" } })).toEqual({ "txn-1": 5_000 });
  });

  // $200.00 was refunded on the superseded charge, all of it failed later and owed again by two $100.00 rows; then a
  // $100.00 dashboard refund there was recorded as paying neither. $100.00 is left on it, and $200.00 is owed in all.
  it("MUTATION: a superseded refund owed again is placed once, though the superseded hold-back holds it too", () => {
    const charges = [charge("txn-t", 20_000, 0), charge("txn-s", 20_000, 5, 10_000)];
    const again = (id: string) => row({ id, idempotencyKey: `card_refund_failed_later_${id}`, status: "FAILED", amountCents: 10_000, allocationPlan: [{ paymentTransactionId: "txn-s", amountCents: 10_000 }] });
    const madeAt = new Date(at.getTime() + 20 * 60_000);
    const payment = { ...owedPayment([again("re-1"), again("re-2")], 40_000), refundedAmountCents: 10_000, dashboardRefundAnswers: [paysNone],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-s", amountCents: 10_000, status: "succeeded", createdAt: madeAt, stripeCreatedAt: madeAt }] };
    const superseded = supersededCaptureHeldBack({ owning: [], owedAgainByIntent: new Map([["pi_txn-s", 20_000]]) }, charges);
    const held = cardPlanHeldBack({ superseded, payment, charges });
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-s": 10_000, "txn-t": 10_000 });
  });

  // The same charge with one $100.00 superseded refund still to send: that takes all $100.00 left, so the hold-back holds
  // none of the $100.00 owed again beside it, and that debt goes to the other charge.
  it("MUTATION: a superseded refund owed again that the superseded hold-back had no room for is still placed", () => {
    const charges = [charge("txn-t", 20_000, 0), charge("txn-s", 20_000, 5, 10_000)];
    const madeAt = new Date(at.getTime() + 20 * 60_000);
    const payment = { ...owedPayment([row({ id: "re-1", idempotencyKey: "card_refund_failed_later_re-1", status: "FAILED", amountCents: 10_000, allocationPlan: [{ paymentTransactionId: "txn-s", amountCents: 10_000 }] })], 40_000),
      refundedAmountCents: 10_000, dashboardRefundAnswers: [paysNone],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-s", amountCents: 10_000, status: "succeeded", createdAt: madeAt, stripeCreatedAt: madeAt }] };
    const toSend = row({ id: "op-r", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_txn-s", amountCents: 10_000, paymentTransactionId: "txn-s" });
    const superseded = supersededCaptureHeldBack({ owning: [{ ...toSend, paymentId: "pay-1", type: "REFUND_SUPERSEDED_PAYMENT" }], owedAgainByIntent: new Map([["pi_txn-s", 10_000]]) }, charges);
    expect(Object.fromEntries(cardPlanHeldBack({ superseded, payment, charges }).byTransaction)).toEqual({ "txn-s": 10_000, "txn-t": 10_000 });
  });

  it("any other row's plan stays on the charge it names", () => {
    const emptied = charge("txn-emptied", 10_000, 5, 10_000);
    expect(Object.fromEntries(heldFor([owing("op-1", "txn-emptied", 10_000)], [older, emptied]))).toEqual({ "txn-emptied": 0 });
  });
});

describe("cardPlanHeldBack (ALP-1033)", () => {
  const chargeB = charge("txn-b", 20_000, 0);
  const chargeA = charge("txn-a", 30_000, 5);
  const charges = [chargeB, chargeA];
  const superseded = { byTransaction: new Map([["txn-a", 5_000]]), totalCents: 5_000 };

  it("hands a door the superseded hold-back, the merged map and what the map holds beyond it", () => {
    const held = cardPlanHeldBack({ superseded, payment: owedPayment([owing("op-1", "txn-a", 10_000), owing("op-2", "txn-b", 4_000)]), charges });
    expect(held.superseded).toBe(superseded);
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-a": 15_000, "txn-b": 4_000 });
    // MUTATION: sum the map without taking the superseded total off and this reads 19_000, the edit review's caps
    // then counting the superseded hold-back as refundable.
    expect(held.owedHeldCents).toBe(14_000);
  });

  it("counts an overlap the charge's cap swallowed once: the owed part is what the map holds beyond the superseded total", () => {
    // A is all superseded-owned and an open row owes $100 of it again: the cap holds A once, nothing beyond.
    const whole = { byTransaction: new Map([["txn-a", 30_000]]), totalCents: 30_000 };
    const held = cardPlanHeldBack({ superseded: whole, payment: owedPayment([owing("op-1", "txn-a", 10_000)]), charges });
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-a": 30_000 });
    expect(held.owedHeldCents).toBe(0);
  });

  // ALP-1035, ALP-1048: the one figure the edit's refundable cash and a cancellation's refundable base net.
  it("cardPlanHeldBackCents: the superseded total and the owed cash beside it, each cent once", () => {
    const held = cardPlanHeldBack({ superseded, payment: owedPayment([owing("op-1", "txn-a", 10_000), owing("op-2", "txn-b", 4_000)]), charges });
    // MUTATION: drop the owed part and this reads 5_000, a cancellation refunding cash the open rows will send.
    expect(cardPlanHeldBackCents(held)).toBe(19_000);
    // A's superseded $300.00 and an open row owing $100.00 of it again: held once, never $400.00.
    const whole = { byTransaction: new Map([["txn-a", 30_000]]), totalCents: 30_000, owedAgainByTransaction: new Map([["txn-a", 10_000]]) };
    expect(cardPlanHeldBackCents(cardPlanHeldBack({ superseded: whole, payment: owedPayment([owing("op-1", "txn-a", 10_000)]), charges }))).toBe(30_000);
  });

  it("MUTATION (ALP-1230): a refund owed past what its charge can still give is left alone whole, the figure an approval's ceiling nets", () => {
    // The charge took $300 and $250 of it has gone back since; $80 is still owed out of it, and only $50 is there.
    const short = charge("txn-a", 30_000, 5, 25_000);
    const payment = { ...owedPayment([owing("op-1", "txn-a", 8_000)]), source: "INTERNET_BANKING" as const };
    const held = cardPlanHeldBack({ superseded: { byTransaction: new Map(), totalCents: 0 }, payment, charges: [chargeB, short] });
    expect(held).toMatchObject({ owedHeldCents: 5_000, owedCents: 8_000 });
    expect(cardPlanHeldBackCents(held)).toBe(8_000);
    // Nothing is ever held on a card-only booking, so its charge alone is set aside, as on main.
    expect(cardPlanHeldBackCents(cardPlanHeldBack({ superseded: held.superseded, payment: { ...payment, source: "STRIPE" }, charges: [chargeB, short] }))).toBe(5_000);
    // A refund in flight on another charge is set aside beside it, not replaced by it.
    expect(cardPlanHeldBackCents(cardPlanHeldBack({ superseded: held.superseded, payment, charges: [chargeB, short], inFlightByTransaction: new Map([[chargeB.id, 2_000]]) }))).toBe(10_000);
    expect(cardRefundOwedBesideSupersededHeldBack(payment, NO_SUPERSEDED_HELD_BACK)).toBe(8_000);
    // The card plan itself still takes only what is on each charge, and the runner's own row reads the charges alone.
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-a": 5_000 });
    expect(cardPlanHeldBack({ superseded: held.superseded, payment, charges: [chargeB, short], planningOperationId: "op-2" })).not.toHaveProperty("owedCents");
  });

  /** A debt on the first charge, and a refund made by hand in Stripe since, before and after an officer answers for it. */
  const byHand = (source: "STRIPE" | "INTERNET_BANKING", { first, debt, hand, answer }: { first: number; debt: number; hand: number; answer: "waiting" | "repaid" | "paid none" }) => {
    const left = answer === "repaid" && hand < debt ? [{ paymentTransactionId: "first", amountCents: debt - hand }] : [];
    const plan = answer === "repaid" ? [{ paymentTransactionId: "first", amountCents: Math.min(hand, debt), madeRefundId: "re_hand" }, ...left] : [{ paymentTransactionId: "first", amountCents: debt }];
    const payment = {
      ...owedPayment([{ ...owing("op", "first", debt), allocationPlan: plan }], first + 40_000), source, refundedAmountCents: hand,
      refunds: [{ stripeRefundId: "re_hand", paymentTransactionId: "first", amountCents: hand, status: "succeeded", createdAt: new Date(at.getTime() + 900_000), stripeCreatedAt: null }],
      dashboardRefundAnswers: [{ stripeRefundId: "re_hand", answered: answer !== "waiting", source: answer === "waiting" ? "automatic" as const : "officer" as const, paymentRecoveryOperationId: answer === "repaid" ? "op" : null, sliceIndex: answer === "repaid" ? 0 : null }],
    };
    const charges = [charge("first", first, 0, hand), charge("other", 40_000, 5)];
    const mainCents = [...cardPlanHeldBackByTransaction({ supersededByTransaction: new Map(), payment, charges }).values()].reduce((sum, cents) => sum + cents, 0);
    return { mainCents, cents: cardPlanHeldBackCents(cardPlanHeldBack({ superseded: { byTransaction: new Map(), totalCents: 0 }, payment, charges })) };
  };

  it("MUTATION (ALP-1230): over generated debts and hand-made refunds, a card-only booking never has more set aside than main sets aside, before or after either answer", () => {
    let compared = 0;
    for (const first of [10_000, 20_000, 23_457]) for (const debt of [first, first - 2_000, 3_333]) for (const hand of [1, 2_001, 5_000, debt - 1, debt, first]) {
      for (const answer of ["waiting", "repaid", "paid none"] as const) {
        const { cents, mainCents } = byHand("STRIPE", { first, debt, hand, answer });
        expect(cents, JSON.stringify({ first, debt, hand, answer })).toBe(mainCents);
        // A booking also paid by bank has no more set aside either, while nobody has answered.
        if (answer === "waiting") expect(byHand("INTERNET_BANKING", { first, debt, hand, answer }).cents).toBe(mainCents);
        compared += 1;
      }
    }
    expect(compared).toBe(162);
  });

  it("MUTATION (ALP-1230): what a hand-made refund nobody has answered for may have paid is not set aside again; answered 'paid none', the debt is whole", () => {
    // $200 owed out of a $200 charge, $150 of it refunded by hand: $50 is there to send.
    expect(byHand("INTERNET_BANKING", { first: 20_000, debt: 20_000, hand: 15_000, answer: "waiting" }).cents).toBe(5_000);
    expect(byHand("INTERNET_BANKING", { first: 20_000, debt: 20_000, hand: 15_000, answer: "repaid" }).cents).toBe(5_000);
    expect(byHand("INTERNET_BANKING", { first: 20_000, debt: 20_000, hand: 15_000, answer: "paid none" }).cents).toBe(20_000);
  });

  it("a payment that is not there holds the superseded hold-back alone", () => {
    expect(cardPlanHeldBack({ superseded, payment: null, charges: [] })).toEqual({ superseded, byTransaction: superseded.byTransaction, owedHeldCents: 0 });
  });

  describe("the runner's first plan for a row saved without one (`planningOperationId`)", () => {
    const minute = (n: number) => new Date(at.getTime() + n * 60_000);
    const planless = (id: string, cents: number, createdMinute: number) =>
      row({ id, idempotencyKey: `booking_modification_refund_${id}`, amountCents: cents, createdAt: minute(createdMinute) });
    const none = { byTransaction: new Map<string, number>(), totalCents: 0 };

    it("the row never holds its own cash back: its plan lands where a door's plan would have held it", () => {
      const own = planless("op-own", 15_000, 10);
      const asDoor = cardPlanHeldBack({ superseded: none, payment: owedPayment([own]), charges });
      expect(Object.fromEntries(asDoor.byTransaction)).toEqual({ "txn-a": 15_000 });
      // MUTATION: drop `planningOperationId` and the runner holds A's $150 from the very row it is planning.
      const asRunner = cardPlanHeldBack({ superseded: none, payment: owedPayment([own]), charges, planningOperationId: "op-own" });
      expect(Object.fromEntries(asRunner.byTransaction)).toEqual({});
      expect(asRunner.owedHeldCents).toBe(0);
      expect(planCardRefundFromLedger(charges, 15_000, asRunner.byTransaction).slices).toEqual([{ paymentTransactionId: "txn-a", amountCents: 15_000 }]);
    });

    it("leaves alone a stored plan's cash and the plan-less rows raised before it, and nothing for those raised after", () => {
      // The duplicate door's row owes all of A by its stored plan. Plan-less rows: $120 raised first, then the one
      // being planned ($100), then a later $50. The first lands on B ($120 of its $200); the later one holds nothing.
      const door = row({ id: "op-door", amountCents: 30_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 30_000 }] });
      const earlier = planless("op-earlier", 12_000, 10);
      const own = planless("op-own", 10_000, 11);
      const later = planless("op-later", 5_000, 12);
      const held = cardPlanHeldBack({ superseded: none, payment: owedPayment([later, own, door, earlier]), charges, planningOperationId: "op-own" });
      expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-a": 30_000, "txn-b": 12_000 });
      // $80 of B is free: the row is $20 short, so the runner waits (`payment-recovery.ts`) rather than freeze a short plan.
      expect(planCardRefundFromLedger(charges, 10_000, held.byTransaction).plannedAmountCents).toBe(8_000);
      // The later row's turn: the two before it keep their place, so two rows short of cash never wait on each other.
      const laterHeld = cardPlanHeldBack({ superseded: none, payment: owedPayment([later, own, door, earlier]), charges, planningOperationId: "op-later" });
      expect(Object.fromEntries(laterHeld.byTransaction)).toEqual({ "txn-a": 30_000, "txn-b": 20_000 });
    });
  });
});

describe("a card refund in flight with no row (ALP-1054)", () => {
  const reserved = (stripeKey: string, paymentTransactionId: string, amountCents: number) => ({ stripeKey, paymentTransactionId, amountCents });

  it("counts a reservation no open row's Stripe key prefix covers, and leaves out one an open row sends under", () => {
    const held = unrowedReservedCentsByTransaction(
      [
        // The webhooks' automatic late-capture refund: no recovery row.
        reserved("late_cancel_refund_b1_pi_late_txn-late_5000", "txn-late", 5_000),
        // An open appeal row's own slice: what the row owes counts it already.
        reserved("refund_request_r1_txn-a_2000", "txn-a", 2_000),
        // Another appeal whose id the open row's only begins: not that row's key.
        reserved("refund_request_r10_txn-a_1000", "txn-a", 1_000),
      ],
      ["refund_request_r1"],
    );
    expect(Object.fromEntries(held)).toEqual({ "txn-late": 5_000, "txn-a": 1_000 });
    expect(unrowedReservedCentsByTransaction([], ["refund_request_r1"]).size).toBe(0);
  });

  it("holds its charge for a new plan, capped at what the charge still holds, and counts in what the map holds beyond the superseded part", () => {
    const first = charge("txn-first", 40_000, 0);
    const late = charge("txn-late", 5_000, 5);
    const inFlightByTransaction = new Map([["txn-late", 5_000]]);
    const heldBack = cardPlanHeldBack({ superseded: { byTransaction: new Map(), totalCents: 0 }, payment: owedPayment([], 45_000), charges: [first, late], inFlightByTransaction });
    expect(Object.fromEntries(heldBack.byTransaction)).toEqual({ "txn-late": 5_000 });
    expect(heldBack.owedHeldCents).toBe(5_000);
    // The appeal of the failure case: newest first would take the late capture's charge; past the reservation it lands on the first.
    expect(planCardRefundFromLedger([first, late], 2_000, heldBack.byTransaction).slices).toEqual([{ paymentTransactionId: "txn-first", amountCents: 2_000 }]);
    // A reservation beside an open row's owed cents on one charge: their sum, capped at the charge.
    const both = cardPlanHeldBackByTransaction({ supersededByTransaction: new Map(), payment: owedPayment([owing("op-1", "txn-late", 2_000)], 45_000), charges: [first, late], inFlightByTransaction });
    expect(Object.fromEntries(both)).toEqual({ "txn-late": 5_000 });
  });

  it("a plan-less row's derived plan lands past the reservation, as the runner will size it after that refund is recorded", () => {
    const chargeB = charge("txn-b", 20_000, 0);
    const chargeA = charge("txn-a", 30_000, 5);
    const planless = row({ id: "op-planless", idempotencyKey: "booking_modification_refund_m2", amountCents: 15_000 });
    const held = cardPlanHeldBackByTransaction({
      supersededByTransaction: new Map(), payment: owedPayment([planless], 50_000), charges: [chargeB, chargeA], inFlightByTransaction: new Map([["txn-a", 20_000]]),
    });
    // A's $200 in flight, then the plan-less $150 takes A's last $100 and $50 of B.
    expect(Object.fromEntries(held)).toEqual({ "txn-a": 30_000, "txn-b": 5_000 });
  });
});

describe("the asking sender's own reservations (ALP-1054 review M-F1, C-F3)", () => {
  /** A database the hold-back reader reads, holding lock(1), with these open reservations on one late capture's charge. */
  const db = (attemptKeys: Array<[string, number]>, recoveryOperations: CardRefundOperationRow[] = []) => ({
    $queryRaw: async () => [{ held: true }],
    payment: { findUnique: async () => owedPayment(recoveryOperations, 45_000) },
    paymentTransaction: { findMany: async () => [charge("txn-first", 40_000, 0), charge("txn-late", 5_000, 5)] },
    memberMoneyRefundReservation: {
      findMany: async () => attemptKeys.map(([attemptKey, amountCents]) => ({ attemptKey, paymentTransactionId: "txn-late", amountCents })),
    },
    paymentRecoveryOperation: { findMany: async () => [] },
  });
  const superseded = { byTransaction: new Map<string, number>(), totalCents: 0 };
  const own = "late_cancel_refund_b1_pi_late";

  it("MUTATION: leaves out the asking sender's own reservations, and still holds another sender's", async () => {
    // The sender's own slice and a stale key of its own; another capture's sender whose intent id only begins the same.
    const store = db([[`${own}_txn-late_4000`, 4_000], [`${own}_txn-late_3000`, 3_000], ["late_cancel_refund_b1_pi_late2_txn-late_1000", 1_000]]);
    // MUTATION: drop the own-sender prefix from `readUnrowedReservedCents` and the charge is held whole (5000, capped).
    const asked = await readCardPlanHeldBack(store as never, "pay-1", { superseded, ownSenderKeyPrefix: own });
    expect(Object.fromEntries(asked.byTransaction)).toEqual({ "txn-late": 1_000 });
    // Any other door counts them all, capped at what the charge still holds.
    const other = await readCardPlanHeldBack(store as never, "pay-1", { superseded });
    expect(Object.fromEntries(other.byTransaction)).toEqual({ "txn-late": 5_000 });
  });

  // #5997 review F2: what a late capture's hand-back nets off its capture. The capture's own refund in flight counts;
  // an open row's own slice on the same charge (another door's money) does not, nor another charge's reservation.
  // MUTATION: pass the open rows' prefixes as none in `readUnrowedReservedCents` and the row's 2000 is counted too.
  it("#5997: reads one charge's reservations no open row covers", async () => {
    const open = { ...row({ id: "op-edit", idempotencyKey: "edit_review_t1" }), bookingId: "b1", stripeKeyPrefix: "edit_financial_review_refund_t1" };
    const store = db([["edit_financial_review_refund_t1_txn-late_2000", 2_000], [`${own}_txn-late_3000`, 3_000]], [open]);
    expect(await readUnrowedReservedCentsOnCharge(store as never, "pay-1", "txn-late")).toBe(3_000);
    expect(await readUnrowedReservedCentsOnCharge(store as never, "pay-1", "txn-first")).toBe(0);
    expect(await readUnrowedReservedCentsOnCharge({ ...store, payment: { findUnique: async () => null } } as never, "pay-1", "txn-late")).toBe(0);
  });

  it("leaves out an open row's own reservation on the rows the payment's one read holds (review C-F5)", async () => {
    // An open edit review row with nothing planned yet, its slice reserved under its own Stripe key prefix.
    const open = { ...row({ id: "op-edit", idempotencyKey: "edit_review_t1" }), bookingId: "b1", stripeKeyPrefix: "edit_financial_review_refund_t1" };
    const store = db([["edit_financial_review_refund_t1_txn-late_2000", 2_000], [`${own}_txn-late_1000`, 1_000]], [open]);
    const held = await readCardPlanHeldBack(store as never, "pay-1", { superseded });
    expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-late": 1_000 });
  });
});
