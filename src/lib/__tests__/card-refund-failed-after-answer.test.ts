import { describe, expect, it, vi } from "vitest";
import { failedAfterAnswer, readFailedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";

/**
 * ALP-1203 (INV-PAY-190): what is owed again when a hand-made refund fails after an officer said what it repaid. The rows it is
 * then owed on are proved with the journal and census in `card-refund-dashboard-answer-journal.realdb.test.ts`.
 */
const X = "re_X";
/** The refund that failed, as Stripe made it. */
const failed = (amountCents = 5_000) => ({ stripeRefundId: X, paymentTransactionId: "charge-1", amountCents });
const cutFrom = [{ paymentTransactionId: "charge-1", amountCents: 8_000, stripeKey: "key" }];
const marked = (amountCents = 5_000, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeRefundId: X, cutFrom, ...over });
const HELD = "Stripe refund to check: re_Y. Held.";
const row = (allocationPlan: unknown, over: object = {}) => ({ id: "debt", status: "SUCCEEDED", attempts: 0, lastError: null, allocationPlan, ...over });
const stopped = { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS };
const answer = (over: object = {}) => [{ stripeRefundId: X, answered: true, source: "officer" as const, paymentRecoveryOperationId: "debt" as string | null, sliceIndex: null, ...over }];

describe("a hand-made refund that fails after its answer", () => {
  it.each([
    ["nobody answered", []],
    ["the question is open", answer({ answered: false, paymentRecoveryOperationId: null })],
    ["an officer said it repaid none", answer({ paymentRecoveryOperationId: null })],
    ["the app matched it by itself", answer({ source: "automatic" })],
    ["the answer is about another refund", answer({ stripeRefundId: "re_other" })],
  ])("is decided as before where %s", (_when, answers) => {
    expect(failedAfterAnswer([row([marked()])], answers, failed())).toBeNull();
  });

  it.each([
    ["its row closed", {}],
    ["its row is queued", { status: "PENDING" }],
    ["its row is being sent", { status: "PROCESSING" }],
    ["its row stopped trying to send the rest", stopped],
  ])("owes its own cents on a row of its own where %s", (_when, over) => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 3_000, cutFrom }, marked()], over)], answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt" },
    ] });
  });

  it("keeps each debt's share where it paid two card refunds, even when the officer named the second", () => {
    const rows = [row([marked(8_000)], { id: "first" }), row([marked(2_000)])];
    expect(failedAfterAnswer(rows, answer(), failed(10_000))).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "first" },
      { paymentTransactionId: "charge-1", amountCents: 2_000, madeByOperationId: "debt" },
    ] });
  });

  it("keeps separate slices of one debt on their charges and leaves unrelated or sent slices alone", () => {
    const rows = [row([
      marked(6_000),
      marked(2_000, { paymentTransactionId: "charge-2" }),
      marked(3_000, { madeRefundId: "re_app" }),
      { paymentTransactionId: "charge-2", amountCents: 4_000 },
    ]), row([marked(1_000)], { id: "other" })];
    expect(failedAfterAnswer(rows, answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 6_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-1", amountCents: 1_000, madeByOperationId: "other" },
    ] });
  });

  it("gives two debts of one charge and amount a key each", () => {
    expect(failedAfterAnswer([row([marked()], { id: "first" }), row([marked()])], answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "first" },
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", stripeKeySuffix: "refused1" },
    ] });
  });

  it("leaves the slice to its own row where that row still waits for an officer", () => {
    expect(failedAfterAnswer([row([marked()], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "its-slice" });
    expect(failedAfterAnswer([row([marked(8_000, { cutFrom: undefined })], stopped)], answer(), failed())).toEqual({ owes: "its-slice" });
  });

  it("owes nothing new where it had paid nothing: an open row still owes it all, a closed one needed none of it", () => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 8_000 }], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "named-row", operationId: "debt" });
    expect(failedAfterAnswer([row(null)], answer(), failed())).toEqual({ owes: "nothing" });
  });

  // The card refund it named was closed by a bank payment before the answer, so no slice is marked with it.
  describe("on a card refund that had closed before the answer", () => {
    const owed = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt", ...over });

    it("MUTATION: owes again what nothing explains of it, and never more than the refund was", () => {
      expect(failedAfterAnswer([row(null)], answer(), failed(), 4_000)).toEqual({ owes: "own-row", slices: [owed(4_000)] });
      expect(failedAfterAnswer([row(null)], answer(), failed(), 7_000)).toEqual({ owes: "own-row", slices: [owed(5_000)] });
      expect(failedAfterAnswer([row([marked(3_000)], { id: "other" }), row(null)], answer(), failed(), 7_000)).toEqual({ owes: "own-row", slices: [owed(3_000, { madeByOperationId: "other" }), owed(2_000)] });
    });

    it("MUTATION: owes a debt listed twice on one slice, and cents no debt is listed for with none", () => {
      const listed = [{ amountCents: 2_000, carriedDebt: "first" }, { amountCents: 1_000, carriedDebt: "second" }, { amountCents: 1_500, carriedDebt: "first" }];
      const slices = (cents: number) => failedAfterAnswer([row(null)], answer(), failed(), cents, listed);
      expect(slices(4_000)).toEqual({ owes: "own-row", slices: [owed(3_000, { carriedDebt: "first" }), owed(1_000, { carriedDebt: "second" })] });
      expect(slices(5_000)).toEqual({ owes: "own-row", slices: [owed(3_500, { carriedDebt: "first" }), owed(1_000, { carriedDebt: "second" }), owed(500)] });
    });
  });
});

describe("what the failed-later writer reads for it", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
  // $90.00 owed on a payment that was replaced, which keeps no plan. A bank payment of $20.00 closed it: $70.00 had been refunded by hand.
  const closedRow = (over: object = {}) => ({
    id: "debt", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("charge-1", "pi_1"), stripeKeyPrefix: null, paymentTransactionId: "charge-1",
    status: "SUCCEEDED", attempts: 5, lastError: null, amountCents: 9_000, allocationPlan: null, bookingId: "b-1", paymentId: "pay-1", createdAt: at(0), succeededAt: at(20), ...over,
  });
  const close = { createdAt: at(20), amountCents: 2_000, raisedAmountCents: 2_000 };
  const recorded = (stripeRefundId: string, amountCents: number, status = "succeeded", minute = 10) => ({ stripeRefundId, paymentTransactionId: "charge-1", amountCents, status, createdAt: at(minute), stripeCreatedAt: at(minute) });
  const reads = async ({ rows = [closedRow()], refunds = [recorded(X, 7_000, "failed")], answers = answer(), closes = [close], fails = failed(7_000) }: { rows?: object[]; refunds?: object[]; answers?: ReturnType<typeof answer>; closes?: object[]; fails?: ReturnType<typeof failed> } = {}) => {
    const tx = {
      paymentRecoveryOperation: { findMany: vi.fn(async () => rows) },
      paymentRefund: { findMany: vi.fn(async () => refunds) },
      manualRefundTask: { findMany: vi.fn(async () => closes.map((each) => ({ ...each, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("debt", { xeroRefundNote: "now" }) }))) },
      cardRefundDashboardAnswer: { findMany: vi.fn(async () => []) },
    };
    const owed = await readFailedAfterAnswer(tx as never, { id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0 }, answers, fails);
    return { owed, tx };
  };
  const owes = (amountCents: number, over: object = {}) => ({ owes: "own-row", slices: [{ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt", ...over }] });
  /** Which of the closed row's debts the cents are of: the slice's key (`raisedDebtKey`). */
  const ofDebt = (cents: number) => ({ carriedDebt: raisedDebtKey(closedRow().idempotencyKey, { paymentTransactionId: "charge-1", amountCents: cents }) });

  const raisedFor = (refundId: string, amountCents: number) => ({
    ...closedRow({ id: `raised-${refundId}`, status: "FAILED", type: "REFUND_BOOKING_MODIFICATION", amountCents }),
    idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refundId), allocationPlan: [{ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt" }],
  });

  it("MUTATION: a card refund closed without a plan owes again what the bank did not pay", async () => {
    expect((await reads()).owed).toEqual(owes(7_000));
  });

  it("MUTATION: the failed refund takes nothing off its own, though its row still says it went out", async () => {
    expect((await reads({ refunds: [recorded(X, 7_000)] })).owed).toEqual(owes(7_000));
  });

  // $70.00 and $20.00 owed: the close says which refund it counted on the $70.00, so the bank paid the $20.00.
  const names = (over: object = {}) => closedRow({ allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 7_000, countedAtClose: X, ...over }, { paymentTransactionId: "charge-1", amountCents: 2_000 }] });
  const Y = "re_Y";
  const both = [...answer(), ...answer({ stripeRefundId: Y })];

  it("MUTATION: owes again what the close counted the refund as paying, though an equal one was made for another debt or marked there since", async () => {
    expect((await reads({ rows: [names()] })).owed).toEqual(owes(7_000, ofDebt(7_000)));
    expect((await reads({ rows: [names()], refunds: [recorded(X, 7_000), recorded(Y, 7_000)] })).owed).toEqual(owes(7_000, ofDebt(7_000)));
    expect((await reads({ rows: [names({ madeRefundId: Y })], refunds: [recorded(X, 7_000), recorded(Y, 7_000, "succeeded", 30)] })).owed).toEqual(owes(7_000));
  });

  it("MUTATION: owes nothing for what the close counted another refund as paying, unless that one has failed and no row owes it", async () => {
    const counted = async (status: string, rows: object[] = []) => (await reads({ rows: [names({ countedAtClose: Y }), ...rows], refunds: [recorded(X, 7_000, "failed"), recorded(Y, 7_000, status)] })).owed;
    expect(await counted("succeeded")).toEqual({ owes: "nothing" });
    expect(await counted("failed")).toEqual(owes(7_000, ofDebt(7_000)));
    expect(await counted("failed", [raisedFor(Y, 7_000)])).toEqual({ owes: "nothing" });
  });

  it("MUTATION: owes once a slice the close counted it on that is marked with it too, and adds what it is marked on elsewhere", async () => {
    const part = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, ...over });
    const debt = closedRow({ allocationPlan: [part(4_000, { countedAtClose: X }), part(3_000, { countedAtClose: X, madeRefundId: X }), part(2_000)] });
    const other = { ...closedRow({ id: "other", type: "REFUND_BOOKING_MODIFICATION", amountCents: 1_000, allocationPlan: [part(1_000, { madeRefundId: X })] }), idempotencyKey: "other" };
    expect((await reads({ rows: [other, debt], fails: failed(8_000), refunds: [recorded(X, 8_000, "failed")] })).owed).toEqual({ owes: "own-row", slices: [
      part(1_000, { madeByOperationId: "other" }), part(3_000, { madeByOperationId: "debt" }), part(4_000, { madeByOperationId: "debt", ...ofDebt(4_000) }),
    ] });
  });

  it("MUTATION: a slice marked with the refund before the close is owed by that mark, and no more of the refund is", async () => {
    const marks = names({ countedAtClose: undefined, madeRefundId: X });
    expect((await reads({ rows: [marks], fails: failed(10_000), refunds: [recorded(X, 10_000, "failed")] })).owed).toEqual(owes(7_000));
  });

  it("MUTATION: a second refund an officer named it for pays that part, and its own failure owes only what it had paid", async () => {
    const withY = async (cents: number) => (await reads({ rows: [names()], answers: both, refunds: [recorded(X, 7_000), recorded(Y, cents)] })).owed;
    expect(await withY(7_000)).toEqual({ owes: "nothing" });
    expect(await withY(4_000)).toEqual(owes(3_000, ofDebt(7_000)));
    const second = { rows: [names(), raisedFor(X, 3_000)], answers: answer({ stripeRefundId: Y }), refunds: [recorded(X, 7_000, "failed"), recorded(Y, 4_000)], fails: { ...failed(4_000), stripeRefundId: Y } };
    expect((await reads(second)).owed).toEqual(owes(4_000, ofDebt(7_000)));
    expect((await reads({ ...second, rows: [names()], refunds: [recorded(X, 7_000, "failed"), recorded(Y, 7_000)], fails: { ...failed(7_000), stripeRefundId: Y } })).owed).toEqual(owes(7_000, ofDebt(7_000)));
  });

  // The close counted X on the $70.00 and Y on the $20.00; an officer named the row for Z, which paid what those two left.
  it("MUTATION: names each debt of the row the failed refund was paying: first the one the close counted it on, then what nothing pays now", async () => {
    const [Z, V] = ["re_Z", "re_V"];
    const part = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt", ...over });
    const row = closedRow({ allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 7_000, countedAtClose: X }, { paymentTransactionId: "charge-1", amountCents: 2_000, countedAtClose: Y }] });
    const fails = async (id: string, sums: Record<string, [number, string?]>, rows: object[] = []) => (await reads({
      rows: [row, ...rows], closes: [], answers: Object.keys(sums).flatMap((stripeRefundId) => answer({ stripeRefundId })),
      refunds: Object.entries(sums).map(([each, [cents, status]]) => recorded(each, cents, status)), fails: { ...failed(sums[id]![0]), stripeRefundId: id },
    })).owed;
    const gone = { [X]: [7_000, "failed"], [Y]: [2_000, "failed"] } as Record<string, [number, string?]>;
    expect(await fails(Z, { ...gone, [Z]: [9_000] })).toEqual({ owes: "own-row", slices: [part(7_000, ofDebt(7_000)), part(2_000, ofDebt(2_000))] });
    // It paid part of the second debt only: never more than the refund was.
    expect(await fails(Z, { ...gone, [Z]: [8_000] })).toEqual({ owes: "own-row", slices: [part(7_000, ofDebt(7_000)), part(1_000, ofDebt(2_000))] });
    // Another one named for the row still pays the first.
    expect(await fails(Z, { ...gone, [V]: [7_000], [Z]: [2_000] })).toEqual({ owes: "own-row", slices: [part(2_000, ofDebt(2_000))] });
    // Z stands and pays all but $10.00; that is X's, though Z would read as paying X's debt first.
    expect(await fails(X, { [X]: [7_000], [Y]: [2_000, "failed"], [Z]: [8_000] })).toEqual({ owes: "own-row", slices: [part(1_000, ofDebt(7_000))] });
    // What a row owes already is not named again.
    expect(await fails(Z, { ...gone, [Z]: [2_000] }, [raisedFor(X, 7_000)])).toEqual({ owes: "own-row", slices: [part(2_000, ofDebt(2_000))] });
  });

  it("MUTATION: said since to have repaid another debt, or none, the counted refund paid nothing there, so a second one named for it owes it again once it fails", async () => {
    const yFails = async (x: ReturnType<typeof answer>) => (await reads({ rows: [names()], answers: [...x, ...answer({ stripeRefundId: Y })], refunds: [recorded(X, 7_000), recorded(Y, 7_000)], fails: { ...failed(7_000), stripeRefundId: Y } })).owed;
    expect(await yFails(answer({ paymentRecoveryOperationId: "another" }))).toEqual(owes(7_000, ofDebt(7_000)));
    expect(await yFails(answer({ paymentRecoveryOperationId: null }))).toEqual(owes(7_000, ofDebt(7_000)));
    const question = { paymentRecoveryOperationId: null, answered: false };
    expect(await yFails(answer({ ...question, source: "undo" }))).toEqual(owes(7_000, ofDebt(7_000)));
    expect(await yFails(answer({ ...question, source: "automatic" }))).toEqual({ owes: "nothing" });
    expect(await yFails(answer())).toEqual({ owes: "nothing" });
  });

  it("MUTATION: another refund an officer named it for still pays its share there, and one that has failed does not", async () => {
    const withY = async (cents: number, status?: string) => (await reads({ answers: both, refunds: [recorded(X, 7_000, "failed"), recorded(Y, cents, status)] })).owed;
    expect(await withY(4_000)).toEqual(owes(3_000));
    expect(await withY(9_000)).toEqual({ owes: "nothing" });
    expect(await withY(4_000, "failed")).toEqual(owes(7_000));
  });

  it("MUTATION: what the club kept is not owed", async () => {
    expect((await reads({ closes: [{ ...close, raisedAmountCents: 5_000 }] })).owed).toEqual(owes(4_000));
  });

  it("reads nothing where no officer named a debt, and nothing more where that debt is still open", async () => {
    const none = await reads({ answers: [] });
    expect([none.owed, none.tx.paymentRecoveryOperation.findMany.mock.calls.length]).toEqual([null, 0]);
    const open = await reads({ rows: [closedRow({ status: "FAILED" })] });
    expect([open.owed, open.tx.paymentRefund.findMany.mock.calls.length]).toEqual([{ owes: "named-row", operationId: "debt" }, 0]);
  });

  it("MUTATION: is null once a row owes the failure", async () => {
    expect((await reads({ rows: [closedRow(), raisedFor(X, 7_000)] })).owed).toBeNull();
  });
});
