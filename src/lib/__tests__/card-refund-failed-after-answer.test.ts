import { describe, expect, it, vi } from "vitest";
import { centsOnNoOpenRow, failedAfterAnswer, handMarksToOthersNamed, inDecisionOrder, openRowsOwingMoreOnceFailed, readFailedAfterAnswer, shortOfClosedRows } from "@/lib/card-refund-failed-after-answer";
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
const row = (allocationPlan: unknown, over: object = {}) => ({ id: "debt", idempotencyKey: "row-key", status: "SUCCEEDED", attempts: 0, lastError: null, allocationPlan, ...over });
/** Each part owed again says whose debt it is: a cut piece by the slice it was cut from, a whole one by its own key. */
const uncut = { carriedDebt: raisedDebtKey("row-key", { paymentTransactionId: "charge-1", amountCents: 8_000 }) };
const stopped = { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS };
const answer = (over: object = {}) => [{ stripeRefundId: X, answered: true, source: "officer" as const, paymentRecoveryOperationId: "debt" as string | null, sliceIndex: null, ...over }];

/** What a closed row took from a refund that no longer pays it. */
const short = (cents: number, debts: Array<{ amountCents: number; carriedDebt?: string }> = [], rowId = "debt") => [{ rowId, cents, debts }];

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
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", carriedDebt: "key" },
    ] });
  });

  it("keeps each debt's share where it paid two card refunds, even when the officer named the second", () => {
    const rows = [row([marked(8_000)], { id: "first" }), row([marked(2_000)])];
    expect(failedAfterAnswer(rows, answer(), failed(10_000))).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "first", carriedDebt: "key" },
      { paymentTransactionId: "charge-1", amountCents: 2_000, madeByOperationId: "debt", carriedDebt: "key" },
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
      { paymentTransactionId: "charge-1", amountCents: 6_000, madeByOperationId: "debt", carriedDebt: "key" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt", carriedDebt: "key" },
      { paymentTransactionId: "charge-1", amountCents: 1_000, madeByOperationId: "other", carriedDebt: "key" },
    ] });
  });

  it("gives two debts of one charge and amount a key each", () => {
    expect(failedAfterAnswer([row([marked()], { id: "first" }), row([marked()])], answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "first", carriedDebt: "key" },
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", carriedDebt: "key", stripeKeySuffix: "refused1" },
    ] });
  });

  it("leaves the slice to its own row where that row stopped, for other refunds to pay first, waiting for an officer or not", () => {
    expect(failedAfterAnswer([row([marked()], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "its-slice", slices: [{ paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", carriedDebt: "key" }] });
    expect(failedAfterAnswer([row([marked(8_000, { cutFrom: undefined })], stopped)], answer(), failed())).toEqual({ owes: "its-slice", slices: [{ paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "debt", ...uncut }] });
  });

  it("owes nothing new where it had paid nothing: an open row still owes it all, a closed one needed none of it", () => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 8_000 }], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "named-row", operationId: "debt" });
    expect(failedAfterAnswer([row(null)], answer(), failed())).toEqual({ owes: "nothing" });
  });

  // The card refund it named was closed by a bank payment before the answer, so no slice is marked with it.
  describe("on a card refund that had closed before the answer", () => {
    const owed = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt", ...over });

    it("MUTATION: owes again what nothing explains of it, and never more than the refund was", () => {
      expect(failedAfterAnswer([row(null)], answer(), failed(), short(4_000))).toEqual({ owes: "own-row", slices: [owed(4_000)] });
      expect(failedAfterAnswer([row(null)], answer(), failed(), short(7_000))).toEqual({ owes: "own-row", slices: [owed(5_000)] });
      expect(failedAfterAnswer([row([marked(3_000)], { id: "other" }), row(null)], answer(), failed(), short(7_000))).toEqual({ owes: "own-row", slices: [owed(3_000, { madeByOperationId: "other", carriedDebt: "key" }), owed(2_000)] });
    });

    it("MUTATION: owes a debt listed twice on one slice, and cents no debt is listed for with none", () => {
      const listed = [{ amountCents: 2_000, carriedDebt: "first" }, { amountCents: 1_000, carriedDebt: "second" }, { amountCents: 1_500, carriedDebt: "first" }];
      const slices = (cents: number) => failedAfterAnswer([row(null)], answer(), failed(), short(cents, listed));
      expect(slices(4_000)).toEqual({ owes: "own-row", slices: [owed(3_000, { carriedDebt: "first" }), owed(1_000, { carriedDebt: "second" })] });
      expect(slices(5_000)).toEqual({ owes: "own-row", slices: [owed(3_500, { carriedDebt: "first" }), owed(1_000, { carriedDebt: "second" }), owed(500)] });
    });
  });
});

// ALP-1286: a bank payment closed the row "debt" without the $70.00 it had counted this refund as paying.
describe("a hand-made refund a bank close had counted on", () => {
  const debtOf = (rowId: string, amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeByOperationId: rowId, ...over });
  const other = (over: object = {}) => row([marked()], { id: "other", ...over });
  const named = answer({ paymentRecoveryOperationId: "other" });

  it("MUTATION: owes what the close left out though nobody said what it was for, and is decided as before where that is nothing", () => {
    expect(failedAfterAnswer([row(null)], [], failed(7_000), short(7_000))).toEqual({ owes: "own-row", slices: [debtOf("debt", 7_000)], countedAtClose: true });
    expect(failedAfterAnswer([row(null)], [], failed(7_000), short(0))).toBeNull();
  });

  it("MUTATION: owes it beside what the officer's answer names, on one row, and together never more than the refund was", () => {
    const owes = (cents: number) => failedAfterAnswer([other(), row(null)], named, failed(cents), short(7_000));
    expect(owes(12_000)).toEqual({ owes: "own-row", slices: [debtOf("other", 5_000, { carriedDebt: "key" }), debtOf("debt", 7_000)], countedAtClose: true });
    expect(owes(7_000)).toEqual({ owes: "own-row", slices: [debtOf("other", 5_000, { carriedDebt: "key" }), debtOf("debt", 2_000)], countedAtClose: true });
    expect(owes(5_000)).toEqual({ owes: "own-row", slices: [debtOf("other", 5_000, { carriedDebt: "key" })] });
  });

  it("the answer's own debt is placed first, whichever close is read first", () => {
    const both = [...short(7_000), ...short(4_000, [], "other")];
    expect(failedAfterAnswer([row(null, { id: "other" }), row(null)], named, failed(7_000), both)).toEqual({ owes: "own-row", slices: [debtOf("other", 4_000), debtOf("debt", 3_000)], countedAtClose: true });
  });

  it("leaves a card refund it was named for to owe by itself where that one is open, or stopped with it marked", () => {
    expect(failedAfterAnswer([other({ status: "FAILED", allocationPlan: [debtOf("x", 5_000)] }), row(null)], named, failed(7_000), short(7_000))).toEqual({ owes: "named-row", operationId: "other" });
    expect(failedAfterAnswer([other({ ...stopped, lastError: HELD }), row(null)], named, failed(7_000), short(7_000))).toMatchObject({ owes: "its-slice", slices: [debtOf("other", 5_000, { carriedDebt: "key" })] });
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
  const reads = async ({ rows = [closedRow()], refunds = [recorded(X, 7_000, "failed")], answers = answer(), closes = [close], fails = failed(7_000), isAppsOwn = false }: { isAppsOwn?: boolean;  rows?: object[]; refunds?: object[]; answers?: ReturnType<typeof answer>; closes?: object[]; fails?: ReturnType<typeof failed> } = {}) => {
    const tx = {
      paymentRecoveryOperation: { findMany: vi.fn(async () => rows) },
      paymentRefund: { findMany: vi.fn(async () => refunds) },
      manualRefundTask: { findMany: vi.fn(async () => closes.map((each) => ({ ...each, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("debt", { xeroRefundNote: "now" }) }))) },
      cardRefundDashboardAnswer: { findMany: vi.fn(async () => []) },
    };
    const owed = await readFailedAfterAnswer(tx as never, { id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0 }, answers, { isAppsOwn, ...fails });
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
    expect((await reads({ rows: [names({ madeRefundId: Y })], refunds: [recorded(X, 7_000), recorded(Y, 7_000, "succeeded", 30)] })).owed).toEqual({ owes: "nothing" });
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
      part(1_000, { madeByOperationId: "other", carriedDebt: raisedDebtKey("other", part(1_000)) }), part(3_000, { madeByOperationId: "debt", ...ofDebt(3_000) }), part(4_000, { madeByOperationId: "debt", ...ofDebt(4_000) }),
    ] });
  });

  it("MUTATION: a slice marked with the refund before the close is owed by that mark, and no more of the refund is", async () => {
    const marks = names({ countedAtClose: undefined, madeRefundId: X });
    expect((await reads({ rows: [marks], fails: failed(10_000), refunds: [recorded(X, 10_000, "failed")] })).owed).toEqual(owes(7_000, ofDebt(7_000)));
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
    const none = await reads({ answers: [], isAppsOwn: true });
    expect([none.owed, none.tx.paymentRecoveryOperation.findMany.mock.calls.length]).toEqual([null, 0]);
    const open = await reads({ rows: [closedRow({ status: "FAILED" })] });
    expect([open.owed, open.tx.paymentRefund.findMany.mock.calls.length]).toEqual([{ owes: "named-row", operationId: "debt" }, 0]);
  });

  // ALP-1286: nobody has said what it was for.
  describe("where a bank close had counted on it", () => {
    const left = (amountCents: number, over: object = {}) => ({ ...owes(amountCents, over), countedAtClose: true });
    const L = "re_L";
    // Stripe made it before the close, and the app recorded it after.
    const late = (status?: string) => ({ ...recorded(L, 7_000, status, 30), stripeCreatedAt: at(12) });

    it("MUTATION: reads the row its close named it on, or the one its amount had filled, only where a bank payment closed that one", async () => {
      expect((await reads({ rows: [names()], answers: [] })).owed).toEqual(left(7_000, ofDebt(7_000)));
      expect((await reads({ answers: [] })).owed).toEqual(left(7_000));
      expect((await reads({ answers: [], closes: [] })).owed).toBeNull();
      expect((await reads({ rows: [closedRow({ status: "FAILED" })], answers: [] })).owed).toBeNull();
    });

    it("MUTATION: once, where the part it was counted on is marked with it too", async () => {
      const read = await reads({ rows: [closedRow({ allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 7_000, countedAtClose: X, madeRefundId: X }, { paymentTransactionId: "charge-1", amountCents: 2_000 }] })], answers: answer({ sliceIndex: 0 }), refunds: [recorded(X, 9_000, "failed")], fails: failed(9_000) });
      expect(((read.owed as { slices?: { amountCents: number }[] } | null)?.slices ?? []).map((slice) => slice.amountCents)).toEqual([7_000]);
    });

    it("MUTATION: never for the app's own, which the row that sent it answers for", async () => {
      expect((await reads({ rows: [names()], answers: [], isAppsOwn: true })).owed).toBeNull();
    });

    it("MUTATION: though an officer has said since that it repaid another card refund, or none", async () => {
      const q = { ...closedRow({ id: "q", type: "REFUND_BOOKING_MODIFICATION", amountCents: 7_000, allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 7_000, madeRefundId: "re_app" }] }), idempotencyKey: "q" };
      const refunds = [recorded("re_app", 7_000, "succeeded", 5), recorded(X, 7_000, "failed")];
      expect((await reads({ rows: [q, names()], refunds, answers: answer({ paymentRecoveryOperationId: "q" }) })).owed).toEqual(left(7_000, ofDebt(7_000)));
      expect((await reads({ rows: [names()], answers: answer({ paymentRecoveryOperationId: null }) })).owed).toEqual(left(7_000, ofDebt(7_000)));
      // Closed by an earlier release, which named no refund on its parts.
      const unnamed = names({ countedAtClose: undefined });
      expect((await reads({ rows: [q, unnamed], refunds, answers: answer({ paymentRecoveryOperationId: "q" }) })).owed).toEqual(left(7_000));
      expect((await reads({ rows: [unnamed], answers: answer({ paymentRecoveryOperationId: null }) })).owed).toEqual(left(7_000));
      expect((await reads({ rows: [unnamed], answers: answer({ paymentRecoveryOperationId: null, answered: false, source: "undo" }) as never })).owed).toEqual(left(7_000));
    });

    it("MUTATION: less what pays that part now: the app's own refund recorded since, or one an officer named the row for", async () => {
      expect((await reads({ rows: [names()], answers: [], refunds: [recorded(X, 7_000, "failed"), late()] })).owed).toBeNull();
      expect((await reads({ rows: [names({ madeRefundId: L })], answers: [], refunds: [recorded(X, 7_000, "failed"), late()] })).owed).toBeNull();
      expect((await reads({ rows: [names()], answers: answer({ stripeRefundId: Y }), refunds: [recorded(X, 7_000, "failed"), recorded(Y, 3_000, "succeeded", 30)] })).owed).toEqual(left(4_000, ofDebt(7_000)));
      expect((await reads({ rows: [names(), raisedFor(L, 7_000)], answers: [], refunds: [recorded(X, 7_000, "failed"), late("failed")] })).owed).toBeNull();
    });
  });

  it("MUTATION: is null once a row owes the failure", async () => {
    expect((await reads({ rows: [closedRow(), raisedFor(X, 7_000)] })).owed).toBeNull();
  });

  // Repaid twice by hand: X paid the card refund first and is marked on it, and an officer named it for the others too, with nothing left to pay there.
  describe("where an officer named it for another refund as well", () => {
    const Z = "re_Z";
    const part = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, ...over });
    const whole = (amountCents: number) => [{ paymentTransactionId: "charge-1", amountCents, stripeKey: `modify_dates_refund_charge-1_${amountCents}` }];
    const debt = (plan: object[], over: object = {}) => closedRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "modification", stripeKeyPrefix: "modify_dates_refund", amountCents: plan.reduce((cents, each) => cents + (each as { amountCents: number }).amountCents, 0), allocationPlan: plan, ...over });
    /** The refunds fail one after another, each writing what it hands over before what it owes is read, as the failed-later writer does. */
    const failInTurn = async ({ rows, refunds, named = refunds.map((each) => each.stripeRefundId), order, closes = [], lost = false }: { rows: ReturnType<typeof debt>[]; refunds: ReturnType<typeof recorded>[]; named?: string[]; order: string[]; closes?: object[]; lost?: boolean }) => {
      const now = rows.map((each) => ({ ...each }));
      const onSlices: unknown[] = [];
      const tx = {
        paymentRecoveryOperation: {
          findMany: async () => now.map((each) => ({ ...each })),
          updateMany: async ({ where, data }: { where: { id: string }; data: object }) => (lost ? { count: 0 } : (Object.assign(now.find((each) => each.id === where.id)!, data), { count: 1 })),
        },
        paymentRefund: { findMany: async () => refunds },
        manualRefundTask: { findMany: async () => closes.map((each) => ({ ...each, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("debt", { xeroRefundNote: "now" }) })) },
        cardRefundDashboardAnswer: { findMany: async () => [], create: vi.fn(), updateMany: async ({ where, data }: { where: { stripeRefundId: string }; data: object }) => (onSlices.push([where.stripeRefundId, data]), { count: 1 }) },
      };
      const payment = { id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0 };
      const owed: unknown[] = [];
      let live = named.flatMap((stripeRefundId) => answer({ stripeRefundId }));
      for (const id of order) {
        const refund = refunds.find((each) => each.stripeRefundId === id)!;
        refund.status = "failed";
        const fails = { ...failed(refund.amountCents), stripeRefundId: id };
        if (!(await handMarksToOthersNamed(tx as never, payment, live, fails))) return { owed, now, onSlices, lost: true };
        const read = await readFailedAfterAnswer(tx as never, payment, live, { ...fails, isAppsOwn: false });
        owed.push(read);
        if (read?.owes === "own-row") now.push({ ...raisedFor(id, 0), amountCents: read.slices.reduce((cents, each) => cents + each.amountCents, 0), allocationPlan: read.slices } as never);
        live = live.filter((each) => each.stripeRefundId !== id);
      }
      return { owed, now, onSlices, lost: false };
    };
    /** Owed again, of a slice never cut, or (`ofWhole`) of one cut from a slice of those cents. */
    const again = (amountCents: number, ofWhole?: number) => ({ owes: "own-row", slices: [part(amountCents, { madeByOperationId: "debt", carriedDebt: ofWhole ? whole(ofWhole)[0]!.stripeKey : raisedDebtKey("modification", part(amountCents)) })] });

    it("MUTATION: owes nothing while the other pays it, and once when that one fails too, whichever is first", async () => {
      const twice = (order: string[]) => failInTurn({ rows: [debt([part(8_000, { madeRefundId: X })])], refunds: [recorded(X, 8_000), recorded(Y, 8_000)], order });
      const first = await twice([X]);
      expect([first.owed, first.now[0]!.allocationPlan, first.onSlices]).toEqual([[{ owes: "nothing" }], [part(8_000, { madeRefundId: Y })], [[Y, { sliceIndex: 0 }]]]);
      expect((await twice([X, Y])).owed).toEqual([{ owes: "nothing" }, again(8_000)]);
      expect((await twice([Y, X])).owed).toEqual([{ owes: "nothing" }, again(8_000)]);
    });

    it("MUTATION: owes only what the other leaves, and the rest once that one fails", async () => {
      const { owed, now, onSlices } = await failInTurn({ rows: [debt([part(5_000, { madeRefundId: X })])], refunds: [recorded(X, 8_000), recorded(Y, 2_000)], order: [X, Y] });
      expect(owed).toEqual([again(3_000, 5_000), again(2_000, 5_000)]);
      expect(now[0]!.allocationPlan).toEqual([part(3_000, { madeRefundId: X, cutFrom: whole(5_000) }), part(2_000, { madeRefundId: Y, cutFrom: whole(5_000) })]);
      expect(onSlices).toEqual([[Y, { sliceIndex: 1 }]]);
    });

    // The app made re_app and re_sent itself; only the second is not marked on the slice it paid.
    it("MUTATION: shares it between two others, and pays no other slice of the row", async () => {
      const rows = [debt([part(4_000), part(6_000, { madeRefundId: X }), part(1_000, { madeRefundId: "re_app" })])];
      const { owed, now } = await failInTurn({ rows, refunds: [recorded(X, 6_000), recorded(Y, 5_000), recorded(Z, 4_000), recorded("re_app", 1_000), recorded("re_sent", 4_000)], named: [X, Y, Z], order: [X, Y, Z] });
      expect(owed).toEqual([{ owes: "nothing" }, again(2_000, 6_000), { owes: "own-row", slices: [part(1_000, again(1_000, 6_000).slices[0]), part(3_000, again(3_000, 6_000).slices[0])] }]);
      expect(now[0]!.allocationPlan).toEqual([part(4_000), expect.objectContaining(part(1_000, { madeRefundId: Z })), part(1_000, { madeRefundId: "re_app" }), expect.objectContaining(part(2_000, { madeRefundId: Y })), expect.objectContaining(part(3_000, { madeRefundId: Z }))]);
    });

    // A bank payment of $20.00 closed the rest. One recorded after that close is never marked on the row: it would read as paid twice.
    it("MUTATION: one recorded after a bank payment closed it pays it without a mark", async () => {
      const late = (cents: number) => failInTurn({ rows: [debt([part(7_000, { madeRefundId: X }), part(2_000)])], refunds: [recorded(X, 7_000), recorded(Y, cents, "succeeded", 30)], order: [X, Y], closes: [close] });
      const all = await late(7_000);
      expect(all.owed).toEqual([{ owes: "nothing" }, expect.objectContaining({ owes: "own-row", slices: [expect.objectContaining(part(7_000, { madeByOperationId: "debt" }))] })]);
      expect([all.now[0]!.allocationPlan, all.onSlices]).toEqual([[part(7_000, { countedAtClose: X }), part(2_000)], []]);
      const some = await late(4_000);
      expect(some.owed.map((each) => (each as { slices: { amountCents: number }[] }).slices.map((slice) => slice.amountCents))).toEqual([[3_000], [4_000]]);
    });

    // $40.00 marked with X, $30.00 the close counted on Z, which has failed: Y pays that first, so $10.00 of its $40.00 is left for X's.
    it("MUTATION: what nothing explains of the row takes the other's cents first", async () => {
      const rows = [debt([part(4_000, { madeRefundId: X }), part(3_000, { countedAtClose: Z }), part(2_000)])];
      const { owed } = await failInTurn({ rows, refunds: [recorded(X, 4_000), recorded(Y, 4_000), recorded(Z, 3_000, "failed")], named: [X, Y], order: [X], closes: [close] });
      expect(owed).toEqual([again(3_000, 4_000)]);
    });

    it("hands nothing over where the other has failed, was named for another card refund, or was said to repay none", async () => {
      const rows = () => [debt([part(8_000, { madeRefundId: X })])];
      const stays = async (status: string, named: string[]) => (await failInTurn({ rows: rows(), refunds: [recorded(X, 8_000), recorded(Y, 8_000, status)], named, order: [X] })).owed;
      expect(await stays("failed", [X, Y])).toEqual([again(8_000)]);
      expect(await stays("succeeded", [X])).toEqual([again(8_000)]);
    });

    it("MUTATION: decides nothing where the row was written meanwhile", async () => {
      const { owed, lost } = await failInTurn({ rows: [debt([part(8_000, { madeRefundId: X })])], refunds: [recorded(X, 8_000), recorded(Y, 8_000)], order: [X], lost: true });
      expect([owed, lost]).toEqual([[], true]);
    });
  });
});

// ALP-1347. Each row owes its parts, and `bank` is what a bank payment closed it for. X, made by hand, is the refund that fails.
describe("what a hand-made refund's failure leaves each closed card refund short of", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
  const part = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, ...over });
  const debtRow = (id: string, parts: object[] | null, over: object = {}) => ({
    id, type: parts ? "REFUND_BOOKING_MODIFICATION" : "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: parts ? id : buildSupersededPaymentRefundRecoveryIdempotencyKey("charge-1", "pi_1"), stripeKeyPrefix: null, paymentTransactionId: parts ? null : "charge-1",
    status: "SUCCEEDED", attempts: 5, lastError: null, amountCents: (parts ?? []).reduce((cents: number, each) => cents + (each as { amountCents: number }).amountCents, 0), allocationPlan: parts, bookingId: "b-1", paymentId: "pay-1", createdAt: at(0), succeededAt: at(20), ...over,
  });
  const openRow = (id: string, parts: object[], over: object = {}) => debtRow(id, parts, { status: "FAILED", succeededAt: null, ...over });
  const made = (stripeRefundId: string, amountCents: number, status = "succeeded", minute = 10) => ({ stripeRefundId, paymentTransactionId: "charge-1", amountCents, status, createdAt: at(minute), stripeCreatedAt: at(minute) });
  const named = (stripeRefundId: string, debtId: string | null) => ({ stripeRefundId, answered: true, source: "officer" as const, paymentRecoveryOperationId: debtId, sliceIndex: null });
  type Case = { before: ReturnType<typeof debtRow>[]; now?: ReturnType<typeof debtRow>[]; cents: number; bank?: Record<string, number>; kept?: Record<string, number>; others?: ReturnType<typeof made>[]; answers?: ReturnType<typeof named>[]; together?: string[]; spare?: Record<string, number> };
  const short = async ({ before, now = before, cents, bank = {}, kept = {}, others = [], answers = [], together = [X], spare = {} }: Case) => {
    const tx = {
      payment: { findUniqueOrThrow: async () => ({ id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0 }) },
      paymentRecoveryOperation: { findMany: async () => now },
      paymentRefund: { findMany: async () => [made(X, cents, "failed"), ...others] },
      manualRefundTask: { findMany: async () => Object.entries(bank).map(([id, amountCents]) => ({ createdAt: at(20), amountCents, raisedAmountCents: amountCents + (kept[id] ?? 0), kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(id, { xeroRefundNote: "now" }) })) },
      cardRefundDashboardAnswer: { findMany: async () => [] },
    };
    const stood = { id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0, recoveryOperations: before, refunds: [made(X, cents, "failed"), ...others], dashboardRefundAnswers: answers };
    const owingMore = openRowsOwingMoreOnceFailed(stood as never, { ...stood, recoveryOperations: now } as never, [X]);
    const mostCents = centsOnNoOpenRow(failed(cents), owingMore, new Map());
    return (await shortOfClosedRows(tx as never, { paymentId: "pay-1", answers, refund: failed(cents), mostCents, failedIds: together, spareFor: async () => new Map(Object.entries(spare)) })).map(({ amountCents, madeByOperationId, paymentTransactionId, carriedDebt }) => [amountCents, madeByOperationId, paymentTransactionId, carriedDebt !== undefined]);
  };

  it("MUTATION: a bank close that was for less than the card refund owed, and named no refund: what nothing pays now, and no more than the refund was", async () => {
    const before = [debtRow("B", [part(8_000)])];
    expect(await short({ before, bank: { B: 7_000 }, cents: 4_000 })).toEqual([[1_000, "B", "charge-1", true]]);
    expect(await short({ before, bank: { B: 3_000 }, cents: 4_000 })).toEqual([[4_000, "B", "charge-1", true]]);
    expect(await short({ before, bank: { B: 8_000 }, cents: 4_000 })).toEqual([]);
  });

  it("MUTATION: what the club kept is not owed, nor what another refund an officer named the row for still pays", async () => {
    const before = [debtRow("B", [part(8_000)])];
    expect(await short({ before, bank: { B: 3_000 }, kept: { B: 5_000 }, cents: 4_000 })).toEqual([]);
    expect(await short({ before, bank: { B: 3_000 }, cents: 4_000, others: [made("re_Y", 3_500)], answers: [named("re_Y", "B")] })).toEqual([[1_500, "B", "charge-1", true]]);
  });

  it("MUTATION: a close that named the refund it counted says the debt", async () => {
    const before = [debtRow("B", [part(7_000, { countedAtClose: "re_Y" }), part(2_000)])];
    const gone = { before, bank: { B: 2_000 }, cents: 4_000 };
    expect(await short({ ...gone, others: [made("re_Y", 7_000)] })).toEqual([]);
    expect(await short({ ...gone, others: [made("re_Y", 7_000, "failed")] })).toEqual([[4_000, "B", "charge-1", true]]);
  });

  it("MUTATION: each closed card refund once, oldest first, and together never more than the refund was", async () => {
    const before = [debtRow("B", [part(8_000)]), debtRow("C", [part(8_000)], { createdAt: at(1) })];
    expect(await short({ before, bank: { B: 7_000, C: 5_000 }, cents: 5_000 })).toEqual([[1_000, "B", "charge-1", true], [3_000, "C", "charge-1", true]]);
    expect(await short({ before, bank: { B: 7_000, C: 5_000 }, cents: 2_000 })).toEqual([[1_000, "B", "charge-1", true], [1_000, "C", "charge-1", true]]);
  });

  it("MUTATION: less what the open rows owe more of since, and what the refund's own row owes already", async () => {
    const closed = debtRow("B", [part(8_000)]);
    const beside = (now: ReturnType<typeof debtRow>[], before = [closed]) => short({ before, now: [closed, ...now], bank: { B: 3_000 }, cents: 5_000 });
    // Another debt's slice was marked with the refund, and is not any more.
    expect(await beside([openRow("O", [part(4_000)])], [closed, openRow("O", [part(4_000, { madeRefundId: X })])])).toEqual([[1_000, "B", "charge-1", true]]);
    const raised = { ...openRow("raised", [part(5_000, { madeByOperationId: "B" })]), idempotencyKey: buildCardRefundFailedLaterRecoveryKey(X) };
    expect(await beside([raised])).toEqual([]);
  });

  it("MUTATION: one with no plan that no bank payment closed is short only of what this refund had paid of it", async () => {
    const S = debtRow("S", null, { amountCents: 8_000 });
    expect(await short({ before: [S], cents: 8_000 })).toEqual([[8_000, "S", "charge-1", false]]);
    // $30.00 of it was paid in a way nothing here says, before this refund and since.
    expect(await short({ before: [S], cents: 5_000 })).toEqual([[5_000, "S", "charge-1", false]]);
    // Made before the row was raised, it never paid any of it.
    expect(await short({ before: [{ ...S, createdAt: at(15) }], cents: 5_000 })).toEqual([]);
  });

  // "Nothing left owed" leaves no mark on a slice that re-sends a failed refund (#4312).
  it("MUTATION: one with a plan that no bank payment closed: what the refund had paid by its amount, and not what its own row owes for its mark", async () => {
    expect(await short({ before: [debtRow("B", [part(8_000)])], cents: 8_000 })).toEqual([[8_000, "B", "charge-1", true]]);
    expect(await short({ before: [debtRow("B", [part(8_000)])], cents: 4_000 })).toEqual([]);
    expect(await short({ before: [debtRow("B", [part(8_000, { madeRefundId: X })])], cents: 8_000 })).toEqual([]);
    // Another refund takes its place by its amount.
    expect(await short({ before: [debtRow("B", [part(8_000)])], cents: 8_000, others: [made("re_Y", 8_000)] })).toEqual([]);
  });

  it("MUTATION: where the close named no refund, the debts it can be are the last of the row, which a bank payment reaches last", async () => {
    const tx = await short({ before: [debtRow("B", [part(3_000), part(5_000)])], bank: { B: 2_000 }, cents: 6_000 });
    expect(tx).toEqual([[5_000, "B", "charge-1", true], [1_000, "B", "charge-1", true]]);
  });

  it("MUTATION: what a refund named for another card refund has over pays it first, the row whose close counted that refund before an older one", async () => {
    const before = [debtRow("B", [part(8_000)]), debtRow("C", [part(3_000, { countedAtClose: "re_Y" }), part(3_000)], { createdAt: at(1) })];
    const gone = { before, bank: { B: 6_000, C: 3_000 }, cents: 6_000, others: [made("re_Y", 3_000)], answers: [named("re_Y", "D")] };
    expect(await short(gone)).toEqual([[2_000, "B", "charge-1", true], [3_000, "C", "charge-1", true]]);
    expect(await short({ ...gone, spare: { re_Y: 3_000 } })).toEqual([[2_000, "B", "charge-1", true]]);
    expect(await short({ ...gone, spare: { re_Y: 4_000 } })).toEqual([[1_000, "B", "charge-1", true]]);
    expect(await short({ ...gone, spare: { re_Y: 9_000 } })).toEqual([]);
  });

  it("MUTATION: of a row no bank payment closed, what two that fail together took, though neither did alone", async () => {
    const S = debtRow("S", null, { amountCents: 8_000 });
    const both = { before: [S], cents: 8_000, others: [made("re_Y", 8_000, "failed")] };
    expect(await short({ ...both, together: [X, "re_Y"] })).toEqual([[8_000, "S", "charge-1", false]]);
    // The other failed before: its own row owes it, so this one took nothing.
    const raised = { ...openRow("raised", [part(8_000, { madeByOperationId: "S" })]), idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_Y") };
    expect(await short({ ...both, before: [S, raised] })).toEqual([]);
    expect(await short({ ...both, before: [S, raised], together: [X, "re_Y"] })).toEqual([]);
  });

  it("MUTATION: an open row's cents come off once between the refunds that fail together", () => {
    const ofDelivery = new Map([["O", 5_000]]);
    const owes = [{ operationId: "O", cents: 5_000 }, { operationId: "raised", cents: 1_000 }];
    expect(centsOnNoOpenRow({ amountCents: 8_000 }, owes, ofDelivery)).toBe(2_000);
    expect(centsOnNoOpenRow({ amountCents: 8_000 }, owes, ofDelivery)).toBe(7_000);
    expect(centsOnNoOpenRow({ amountCents: 3_000 }, owes, new Map([["O", 5_000]]))).toBe(0);
  });

  // An officer is told to answer "It paid none of them" for a refund a closed card refund used up.
  it("MUTATION: one said to have paid none still pays the card refund whose close counted it, while it stands", async () => {
    const B = debtRow("B", [part(4_000, { countedAtClose: "re_Y" }), part(4_000)]);
    const gone = (status: string, over: Partial<Case> = {}) => ({ before: [B], bank: { B: 4_000 }, cents: 3_000, others: [made("re_Y", 4_000, status)], answers: [named("re_Y", null)], ...over });
    expect(await short(gone("succeeded"))).toEqual([]);
    expect(await short(gone("failed"))).toEqual([[3_000, "B", "charge-1", true]]);
    // So what fails is listed for the card refund it did pay: N, which no bank payment closed.
    const N = debtRow("N", [part(3_000, { failedRefundIds: ["re_old"] })], { createdAt: at(1) });
    expect(await short(gone("succeeded", { before: [B, N] }))).toEqual([[3_000, "N", "charge-1", true]]);
    // Said to have paid another card refund, or counted by no close that says so, it pays nothing here.
    expect(await short(gone("succeeded", { answers: [named("re_Y", "D")] }))).toEqual([[3_000, "B", "charge-1", true]]);
    expect(await short(gone("succeeded", { before: [debtRow("B", [part(4_000), part(4_000)])] }))).toEqual([[3_000, "B", "charge-1", true]]);
  });

  it("is nothing where every card refund is still open", async () => {
    expect(await short({ before: [openRow("O", [part(8_000)])], cents: 4_000 })).toEqual([]);
  });
});

describe("the order one delivery's failures are decided in", () => {
  it("MUTATION: the app's own, then those made by hand, then those an officer named a debt for, and alike ones by refund id", async () => {
    const tx = { payment: { findUnique: async () => ({ bookingId: "b-1" }) }, cardRefundDashboardAnswer: { findMany: async () => [...answer({ stripeRefundId: "re_1" }), ...answer({ stripeRefundId: "re_0" })], create: vi.fn(), updateMany: vi.fn() } };
    const seen = (ids: string[]) => ids.map((id) => ({ refund: { id, metadata: (id.startsWith("re_app") ? { bookingId: "b-1" } : {}) as Record<string, string> } }));
    for (const ids of [["re_1", "re_h2", "re_app", "re_h1", "re_0"], ["re_0", "re_h1", "re_h2", "re_1", "re_app"]]) {
      expect((await inDecisionOrder(tx as never, "pay-1", seen(ids))).map(({ refund }) => refund.id)).toEqual(["re_app", "re_h1", "re_h2", "re_0", "re_1"]);
    }
  });
});
