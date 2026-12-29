import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/** ALP-1203 (`INV-PAY-190`): the PostgreSQL suite drives the real webhook; this pins each state that must stay silent. */
const db = vi.hoisted(() => ({ rows: vi.fn(), refunds: vi.fn(), closes: vi.fn(), answers: vi.fn(), send: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    paymentRecoveryOperation: { findMany: db.rows }, paymentRefund: { findMany: db.refunds },
    manualRefundTask: { findMany: db.closes }, cardRefundDashboardAnswer: { findMany: db.answers },
  },
}));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: db.send }));

import { alertLateWholeCardRefunds } from "@/lib/card-refund-late-whole-alert";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey, buildCardRefundStillOwedRecoveryKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

const PREFIX = "modify_dates_refund_row-1";
const WHOLE_KEY = `${PREFIX}_charge-1_8000`;
const former = { paymentTransactionId: "charge-1", amountCents: 8_000, stripeKey: WHOLE_KEY };
type Piece = Record<string, unknown>;
const hand: Piece = { paymentTransactionId: "charge-1", amountCents: 5_000, madeRefundId: "re_hand", cutFrom: [former] };
const rest: Piece = { paymentTransactionId: "charge-1", amountCents: 3_000, madeRefundId: "re_rest", cutFrom: [former] };
const row = (allocationPlan: unknown) => ({
  id: "row-1", type: "REFUND_BOOKING_MODIFICATION", bookingId: "booking-1", idempotencyKey: "row-key", stripeKeyPrefix: PREFIX, allocationPlan,
  status: "SUCCEEDED", attempts: 1,
});
const DEAD = { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS };
const bankClose = (over: Piece = {}) => ({
  id: "close-1", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("row-1", { xeroRefundNote: "none" }),
  createdAt: new Date(0), amountCents: 3_000, raisedAmountCents: 3_000, ...over,
});
const recorded = (stripeRefundId: string, amountCents: number, over: Piece = {}) => ({
  stripeRefundId, amountCents, paymentTransactionId: "charge-1", status: "succeeded", ...over,
});
const ledger = [recorded("re_hand", 5_000), recorded("re_rest", 3_000), recorded("re_whole", 8_000)];
const whole = (over: Partial<Stripe.Refund> = {}) => ({
  id: "re_whole", amount: 8_000, status: "succeeded", metadata: { [REFUND_SLICE_KEY_METADATA]: WHOLE_KEY }, ...over,
}) as Stripe.Refund;
const run = (refunds: Stripe.Refund[] = [whole()]) => alertLateWholeCardRefunds({
  paymentId: "payment-1", paymentTransactionId: "charge-1", paymentIntentId: "pi_1", refunds, format: CLUB_FORMAT_TEST,
});

describe("the warning that a whole refund arrived after its split refund was paid", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.rows.mockResolvedValue([row([hand, rest])]);
    db.refunds.mockResolvedValue(ledger);
    db.closes.mockResolvedValue([]);
    db.answers.mockResolvedValue([]);
  });

  it("names both refunds, once per row and whole refund, and asks for a retry if it could not be stored", async () => {
    await run();
    expect(db.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: "card-refund-late-whole:row-1:re_whole",
      throwIfUnstored: true,
      alert: expect.objectContaining({ bookingId: "booking-1", operationId: "row-1", amountCents: 8_000, paymentIntentId: "pi_1" }),
    }));
    expect(db.send.mock.calls[0]![0].alert.errorMessage).toContain("(re_hand, re_rest)");
  });

  it("warns for a whole made by the row before its requests carried a key", async () => {
    await run([whole({ metadata: cardRefundOperationRefundMetadata(row([])) })]);
    expect(db.send).toHaveBeenCalledOnce();
  });

  // A superseded payment's rest is never marked, and any row's goes unmarked where Stripe's answer was lost.
  it.each([
    ["the row's own prefix", {}, PREFIX],
    ["a superseded payment's own key", { type: "REFUND_SUPERSEDED_PAYMENT", stripeKeyPrefix: null }, "row-key"],
  ])("MUTATION: takes an unmarked rest as paid by the refund under its present key, on %s", async (_whose, over, prefix) => {
    const from = { ...former, stripeKey: `${prefix}_charge-1_8000` };
    const [paid, unmarked] = [{ ...hand, cutFrom: [from] }, { ...rest, madeRefundId: undefined, cutFrom: [from] }];
    const sent = (stripeKey: string, more: Partial<Stripe.Refund> = {}) => whole({ id: "re_rest", amount: 3_000, metadata: { [REFUND_SLICE_KEY_METADATA]: stripeKey }, ...more });
    const late = whole({ metadata: { [REFUND_SLICE_KEY_METADATA]: from.stripeKey } });
    db.rows.mockResolvedValue([{ ...row([paid, unmarked]), ...over }]);
    await run([late, sent(`${prefix}_charge-1_3000`, { status: "failed" })]);
    await run([late, sent("other_row_charge-1_3000")]);
    expect(db.send).not.toHaveBeenCalled();
    await run([late, sent(`${prefix}_charge-1_3000`)]);
    expect(db.send).toHaveBeenCalledOnce();
    expect(db.send.mock.calls[0]![0].alert.errorMessage).toContain("(re_hand, re_rest)");
  });

  it("MUTATION: warns where one hand-made refund on another charge paid the whole debt", async () => {
    db.rows.mockResolvedValue([row([{ ...hand, paymentTransactionId: "charge-2", amountCents: 8_000 }])]);
    db.refunds.mockResolvedValue([recorded("re_hand", 8_000, { paymentTransactionId: "charge-2" }), ledger[2]!]);
    await run();
    expect(db.send).toHaveBeenCalledOnce();
  });

  // ALP-1203 (`INV-PAY-190`): the bank paid the rest, so no Stripe refund ever will.
  it.each([
    ["in full", {}],
    ["in part, the club keeping the rest", { amountCents: 1_000 }],
    ["in part, the rest still owed on a row of its own", { amountCents: 1_000, raisedAmountCents: 1_000 }],
  ])("MUTATION: counts a piece its row's bank payment closed as paid, %s", async (_name, over) => {
    const unmade = { ...rest, madeRefundId: undefined };
    db.rows.mockResolvedValue([row([hand, unmade])]);
    await run();
    expect(db.send).not.toHaveBeenCalled();
    db.closes.mockResolvedValue([bankClose(over)]);
    await run();
    expect(db.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "card-refund-late-whole:row-1:re_whole" }));
    expect(db.send.mock.calls[0]![0].alert.errorMessage).toContain("(re_hand, a payment made another way)");
  });

  it("MUTATION: names the refund a bank close counted on a piece, and takes the piece as unpaid once that refund has failed", async () => {
    db.closes.mockResolvedValue([bankClose()]);
    db.rows.mockResolvedValue([row([hand, { ...rest, madeRefundId: undefined, countedAtClose: "re_rest" }])]);
    await run();
    expect(db.send.mock.calls[0]![0].alert.errorMessage).toContain("(re_hand, re_rest)");
    db.send.mockClear();
    db.refunds.mockResolvedValue([ledger[0]!, recorded("re_rest", 3_000, { status: "failed" }), ledger[2]!]);
    await run();
    expect(db.send).not.toHaveBeenCalled();
  });

  it.each<[string, Piece, object[]]>([
    ["has failed", hand, [recorded("re_hand", 5_000, { status: "failed" }), ...ledger.slice(1)]],
    ["is owed again after an Undo", { ...hand, owedAgain: true }, ledger],
    ["was never made, its debt being on another row", { ...hand, madeRefundId: undefined, owedAgain: true }, ledger],
  ])("MUTATION: does not take the bank as paying a piece whose own refund %s", async (_name, piece, refunds) => {
    db.closes.mockResolvedValue([bankClose()]);
    db.rows.mockResolvedValue([row([piece, { ...rest, madeRefundId: undefined }])]);
    db.refunds.mockResolvedValue(refunds);
    await run();
    expect(db.send).not.toHaveBeenCalled();
  });

  it("MUTATION: warns, before anyone pays the rest, when the whole comes to a row the app has given up on", async () => {
    const plan = [hand, { ...rest, madeRefundId: undefined }];
    db.rows.mockResolvedValue([{ ...row(plan), status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS - 1 }]);
    await run();
    expect(db.send).not.toHaveBeenCalled(); // still tried: the check before the next send holds it on the whole
    db.rows.mockResolvedValue([{ ...row(plan), ...DEAD }]);
    await run();
    expect(db.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "card-refund-late-whole-unpaid:row-1:re_whole", throwIfUnstored: true }));
    const { errorMessage } = db.send.mock.calls[0]![0].alert;
    expect(errorMessage).toContain("(re_hand)");
    expect(errorMessage).toMatch(/do not pay/i);
    // Another key, so the warning of money paid twice still follows if the bank pays it all the same.
    db.closes.mockResolvedValue([bankClose()]);
    db.rows.mockResolvedValue([row(plan)]);
    await run();
    expect(db.send).toHaveBeenLastCalledWith(expect.objectContaining({ key: "card-refund-late-whole:row-1:re_whole" }));
  });

  it("MUTATION: warns when what is left is owed on a row the debt was moved to, however many times it was", async () => {
    const plan = [{ ...hand, owedAgain: true }, rest];
    const moved = (id: string, from: string, over: Piece = {}) => ({ ...row([{ paymentTransactionId: "charge-1", amountCents: 5_000 }]), id, idempotencyKey: buildCardRefundStillOwedRecoveryKey(from), ...DEAD, ...over });
    const closeOf = (id: string, operationId: string) => bankClose({ id, occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(operationId, { xeroRefundNote: "none" }) });
    db.closes.mockImplementation(async ({ where }) => (where.id ? [closeOf("record-1", "row-1"), closeOf("record-2", "row-2")].filter(({ id }) => where.id.in.includes(id)) : []));
    db.rows.mockResolvedValue([row(plan), moved("row-2", "record-1", { status: "SUCCEEDED" }), moved("row-3", "record-2", { status: "SUCCEEDED" })]);
    await run();
    expect(db.send).not.toHaveBeenCalled();
    db.rows.mockResolvedValue([row(plan), moved("row-2", "record-1", { status: "SUCCEEDED" }), moved("row-3", "record-2")]);
    await run();
    expect(db.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "card-refund-late-whole-unpaid:row-1:re_whole" }));
  });

  it("MUTATION: warns when a piece's refund failed later and is owed on the row raised for it", async () => {
    db.refunds.mockResolvedValue([ledger[0]!, recorded("re_rest", 3_000, { status: "failed" }), ledger[2]!]);
    const raised = (refundId: string) => ({ ...row([{ paymentTransactionId: "charge-1", amountCents: 3_000 }]), id: "row-2", idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refundId), ...DEAD });
    db.rows.mockResolvedValue([row([hand, rest]), raised("re_other")]);
    await run();
    expect(db.send).not.toHaveBeenCalled();
    db.rows.mockResolvedValue([row([hand, rest]), raised("re_rest")]);
    await run();
    expect(db.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "card-refund-late-whole-unpaid:row-1:re_whole" }));
  });

  it("reads nothing when Stripe lists no refund that moved money", async () => {
    await run([whole({ status: "failed" })]);
    expect(db.rows).not.toHaveBeenCalled();
  });

  it.each([
    ["no plan", null],
    ["no slice cut by an answer", [{ paymentTransactionId: "charge-1", amountCents: 8_000, madeRefundId: "re_hand" }]],
  ])("reads no refunds when the payment's rows have %s", async (_name, plan) => {
    db.rows.mockResolvedValue([row(plan)]);
    await run();
    expect(db.refunds).not.toHaveBeenCalled();
    expect(db.send).not.toHaveBeenCalled();
  });

  it.each<[string, Piece[], object[], Stripe.Refund]>([
    ["the app has not recorded the whole", [hand, rest], ledger.slice(0, 2), whole()],
    ["the app recorded the whole as failed", [hand, rest], [...ledger.slice(0, 2), recorded("re_whole", 8_000, { status: "failed" })], whole()],
    ["the refund carries another request's key", [hand, rest], ledger, whole({ metadata: { [REFUND_SLICE_KEY_METADATA]: "other_row_charge-1_8000" } })],
    ["the refund is for other cents", [hand, rest], ledger, whole({ amount: 7_999 })],
    ["the former request was on another charge", [hand, rest].map((piece) => ({ ...piece, cutFrom: [{ ...former, paymentTransactionId: "charge-2" }] })), ledger, whole()],
    ["the rest has not been sent", [hand, { ...rest, madeRefundId: undefined }], ledger, whole()],
    ["the rest was refused", [hand, rest], [ledger[0]!, recorded("re_rest", 3_000, { status: "failed" }), ledger[2]!], whole()],
    ["an Undo made a piece owed again", [{ ...hand, owedAgain: true }, rest], ledger, whole()],
    ["the whole itself stands on a piece", [hand, { ...rest, madeRefundId: "re_whole" }], ledger, whole()],
    ["a piece's refund was made on another charge", [hand, rest], [ledger[0]!, recorded("re_rest", 3_000, { paymentTransactionId: "charge-2" }), ledger[2]!], whole()],
    ["a piece's refund was short", [hand, rest], [ledger[0]!, recorded("re_rest", 2_999), ledger[2]!], whole()],
    ["the one piece does not reach the whole", [hand], ledger, whole()],
    ["the pieces do not reach the whole", [hand, { ...rest, amountCents: 2_999 }], ledger, whole()],
  ])("says nothing when %s", async (_name, plan, refunds, refund) => {
    db.rows.mockResolvedValue([row(plan)]);
    db.refunds.mockResolvedValue(refunds);
    await run([refund]);
    expect(db.send).not.toHaveBeenCalled();
  });
});
