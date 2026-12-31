/**
 * #5535 (`INV-PAY-176`): `closedMatchUndo`, the one reading of whether a dashboard-refund match can be undone after its
 * card refund closed, and `dashboardMatchUndoStanding`, the reading for a match on any row. The Undo runs them under its
 * locks (the real-PostgreSQL suites); the list and the email say the second, so the three can never disagree.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { CLOSED_MATCH_NOT_CLOSABLE_AGAIN, MATCH_NOTHING_LEFT, CLOSED_MATCH_NOT_UNDOABLE, MATCH_TOO_LITTLE_LEFT, closedMatchPaidByAnother, closedMatchUndo, dashboardMatchUndoStanding, openMatchUndoRefusal, paysNoneRefusal } from "@/lib/card-refund-closed-match-undo";
import { deadCardRefundStillOwed, deadCardRefundToSettle, paidAnotherWayRefusal, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { planPaidBy } from "@/lib/card-refund-part-repaid";
import { NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { CLUB_FORMAT_TEST as format } from "@/lib/__tests__/support/club-format-fixture";

const RAISED = new Date("2026-06-20T00:00:00.000Z");
const REFUNDED = new Date("2026-06-20T01:00:00.000Z");
const CLOSED = new Date("2026-06-20T02:00:00.000Z");
const LATER = new Date("2026-06-20T03:00:00.000Z");
const NOW = new Date("2026-06-30T00:00:00.000Z");
type Row = DeadCardRefundPayment["recoveryOperations"][number];

const row = (over: Partial<Row> = {}): Row => ({
  id: "op-1", bookingId: "b-1", paymentId: "pay-1", stripeKeyPrefix: null, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", idempotencyKey: "payment_recovery_modification_refund_mod-1", amountCents: 8_000,
  allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }],
  paymentTransactionId: null, paymentTransaction: null, paymentIntentId: "pi_1", createdAt: RAISED, succeededAt: CLOSED, attempts: 1, lastError: null, ...over,
});
/** A 100.00 card payment that gave back `refundedAmountCents`, 80.00 of it the matched dashboard refund. */
const payment = (over: Partial<DeadCardRefundPayment> = {}): DeadCardRefundPayment => ({
  id: "pay-1", bookingId: "b-1", xeroInvoiceId: null, source: "STRIPE", status: "PARTIALLY_REFUNDED",
  amountCents: 20_000, refundedAmountCents: 8_000, additionalAmountCents: 0, additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
  booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
  recoveryOperations: [row()],
  refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED }],
  dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: true, source: "automatic", paymentRecoveryOperationId: "op-1", sliceIndex: 0 }],
  ...over,
} as DeadCardRefundPayment);
const undo = (from: DeadCardRefundPayment, match: { operationId?: string; stripeRefundId?: string } = {}, reservedCents = 0, cameOff: readonly string[] = []) =>
  closedMatchUndo(from, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash", ...match }, { now: NOW, reservedCents, cameOff });
/** A debt whose refund Stripe failed after its row closed: the member never got that money back. */
const failedLaterRow = () => row({ id: "op-9", idempotencyKey: "card_refund_failed_later_re_gone", status: "PENDING", succeededAt: null, amountCents: 2_000,
  allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2_000 }] });

describe("undoing a match after its card refund closed", () => {
  it("owes exactly the slice again, on a row named by the answer, and the closed row says its debt moved", () => {
    expect(undo(payment())).toEqual({
      refusal: null,
      amountCents: 8_000,
      closedPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, owedAgain: true }],
      owedSlices: [{ paymentTransactionId: "txn-1", amountCents: 8_000, undoneRefundId: "re_dash", owedSince: RAISED.toISOString(), madeByOperationId: "op-1" }],
      idempotencyKey: "card_refund_still_owed_answer-ans1",
      paidBy: null,
    });
  });

  it("MUTATION: keeps the new fields through the plan parser, which refuses a malformed one", () => {
    const plan = [{ paymentTransactionId: "txn-1", amountCents: 1, owedAgain: true }, { paymentTransactionId: "txn-1", amountCents: 1, undoneRefundId: "re_dash", owedSince: "2026-06-20T00:00:00.000Z", ownRefundIds: ["re_own"] }];
    expect(parseRefundAllocationPlan(plan)).toEqual(plan);
    expect(parseRefundAllocationPlan([{ ...plan[0], owedAgain: "yes" }])).toBeNull();
    expect(parseRefundAllocationPlan([{ ...plan[1], undoneRefundId: "" }])).toBeNull();
    expect(parseRefundAllocationPlan([{ ...plan[1], owedSince: "soon" }])).toBeNull();
    expect(parseRefundAllocationPlan([{ ...plan[1], ownRefundIds: [""] }])).toBeNull();
  });

  it("MUTATION: only the matched slice of several moves", () => {
    const other = { paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_app" };
    const two = payment({
      refundedAmountCents: 11_000,
      recoveryOperations: [row({ amountCents: 11_000, allocationPlan: [other, { paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }] })],
      refunds: [...payment().refunds, { stripeRefundId: "re_app", paymentTransactionId: "txn-1", amountCents: 3_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED }],
    });
    expect(undo(two)).toMatchObject({ amountCents: 8_000, closedPlan: [other, { paymentTransactionId: "txn-1", amountCents: 8_000, owedAgain: true }] });
  });

  it("MUTATION: a debt undone a second time still counts from when it was first raised", () => {
    const again = row({ createdAt: CLOSED, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash", owedSince: RAISED.toISOString() }] });
    expect(undo(payment({ recoveryOperations: [again] }))).toMatchObject({ owedSlices: [{ owedSince: RAISED.toISOString() }] });
  });

  // The app sent its own refund and lost the reply; a dashboard refund was matched; then ours turned up (#5535 review).
  it("MUTATION: refuses, naming it, when another refund paid the closed row as well; one there is a question about does not", () => {
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED };
    const both = payment({ refundedAmountCents: 16_000, amountCents: 30_000, refunds: [...payment().refunds, own] as DeadCardRefundPayment["refunds"] });
    expect(undo(both)).toEqual({ refusal: closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: false }) });
    const said = closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: false });
    expect(said).toContain("One refund can pay only one card refund: if another match names it too, count it for one of them.");
    expect(said).not.toMatch(/paid back twice|Resolved/);
    const asked = [...both.dashboardRefundAnswers, { stripeRefundId: "re_own", answered: false, source: "automatic", paymentRecoveryOperationId: null }] as DeadCardRefundPayment["dashboardRefundAnswers"];
    expect(undo({ ...both, dashboardRefundAnswers: asked })).toMatchObject({ refusal: null, amountCents: 8_000 });
    // One made after the row closed paid nothing on it: the Undo goes ahead, and that refund is asked about on the new row.
    const after = { ...own, createdAt: LATER, stripeCreatedAt: LATER };
    expect(undo({ ...both, refunds: [...payment().refunds, after] as DeadCardRefundPayment["refunds"] })).toMatchObject({ refusal: null, amountCents: 8_000 });
  });

  // Two $80.00 debts closed on one charge: ours paid the first, the dashboard refund was matched to the second. Undoing
  // that match lets ours fill either slice, but it had paid the first all along.
  it("MUTATION: goes ahead where the other refund paid an equal debt of its own", () => {
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED };
    const first = row({ id: "op-0", idempotencyKey: "payment_recovery_modification_refund_mod-0", createdAt: new Date(RAISED.getTime() - 60_000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const two = payment({ amountCents: 30_000, refundedAmountCents: 16_000, recoveryOperations: [first, row()], refunds: [...payment().refunds, own] as DeadCardRefundPayment["refunds"] });
    expect(undo(two)).toMatchObject({ refusal: null, amountCents: 8_000 });
  });

  it("MUTATION: refuses, and says why, when the payment has given everything back", () => {
    expect(undo(payment({ amountCents: 8_000 }))).toEqual({ refusal: MATCH_NOTHING_LEFT });
  });

  it("MUTATION: refuses when what the payment holds would owe less than the amount beside its other debts", () => {
    expect(undo(payment({ amountCents: 15_000 }))).toEqual({ refusal: MATCH_TOO_LITTLE_LEFT });
    // Another open debt already takes most of what is left.
    const other = row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", status: "PENDING", succeededAt: null, amountCents: 9_000,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000 }] });
    expect(undo(payment({ recoveryOperations: [row(), other] }))).toEqual({ refusal: MATCH_TOO_LITTLE_LEFT });
  });

  it("MUTATION: an equal later refund cannot settle the row it left, nor pay the new debt by itself", () => {
    const later = { stripeRefundId: "re_later", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: LATER, stripeCreatedAt: LATER };
    expect(undo(payment({ amountCents: 30_000, refundedAmountCents: 16_000, refunds: [...payment().refunds, later] }))).toMatchObject({ refusal: null, amountCents: 8_000 });
  });

  // A late charge the app is refunding by a task has only a reservation until Stripe answers (#5535 review, K4).
  it("MUTATION: counts a late charge's refund on its way back, which no row here says", () => {
    expect(undo(payment(), {}, 4_000)).toMatchObject({ refusal: null });
    expect(undo(payment(), {}, 4_001)).toEqual({ refusal: MATCH_TOO_LITTLE_LEFT });
  });

  it("MUTATION: refuses while a refund Stripe failed later is on the payment, open or sent: the row raised could never be closed", () => {
    expect(undo(payment({ amountCents: 30_000, recoveryOperations: [row(), failedLaterRow()] }))).toEqual({ refusal: CLOSED_MATCH_NOT_CLOSABLE_AGAIN });
    const sent = { ...failedLaterRow(), status: "SUCCEEDED", succeededAt: LATER } as Row;
    expect(undo(payment({ amountCents: 30_000, recoveryOperations: [row(), sent] }))).toEqual({ refusal: CLOSED_MATCH_NOT_CLOSABLE_AGAIN });
  });

  it("MUTATION: refuses a row that is gone, one the refund does not mark, and a group refund's row", () => {
    expect(undo(payment(), { operationId: "op-gone" })).toEqual({ refusal: CLOSED_MATCH_NOT_UNDOABLE });
    expect(undo(payment(), { stripeRefundId: "re_other" })).toEqual({ refusal: CLOSED_MATCH_NOT_UNDOABLE });
    expect(undo(payment({ recoveryOperations: [row({ idempotencyKey: "group_settlement_refund_recovery_set-1" })] }))).toEqual({ refusal: CLOSED_MATCH_NOT_UNDOABLE });
  });
});

// #5535 review, M2: D and E owe $80.00 each. D closed on a dashboard refund meant for something else, E was paid by bank.
describe("the app's own refund, recorded after an equal debt had closed without it", () => {
  const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: LATER, stripeCreatedAt: REFUNDED };
  const paidByBank = (over: Partial<Row> = {}) => row({ id: "op-0", idempotencyKey: "payment_recovery_modification_refund_mod-0", createdAt: new Date(RAISED.getTime() - 60_000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...over });
  const three = (beside: Row, over: Partial<typeof own> = {}) => payment({ amountCents: 40_000, refundedAmountCents: 16_000, recoveryOperations: [beside, row()], refunds: [{ ...own, ...over }, ...payment().refunds] as DeadCardRefundPayment["refunds"] });

  it("MUTATION: paid this debt, so its Undo is refused and names it: $160.00 is owed and not a third $80.00", () => {
    const { refusal } = undo(three(paidByBank()));
    expect(refusal).toBe(closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: true }));
    // By amount it counts on the debt paid by bank, whose row asks an officer to recover this same $80.00.
    expect(refusal).toContain('listed under "Card refunds paid back twice" for another card refund. If it paid this one, do not ask the member for that money.');
    expect(refusal).toMatch(/If it paid this one, mark the row on that list Resolved and say so in the note\.$/);
    expect(refusal).toContain("if another match names it too, count it for one of them"); // and the member is still owed the other $80.00
  });

  it("MUTATION: open, says the same of that $80.00", () => {
    const open = row({ status: "FAILED", succeededAt: null });
    const said = dashboardMatchUndoStanding({ ...three(paidByBank()), recoveryOperations: [open, paidByBank({ createdAt: LATER })] }, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format });
    expect(said).toMatchObject({ refusal: null, alsoPaidBy: "re_own", alsoPaidLate: false }); // raised after Stripe made that refund, the other debt never reads as paid twice
    const counted = dashboardMatchUndoStanding({ ...three(paidByBank()), recoveryOperations: [open, paidByBank()] }, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format });
    expect(counted).toMatchObject({ refusal: null, alsoPaidBy: "re_own", owedElsewhereCents: 0, alsoPaidLate: true });
  });

  // F, the oldest, is open and paid by its own late refund. Marking ours here would leave the row paid by bank to that one, and F reading $80.00 owed.
  it.each([["closed", row()], ["open", row({ status: "FAILED", succeededAt: null })]])("MUTATION: is refused, the match on a card refund that is %s, where a third equal debt would then read as owed though its own refund paid it", (_, matched) => {
    const f = row({ id: "op-f", idempotencyKey: "payment_recovery_modification_refund_mod-f", status: "FAILED", succeededAt: null, createdAt: new Date(RAISED.getTime() - 120_000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const e = paidByBank({ createdAt: new Date(RAISED.getTime() + 60_000) });
    const base = three(e);
    const held = { ...base, refundedAmountCents: 24_000, recoveryOperations: [f, matched, e], refunds: [...base.refunds, { ...own, stripeRefundId: "re_z", createdAt: new Date(LATER.getTime() + 60_000), stripeCreatedAt: new Date(REFUNDED.getTime() + 60_000) }] } as DeadCardRefundPayment;
    const { refusal } = dashboardMatchUndoStanding(held, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format });
    expect(refusal).toBe(closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: true }));
  });

  // Why neither equal-amount warning says the total the app shows is right: an equal debt on another charge still reads as owed though the
  // match's own refund was meant for it, the app's own refund having paid the match's debt.
  it.each([["closed", row()], ["open", row({ status: "FAILED", succeededAt: null })]])("the other debt of the amount reads as owed, though those two refunds paid both, beside a match whose card refund is %s", (_, matched) => {
    const other = row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-2", amountCents: 8_000 }] });
    const held = payment({ amountCents: 40_000, refundedAmountCents: 16_000, recoveryOperations: [matched, other], refunds: [own, ...payment().refunds] as DeadCardRefundPayment["refunds"] });
    expect(dashboardMatchUndoStanding(held, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format })).toMatchObject(
      matched.succeededAt ? { refusal: closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: false }), equalDebt: true } : { refusal: null, alsoPaidBy: "re_own", owedElsewhereCents: 0, equalDebt: true },
    );
    expect(deadCardRefundToSettle(held, "op-2")?.owed.owedCents).toBe(8_000);
  });

  // The same, the third debt being another slice of this very row.
  it("MUTATION: is refused where another slice of the open row itself would read as owed, its own refund having paid it", () => {
    const slices = [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }, { paymentTransactionId: "txn-1", amountCents: 8_000 }];
    const e = paidByBank({ createdAt: new Date(RAISED.getTime() + 60_000) });
    const base = three(e);
    const held = { ...base, refundedAmountCents: 24_000, recoveryOperations: [row({ status: "FAILED", succeededAt: null, amountCents: 16_000, allocationPlan: slices }), e],
      refunds: [...base.refunds, { ...own, stripeRefundId: "re_z", createdAt: new Date(LATER.getTime() + 60_000), stripeCreatedAt: new Date(REFUNDED.getTime() + 60_000) }] } as DeadCardRefundPayment;
    const { refusal } = dashboardMatchUndoStanding(held, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format });
    expect(refusal).toBe(closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: true }));
  });

  // Its slice's mark, or an officer, says which debt it paid: that $80.00 is spent, and this debt is owed.
  it.each([["still closed on the match", row()], ["open", row({ status: "FAILED", succeededAt: null })]])("MUTATION: does not count for this debt, %s, once a mark says it paid the other one", (_, matched) => {
    const marked = paidByBank({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_own" }] });
    const held = { ...three(marked), recoveryOperations: [marked, matched] };
    if (matched.status === "SUCCEEDED") expect(undo(held)).toMatchObject({ refusal: null, amountCents: 8_000, paidBy: null });
    expect(dashboardMatchUndoStanding(held, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: LATER, reservedCents: 0, cameOff: [], madeByHand: new Set(), format })).toMatchObject({ refusal: null, alsoPaidBy: null });
  });

  it("goes ahead where the equal debt closed on it, or is still open and counts it", () => {
    expect(undo(three(paidByBank(), { createdAt: REFUNDED }))).toMatchObject({ refusal: null, amountCents: 8_000 });
    expect(undo(three(paidByBank({ status: "FAILED", succeededAt: null })))).toMatchObject({ refusal: null, amountCents: 8_000 });
  });
});

// #5535 review, M1: said to pay none of the debts, the refund stops counting on the one it paid by its amount.
describe("a refund an officer says paid none of the debts", () => {
  const debt = (over: Partial<Row> = {}) => row({ status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...over });
  const asked = (over: Partial<DeadCardRefundPayment> = {}) => payment({ recoveryOperations: [debt()],
    dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: false, source: "automatic", paymentRecoveryOperationId: null }], ...over } as Partial<DeadCardRefundPayment>);

  it("MUTATION: is refused where the debt it counts on would leave the list, and only there", () => {
    expect(deadCardRefundToSettle(asked({ amountCents: 8_000 }), "op-1")).toMatchObject({ owed: { owedCents: 0 }, later: [{ stripeRefundId: "re_dash" }] }); // listed, so it can be closed on that refund
    expect(paysNoneRefusal(asked({ amountCents: 8_000 }), "re_dash")).toBe(MATCH_NOTHING_LEFT);
    expect(paysNoneRefusal(asked({ amountCents: 11_000 }), "re_dash")).toBeNull();
    expect(paysNoneRefusal(asked(), "re_dash")).toBeNull();
  });

  it("MUTATION: is allowed where no debt loses anything by it: one no screen shows already, or one the refund never counted on", () => {
    const question = [{ stripeRefundId: "re_dash", answered: false, source: "undo", paymentRecoveryOperationId: null }] as DeadCardRefundPayment["dashboardRefundAnswers"];
    expect(deadCardRefundToSettle(asked({ amountCents: 8_000, dashboardRefundAnswers: question }), "op-1")).toBeNull();
    expect(paysNoneRefusal(asked({ amountCents: 8_000, dashboardRefundAnswers: question }), "re_dash")).toBeNull();
    expect(paysNoneRefusal(asked({ amountCents: 8_000, recoveryOperations: [debt({ amountCents: 7_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_000 }] })] }), "re_dash")).toBeNull();
    expect(paysNoneRefusal(asked({ amountCents: 8_000, recoveryOperations: [debt({ status: "SUCCEEDED", succeededAt: CLOSED })] }), "re_dash")).toBeNull();
  });
});

describe("what the list and the email say of a match", () => {
  const standing = (from: DeadCardRefundPayment, cameOff: readonly string[] = [], reservedCents = 0) =>
    dashboardMatchUndoStanding(from, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash" }, { now: NOW, reservedCents, cameOff, madeByHand: new Set(), format });
  const refused = (refusal: string | null) => ({ refusal, holdsLess: false, alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false, notClosable: false, equalDebt: false });
  const undoable = (holdsLess: boolean) => ({ refusal: null, holdsLess, alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false, notClosable: false, equalDebt: false });
  const open = (over: Partial<DeadCardRefundPayment> = {}) => payment({ recoveryOperations: [row({ status: "FAILED", succeededAt: null })], ...over });

  it("MUTATION: goes ahead where the bank payment would only wait for a Stripe refund's answer, which an officer can still give", () => {
    const big = { stripeRefundId: "re_big", paymentTransactionId: "txn-1", amountCents: 9_000, status: "succeeded", createdAt: LATER, stripeCreatedAt: LATER };
    const other = row({ id: "op-0", idempotencyKey: "payment_recovery_modification_refund_mod-0", amountCents: 3_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_big" }] });
    const waiting = row({ status: "FAILED", succeededAt: null, lastError: "Stripe refund to check: re_ask. " });
    const from = payment({ amountCents: 40_000, refundedAmountCents: 17_000, recoveryOperations: [other, waiting], refunds: [...payment().refunds, big] as DeadCardRefundPayment["refunds"],
      dashboardRefundAnswers: [...payment().dashboardRefundAnswers, { stripeRefundId: "re_big", answered: true, source: "officer", paymentRecoveryOperationId: "op-0", sliceIndex: 0 },
        { stripeRefundId: "re_ask", answered: false, source: "automatic", paymentRecoveryOperationId: null, sliceIndex: null }] as DeadCardRefundPayment["dashboardRefundAnswers"] });
    expect(paidAnotherWayRefusal(from, waiting, deadCardRefundStillOwed(from, "op-1"), [])).toMatch(/Finish answering/);
    expect(standing(from)).toMatchObject({ refusal: null, notClosable: false });
  });

  it("reads a closed card refund by the Undo's own rule", () => {
    expect(standing(payment())).toEqual(undoable(false));
    expect(standing(payment({ amountCents: 8_000 }))).toEqual(refused(MATCH_NOTHING_LEFT));
    expect(standing(payment({ recoveryOperations: [] }))).toEqual(refused(CLOSED_MATCH_NOT_UNDOABLE));
  });

  it("MUTATION: refuses a match on an open card refund only where its row would leave the list, and says where the payment holds less than the amount", () => {
    expect(standing(open())).toEqual(undoable(false));
    // Nothing left: the row would read $0.00 with no refund to close it on, so no officer could find the debt again.
    expect(standing(open({ amountCents: 8_000 }))).toEqual(refused(MATCH_NOTHING_LEFT));
    expect(standing(open({ amountCents: 11_000 }))).toEqual(undoable(true)); // listed at $30.00
    expect(standing(open({ amountCents: 15_000 }))).toEqual(undoable(true));
    expect(standing(open(), [], 4_001)).toEqual(undoable(true));
  });

  // The row is what is read, not the payment's total: that one stays $80.00 here, yet the second debt is then found and closed.
  it("MUTATION: allows the Undo where the payment holds one of two equal debts: both rows stay on the list", () => {
    const second = row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const two = open({ amountCents: 16_000, recoveryOperations: [row({ status: "FAILED", succeededAt: null }), second] });
    expect(standing(two)).toEqual({ ...undoable(true), equalDebt: true });
    expect(openMatchUndoRefusal(two, { operationId: "op-1", stripeRefundId: "re_dash" }, [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], null)).toBeNull();
  });

  it("MUTATION: with nothing left, allows the Undo where another refund marked there closes the row, and refuses for the last mark of two", () => {
    const nothingLeft = (plan: unknown) => openMatchUndoRefusal(open({ amountCents: 16_000, refundedAmountCents: 16_000,
      refunds: [...payment().refunds, { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED }] }),
    { operationId: "op-1", stripeRefundId: "re_dash" }, plan as never, null);
    expect(nothingLeft([{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_own" }])).toBeNull();
    const parts = [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }, { paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_part" }];
    const twoParts = open({ amountCents: 11_000, refundedAmountCents: 11_000, recoveryOperations: [row({ status: "FAILED", succeededAt: null, amountCents: 11_000, allocationPlan: parts })],
      refunds: [...payment().refunds, { stripeRefundId: "re_part", paymentTransactionId: "txn-1", amountCents: 3_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED }] });
    expect(standing(twoParts)).toEqual(refused(MATCH_NOTHING_LEFT));
  });

  // Off the list already, its other $30.00 past what the payment took: the Undo would still leave $110.00 owed on no screen.
  it("MUTATION: refuses where the row was off the list before the Undo as well", () => {
    const over = open({ amountCents: 8_000, recoveryOperations: [row({ status: "FAILED", succeededAt: null, amountCents: 11_000,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }, { paymentTransactionId: "txn-1", amountCents: 3_000 }] })] });
    expect(deadCardRefundToSettle(over, "op-1")).toBeNull();
    expect(standing(over)).toEqual(refused(MATCH_NOTHING_LEFT));
  });

  // Marked on this row instead, the app's own refund leaves the other debt it had counted on: that debt would go from the list.
  it("MUTATION: refuses where another open debt would leave the list, the refund noted here having counted on it", () => {
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED };
    const noted = row({ status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash", ownRefundIds: ["re_own"] }] });
    const equal = row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const both = (amountCents: number) => open({ amountCents, refundedAmountCents: 16_000, recoveryOperations: [noted, equal], refunds: [own, ...payment().refunds] });
    expect(standing(both(16_000))).toEqual({ ...refused(MATCH_NOTHING_LEFT), equalDebt: true });
    expect(standing(both(17_000))).toMatchObject({ refusal: null, alsoPaidBy: "re_own", owedElsewhereCents: 8_000, holdsLess: true });
  });

  it("MUTATION: says, and does not refuse, that an open card refund could not then be closed as paid another way", () => {
    const both = open({ amountCents: 30_000, recoveryOperations: [row({ status: "FAILED", succeededAt: null }), failedLaterRow()] });
    expect(standing(both)).toEqual({ ...undoable(false), notClosable: true });
  });

  // Two $80.00 debts and one $80.00 refund for one of them: undone, both would be paid (#5535 review, F4).
  it("MUTATION: says when the payment has another card refund of the same amount, open or closed, and not of another", () => {
    const other = (over: Partial<Row> = {}) => row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...over });
    const beside = (second: Row) => standing(payment({ amountCents: 40_000, recoveryOperations: [row(), second] })).equalDebt;
    expect(beside(other({ status: "PENDING", succeededAt: null }))).toBe(true);
    expect(beside(other())).toBe(true);
    expect(beside(other({ amountCents: 7_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_000 }] }))).toBe(false);
    // An answer other than a debt of this payment's own card: a whole-group refund's row.
    expect(beside(other({ idempotencyKey: "group_settlement_refund_recovery_set-1" }))).toBe(false);
    // One its own earlier Undo moved is said by the row it moved to.
    expect(beside(other({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, owedAgain: true }] }))).toBe(false);
  });

  it("MUTATION: does not call the row this debt itself came off another debt", () => {
    const parent = row({ id: "op-0", idempotencyKey: "payment_recovery_modification_refund_mod-0", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const from = payment({ amountCents: 40_000, recoveryOperations: [parent, row({ idempotencyKey: "card_refund_still_owed_op-0" })] });
    expect(standing(from, ["op-0"]).equalDebt).toBe(false);
    expect(standing(from, []).equalDebt).toBe(true);
  });

  // The app's own refund, its reply lost, made while an earlier row held the debt and recorded once this match stood on it.
  it("MUTATION: finds another refund that paid the debt on a row an earlier Undo moved it off, and only there", () => {
    const BEFORE = new Date(RAISED.getTime() - 3_600_000);
    const closedAt = new Date(RAISED.getTime() - 60_000);
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: BEFORE, stripeCreatedAt: BEFORE };
    const origin = (owedAgain?: true) => row({ id: "op-0", idempotencyKey: "payment_recovery_modification_refund_mod-0", createdAt: new Date(BEFORE.getTime() - 60_000), succeededAt: closedAt,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, ...(owedAgain ? { owedAgain } : {}) }] });
    const twice = (matched: Row, over: { own?: Partial<typeof own>; asked?: boolean } = {}) => payment({ amountCents: 40_000, refundedAmountCents: 16_000, recoveryOperations: [origin(true), matched],
      refunds: [{ ...own, ...over.own }, ...payment().refunds],
      dashboardRefundAnswers: [...payment().dashboardRefundAnswers, ...(over.asked ? [{ stripeRefundId: "re_own", answered: false, source: "automatic" as const, paymentRecoveryOperationId: null, sliceIndex: null }] : [])] });
    const closed = row();
    expect(undo(twice(closed), {}, 0, ["op-0"])).toEqual({ refusal: closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: false }) });
    expect(undo(twice(closed))).toMatchObject({ refusal: null }); // not known to be the same debt
    expect(undo(twice(closed, { own: { amountCents: 7_999 } }), {}, 0, ["op-0"])).toMatchObject({ refusal: null });
    expect(undo(twice(closed, { asked: true }), {}, 0, ["op-0"])).toMatchObject({ refusal: null }); // an officer has yet to say what it paid
    const stillOpen = row({ status: "FAILED", succeededAt: null });
    expect(standing(twice(stillOpen), ["op-0"])).toMatchObject({ refusal: null, alsoPaidBy: "re_own", holdsLess: false, notClosable: false });
    expect(standing(twice(stillOpen))).toMatchObject({ alsoPaidBy: null });
  });

  // The slice notes the app's own refund, which by amount alone had counted on another open debt.
  it("MUTATION: owes the other debt when the refund noted here had counted on it, by the rules that debt itself is owed and closed by", () => {
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED };
    const noted = { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash", ownRefundIds: ["re_own"] }] };
    const equal = row({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", status: "FAILED", succeededAt: null, createdAt: RAISED, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const both = (matched: Row, over: Partial<DeadCardRefundPayment> = {}, ...more: Row[]) => payment({ amountCents: 40_000, refundedAmountCents: 16_000, recoveryOperations: [matched, equal, ...more], refunds: [own, ...payment().refunds], ...over });
    const closed = row(noted);
    expect(undo(both(closed))).toMatchObject({ refusal: null, owedSlices: [{ madeRefundId: "re_own", undoneRefundId: "re_dash" }], paidBy: { stripeRefundId: "re_own", owedElsewhere: [{ operationId: "op-2", cents: 8_000 }] } });
    expect(standing(both(closed))).toMatchObject({ refusal: null, alsoPaidBy: "re_own", owedElsewhereCents: 8_000 });
    expect(undo({ ...both(closed), recoveryOperations: [closed] })).toEqual({ refusal: closedMatchPaidByAnother({ stripeRefundId: "re_own", countedLate: false }) }); // no other debt: nobody is owed
    expect(undo(both(closed, { amountCents: 20_000 }))).toEqual({ refusal: MATCH_TOO_LITTLE_LEFT });
    expect(undo(both(closed, {}, failedLaterRow()))).toEqual({ refusal: CLOSED_MATCH_NOT_CLOSABLE_AGAIN });
    const stillOpen = row({ ...noted, status: "FAILED", succeededAt: null });
    expect(standing(both(stillOpen))).toMatchObject({ refusal: null, alsoPaidBy: "re_own", owedElsewhereCents: 8_000, holdsLess: false, notClosable: false });
    expect(standing(both(stillOpen, { amountCents: 20_000 }))).toMatchObject({ owedElsewhereCents: 8_000, holdsLess: true });
    expect(standing(both(stillOpen, {}, failedLaterRow()))).toMatchObject({ owedElsewhereCents: 8_000, notClosable: true });
    // Two of ours: one no debt has counted pays this one, and the other debt keeps the one it counted.
    const spare = { ...own, stripeRefundId: "re_spare", createdAt: LATER };
    const two = row({ allocationPlan: [{ ...noted.allocationPlan[0], ownRefundIds: ["re_own", "re_spare"] }] });
    expect(undo(both(two, { refundedAmountCents: 24_000, refunds: [own, spare, ...payment().refunds] }))).toEqual({ refusal: closedMatchPaidByAnother({ stripeRefundId: "re_spare", countedLate: false }) });
  });

  it("MUTATION: compares no whole-group refund's open row with this payment's figure, which its money is no part of", () => {
    const group = row({ status: "FAILED", succeededAt: null, idempotencyKey: "group_settlement_refund_recovery_set-1" });
    expect(standing(open({ recoveryOperations: [group] }))).toEqual(undoable(false));
  });

  // ALP-1203 (`INV-PAY-190`): $80.00 was owed, the dashboard refund paid $50.00 of it and $30.00 is the app's to send.
  describe("where the refund paid part of a card refund and the app sends the rest", () => {
    const rowOwed = (over: Partial<Row> = {}) => row({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...over });
    const cut = planPaidBy(rowOwed() as never, [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", cents: 5_000 }])!;
    const refund = (stripeRefundId: string, amountCents: number) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED });
    const cutRow = (over: Partial<Row>, sentBy?: string) => payment({
      amountCents: 40_000, refundedAmountCents: sentBy ? 8_000 : 5_000, refunds: [refund("re_dash", 5_000), ...(sentBy ? [refund(sentBy, 3_000)] : [])],
      recoveryOperations: [rowOwed({ allocationPlan: cut.map((slice) => (slice.madeRefundId || !sentBy ? slice : { ...slice, madeRefundId: sentBy })) as never, ...over })],
    });
    const openRow = { status: "FAILED", succeededAt: null } as const;

    it("owes only the undone refund's piece again where a second hand-made refund had paid the rest and closed the row", () => {
      const both = undo(cutRow({}, "re_other"));
      expect(both).toMatchObject({ refusal: null, amountCents: 5_000, owedSlices: [{ amountCents: 5_000, undoneRefundId: "re_dash", madeByOperationId: "op-1" }] });
      const { closedPlan } = both as { closedPlan: { amountCents: number; madeRefundId?: string; owedAgain?: true }[] };
      expect(closedPlan.map(({ amountCents, madeRefundId, owedAgain }) => [amountCents, madeRefundId, owedAgain])).toEqual([[3_000, "re_other", undefined], [5_000, undefined, true]]);
    });

    it("refuses where the row closed with its rest never sent: the cents owed again would not be the cents that refund paid", () => {
      expect(undo(cutRow({}))).toEqual({ refusal: CLOSED_MATCH_NOT_UNDOABLE });
    });

    it("owes every slice again of a card refund it paid several of, on a key of its own where the answer names another row", () => {
      const several = payment({ recoveryOperations: [row({ allocationPlan: [3_000, 5_000].map((amountCents) => ({ paymentTransactionId: "txn-1", amountCents, madeRefundId: "re_dash" })) })] });
      const also = closedMatchUndo(several, { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash", alsoPaid: true }, { now: NOW, reservedCents: 0, cameOff: [] });
      expect(also).toMatchObject({ refusal: null, amountCents: 8_000, closedPlan: [{ amountCents: 3_000, owedAgain: true }, { amountCents: 5_000, owedAgain: true }], owedSlices: [{ amountCents: 3_000 }, { amountCents: 5_000 }], idempotencyKey: "card_refund_still_owed_answer-ans1_op-1" });
    });

    it("MUTATION: says which debt each slice is where the row it leaves owed several debts, and only there", () => {
      const plan = [["first", 3_000], ["second", 5_000]].map(([madeByOperationId, amountCents]) => ({ paymentTransactionId: "txn-1", amountCents, madeByOperationId, madeRefundId: "re_dash" }));
      const debts = (allocationPlan: object[], idempotencyKey = "card_refund_still_owed_close-1") => {
        const undone = closedMatchUndo(payment({ recoveryOperations: [row({ idempotencyKey, allocationPlan: allocationPlan as never })] }), { answerId: "ans1", operationId: "op-1", stripeRefundId: "re_dash", alsoPaid: true }, { now: NOW, reservedCents: 0, cameOff: [] });
        return "owedSlices" in undone ? undone.owedSlices.map(({ carriedDebt }) => carriedDebt) : undone;
      };
      expect(debts(plan)).toEqual(["card_refund_still_owed_close-1_txn-1_3000", "card_refund_still_owed_close-1_txn-1_5000"]);
      expect(debts([{ ...plan[0], amountCents: 8_000 }])).toEqual([undefined]);
      expect(debts(plan, "payment_recovery_modification_refund_mod-1")).toEqual([undefined, undefined]);
    });

    it("MUTATION: refuses once the rest was sent, on a closed row and on one still open, in the Undo's own words", () => {
      for (const over of [{}, openRow]) expect(standing(cutRow(over, "re_app"))).toEqual(refused("$30.00 has already gone back to the card, so this answer cannot be undone."));
    });

    it("MUTATION: refuses while another try may have sent it, and not before the first one", () => {
      expect(standing(cutRow(openRow)).refusal).toMatch(/does not yet know whether it did/);
      expect(standing(cutRow({ ...openRow, status: "PENDING", attempts: 0 }))).toEqual(undoable(false));
    });

    it("MUTATION: refuses where the rest of another card refund it paid part of was sent", () => {
      const both = cutRow({}, "re_app");
      const matched = row({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2_000, madeRefundId: "re_dash" }] });
      expect(standing({ ...both, recoveryOperations: [matched, { ...both.recoveryOperations[0]!, id: "op-other" }] }).refusal).toBe("$30.00 has already gone back to the card, so this answer cannot be undone.");
    });

    it("MUTATION: says an officer closed the rest, where one did", () => {
      expect(standing(cutRow({ lastError: NOTHING_LEFT_OWED_MARKER })).refusal).toBe("An officer has closed the rest of this card refund, so this answer cannot be undone.");
    });
  });

  it("offers the Undo on an open card refund whose mark is already gone: the Undo still drops the answer", () => {
    const unmarked = row({ status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    expect(standing(open({ recoveryOperations: [unmarked] }))).toEqual(undoable(false));
  });
});
