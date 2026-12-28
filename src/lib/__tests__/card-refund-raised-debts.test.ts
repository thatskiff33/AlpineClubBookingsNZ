import { describe, expect, it } from "vitest";
import { failedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { planPaidBy, planWithoutRefund, raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { centsMadeBySlice, centsMovedOn, centsOnDebts, debtsOfRaisedRow, rowAtBankClose, slicesOwingAgain, type RaisedDebt } from "@/lib/card-refund-raised-debts";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import { parseRefundAllocationPlan, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";
import { deadCardRefundStillOwed } from "@/lib/card-refund-dead-row";
import { stillOwedRestSlices } from "@/lib/card-refund-paid-another-way-rest";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";

/** ALP-1203 (INV-PAY-190): one hand-made refund had paid several card refunds and failed, so one row owes them all again. */
const X = "re_X";
const slice = (amountCents: number, over: Partial<RefundAllocationSlice> = {}): RefundAllocationSlice => ({ paymentTransactionId: "charge-1", amountCents, ...over });
const paidByX = (amountCents: number) => slice(amountCents, { madeRefundId: X });
const row = (id: string, plan: RefundAllocationSlice[], idempotencyKey = `row-key-${id}`) =>
  ({ id, idempotencyKey, amountCents: plan.reduce((sum, each) => sum + each.amountCents, 0), allocationPlan: plan, succeededAt: null as Date | null });
const raisedFor = (refundId: string, plan: RefundAllocationSlice[], id = `raised-${refundId}`) => row(id, plan, buildCardRefundFailedLaterRecoveryKey(refundId));

describe("which slices of the raised row owe one card refund's debt again", () => {
  const first = row("first", [paidByX(8_000)]);
  const second = row("second", [paidByX(2_000)]);

  it("are the ones that name its row, whichever comes first", () => {
    const [ofFirst, ofSecond] = [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })];
    expect(slicesOwingAgain(raisedFor(X, [ofFirst, ofSecond]), second, X, 0)).toEqual([1]);
    expect(slicesOwingAgain(raisedFor(X, [ofSecond, ofFirst]), second, X, 0)).toEqual([0]);
  });

  it("are told apart by their place where the refund had paid two equal slices of one row", () => {
    const twice = row("twice", [slice(1_000), paidByX(2_000), { ...paidByX(2_000), stripeKeySuffix: "refused1" }]);
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "twice" }), slice(2_000, { madeByOperationId: "twice", stripeKeySuffix: "refused1" })]);
    expect(slicesOwingAgain(raised, twice, X, 1)).toEqual([1]);
    expect(slicesOwingAgain(raised, twice, X, 2)).toEqual([2]);
  });

  it("are every piece of a slice an answer has cut since", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })]);
    const cut = planPaidBy({ ...raised, type: "REFUND_BOOKING_MODIFICATION", stripeKeyPrefix: "raised", bookingId: "b-1", paymentTransactionId: null }, [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-2", cents: 5_000 }])!;
    // The $20.00 slice is paid whole and $30.00 of the $80.00 one, whose piece goes to the end.
    expect(cut.map(({ amountCents, madeRefundId, madeByOperationId }) => [amountCents, madeRefundId ?? null, madeByOperationId])).toEqual([
      [5_000, null, "first"], [2_000, "re_Y", "second"], [3_000, "re_Y", "first"],
    ]);
    expect(slicesOwingAgain({ ...raised, allocationPlan: cut }, first, X, 0)).toEqual([0, 2]);
    expect(slicesOwingAgain({ ...raised, allocationPlan: cut }, second, X, 0)).toEqual([1]);
  });

  it("are the first where the row names no maker, as one raised before a refund could pay several did", () => {
    expect(slicesOwingAgain(raisedFor(X, [slice(8_000)]), second, X, 0)).toEqual([0]);
  });
});

it("two equal debts raised together stay two through a cut across both and its Undo", () => {
  const paid = [paidByX(4_000)];
  const debt = (id: string) => ({ id, status: "SUCCEEDED", attempts: 0, lastError: null, allocationPlan: paid });
  const answers = [{ stripeRefundId: X, answered: true, source: "officer" as const, paymentRecoveryOperationId: "one", sliceIndex: 0 }];
  const raised = failedAfterAnswer([debt("one"), debt("two")], answers, { stripeRefundId: X, paymentTransactionId: "charge-1", amountCents: 8_000 });
  if (raised?.owes !== "own-row") throw new Error("It owes both again on a row of its own.");
  const cutRow = { ...raisedFor(X, raised.slices), type: "REFUND_BOOKING_MODIFICATION" as const, stripeKeyPrefix: null, bookingId: "b-1", paymentTransactionId: null };
  const cut = planPaidBy(cutRow, [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-2", cents: 6_000 }])!;
  const undone = planWithoutRefund({ ...cutRow, allocationPlan: cut }, "re_Y")!.plan!;
  expect(undone.map(({ amountCents, madeByOperationId, madeRefundId }) => [amountCents, madeByOperationId, madeRefundId])).toEqual([[4_000, "one", undefined], [4_000, "two", undefined]]);
});

describe("what a part close leaves owed of a raised row", () => {
  /** As the close carries it: the row's unsent slices, less what the bank paid, on the keys the new row is written with. */
  const carriedOff = (from: ReturnType<typeof row>, paidCents: number) => {
    const operation = { ...from, type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: 5, nextRetryAt: null, lastError: null, stripeKeyPrefix: from.idempotencyKey, bookingId: "b-1", paymentTransactionId: null, createdAt: new Date("2026-06-20T00:00:00.000Z"), succeededAt: null };
    const payment = { id: "p-1", status: "SUCCEEDED", amountCents: 50_000, refundedAmountCents: 0, refunds: [], dashboardRefundAnswers: [], recoveryOperations: [operation], transactions: [], creditNotes: [], booking: { manualRefundTasks: [], refundRequests: [] } };
    const { unsent } = deadCardRefundStillOwed(payment as never, from.id);
    return onOwnKeys(stillOwedRestSlices(unsent, paidCents, from.amountCents - paidCents));
  };
  const raised = raisedFor(X, [slice(4_000, { madeByOperationId: "one" }), slice(4_000, { madeByOperationId: "two", stripeKeySuffix: "refused1" })]);

  it("says which debt each slice is, and not on a row that owed one", () => {
    expect(carriedOff(raised, 1_000).map(({ amountCents, carriedDebt }) => [amountCents, carriedDebt])).toEqual([
      [3_000, `${raised.idempotencyKey}_charge-1_4000`], [4_000, `${raised.idempotencyKey}_charge-1_4000_refused1`],
    ]);
    expect(carriedOff(raisedFor(X, [slice(8_000, { madeByOperationId: "one" })]), 1_000)).toEqual([slice(7_000)]);
    expect(carriedOff(row("edit", [slice(4_000), slice(5_000)]), 1_000).some((each) => each.carriedDebt)).toBe(false);
  });

  it("two equal debts stay two on it through a cut across both and its Undo, each still the debt it was", () => {
    const plan = carriedOff(raised, 0);
    const debts = plan.map(({ amountCents, carriedDebt }) => [amountCents, carriedDebt]);
    expect(new Set(debts.map(([, debt]) => debt)).size).toBe(2);
    const rest = { ...row("rest", plan, buildCardRefundStillOwedRecoveryKey("close")), type: "REFUND_BOOKING_MODIFICATION" as const, stripeKeyPrefix: null, bookingId: "b-1", paymentTransactionId: null };
    const cut = planPaidBy(rest, [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-2", cents: 6_000 }])!;
    expect(cut.reduce((of, { carriedDebt, amountCents }) => of.set(carriedDebt, (of.get(carriedDebt) ?? 0) + amountCents), new Map())).toEqual(new Map(debts.map(([cents, debt]) => [debt, cents])));
    expect(parseRefundAllocationPlan(JSON.parse(JSON.stringify(cut)))).toEqual(cut);
    const undone = planWithoutRefund({ ...rest, allocationPlan: cut }, "re_Y")!.plan!;
    expect(undone.map(({ amountCents, carriedDebt }) => [amountCents, carriedDebt])).toEqual(debts);
  });
});

describe("the debts a row owes and the rows each came through", () => {
  type Row = ReturnType<typeof row>;
  const debtsOf = (of: Row, rows: Row[], carriedFrom = new Map<string, string>()) =>
    debtsOfRaisedRow(of, { rows: [...rows, of], payment: undefined, carriedFrom }, new Map(of.allocationPlan.flatMap((each, index) => (each.madeRefundId ? [[index, each.amountCents] as const] : []))));

  it("each follows its own chain where the refund that paid them again failed too", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first", madeRefundId: "re_Z" }), slice(2_000, { madeByOperationId: "second", madeRefundId: "re_Z" })]);
    const again = raisedFor("re_Z", [slice(8_000, { madeByOperationId: raised.id }), slice(2_000, { madeByOperationId: raised.id })]);
    expect(debtsOf(again, [row("first", [paidByX(8_000)]), row("second", [paidByX(2_000)]), raised])).toEqual([
      { amountCents: 8_000, makers: [raised.id, "first"] },
      { amountCents: 2_000, makers: [raised.id, "second"] },
    ]);
  });

  it("puts what was paid since first", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second", madeRefundId: "re_Z" })]);
    expect(debtsOf(raised, [row("first", [paidByX(8_000)]), row("second", [paidByX(2_000)])])).toEqual([
      { amountCents: 2_000, makers: ["second"], made: true },
      { amountCents: 8_000, makers: ["first"] },
    ]);
  });

  it("puts what moved on with a refund that failed too behind what is still paid, and before what is unpaid", () => {
    const raised = raisedFor(X, [slice(1_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "first", madeRefundId: "re_Z" }), slice(4_000, { madeByOperationId: "first", madeRefundId: "re_Y" })]);
    const debts = debtsOf(raised, [row("first", [paidByX(7_000)]), raisedFor("re_Z", [slice(2_000, { madeByOperationId: raised.id })])]);
    expect(debts.map(({ amountCents, made, moved }) => [amountCents, made, moved])).toEqual([[4_000, true, undefined], [2_000, undefined, true], [1_000, undefined, undefined]]);
    expect(centsMovedOn(debts)).toBe(2_000);
  });

  it("puts one a recorded refund counts on first though it is not marked, but for a refund first recorded after a bank payment closed the row", () => {
    const CLOSED = new Date("2026-06-25T00:00:00.000Z");
    const plan = [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })];
    const raised = { ...raisedFor(X, plan), type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: 5, stripeKeyPrefix: null, bookingId: "b-1", paymentTransactionId: null, createdAt: new Date("2026-06-20T00:00:00.000Z"), succeededAt: CLOSED };
    const madeOn = (createdAt: Date) => ({
      id: "p-1", refundedAmountCents: 2_000, dashboardRefundAnswers: [], transactions: [], recoveryOperations: [raised],
      refunds: [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-1", amountCents: 2_000, status: "succeeded", stripeCreatedAt: createdAt, createdAt }],
    }) as never;
    const inTime = madeOn(new Date("2026-06-24T00:00:00.000Z"));
    const late = madeOn(new Date("2026-06-26T00:00:00.000Z"));
    expect(centsMadeBySlice(inTime, raised, true)).toEqual(new Map([[1, 2_000]]));
    expect(centsMadeBySlice(late, raised, true)).toEqual(new Map());
    expect(centsMadeBySlice(late, raised)).toEqual(new Map([[1, 2_000]]));
    expect(centsMadeBySlice(late, { ...raised, id: "another" })).toEqual(new Map());
    expect(centsMadeBySlice(undefined, raised)).toEqual(new Map());
    expect(debtsOfRaisedRow(raised, { rows: [raised], payment: inTime, carriedFrom: new Map() }, centsMadeBySlice(inTime, raised)).map(({ amountCents, made }) => [amountCents, made])).toEqual([[2_000, true], [8_000, undefined]]);
  });

  describe("as the bank payment that closed it found it", () => {
    const [RAISED, BEFORE, CLOSED, LATE] = [20, 24, 25, 26].map((day) => new Date(`2026-06-${day}T00:00:00.000Z`));
    // Each debt on a charge of its own, so each refund can fill only one. `counted` is one the close found counting there, unmarked.
    const on = (charge: string, amountCents: number, over: Partial<RefundAllocationSlice> = {}) => slice(amountCents, { paymentTransactionId: charge, madeByOperationId: "first", ...over });
    const counted = (charge: string) => ({ countedAtClose: `re_${charge}` });
    const refund = (charge: string, amountCents: number, status = "failed", over: object = {}) =>
      ({ stripeRefundId: `re_${charge}`, paymentTransactionId: charge, amountCents, status, stripeCreatedAt: BEFORE, createdAt: BEFORE, ...over });
    const find = (plan: RefundAllocationSlice[], refunds: Array<ReturnType<typeof refund>>, { others = [], carriedFrom = new Map(), answers = [] }: { others?: Row[]; carriedFrom?: Map<string, string>; answers?: object[] } = {}) => {
      const operation = { type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 5, stripeKeyPrefix: null, bookingId: "b-1", paymentTransactionId: null, createdAt: RAISED };
      const raised = { ...raisedFor(X, plan), ...operation, succeededAt: CLOSED };
      const rows = [raised, ...others.map((other) => ({ ...other, ...operation, createdAt: LATE }))];
      const { debts, ...cents } = rowAtBankClose(raised, { rows, payment: { id: "p-1", refundedAmountCents: 0, dashboardRefundAnswers: answers, transactions: [], recoveryOperations: rows, refunds } as never, carriedFrom });
      return { ...cents, debts: debts.map(({ amountCents, made, moved, lapsed }) => [amountCents, made ? "made" : moved ? "moved" : lapsed ? "lapsed" : "unpaid"]) };
    };

    it("MUTATION: a debt a refund counted on then is never the bank's, once that refund has failed", () => {
      const plan = [on("bank", 1_000), on("carried", 3_000), on("asked", 800, counted("asked")), on("again", 400, { madeRefundId: "re_again" }), on("card", 200, counted("card"))];
      const refunds = [refund("bank", 1_000), refund("carried", 3_000), refund("asked", 800), refund("again", 400), refund("card", 200, "succeeded")];
      const rest = row("rest", [slice(3_000)], buildCardRefundStillOwedRecoveryKey("close"));
      expect(find(plan, refunds, { others: [raisedFor("re_again", [slice(400)]), rest], carriedFrom: new Map([[rest.idempotencyKey, `raised-${X}`]]) })).toEqual({
        madeCents: 200, lapsedCents: 800, debts: [[200, "made"], [400, "moved"], [800, "lapsed"], [1_000, "unpaid"], [3_000, "unpaid"]],
      });
    });

    it("MUTATION: a debt a refund was counted on moved on with it only where it is this row's debt that is owed again", () => {
      const plan = [on("bank", 1_000), on("asked", 800, counted("asked"))];
      const again = (maker: string) => find(plan, [refund("asked", 800)], { others: [raisedFor("re_asked", [slice(800, { madeByOperationId: maker })])] });
      expect(again(`raised-${X}`)).toEqual({ madeCents: 0, lapsedCents: 0, debts: [[800, "moved"], [1_000, "unpaid"]] });
      expect(again("another")).toEqual({ madeCents: 0, lapsedCents: 800, debts: [[800, "lapsed"], [1_000, "unpaid"]] });
    });

    it("MUTATION: what an officer says of that refund after the close decides whether it still paid the debt", () => {
      const plan = [on("bank", 1_000), on("asked", 800, counted("asked"))];
      const said = (over: object) => find(plan, [refund("asked", 800, "succeeded")], { answers: [{ stripeRefundId: "re_asked", answered: true, source: "officer", paymentRecoveryOperationId: null, sliceIndex: null, ...over }] });
      const paid = { madeCents: 800, lapsedCents: 0, debts: [[800, "made"], [1_000, "unpaid"]] };
      const unpaid = { madeCents: 0, lapsedCents: 800, debts: [[800, "lapsed"], [1_000, "unpaid"]] };
      expect(said({ answered: false, source: "automatic" })).toEqual(paid);
      expect(said({ paymentRecoveryOperationId: `raised-${X}` })).toEqual(paid);
      expect(said({ paymentRecoveryOperationId: "another" })).toEqual(unpaid);
      expect(said({})).toEqual(unpaid);
      expect(said({ answered: false, source: "undo" })).toEqual(unpaid);
    });

    it("MUTATION: once that refund has failed, another an officer named the row for pays the debt, where it covers it and no row owes it", () => {
      const plan = [on("bank", 1_000), on("asked", 800, counted("asked"))];
      const names = (paymentRecoveryOperationId: string) => [{ stripeRefundId: "re_other", answered: true, source: "officer", paymentRecoveryOperationId, sliceIndex: null }];
      const other = (amountCents: number, { row: named = `raised-${X}`, status = "succeeded", others = [] as Row[], made = plan } = {}) =>
        find(made, [refund("asked", 800), refund("other", amountCents, status)], { answers: names(named), others });
      const lapsed = { madeCents: 0, lapsedCents: 800, debts: [[800, "lapsed"], [1_000, "unpaid"]] };
      expect(other(800)).toEqual({ madeCents: 800, lapsedCents: 0, debts: [[800, "made"], [1_000, "unpaid"]] });
      // Never what the bank paid, whatever that refund has left.
      expect(other(1_800)).toMatchObject({ madeCents: 800, lapsedCents: 0 });
      expect(other(700)).toEqual(lapsed);
      expect(other(800, { row: "another" })).toEqual(lapsed);
      expect(other(800, { status: "failed" })).toEqual(lapsed);
      expect(other(800, { others: [row("paid", [slice(100, { madeRefundId: "re_other" })])] })).toEqual(lapsed);
      expect(other(800, { others: [raisedFor("re_asked", [slice(800, { madeByOperationId: `raised-${X}` })])] })).toEqual({ madeCents: 0, lapsedCents: 0, debts: [[800, "moved"], [1_000, "unpaid"]] });
      // Two such debts, and enough for one.
      expect(other(1_500, { made: [on("asked", 800, counted("asked")), on("again", 800, counted("again"))] })).toMatchObject({ madeCents: 800, lapsedCents: 800 });
      // Marked with a refund that failed since and was handed on, the debt is that row's.
      expect(other(800, { made: [on("bank", 1_000), on("asked", 800, { ...counted("asked"), madeRefundId: "re_gone" })], others: [raisedFor("re_gone", [slice(800)])] })).toEqual({ madeCents: 0, lapsedCents: 0, debts: [[800, "moved"], [1_000, "unpaid"]] });
    });

    it("MUTATION: a row raised for that refund owes the debt now, and is told as that debt", () => {
      const asked = raisedFor("re_asked", [slice(800, { madeByOperationId: `raised-${X}` })]);
      const plan = [on("bank", 1_000), on("asked", 800, { ...counted("asked"), madeByOperationId: "second" })];
      expect(find(plan, [refund("asked", 800)], { others: [asked] })).toEqual({ madeCents: 0, lapsedCents: 0, debts: [[800, "moved"], [1_000, "unpaid"]] });
      expect(debtsOf(asked, [row("first", []), row("second", []), raisedFor(X, plan)])[0]!.makers).toEqual([`raised-${X}`, "second"]);
    });

    it("MUTATION: a refund first recorded after the close pays only a debt the bank did not", () => {
      const late = (charge: string, amountCents: number) => refund(charge, amountCents, "succeeded", { stripeRefundId: `re_late_${charge}`, createdAt: LATE });
      expect(find([on("bank", 1_000), on("asked", 800, counted("asked"))], [refund("asked", 800), late("bank", 1_000), late("asked", 800)])).toEqual({ madeCents: 800, lapsedCents: 0, debts: [[800, "made"], [1_000, "unpaid"]] });
    });
  });

  it("ends where two rows name each other, and has no chain where no row made the refund", () => {
    const one = raisedFor("re_1", [slice(1_000, { madeByOperationId: "raised-re_2", madeRefundId: "re_2" })]);
    const two = raisedFor("re_2", [slice(1_000, { madeByOperationId: "raised-re_1", madeRefundId: "re_1" })]);
    expect(debtsOf(two, [one])[0]!.makers).toEqual(["raised-re_1", "raised-re_2"]);
    expect(debtsOf(raisedFor(X, [slice(1_000, { madeByOperationId: null })]), [])).toEqual([{ amountCents: 1_000, makers: [] }]);
    expect(debtsOf(row("edit", [slice(1_000), slice(2_000)]), [])).toEqual([{ amountCents: 3_000, makers: [] }]);
  });

  describe("on what a part close left owed", () => {
    const makers = [row("first", [paidByX(8_000)]), row("second", [paidByX(2_000)])];
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })]);
    const restOf = (from: Row, plan: RefundAllocationSlice[], id = "rest") => row(id, plan, buildCardRefundStillOwedRecoveryKey(`close-${from.id}`));
    const debtOf = (from: Row, index: number) => ({ carriedDebt: raisedDebtKey(from.idempotencyKey, from.allocationPlan[index]!) });
    const linked = (...links: Array<readonly [Row, Row]>) => new Map(links.map(([rest, from]) => [rest.idempotencyKey, from.id] as const));

    it("each is the debt it was carried as, in whatever order, through a cut and a second close", () => {
      const rest = restOf(raised, [slice(2_000, debtOf(raised, 1)), slice(7_000, { ...debtOf(raised, 0), madeRefundId: "re_Z" })]);
      expect(debtsOf(rest, [...makers, raised], linked([rest, raised]))).toEqual([
        { amountCents: 7_000, makers: [raised.id, "first"], made: true },
        { amountCents: 2_000, makers: [raised.id, "second"] },
      ]);
      // The row it came off was cut before that close: each piece is still the debt it was cut from.
      const whole = `${raised.idempotencyKey}_charge-1_2000`;
      const cut = { ...raised, allocationPlan: [raised.allocationPlan[0]!, slice(500, { madeByOperationId: "second", cutFrom: [{ ...slice(2_000), stripeKey: whole }] })] };
      const offCut = restOf(cut, [slice(500, debtOf(cut, 1))]);
      expect(debtOf(cut, 1)).toEqual(debtOf(raised, 1));
      expect(debtsOf(offCut, [...makers, cut], linked([offCut, cut]))[0]!.makers).toEqual([raised.id, "second"]);
      const last = restOf(rest, [slice(1_000, debtOf(rest, 0))], "last");
      expect(debtsOf(last, [...makers, raised, rest], linked([rest, raised], [last, rest]))).toEqual([{ amountCents: 1_000, makers: ["rest", raised.id, "second"] }]);
    });

    it("a refund of the rest that failed later goes back through the rest to the card refund it had paid", () => {
      const rest = restOf(raised, [slice(8_000, debtOf(raised, 0)), slice(2_000, { ...debtOf(raised, 1), madeRefundId: "re_Z" })]);
      const again = raisedFor("re_Z", [slice(2_000, { madeByOperationId: "rest" })]);
      expect(debtsOf(again, [...makers, raised, rest], linked([rest, raised]))).toEqual([{ amountCents: 2_000, makers: ["rest", raised.id, "second"] }]);
      expect(debtsOf(rest, [...makers, raised, again], linked([rest, raised])).map(({ made, moved }) => [made, moved])).toEqual([[undefined, true], [undefined, undefined]]);
    });

    it("is the row's one debt where it names none, and ends at a row that is gone", () => {
      const owed = raisedFor(X, [slice(8_000, { madeByOperationId: "first" })]);
      const rest = restOf(owed, [slice(3_000)]);
      expect(debtsOf(rest, [...makers, owed], linked([rest, owed]))).toEqual([{ amountCents: 3_000, makers: [owed.id, "first"] }]);
      expect(debtsOf(rest, makers, linked([rest, owed]))).toEqual([{ amountCents: 3_000, makers: [owed.id] }]);
    });
  });
});

describe("what falls on some of a row's debts", () => {
  const debts: RaisedDebt[] = [{ amountCents: 8_000, makers: ["first"] }, { amountCents: 2_000, makers: ["second"] }];
  const of = (maker: string) => (debt: RaisedDebt) => debt.makers[0] === maker;

  it("comes to the row's own figure over them all, from wherever it starts", () => {
    for (const [from, cents, first, second] of [[0, 10_000, 8_000, 2_000], [0, 5_000, 5_000, 0], [5_000, 5_000, 3_000, 2_000], [9_000, 1_000, 0, 1_000]] as const) {
      expect([centsOnDebts(debts, of("first"), from, cents), centsOnDebts(debts, of("second"), from, cents)]).toEqual([first, second]);
    }
    expect(centsOnDebts(debts, () => true, 9_000, 4_000)).toBe(4_000);
  });
});
