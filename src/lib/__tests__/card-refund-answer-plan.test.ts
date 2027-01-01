/**
 * ALP-1203 (`INV-PAY-190`): what an officer's answer about a hand-made Stripe refund does to each card refund held on it (`planAnswer`),
 * and when the app refuses to record it. $80.00 is owed unless a case says otherwise. The dollars that then leave are proved on
 * PostgreSQL in `card-refund-part-repaid.realdb.test.ts`.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { answerRecordedOn, answeredRowDueAt, heldOnNamedRefunds, planAnswer, type GivenAnswer, type ListedRefund } from "@/lib/card-refund-answer-plan";
import { leftOnItsCharge } from "@/lib/card-refund-charge-left";
import type { DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey, buildCardRefundOwedAfterUndoRecoveryKey, buildCardRefundStillOwedRecoveryKey, buildOrganiserChildModificationRefundKey, buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
const OWED = 8_000;
const HAND = 5_000;
const REST = OWED - HAND;

type Refund = DebtsTakenTogether["payment"]["refunds"][number];
type Answer = DebtsTakenTogether["payment"]["dashboardRefundAnswers"][number];
const plan = (...slices: object[]) => slices as unknown as Prisma.JsonArray;
const slice = (amountCents = OWED, over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents, ...over });
const row = (id: string, minute: number, over: Partial<PaymentRecoveryOperation> = {}) => ({
  id, type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, nextRetryAt: null, idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(id), stripeKeyPrefix: `modify_dates_refund_${id}`,
  amountCents: OWED, allocationPlan: plan(slice()), bookingId: "b-1", paymentId: "pay-1", paymentTransactionId: null, paymentIntentId: "pi_1",
  createdAt: at(minute), updatedAt: at(minute), succeededAt: null, lastError: null, ...over,
}) as PaymentRecoveryOperation;
/** Stopped, and held on these refunds. */
const held = (id: string, minute: number, on: string[], over: Partial<PaymentRecoveryOperation> = {}) => row(id, minute, { lastError: refundsToCheckSentence(on), ...over });
const refund = (stripeRefundId: string, amountCents: number, minute = 10, over: Partial<Refund> = {}) =>
  ({ stripeRefundId, amountCents, paymentTransactionId: "txn-1", status: "succeeded", createdAt: at(minute), stripeCreatedAt: at(minute), ...over }) as Refund;
const said = (stripeRefundId: string, debtId: string | null) => ({ stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: debtId, sliceIndex: null }) as unknown as Answer;
const asked = (stripeRefundId: string) => ({ stripeRefundId, answered: false, source: "automatic", paymentRecoveryOperationId: null, sliceIndex: null }) as unknown as Answer;

/** What the answer about `re_x` (or `about`) does: it repaid `debt`, or null for none of them. */
function answer(rows: PaymentRecoveryOperation[], refunds: Refund[], debt: string | null, over: { about?: string; answers?: Answer[]; sinceSeconds?: number; stripe?: ListedRefund[]; carriedTo?: DebtsTakenTogether["carriedTo"]; bankCloses?: DebtsTakenTogether["bankCloses"]; keptAtClose?: DebtsTakenTogether["keptAtClose"] } = {}) {
  const x = refunds.find((each) => each.stripeRefundId === (over.about ?? "re_x"))!;
  const given: GivenAnswer = { stripeRefundId: x.stripeRefundId, amountCents: x.amountCents, paymentTransactionId: x.paymentTransactionId!, debtId: debt };
  const debts = {
    payment: { status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0, recoveryOperations: rows, refunds, dashboardRefundAnswers: over.answers ?? [] },
    carriedTo: over.carriedTo ?? new Map(), bankCloses: over.bankCloses ?? new Map(), keptAtClose: over.keptAtClose ?? new Map(), unsentOnLedger: new Map(rows.filter((each) => each.allocationPlan === null).map((each) => [each.id, leftOnItsCharge({ recoveryOperations: rows, refunds, dashboardRefundAnswers: [] }, each) ?? each.amountCents])), keptNothingAt: null, cancelledAt: null, unexplainedSinceSeconds: over.sinceSeconds ?? Number.NEGATIVE_INFINITY,
  } as unknown as DebtsTakenTogether;
  const listed: ListedRefund[] = refunds.map((each) => ({ id: each.stripeRefundId, amount: each.amountCents, status: each.status, metadata: {}, paymentTransactionId: each.paymentTransactionId! }));
  return planAnswer(debts, given, [...listed, ...(over.stripe ?? [])]);
}

const X = refund("re_x", HAND);
const A = held("A", 0, ["re_x"]);

describe("the card refund held on the refund answered", () => {
  it("goodwill: it is sent whole, as it stood", () => {
    expect(answer([A], [X], null)).toEqual({ rows: [{ operationId: "A", kind: "release", plan: null, sendCents: OWED }] });
  });

  it("it repaid $50.00 of $80.00: the $30.00 left is sent, and the piece it paid is marked", () => {
    expect(answer([A], [X], "A")).toMatchObject({
      rows: [{ operationId: "A", kind: "part", sendCents: REST, plan: [{ amountCents: REST }, { amountCents: HAND, madeRefundId: "re_x" }] }],
    });
  });

  it("it repaid all of it: the card refund closes and nothing is sent", () => {
    expect(answer([A], [refund("re_x", OWED)], "A")).toMatchObject({ rows: [{ kind: "close", sendCents: 0, plan: [{ madeRefundId: "re_x" }] }] });
  });

  it("it was more than was owed: the card refund closes and nothing is sent", () => {
    expect(answer([A], [refund("re_x", 10_000)], "A")).toMatchObject({ rows: [{ kind: "close", sendCents: 0 }] });
  });

  it("a superseded payment's refund that kept no plan is cut from its whole amount", () => {
    const S = held("S", 0, ["re_x"], { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", stripeKeyPrefix: null, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-1", "pi_1") });
    expect(answer([S], [X], "S")).toMatchObject({ rows: [{ kind: "part", sendCents: REST }] });
    expect(answer([S], [X], null)).toMatchObject({ rows: [{ kind: "release", sendCents: OWED, plan: null }] });
  });

  it("MUTATION: one repaid $50.00 on its own charge is cut from its $80.00, which that charge has given back part of since: $30.00 is sent (ALP-1242)", () => {
    const S = held("S", 0, ["re_x"], { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", stripeKeyPrefix: null, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-1", "pi_1"), paymentTransaction: { id: "txn-1", paymentId: "pay-1", amountCents: OWED, refundedAmountCents: HAND } } as object);
    expect(answer([S], [X], "S")).toMatchObject({ rows: [{ kind: "part", sendCents: REST, plan: [{ amountCents: REST }, { amountCents: HAND, madeRefundId: "re_x" }] }] });
  });

  it("MUTATION: one whose charge gave back $20.00 before it was raised is cut from the $60.00 left, unless that paid another debt (ALP-1242)", () => {
    const S = held("S", 0, ["re_x"], { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-old", stripeKeyPrefix: null, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-old", "pi_1"), paymentTransaction: { id: "txn-old", paymentId: "pay-1", amountCents: OWED, refundedAmountCents: 2_000 } } as object);
    const early = refund("re_early", 2_000, -5, { paymentTransactionId: "txn-old" });
    expect(answer([S], [X, early], "S")).toMatchObject({ rows: [{ kind: "part", sendCents: 1_000, plan: [{ amountCents: 1_000, cutFrom: [{ amountCents: 6_000 }] }, { amountCents: HAND, madeRefundId: "re_x" }] }] });
    expect(answer([S], [refund("re_x", 6_000), early], "S")).toMatchObject({ rows: [{ kind: "close", sendCents: 0 }] });
    const paidByIt = row("A", -10, { status: "SUCCEEDED", succeededAt: at(-4), allocationPlan: plan(slice(2_000, { madeRefundId: "re_early" })), amountCents: 2_000 });
    expect(answer([paidByIt, S], [X, early], "S")).toMatchObject({ rows: [{ kind: "part", sendCents: REST }] });
  });
});

describe("while another refund it is held on has no answer", () => {
  const both = held("A", 0, ["re_x", "re_y"]);
  const Y = refund("re_y", REST, 11);

  it("nothing is sent or cut", () => {
    for (const debt of ["A", null]) expect(answer([both], [X, Y], debt)).toMatchObject({ rows: [{ kind: "waits", plan: null, sendCents: 0, for: ["re_y"] }] });
  });

  it("the last answer settles it by both", () => {
    expect(answer([both], [X, Y], null, { about: "re_y", answers: [said("re_x", "A")] })).toMatchObject({ rows: [{ kind: "part", sendCents: REST }] });
    expect(answer([both], [X, Y], "A", { about: "re_y", answers: [said("re_x", "A")] })).toMatchObject({ rows: [{ kind: "close", sendCents: 0 }] });
    expect(answer([both], [X, Y], null, { about: "re_y", answers: [said("re_x", null)] })).toMatchObject({ rows: [{ kind: "release", sendCents: OWED }] });
  });

  it("one Stripe failed since is not waited for", () => {
    expect(answer([both], [X, { ...Y, status: "failed" }], "A")).toMatchObject({ rows: [{ kind: "part", sendCents: REST }] });
  });

  it("an open question its words do not name is waited for too, where that refund came after the debt", () => {
    expect(answer([A], [X, Y], null, { answers: [asked("re_y")] })).toMatchObject({ rows: [{ kind: "waits", for: ["re_y"] }] });
    // Before it, nothing waits for that question; but nobody can say what the refund was for, so the card refund is held on it next (ALP-1242).
    const older = [X, refund("re_y", REST, -5)];
    expect(answer([A], older, null, { answers: [asked("re_y")] })).toMatchObject({ rows: [{ kind: "held", on: ["re_y"], unexplained: ["re_y"], beyondDebts: false, owedCents: OWED }] });
    expect(answer([A], older, null, { answers: [asked("re_y")], sinceSeconds: Number.POSITIVE_INFINITY })).toMatchObject({ rows: [{ kind: "release" }] });
  });

  it("a refund of exactly the debt is marked on it at once", () => {
    expect(answer([held("A", 0, ["re_x", "re_y"])], [refund("re_x", OWED), Y], "A")).toMatchObject({ rows: [{ kind: "waits", sendCents: 0, plan: [{ madeRefundId: "re_x" }] }] });
  });

  it("MUTATION: that debt already paid in full, goodwill for the other closes it, and nothing is queued", () => {
    const paid = held("A", 0, ["re_x", "re_y"], { allocationPlan: plan(slice(OWED, { madeRefundId: "re_x" })) });
    expect(answer([paid], [refund("re_x", OWED), Y], null, { about: "re_y", answers: [said("re_x", "A")] })).toEqual({
      rows: [{ operationId: "A", kind: "close", plan: [slice(OWED, { madeRefundId: "re_x" })], sendCents: 0 }],
    });
  });
});

describe("several card refunds on the payment", () => {
  const two = [held("A", 0, ["re_x"]), held("B", 1, ["re_x"])];

  it("$100.00 for two of $80.00: the first closes and $60.00 goes for the second, so no cent falls twice", () => {
    expect(answer(two, [refund("re_x", 10_000)], "A")).toMatchObject({ rows: [{ operationId: "A", kind: "close", sendCents: 0 }, { operationId: "B", kind: "part", sendCents: 6_000 }] });
  });

  it("a card refund not held on the refund is left alone, unless the answer names it", () => {
    const other = row("B", 1);
    expect(answer([A, other], [X], null)).toMatchObject({ rows: [{ operationId: "A" }] });
    expect(answer([other], [refund("re_x", OWED)], "B")).toMatchObject({ rows: [{ operationId: "B", kind: "marked", sendCents: 0, plan: [{ madeRefundId: "re_x" }] }] });
    expect(answer([other], [X], "B")).toMatchObject({ rows: [{ operationId: "B", kind: "marked", sendCents: 0, plan: [{ amountCents: REST }, { madeRefundId: "re_x" }] }] });
  });
});

describe("a row owing what another could not pay, as an Undo or a part close leaves it", () => {
  // A is the debt, closed; B owes the rest of it again, and is on no hold.
  const closed = row("A", 0, { status: "SUCCEEDED", allocationPlan: plan(slice(OWED, { owedAgain: true })) });
  const remainder = (over: Partial<PaymentRecoveryOperation> = {}) => row("B", 1, { idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("undone"), ...over });
  const carriedTo = new Map([["A", [remainder()]]]);

  it.each<[string, number, object]>([
    ["part of it: the rest stays owed there and nothing is sent", HAND, { kind: "marked", plan: [{ amountCents: REST }, { amountCents: HAND, madeRefundId: "re_x" }] }],
    ["all of it: that row closes", OWED, { kind: "close", plan: [{ madeRefundId: "re_x" }] }],
  ])("the refund repaid %s", (_name, cents, outcome) => {
    expect(answer([closed, remainder()], [refund("re_x", cents)], "A", { carriedTo })).toMatchObject({ rows: [{ operationId: "B", sendCents: 0, ...outcome }] });
  });

  it("is left alone where the refund repaid none of it", () => {
    expect(answer([closed, remainder()], [X], null, { carriedTo })).toEqual({ rows: [] });
  });

  it("refuses the answer while the runner has that row, and where it re-sends a failed refund", () => {
    expect(answer([closed, remainder({ status: "PROCESSING" })], [X], "A", { carriedTo })).toEqual({ refusal: "being-sent" });
    const resends = remainder({ allocationPlan: plan(slice(OWED, { failedRefundIds: ["re_failed"], stripeKeySuffix: "refused1" })) });
    expect(answer([closed, resends], [refund("re_failed", OWED, 5, { status: "failed" }), X], "A", { carriedTo })).toEqual({ refusal: "resends-failure" });
  });
});

describe("a debt a bank payment closed while a refund counted on it", () => {
  // F owed $70.00 and $20.00. The $70.00 refund counted there, so the bank paid the $20.00.
  const closed = (over: object) => row("F", 0, { status: "SUCCEEDED", succeededAt: at(20), amountCents: 9_000, allocationPlan: plan(slice(7_000, over), slice(2_000)) });
  const other = held("R2", 1, ["re_x"], { allocationPlan: plan(slice(7_000)), amountCents: 7_000 });
  const bankCloses = new Map([["F", { closedAt: at(20), paidCents: 2_000 }]]);
  const says = (over: object, debt: string | null) => answer([closed(over), other], [refund("re_x", 7_000)], debt, { bankCloses });

  it("MUTATION: said to have repaid it, that refund paid what the bank did not, so none of it falls on the other card refund, which is sent whole", () => {
    expect(says({ countedAtClose: "re_x" }, "F")).toEqual({ rows: [{ operationId: "R2", kind: "release", plan: null, sendCents: 7_000 }] });
  });

  it("MUTATION: marked there as well since, it is still taken off once", () => {
    const both = closed({ countedAtClose: "re_x", madeRefundId: "re_x" });
    expect(answer([both, other], [refund("re_x", 14_000)], "F", { bankCloses })).toMatchObject({ rows: [{ operationId: "R2", kind: "close", sendCents: 0 }] });
  });

  it("said to have repaid none, the other card refund is sent whole", () => {
    expect(says({ countedAtClose: "re_x" }, null)).toMatchObject({ rows: [{ operationId: "R2", kind: "release", sendCents: 7_000 }] });
  });

  describe("said to have repaid another card refund", () => {
    const refused = { refusal: "paid-another-debt" };
    const S = row("F", 0, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", stripeKeyPrefix: null, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-1", "pi_1"), status: "SUCCEEDED", succeededAt: at(20), amountCents: 9_000 });
    const X70 = refund("re_x", 7_000);
    // Owes $80.00, so no $70.00 refund fits it by its amount.
    const R2 = held("R2", 1, ["re_x"]);
    const cutTo = (sendCents: number) => ({ rows: [{ operationId: "R2", kind: "part", sendCents }] });

    it("MUTATION: one that still owes: refused, as the closed one would be left short with nobody told", () => {
      expect(says({ countedAtClose: "re_x" }, "R2")).toEqual(refused); // named by the close
      expect(answer([closed({}), R2], [X70], "R2", { bankCloses })).toEqual(refused); // closed by an earlier release, which named none
      expect(answer([S, R2], [X70], "R2", { bankCloses })).toEqual(refused); // the row keeps no plan
    });

    it("MUTATION: though the app's own refund of that part has landed since the close, which the refund had paid by then (ALP-1286)", () => {
      const late = refund("re_l", 7_000, 30);
      for (const over of [{ countedAtClose: "re_x", madeRefundId: "re_l" }, { countedAtClose: "re_x" }]) expect(answer([closed(over), other], [X70, late], "R2", { bankCloses })).toEqual(refused);
    });

    it("MUTATION: whatever an Undo left: the question on the refund does not free it", () => {
      const undone = { ...asked("re_x"), source: "undo" } as Answer;
      expect(answer([closed({ countedAtClose: "re_x" }), other], [X70], "R2", { bankCloses, answers: [undone] })).toEqual(refused);
    });

    it("MUTATION (ALP-1347): one that closed with its rest owed on another row: refused, said for the first time or given again", () => {
      const C = row("C", 2, { status: "SUCCEEDED", allocationPlan: plan(slice(OWED, { owedAgain: true })) });
      const rest = row("B", 3, { idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("undone") });
      const carriedTo = new Map([["C", [rest]]]);
      for (const answers of [undefined, [said("re_x", "C")]]) {
        expect(answer([closed({ countedAtClose: "re_x" }), C, rest], [X70], "C", { bankCloses, carriedTo, ...(answers ? { answers } : {}) })).toEqual(refused);
        // No closed one had counted it.
        expect(answer([closed({ countedAtClose: "re_other" }), C, rest], [X70, refund("re_other", 7_000)], "C", { bankCloses, carriedTo, ...(answers ? { answers } : {}) })).toMatchObject({ rows: [{ operationId: "B", kind: "marked" }] });
      }
    });

    it("MUTATION: one already paid is let stand, and the closed one still takes the refund first", () => {
      expect(answer([closed({ countedAtClose: "re_x" }), row("Q", 0, { status: "SUCCEEDED" }), other], [X70], "Q", { bankCloses })).toMatchObject({ rows: [{ operationId: "R2", kind: "release", sendCents: 7_000 }] });
    });

    it("MUTATION: allowed where the refund did not pay the closed one: the bank paid it whole, its debt is owed again, or another refund is marked there", () => {
      expect(answer([closed({}), R2], [X70], "R2", { bankCloses: new Map([["F", { closedAt: at(20), paidCents: 9_000 }]]) })).toMatchObject(cutTo(1_000));
      expect(answer([closed({ countedAtClose: "re_x", owedAgain: true }), R2], [X70], "R2", { bankCloses })).toMatchObject(cutTo(1_000));
      expect(answer([closed({ countedAtClose: "re_x", madeRefundId: "re_y" }), held("R2", 1, ["re_x"])], [X70, refund("re_y", 7_000, 11)], "R2", { bankCloses })).toMatchObject(cutTo(1_000));
    });

    it.each([["recorded as none", said("re_x", null)], ["left a question by an Undo", { ...asked("re_x"), source: "undo" } as Answer]])("MUTATION: the one the close counted %s, a second refund of the same amount is not taken for it", (_what, first) => {
      for (const over of [{ countedAtClose: "re_x" }, {}]) {
        expect(answer([closed(over), held("R2", 1, ["re_y"])], [X70, refund("re_y", 7_000, 11)], "R2", { about: "re_y", bankCloses, answers: [first] })).toMatchObject({ rows: [{ operationId: "R2" }] });
      }
    });

    it("MUTATION: once the first of two equal refunds is said to have repaid one that owed, the other is the closed one's", () => {
      const named = held("R3", 2, ["re_y"], { status: "SUCCEEDED", allocationPlan: plan(slice(7_000, { madeRefundId: "re_x" })), amountCents: 7_000 });
      expect(answer([closed({}), named, held("R2", 1, ["re_y"])], [X70, refund("re_y", 7_000, 11)], "R2", { about: "re_y", bankCloses, answers: [said("re_x", "R3")] })).toEqual(refused);
    });

    // ALP-1347: a replaced payment's refund is for the whole of its charge, so no refund on that charge is larger than what the row took of it.
    it("one of all a replaced payment took, its own refund closed for that, by the bank or not, cannot be named for one that owes more", () => {
      const whole = { ...S, amountCents: 7_000 } as PaymentRecoveryOperation;
      const bigger = held("R2", 1, ["re_x"], { amountCents: 12_000, allocationPlan: plan(slice(12_000)) });
      expect(answer([whole, bigger], [X70], "R2")).toEqual(refused);
      expect(answer([{ ...whole, amountCents: 9_000 }, bigger], [X70], "R2", { bankCloses })).toEqual(refused);
    });

    it("MUTATION: allowed where the refund has money left, and where the same answer is only given again", () => {
      const large = refund("re_x", 14_000);
      expect(answer([S, R2], [large], "R2", { bankCloses })).toMatchObject({ rows: [{ operationId: "R2" }] });
      expect(answer([closed({ countedAtClose: "re_x" }), other], [X70], "R2", { bankCloses, answers: [said("re_x", "R2")] })).toMatchObject({ rows: [{ operationId: "R2", kind: "close" }] });
    });
  });

  it("MUTATION: said since to have repaid another card refund, or none, it no longer paid that debt, so a second refund that did has nothing over for the other card refund", () => {
    const second = (debt: string | null) =>
      answer([closed({ countedAtClose: "re_x" }), row("Q", 0, { status: "SUCCEEDED" }), held("R2", 1, ["re_y"], { allocationPlan: plan(slice(7_000)), amountCents: 7_000 })], [refund("re_x", 7_000), refund("re_y", 7_000, 11)], "F", { about: "re_y", bankCloses, answers: [said("re_x", debt)] });
    const sent = (cents: number) => ({ rows: [{ operationId: "R2", sendCents: cents }] });
    expect(second("Q")).toMatchObject(sent(7_000));
    expect(second(null)).toMatchObject(sent(7_000));
    expect(second("F")).toMatchObject(sent(0));
  });

  describe("whose close names no refund: it paid there what nothing else explains, and only the rest falls on the other card refund", () => {
    const superseded = { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", stripeKeyPrefix: null, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-1", "pi_1") } as const;
    const Y = (minute: number) => refund("re_y", 7_000, minute);
    const failedLater = row("Z", 21, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_z"), amountCents: 7_000, allocationPlan: plan(slice(7_000, { madeByOperationId: "F" })) });
    const partClosed = row("P", 21, { idempotencyKey: buildCardRefundStillOwedRecoveryKey("close"), amountCents: 7_000, allocationPlan: plan(slice(7_000)) });
    const sends = (debt: PaymentRecoveryOperation, cents: number, { others = [], refunds = [], ...over }: { others?: PaymentRecoveryOperation[]; refunds?: Refund[] } & Parameters<typeof answer>[3] = {}) => {
      const planned = answer([debt, other, ...others], [refund("re_x", cents), ...refunds], "F", { bankCloses, ...over });
      return "rows" in planned ? planned.rows.map(({ operationId, sendCents }) => [operationId, sendCents]) : planned;
    };

    it("MUTATION: an earlier release closed it", () => {
      expect(sends(closed({}), 7_000)).toEqual([["R2", 7_000]]);
      expect(sends(closed({}), 10_000)).toEqual([["R2", 4_000]]);
    });

    it("MUTATION: the row keeps no plan", () => {
      const S = row("F", 0, { ...superseded, status: "SUCCEEDED", succeededAt: at(20), amountCents: 9_000 });
      expect(sends(S, 7_000)).toEqual([["R2", 7_000]]);
      expect(sends(S, 10_000)).toEqual([["R2", 4_000]]);
    });

    it("MUTATION: the row keeps no plan and the app closed it, having sent only what its charge had left", () => {
      const S = row("F", 0, { ...superseded, status: "SUCCEEDED", succeededAt: at(20) });
      expect(sends(S, HAND, { refunds: [refund("re_app", REST, 12)], bankCloses: new Map() })).toEqual([["R2", 7_000]]);
    });

    it("MUTATION: not what the club kept twice, what another refund is marked on, or what its Undo owes again", () => {
      expect(sends(closed({}), 14_000, { keptAtClose: new Map([["F", 7_000]]) })).toEqual([["R2", 0]]);
      expect(sends(closed({ madeRefundId: "re_y" }), 7_000, { refunds: [Y(12)] })).toEqual([["R2", 0]]);
      expect(sends(closed({ owedAgain: true }), 7_000)).toEqual([["R2", 0]]);
    });

    it("MUTATION: what a refund first recorded after the close is marked on is still what this one paid", () => {
      expect(sends(closed({ madeRefundId: "re_y" }), 7_000, { refunds: [Y(30)] })).toEqual([["R2", 7_000]]);
    });

    it("MUTATION: what the club kept is what it paid, and so is only what it was not marked on elsewhere", () => {
      expect(sends(closed({}), 7_000, { keptAtClose: new Map([["F", 7_000]]) })).toEqual([["R2", 7_000]]);
      const elsewhere = row("Q", 0, { status: "SUCCEEDED", amountCents: 3_000, allocationPlan: plan(slice(3_000, { madeRefundId: "re_x" })) });
      expect(sends(closed({}), 10_000, { others: [elsewhere] })).toEqual([["R2", 7_000]]);
    });

    it("MUTATION: not what another refund paid there, that no answer names", () => {
      const bankPaidThe70 = new Map([["F", { closedAt: at(20), paidCents: 7_000 }]]);
      expect(sends(closed({}), 7_000, { refunds: [refund("re_y", 2_000, 12)], bankCloses: bankPaidThe70 })).toEqual([["R2", 0]]);
    });

    it("MUTATION: not what a refund that has failed was named for, which its own row owes, and that is taken off once", () => {
      // The mark leads to the failure's own row, so $70.00 of the refund pays that first.
      const Z = refund("re_z", 7_000, 9, { status: "failed" });
      const since = { others: [failedLater], refunds: [Z] };
      expect(sends(closed({ madeRefundId: "re_z" }), 14_000, since)).toEqual([["R2", 0]]);
      expect(sends(closed({ countedAtClose: "re_z" }), 7_000, since)).toEqual([["R2", 0]]);
      const twoPaid = row("F", 0, { status: "SUCCEEDED", succeededAt: at(20), amountCents: 16_000, allocationPlan: plan(slice(7_000, { madeRefundId: "re_z" }), slice(7_000), slice(2_000)) });
      expect(sends(twoPaid, 14_000, since)).toEqual([["R2", 7_000]]);
      const undone = row("U", 21, { idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("undone"), amountCents: 7_000, allocationPlan: plan(slice(7_000)) });
      const owesOneAgain = { ...twoPaid, allocationPlan: plan(slice(7_000, { owedAgain: true }), slice(7_000), slice(2_000)) };
      expect(sends(owesOneAgain, 14_000, { others: [undone], carriedTo: new Map([["F", [undone]]]) })).toEqual([["R2", 7_000], ["U", 0]]);
    });

    it("MUTATION: what failed on another card refund is no part of it", () => {
      const ofAnother = { ...failedLater, allocationPlan: plan(slice(7_000, { madeByOperationId: "Q" })) };
      expect(sends(closed({}), 7_000, { others: [ofAnother] })).toEqual([["R2", 7_000]]);
    });

    it("MUTATION: another refund is taken off once where it is marked there, and not at all where it paid another card refund", () => {
      const twoPaid = row("F", 0, { status: "SUCCEEDED", succeededAt: at(20), amountCents: 16_000, allocationPlan: plan(slice(7_000, { madeRefundId: "re_y" }), slice(7_000), slice(2_000)) });
      expect(sends(twoPaid, 7_000, { refunds: [Y(5)] })).toEqual([["R2", 7_000]]);
      const paidByY = row("Q", 0, { status: "SUCCEEDED", amountCents: 7_000, allocationPlan: plan(slice(7_000, { madeRefundId: "re_y" })) });
      expect(sends(closed({}), 7_000, { others: [paidByY], refunds: [Y(5)] })).toEqual([["R2", 7_000]]);
    });

    it("MUTATION: not what is owed on a row of its own since", () => {
      expect(sends(closed({}), 7_000, { others: [failedLater] })).toEqual([["R2", 0]]);
      expect(sends(closed({}), 7_000, { others: [partClosed], carriedTo: new Map([["F", [partClosed]]]) })).toEqual([["R2", 7_000], ["P", 0]]);
    });
  });
});

describe("what sends nothing after all", () => {
  it("Stripe holds the app's own whole refund: the card refund is held on that one", () => {
    const late: ListedRefund = { id: "re_app", amount: OWED, status: "succeeded", paymentTransactionId: "txn-1", metadata: { ...cardRefundOperationRefundMetadata(A), refundSliceKey: `modify_dates_refund_A_txn-1_${OWED}` } };
    expect(answer([A], [X], "A", { stripe: [late] })).toMatchObject({ rows: [{ kind: "late", plan: null, sendCents: 0, on: ["re_app"] }] });
    expect(answer([A], [X], "A", { stripe: [{ ...late, status: "failed" }] })).toMatchObject({ rows: [{ kind: "part" }] });
    expect(answer([A], [X], "A", { stripe: [{ ...late, paymentTransactionId: "txn-2" }] })).toMatchObject({ rows: [{ kind: "part" }] });
    const paidByIt = row("B", 1, { status: "SUCCEEDED", allocationPlan: plan(slice(OWED, { madeRefundId: "re_app" })) });
    expect(answer([A, paidByIt], [X], "A", { stripe: [late] })).toMatchObject({ rows: [{ kind: "part" }] });
  });

  it("MUTATION: and so where an earlier answer had cut it, though the second answer covers the rest", () => {
    const whole = { paymentTransactionId: "txn-1", amountCents: OWED, stripeKey: `modify_dates_refund_A_txn-1_${OWED}` };
    const cut = held("A", 0, ["re_y"], { allocationPlan: plan(slice(REST, { cutFrom: [whole] }), slice(HAND, { madeRefundId: "re_x", cutFrom: [whole] })) });
    const late: ListedRefund = { id: "re_app", amount: OWED, status: "succeeded", paymentTransactionId: "txn-1", metadata: { ...cardRefundOperationRefundMetadata(A), refundSliceKey: whole.stripeKey } };
    const second = { about: "re_y", answers: [said("re_x", "A")] };
    expect(answer([cut], [X, refund("re_y", REST, 11)], "A", second)).toMatchObject({ rows: [{ kind: "close" }] });
    expect(answer([cut], [X, refund("re_y", REST, 11)], "A", { ...second, stripe: [late] })).toMatchObject({ rows: [{ kind: "late", on: ["re_app"] }] });
  });

  it("cents no officer said were for it fall on it too: it is held on those refunds", () => {
    const Z = refund("re_z", 1_000, 12);
    const of80 = refund("re_80", OWED, 12);
    expect(answer([A], [X, of80], "A")).toMatchObject({ rows: [{ kind: "held", plan: null, sendCents: 0, on: ["re_x", "re_80"] }] });
    const paid = row("B", 1, { status: "SUCCEEDED", allocationPlan: plan(slice(OWED, { madeRefundId: "re_paid" })) });
    const refunds = [X, Z, refund("re_paid", OWED, 5)];
    expect(answer([A, paid], refunds, "A", { answers: [{ ...said("re_z", "B"), source: "automatic" }] })).toMatchObject({ rows: [{ kind: "held" }] });
    expect(answer([A, paid], refunds, "A", { answers: [said("re_z", "B")] })).toMatchObject({ rows: [{ kind: "part", sendCents: REST - 1_000 }] });
  });

  it("the debt named is closed, or was paid by this refund already: it is left as it stands", () => {
    expect(answer([row("A", 0, { status: "SUCCEEDED" })], [X], "A")).toEqual({ rows: [] });
    expect(answer([row("A", 0, { allocationPlan: plan(slice(REST), slice(HAND, { madeRefundId: "re_x" })) })], [X], "A")).toEqual({ rows: [] });
  });
});

describe("what is refused", () => {
  it("a debt that is gone, or a refund the app has not recorded the time of", () => {
    expect(answer([A], [X], "gone")).toEqual({ refusal: "debt-changed" });
    expect(answer([A], [{ ...X, stripeCreatedAt: null }], "A")).toEqual({ refusal: "debt-changed" });
  });

  it("MUTATION: a debt raised after the refund was made, unless the card refund is on hold for it now (ALP-1242)", () => {
    const late = { refusal: "made-before-debt" };
    for (const free of [row("A", 20), held("A", 20, ["re_y"]), held("A", 20, ["re_x"], { attempts: 1, nextRetryAt: at(30) }), held("A", 20, ["re_x"], { status: "SUCCEEDED" })]) {
      expect(answer([free], [X, refund("re_y", REST, 11)], "A")).toEqual(late);
    }
    expect(answer([held("A", 20, ["re_x"])], [X], "A")).toMatchObject({ rows: [{ operationId: "A", kind: "part", sendCents: REST, plan: [{ amountCents: REST }, { amountCents: HAND, madeRefundId: "re_x" }] }] });
  });

  it("MUTATION: an answer undone since may be given again, of the row the debt is owed on now or of the first one, though both are newer than the refund (ALP-1242)", () => {
    const first = row("A", 20, { status: "SUCCEEDED", succeededAt: at(21), allocationPlan: plan(slice(OWED, { owedAgain: true })) });
    const again = row("A2", 22, { status: "PENDING", idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("ans-1"), allocationPlan: plan(slice(OWED, { undoneRefundId: "re_x", owedSince: at(20).toISOString() })) });
    const carriedTo = new Map([["A", [again]]]);
    for (const debt of ["A2", "A"]) {
      const settled = answer([first, again], [refund("re_x", 10_000)], debt, { answers: [asked("re_x")], carriedTo });
      expect(settled).toMatchObject({ rows: [{ operationId: "A2", plan: [{ madeRefundId: "re_x" }], sendCents: 0 }] });
    }
    // Another refund older than the debt is still none of its.
    expect(answer([first, again], [refund("re_y", 10_000), X], "A2", { about: "re_y", carriedTo })).toEqual({ refusal: "made-before-debt" });
  });

  it("MUTATION: an answer already standing is given again for a card refund held since on what that refund has left, its own debt on hold no more", () => {
    // $100.00 by hand first; A took its $80.00 and closed; B is held on the other $20.00.
    const hundred = refund("re_x", 10_000);
    const paid = row("A", 20, { status: "SUCCEEDED", succeededAt: at(21), allocationPlan: plan(slice(OWED, { madeRefundId: "re_x" })) });
    const B = held("B", 22, ["re_x"]);
    expect(answer([paid, B], [hundred], "A", { answers: [said("re_x", "A")] })).toMatchObject({ rows: [{ operationId: "B", kind: "part", sendCents: 6_000 }] });
    // Not another debt under cover of it.
    expect(answer([paid, B, row("C", 23)], [hundred], "C", { answers: [said("re_x", "A")] })).toEqual({ refusal: "made-before-debt" });
  });

  it("a debt being sent now", () => {
    expect(answer([{ ...A, status: "PROCESSING" }], [X], "A")).toEqual({ refusal: "being-sent" });
  });

  it("part of a debt the app still tries by itself; the whole of it is recorded", () => {
    const trying = row("A", 0, { attempts: 1, nextRetryAt: at(30) });
    expect(answer([trying], [X], "A")).toEqual({ refusal: "still-trying" });
    expect(answer([trying], [refund("re_x", OWED)], "A")).toMatchObject({ rows: [{ kind: "marked" }] });
  });

  it("part of a refund owed on the group organiser's card", () => {
    expect(answer([row("A", 0, { idempotencyKey: buildOrganiserChildModificationRefundKey("edit-1") })], [X], "A")).toEqual({ refusal: "whole-only" });
  });

  it("a debt that re-sends a refund Stripe failed", () => {
    const resends = { allocationPlan: plan(slice(OWED, { failedRefundIds: ["re_failed"], stripeKeySuffix: "refused1" })) };
    const failed = refund("re_failed", OWED, 5, { status: "failed" });
    expect(answer([held("A", 0, ["re_x"], resends)], [failed, X], "A")).toEqual({ refusal: "resends-failure" });
    expect(answer([row("A", 0, resends)], [failed, X], "A")).toEqual({ refusal: "resends-failure" });
  });
});

describe("when the rest is sent", () => {
  const cut = [{ paymentTransactionId: "txn-1", amountCents: REST, cutFrom: [{ paymentTransactionId: "txn-1", amountCents: OWED, stripeKey: "k" }] }];

  it("thirty minutes after the row last changed, or at once when that has passed", () => {
    expect(answeredRowDueAt({ updatedAt: at(0) }, cut, at(10))).toEqual(at(30));
    expect(answeredRowDueAt({ updatedAt: at(0) }, cut, at(31))).toEqual(at(31));
  });

  it("at once where nothing was cut, or no cut piece is left to send", () => {
    expect(answeredRowDueAt({ updatedAt: at(0) }, null, at(10))).toEqual(at(10));
    expect(answeredRowDueAt({ updatedAt: at(0) }, [{ ...cut[0]!, madeRefundId: "re_x" }], at(10))).toEqual(at(10));
  });
});

describe("which slice the answer is recorded on", () => {
  const marked = (id: string) => ({ id, allocationPlan: plan(slice(REST), slice(HAND, { madeRefundId: "re_x" })) });

  it("the named debt's own, before another's", () => {
    expect(answerRecordedOn([marked("B"), marked("A")], "re_x", "A")).toEqual({ operationId: "A", sliceIndex: 1 });
  });

  it("keeps the original debt when only the rest fell on another row", () => {
    expect(answerRecordedOn([marked("B"), row("A", 0)], "re_x", "A")).toEqual({ operationId: "A", sliceIndex: null });
  });
});

describe("which rows an answer settles by itself", () => {
  it("a stopped one held on refunds it names, and no other", () => {
    expect(heldOnNamedRefunds(A)).toBe(true);
    expect(heldOnNamedRefunds({ ...A, lastError: null })).toBe(false);
    expect(heldOnNamedRefunds({ ...A, status: "PROCESSING" })).toBe(false);
    expect(heldOnNamedRefunds({ ...A, attempts: 1, nextRetryAt: at(30) } as PaymentRecoveryOperation)).toBe(false);
    expect(heldOnNamedRefunds({ ...A, idempotencyKey: buildOrganiserChildModificationRefundKey("edit-1") })).toBe(false);
  });
});
