/**
 * ALP-1129 (`INV-PAY-186`): which refunds hold a card refund before the app sends it by itself, by the payment's debts taken
 * together (`refundsBeyondDebtsOn`). Every debt is 40.00 unless a case says otherwise. The real-PostgreSQL proof, with the
 * dollars that leave, is `card-refund-debts-covered.realdb.test.ts`; what the preflight gives the rule and says of its answer
 * is `card-refund-resend-preflight.test.ts`.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import { closedAfterHold, refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import type { CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import { buildBookingCancellationRefundIdempotencyKey, buildBookingModificationRefundRecoveryIdempotencyKey, buildCapacityClaimFailedRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey, buildCardRefundOwedAfterUndoRecoveryKey, buildCardRefundStillOwedRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
const OWED = 4_000;
const DEBT = { paymentTransactionId: "txn-1", amountCents: OWED };

type Rule = Parameters<typeof refundsBeyondDebtsOn>[0];
type Refund = Rule["payment"]["refunds"][number];
const slice = (madeRefundId?: string, over: object = {}) => ({ ...DEBT, ...(madeRefundId ? { madeRefundId } : {}), ...over });
const row = (id: string, minute: number, over: Partial<PaymentRecoveryOperation> = {}) => ({
  id, type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 1, nextRetryAt: at(30), idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(id), stripeKeyPrefix: `modify_dates_refund_${id}`,
  amountCents: OWED, allocationPlan: [slice()], bookingId: "b-1", paymentId: "pay-1", paymentTransactionId: null, paymentIntentId: "pi_1",
  createdAt: at(minute), succeededAt: null, lastError: null, ...over,
}) as PaymentRecoveryOperation;
const closed = (id: string, minute: number, closedMinute: number, madeRefundId?: string, over: Partial<PaymentRecoveryOperation> = {}) =>
  row(id, minute, { status: "SUCCEEDED", succeededAt: at(closedMinute), allocationPlan: [slice(madeRefundId)], ...over });
const refund = (stripeRefundId: string, minute: number, over: Partial<Refund> = {}): Refund => ({ stripeRefundId, ...DEBT, status: "succeeded", createdAt: at(minute), stripeCreatedAt: at(minute), ...over }) as Refund;
const paidNone = (stripeRefundId: string) => ({ stripeRefundId, answered: true, paymentRecoveryOperationId: null }) as unknown as CardRefundLiveAnswerRow;
/** A bank transfer that closed the row, and what it paid. */
const byBankAt = (id: string, closedMinute: number, paidCents = OWED): Rule["bankCloses"] => new Map([[id, { closedAt: at(closedMinute), paidCents }]]);
/** What Stripe keeps on a refund the app made for the first slice of a row. */
const sentFor = (of: PaymentRecoveryOperation) => ({ ...cardRefundOperationRefundMetadata(of), refundSliceKey: recoveryRowSlices(of).slices[0]!.attemptKey });
const slicesOf = (of: PaymentRecoveryOperation) => of.allocationPlan as unknown as Rule["plan"];

/** The refunds that hold the row being sent: the last of `rows`, unless `sending` names another. */
function holding(
  rows: PaymentRecoveryOperation[],
  refunds: Refund[],
  over: { sending?: string; answers?: CardRefundLiveAnswerRow[]; unlisted?: string[]; made?: Record<string, Record<string, string>>; planless?: boolean } & Partial<Pick<Rule, "carriedTo" | "bankCloses" | "keptAtClose" | "unsentOnLedger" | "keptNothingAt" | "cancelledAt" | "unexplainedSinceSeconds" | "plan">> = {},
) {
  return [...reading(rows, refunds, over).cents.keys()];
}

/** The same, with the cents of each and which nobody can explain. */
function reading(rows: PaymentRecoveryOperation[], refunds: Refund[], over: Parameters<typeof holding>[2] = {}) {
  const sending = rows.find((each) => each.id === over.sending) ?? rows.at(-1)!;
  return refundsBeyondDebtsOn({
    payment: { status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0, recoveryOperations: rows.map((each) => (each.id === sending.id ? { ...each, status: "PROCESSING" } : each)), refunds, dashboardRefundAnswers: over.answers ?? [] } as Rule["payment"],
    operationId: sending.id,
    plan: over.planless ? null : (over.plan ?? slicesOf(sending)),
    listed: new Map(refunds.filter((each) => !over.unlisted?.includes(each.stripeRefundId)).map((each) => [each.stripeRefundId, { metadata: over.made?.[each.stripeRefundId] ?? {} }])),
    carriedTo: over.carriedTo ?? new Map(),
    bankCloses: over.bankCloses ?? new Map(),
    keptAtClose: over.keptAtClose ?? new Map(),
    unsentOnLedger: over.unsentOnLedger ?? new Map(),
    keptNothingAt: over.keptNothingAt ?? null,
    cancelledAt: over.cancelledAt ?? null,
    unexplainedSinceSeconds: over.unexplainedSinceSeconds ?? Number.NEGATIVE_INFINITY,
  });
}

/** A closed on X after Y had paid it too, then B raised: 80.00 out for A's 40.00, and what is left over is B's 40.00. */
const A = closed("A", 0, 4, "re_x");
const B = row("B", 9);
const X = refund("re_x", 3);
const Y = refund("re_y", 2);

describe("which refunds hold a debt that others of the payment already cover", () => {
  it("MUTATION: a second refund of a debt already marked paid holds the next debt", () => {
    expect(holding([A, B], [X, Y])).toEqual(["re_y"]);
  });

  it("MUTATION: one refund for two debts holds nothing", () => {
    expect(holding([A, B], [X])).toEqual([]);
  });

  it.each(["failed", "canceled"])("MUTATION: a refund that %s holds nothing, whichever of the two it is", (status) => {
    expect(holding([A, B], [X, { ...Y, status }])).toEqual([]);
    // X failed: A's debt is owed again, on the row raised for it or on nothing, and Y pays it.
    expect(holding([A, row("A2", 8, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_x") }), B], [{ ...X, status }, Y])).toEqual([]);
    expect(holding([A, B], [{ ...X, status }, Y])).toEqual([]);
  });

  it("MUTATION: a refund Stripe does not list in this run holds nothing", () => {
    expect(holding([A, B], [X, Y], { unlisted: ["re_y"] })).toEqual([]);
  });

  it("MUTATION: a refund an officer said paid none of the debts holds nothing", () => {
    expect(holding([A, B], [X, Y], { answers: [paidNone("re_y")] })).toEqual([]);
  });

  it("MUTATION: an answer that names a debt, or one an officer undid, is not that answer: the refund still holds", () => {
    const named = { stripeRefundId: "re_y", answered: true, source: "officer", paymentRecoveryOperationId: "A" } as unknown as CardRefundLiveAnswerRow;
    expect(holding([A, B], [X, Y], { answers: [named] })).toEqual(["re_y"]);
    expect(holding([A, B], [X, Y], { answers: [{ ...named, answered: false, source: "undo", paymentRecoveryOperationId: null } as CardRefundLiveAnswerRow] })).toEqual(["re_y"]);
  });

  it("MUTATION: a refund marked on a debt is that debt's, and a refund the amounts place on another open debt is held on there", () => {
    expect(holding([A, closed("C", 0, 4, "re_y"), B], [X, Y])).toEqual([]);
    // The app made Y for A after C was raised, so the amounts place it on C. C's own run asks, and is held.
    const C = row("C", 1);
    const made = { re_y: sentFor(A) };
    expect(holding([A, C, B], [X, Y], { made })).toEqual([]);
    expect(holding([A, C, B], [X, Y], { made, sending: "C" })).toEqual(["re_y"]);
  });

  it("MUTATION: one made by hand that fits no debt holds with all its cents, as one nobody can explain: another amount, another charge, or made before any debt was raised (ALP-1242)", () => {
    for (const byHand of [refund("re_y", 2, { amountCents: 1_000 }), refund("re_y", 2, { paymentTransactionId: "txn-2" }), refund("re_y", 2, { stripeCreatedAt: at(-1) })]) {
      const { cents, unexplained } = reading([A, B], [X, byHand]);
      expect([...cents]).toEqual([["re_y", byHand.amountCents]]);
      expect([...unexplained]).toEqual(["re_y"]);
    }
    // One that fits a debt already paid is no question of what it was for.
    expect([...reading([A, B], [X, Y]).unexplained]).toEqual([]);
  });

  it("MUTATION: a debt owed again on a later row dates from when it was first raised, and a refund from before that was not for it", () => {
    const again = (since: number) => closed("A", 5, 8, "re_x", { allocationPlan: [slice("re_x", { owedSince: at(since).toISOString() })] as unknown as Prisma.JsonArray });
    const explained = (since: number) => { const read = reading([again(since), B], [X, Y]); return [[...read.cents.keys()], [...read.unexplained]]; };
    expect(explained(1)).toEqual([["re_y"], []]);
    expect(explained(3)).toEqual([["re_y"], ["re_y"]]);
  });

  it("MUTATION: the debt that names a refund as its own is the one it was made for, whenever that was raised", () => {
    const named = closed("A", 5, 8, "re_x", { allocationPlan: [slice("re_x", { ownRefundIds: ["re_y"] })] as unknown as Prisma.JsonArray });
    expect(holding([named, B], [X, Y])).toEqual(["re_y"]);
    expect([...reading([named, B], [X, Y]).unexplained]).toEqual([]);
    expect([...reading([closed("A", 5, 8, "re_x"), B], [X, Y]).unexplained]).toEqual(["re_y"]);
  });

  it("MUTATION: the app's own refund was made for the debt whose key or request it carries, and for none where no row sent it", () => {
    const D = closed("D", 0, 1);
    // D closed with nothing to show what paid it. Read by the request alone Y may have been D's, which is unpaid, and takes it.
    expect(holding([D, A, B], [X, Y], { made: { re_y: cardRefundOperationRefundMetadata(A) } })).toEqual([]);
    expect(holding([D, A, B], [X, Y], { made: { re_y: sentFor(A) } })).toEqual(["re_y"]);
    expect(holding([A, B], [X, Y], { made: { re_y: { bookingId: "b-1", reason: "another_door" } } })).toEqual([]);
  });

  it("a superseded charge's row keeps no plan, so a refund its request made is its progress, not cover", () => {
    const superseded = closed("S", 0, 4, undefined, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1" });
    expect(holding([superseded, B], [X, Y], { made: { re_x: cardRefundOperationRefundMetadata(superseded), re_y: cardRefundOperationRefundMetadata(superseded) } })).toEqual([]);
  });
});

describe("a refund made by hand that nobody can explain (ALP-1242)", () => {
  it("MUTATION: does not hold a row sized on its charge's ledger where that ledger has already taken it off, once for each; one on another charge, or more than was taken, does", () => {
    const planless = row("S", 9, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", amountCents: 60_000 });
    const hand = (id: string, over: Partial<Refund> = {}) => refund(id, 3, { amountCents: 10_000, ...over });
    const held = (refunds: Refund[], sends: number) => holding([planless], refunds, { planless: true, unsentOnLedger: new Map([["S", sends]]) });
    expect(held([hand("re_1")], 50_000)).toEqual([]);
    expect(held([hand("re_1"), hand("re_2")], 40_000)).toEqual([]);
    expect(held([hand("re_1"), hand("re_2")], 50_000)).toEqual(["re_2"]);
    expect(held([hand("re_1", { paymentTransactionId: "txn-2" })], 50_000)).toEqual(["re_1"]);
    expect(held([hand("re_1")], 60_000)).toEqual(["re_1"]);
    // Nor does it hold another card refund, while that row waits or once it has gone; one that row did not take does.
    const sent = { ...planless, status: "SUCCEEDED", succeededAt: at(10), idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-1", "pi_1") } as PaymentRecoveryOperation;
    const next = row("N", 12);
    const app = refund("re_app", 10, { amountCents: 50_000 });
    const after = (refunds: Refund[], of: PaymentRecoveryOperation, sends = 50_000) => holding([of, next], refunds, { unsentOnLedger: new Map([["S", sends]]), made: { re_app: cardRefundOperationRefundMetadata(sent) as Record<string, string> } });
    expect(after([hand("re_1")], planless)).toEqual([]);
    expect(after([hand("re_1"), app], sent)).toEqual([]);
    expect(after([hand("re_1"), hand("re_2"), app], sent)).toEqual(["re_2"]);
    // What it took is not there for a refund an officer says repaid that row: that one came to more, and covers the next.
    const named = [{ stripeRefundId: "re_z", answered: true, source: "officer", paymentRecoveryOperationId: "S", sliceIndex: null }] as unknown as CardRefundLiveAnswerRow[];
    const z = hand("re_z", { paymentTransactionId: "txn-2" });
    const both = (refunds: Refund[]) => holding([sent, next], refunds, { answers: named, made: { re_app: cardRefundOperationRefundMetadata(sent) as Record<string, string> } });
    expect(both([hand("re_1"), z, app])).toEqual(["re_z"]);
    expect(both([z, app])).toEqual([]);
    // One that stored its plan after Stripe refused its first request took as much off.
    const planned = { ...sent, allocationPlan: [slice("re_app", { amountCents: 50_000 })] } as unknown as PaymentRecoveryOperation;
    expect(after([hand("re_1"), app], planned)).toEqual([]);
  });

  /** 25.00 by hand before B's 40.00 was raised: it fits nothing. */
  const U = refund("re_u", 5, { amountCents: 2_500 });
  const cancelKey = buildBookingCancellationRefundIdempotencyKey("b-1");
  const cancelled = at(20);

  it("MUTATION: an officer's answer explains it, whichever it is", () => {
    expect(holding([B], [U])).toEqual(["re_u"]);
    expect(holding([B], [U], { answers: [paidNone("re_u")] })).toEqual([]);
    // Named for a debt this payment no longer lists, it is still answered.
    const gone = { stripeRefundId: "re_u", answered: true, source: "officer", paymentRecoveryOperationId: "gone", sliceIndex: null } as CardRefundLiveAnswerRow;
    expect(holding([B], [U], { answers: [gone] })).toEqual([]);
    // A question is no answer, whoever left it.
    for (const source of ["automatic", "undo"] as const) expect(holding([B], [U], { answers: [{ ...gone, answered: false, source, paymentRecoveryOperationId: null }] })).toEqual(["re_u"]);
  });

  it("MUTATION: the app's own that fits nothing is another door's, and holds nothing", () => {
    expect(holding([B], [U], { made: { re_u: { bookingId: "b-1", reason: "another_door" } } })).toEqual([]);
    expect(holding([B], [U], { made: { re_u: { refundSliceKey: "someone_elses" } } })).toEqual([]);
  });

  it("MUTATION: one that failed, or that Stripe does not list, holds nothing", () => {
    for (const status of ["failed", "canceled"]) expect(holding([B], [{ ...U, status }])).toEqual([]);
    expect(holding([B], [U], { unlisted: ["re_u"] })).toEqual([]);
  });

  it("MUTATION: only one made in the cutoff's own second or later, by Stripe's time, else by when the app recorded it", () => {
    const second = at(5).getTime() / 1000;
    for (const [since, holds] of [[second - 1, true], [second, true], [second + 1, false]] as const) {
      expect(holding([B], [U], { unexplainedSinceSeconds: since })).toEqual(holds ? ["re_u"] : []);
      // Recorded long after: what counts is when Stripe made it.
      expect(holding([B], [{ ...U, createdAt: at(8) }], { unexplainedSinceSeconds: since })).toEqual(holds ? ["re_u"] : []);
      expect(holding([B], [{ ...U, createdAt: new Date(at(5).getTime() + 999), stripeCreatedAt: null }], { unexplainedSinceSeconds: since })).toEqual(holds ? ["re_u"] : []);
    }
    expect(holding([B], [U], { unexplainedSinceSeconds: Number.POSITIVE_INFINITY })).toEqual([]);
    // The cutoff is for these alone: one that fits a debt already paid holds whenever it was made.
    expect(holding([A, B], [X, Y], { unexplainedSinceSeconds: Number.POSITIVE_INFINITY })).toEqual(["re_y"]);
  });

  it("MUTATION: counted toward a superseded charge's row by its charge, it is that row's progress; recorded after the bank had paid that row, it is not", () => {
    const superseded = (over: Partial<PaymentRecoveryOperation> = {}) => row("S", 0, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", ...over });
    for (const over of [{}, { status: "PROCESSING" }, { status: "SUCCEEDED", succeededAt: at(6) }] as const) expect(holding([superseded(over), B], [U])).toEqual([]);
    const byBank = superseded({ status: "SUCCEEDED", succeededAt: at(6) });
    const late = { ...U, createdAt: at(7) };
    expect([...reading([byBank, B], [late], { bankCloses: byBankAt("S", 6) }).unexplained]).toEqual(["re_u"]);
  });

  it("MUTATION: a cancellation's own refund, and a row owing it again, is not held on one recorded before the cancellation; any other row is", () => {
    const own = row("C", 20, { idempotencyKey: cancelKey });
    const race = row("C", 20, { idempotencyKey: buildCapacityClaimFailedRefundRecoveryIdempotencyKey("b-1", "pi_1") });
    const again = row("C2", 25, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_c"), allocationPlan: [slice(undefined, { madeByOperationId: "C" })] as unknown as Prisma.JsonArray });
    const sent = closed("C", 20, 21, "re_c", { idempotencyKey: cancelKey });
    for (const rows of [[own], [race], [sent, again]]) {
      expect(holding(rows, [U], { cancelledAt: cancelled })).toEqual([]);
      // Exactly as it happened is not before it; nor is one recorded after, though Stripe made it before.
      for (const minute of [20, 22]) expect(holding(rows, [{ ...U, createdAt: at(minute) }], { cancelledAt: cancelled })).toEqual(["re_u"]);
      expect(holding(rows, [U])).toEqual(["re_u"]);
    }
    expect(holding([B], [U], { cancelledAt: cancelled })).toEqual(["re_u"]);
    expect(holding([sent, row("D", 25, { ...again, id: "D", allocationPlan: [slice(undefined, { madeByOperationId: "B" })] as unknown as Prisma.JsonArray })], [U], { cancelledAt: cancelled })).toEqual(["re_u"]);
  });

  it("a cancellation is still held on one that fits a debt paid twice, whenever that was recorded", () => {
    expect(holding([A, row("C", 20, { idempotencyKey: cancelKey })], [X, Y], { cancelledAt: cancelled })).toEqual(["re_y"]);
  });

  it("one that kept nothing had counted it, so no debt from before is held on it either: all the money is going back", () => {
    expect(holding([B], [U], { cancelledAt: cancelled, keptNothingAt: cancelled })).toEqual([]);
    expect(holding([B], [{ ...U, createdAt: at(22) }], { cancelledAt: cancelled, keptNothingAt: cancelled })).toEqual(["re_u"]);
  });
});

describe("where the debt a refund was for stands now", () => {
  it("MUTATION: closed with nothing to show what paid it, it is unpaid and takes the refund's cents first", () => {
    expect(holding([closed("A", 0, 1), B], [Y])).toEqual([]);
  });

  it("MUTATION: closed on a refund by its amount alone, it is paid by that one", () => {
    // Y was recorded first, so the amounts put it on A; X is what is left over.
    expect(holding([closed("A", 0, 4), B], [X, Y])).toEqual(["re_x"]);
  });

  it("MUTATION: open, it takes its own cents: 40.00 recorded under its own lost reply is not what is left over", () => {
    expect(holding([row("A", 0), B], [Y], { made: { re_y: sentFor(A) } })).toEqual([]);
  });

  it("MUTATION: each unpaid debt takes its cents once, whatever number of refunds could have been for it", () => {
    const D = closed("D", 0, 1);
    expect(holding([D, A, B], [X, Y])).toEqual([]);
    expect(holding([D, A, B], [X, Y, refund("re_z", 5)])).toHaveLength(1);
  });

  it("MUTATION: closed as paid by bank, a refund made for it is what is left over", () => {
    const bank = { bankCloses: byBankAt("A", 5) };
    const byBank = closed("A", 0, 5);
    // Recorded after the close: its reply had been lost.
    expect(holding([byBank, B], [refund("re_y", 7, { stripeCreatedAt: at(2) })], bank)).toEqual(["re_y"]);
    // Recorded before it: what the officer paid by bank was worked out with it.
    expect(holding([byBank, B], [Y], bank)).toEqual([]);
  });

  it("MUTATION: marked on the refund after the bank had paid it, the bank still paid it: the refund is what is left over", () => {
    const late = refund("re_y", 7, { stripeCreatedAt: at(2) });
    // First recorded after the close: the mark came with it.
    expect(holding([closed("A", 0, 5, "re_y"), B], [late], { bankCloses: byBankAt("A", 5) })).toEqual(["re_y"]);
    // Recorded before the close and marked since: the bank paid 40.00, which was still unmarked then.
    expect(holding([closed("A", 0, 5, "re_y"), B], [Y], { bankCloses: byBankAt("A", 5) })).toEqual(["re_y"]);
    // The bank paid 10.00 and 30.00 is open on R: that takes 30.00 of the refund, and 10.00 is left over, for B or for the row held on it already.
    const R = row("R", 5, { idempotencyKey: buildCardRefundStillOwedRecoveryKey("record-1"), allocationPlan: [slice(undefined, { amountCents: 3_000 })] as unknown as Prisma.JsonArray });
    const part = { bankCloses: byBankAt("A", 5, 1_000), carriedTo: new Map([["A", [R]]]) };
    const heldOnIt = row("D", 8, { attempts: 5, nextRetryAt: null, amountCents: 1_000, allocationPlan: [slice(undefined, { amountCents: 1_000 })] as unknown as Prisma.JsonArray, lastError: `${refundsToCheckSentence(["re_y"])} Held.` });
    expect(holding([closed("A", 0, 5, "re_y"), R, B], [late], part)).toEqual(["re_y"]);
    expect(holding([closed("A", 0, 5, "re_y"), R, heldOnIt, B], [late], part)).toEqual([]);
    // The bank paid 40.00 of 80.00 and what is left owed is on the other charge: only when the refund was recorded says the bank paid this slice.
    const other = slice(undefined, { paymentTransactionId: "txn-2" });
    const R2 = row("R", 5, { idempotencyKey: buildCardRefundStillOwedRecoveryKey("record-1"), allocationPlan: [other] as unknown as Prisma.JsonArray });
    const twoCharges = closed("A", 0, 5, undefined, { amountCents: 8_000, allocationPlan: [slice("re_y"), other] as unknown as Prisma.JsonArray });
    expect(holding([twoCharges, R2, B], [late], { bankCloses: byBankAt("A", 5), carriedTo: new Map([["A", [R2]]]) })).toEqual(["re_y"]);
    // Marked before the close: the bank paid only the other slice, and this one was paid by its refund.
    const two = closed("A", 0, 5, undefined, { amountCents: 5_000, allocationPlan: [slice("re_y"), slice(undefined, { amountCents: 1_000 })] as unknown as Prisma.JsonArray });
    expect(holding([two, B], [Y], { bankCloses: byBankAt("A", 5, 1_000) })).toEqual([]);
    // A mark by a refund that failed pays nothing: the bank paid that slice too, and the good mark stands.
    const failedMark = closed("A", 0, 5, undefined, { amountCents: 8_000, allocationPlan: [slice("re_y"), slice("re_f")] as unknown as Prisma.JsonArray });
    expect(holding([failedMark, B], [Y, refund("re_f", 3, { status: "failed" })], { bankCloses: byBankAt("A", 5) })).toEqual([]);
    // re_x paid the first slice before the close, the bank paid the second, and re_y was marked on that one since: only re_y is left over.
    const lateSecond = closed("A", 0, 5, undefined, { amountCents: 9_000, allocationPlan: [slice("re_x"), slice("re_y", { amountCents: 5_000 })] as unknown as Prisma.JsonArray });
    const held = holding([lateSecond, B], [X, { ...late, amountCents: 5_000 }], { bankCloses: byBankAt("A", 5, 5_000) });
    expect(held).toEqual(["re_y"]);
    // Not closed by bank at all: an ordinary mark.
    expect(holding([closed("A", 0, 5, "re_y"), B], [late])).toEqual([]);
  });

  it("MUTATION: closed in part by bank, it is what the row for the rest says; a charge with no rest was paid in full", () => {
    const rest = (over: Partial<PaymentRecoveryOperation> = {}) => row("R", 5, { idempotencyKey: buildCardRefundStillOwedRecoveryKey("record-1"), allocationPlan: [slice(undefined, { amountCents: 1_000 })] as unknown as Prisma.JsonArray, ...over });
    const late = refund("re_y", 7, { stripeCreatedAt: at(2) });
    const links = (to: PaymentRecoveryOperation) => ({ bankCloses: byBankAt("A", 5), carriedTo: new Map([["A", [to]]]) });
    const byBank = closed("A", 0, 5);
    // 10.00 of the 40.00 pays the rest, and 30.00 is left over: it covers part of B, which is held whole.
    expect(holding([byBank, rest(), B], [late], links(rest()))).toEqual(["re_y"]);
    const other = rest({ allocationPlan: [slice(undefined, { paymentTransactionId: "txn-2", amountCents: 1_000 })] as unknown as Prisma.JsonArray });
    expect(holding([byBank, other, B], [late], links(other))).toEqual(["re_y"]);
    // The rest is the whole 40.00 here: nothing is left over.
    const whole = rest({ allocationPlan: [slice()] as unknown as Prisma.JsonArray });
    expect(holding([byBank, whole, B], [late], links(whole))).toEqual([]);
  });

  it("MUTATION: paid by a refund that failed, it is the row raised for that one, and what paid that row", () => {
    const failedX = { ...X, status: "failed" };
    const raised = (over: Partial<PaymentRecoveryOperation> = {}) => row("A2", 6, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_x"), ...over });
    expect(holding([A, raised(), B], [failedX, Y])).toEqual([]);
    const paidAgain = raised({ status: "SUCCEEDED", succeededAt: at(8), allocationPlan: [slice("re_z")] as unknown as Prisma.JsonArray });
    expect(holding([A, paidAgain, B], [failedX, Y, refund("re_z", 7)])).toEqual(["re_y"]);
  });

  it("MUTATION: paid by a refund that had paid another debt too and failed, it is its own slice of the row raised for both", () => {
    const A3 = closed("A3", 1, 4, "re_x");
    const paid = [X, Y, refund("re_z", 7)].map((each) => (each.stripeRefundId === "re_x" ? { ...each, status: "failed", amountCents: 8_000 } : each));
    const [ofA, ofA3] = [slice("re_z", { madeByOperationId: "A" }), slice(undefined, { madeByOperationId: "A3" })];
    // A was paid again by re_z and A3 is open: re_y is left over where it was A's, and pays A3 where it was A3's.
    for (const allocationPlan of [[ofA, ofA3], [ofA3, ofA]]) {
      const both = row("R", 6, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_x"), amountCents: 8_000, allocationPlan: allocationPlan as unknown as Prisma.JsonArray });
      expect(holding([A, A3, both, B], paid, { made: { re_y: sentFor(A) } })).toEqual(["re_y"]);
      expect(holding([A, A3, both, B], paid, { made: { re_y: sentFor(A3) } })).toEqual([]);
    }
  });

  it("MUTATION: an undone match moved the debt to its new row; one whose new row is gone cannot be told, so its refund holds", () => {
    const undone = closed("A", 0, 4, undefined, { allocationPlan: [slice(undefined, { owedAgain: true, undoneRefundId: "re_x" })] as unknown as Prisma.JsonArray });
    const next = row("A2", 6, { idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("answer-1") });
    expect(holding([undone, next, B], [Y], { carriedTo: new Map([["A", [next]]]) })).toEqual([]);
    expect(holding([undone, B], [Y])).toEqual(["re_y"]);
  });

  it("MUTATION: links that come back on themselves end, and hold", () => {
    const loop = (id: string, over: object) => closed(id, 0, 4, undefined, { idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey(id), allocationPlan: [slice(undefined, { owedAgain: true, ...over })] as unknown as Prisma.JsonArray });
    const one = loop("L1", {});
    const two = loop("L2", {});
    expect(holding([one, two, B], [Y], { carriedTo: new Map([["L1", [two]], ["L2", [one]]]) })).toEqual(["re_y"]);
  });
});

describe("what a cancellation that kept nothing had counted", () => {
  const cancelled = at(20);
  const later = row("B", 21);
  it("MUTATION: exempts a refund recorded, with the debt's other payment, before it; and neither recorded after", () => {
    expect(holding([A, later], [X, Y], { keptNothingAt: cancelled })).toEqual([]);
    expect(holding([A, later], [X, Y])).toEqual(["re_y"]);
    expect(holding([A, later], [X, refund("re_y", 22, { stripeCreatedAt: at(2) })], { keptNothingAt: cancelled })).toEqual(["re_y"]);
    // Exactly as it happened is not before it.
    expect(holding([A, later], [X, refund("re_y", 20, { stripeCreatedAt: at(2) })], { keptNothingAt: cancelled })).toEqual(["re_y"]);
    // The other payment of its debt came after: the cancellation had counted one payment, not two.
    expect(holding([A, later], [refund("re_x", 22, { stripeCreatedAt: at(3) }), Y], { keptNothingAt: cancelled })).toEqual(["re_y"]);
  });

  it("MUTATION: a debt nobody can tell the standing of is not exempt", () => {
    const undone = closed("A", 0, 4, undefined, { allocationPlan: [slice(undefined, { owedAgain: true })] as unknown as Prisma.JsonArray });
    expect(holding([undone, later], [Y], { keptNothingAt: cancelled })).toEqual(["re_y"]);
  });

  it("a debt paid by bank before it is exempt too", () => {
    const late = refund("re_y", 7, { stripeCreatedAt: at(2) });
    expect(holding([closed("A", 0, 5), later], [late], { bankCloses: byBankAt("A", 5), keptNothingAt: cancelled })).toEqual([]);
    expect(holding([closed("A", 0, 5), later], [late], { bankCloses: byBankAt("A", 25), keptNothingAt: cancelled })).toEqual(["re_y"]);
  });
});

describe("whose debt what is left over falls on", () => {
  const C = row("C", 12);
  const sizes = (amountCents: number) => ({ amountCents, allocationPlan: [slice(undefined, { amountCents })] as unknown as Prisma.JsonArray });

  it("MUTATION: the one being sent, whichever it is: another may be sent, or given up on, without asking", () => {
    for (const over of [{}, { status: "PENDING", attempts: 0 }, { status: "PROCESSING", attempts: 1 }, { attempts: 5, nextRetryAt: null }, sizes(13_000)] as const) {
      expect(holding([A, B, row("C", 12, over)], [X, Y], { sending: "B" })).toEqual(["re_y"]);
      expect(holding([A, row("B", 9, over), C], [X, Y])).toEqual(["re_y"]);
    }
  });

  it("MUTATION: a debt it covers only in part is held whole", () => {
    expect(holding([A, row("B", 9, sizes(13_000))], [X, Y])).toEqual(["re_y"]);
  });

  it("MUTATION: a superseded charge with nothing left to refund sends nothing, so it is not held", () => {
    const planless = row("C", 12, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-2" });
    expect(holding([A, planless], [X, Y], { planless: true })).toEqual(["re_y"]);
    expect(holding([A, planless], [X, Y], { planless: true, unsentOnLedger: new Map([["C", 1_000]]) })).toEqual(["re_y"]);
    expect(holding([A, planless], [X, Y], { planless: true, unsentOnLedger: new Map([["C", 0]]) })).toEqual([]);
  });

  /** The words a held row stores, and its attempts spent. */
  const held = (id: string, minute: number, on: string[], over: Partial<PaymentRecoveryOperation> = {}) => row(id, minute, { attempts: 5, nextRetryAt: null, lastError: `${refundsToCheckSentence(on)} Held.`, ...over });

  it("MUTATION: a debt already held on it keeps it, so one raised since is sent, equal or not", () => {
    expect(holding([A, held("B", 9, ["re_y"]), C], [X, Y])).toEqual([]);
    expect(holding([A, held("B", 9, ["re_y"], sizes(13_000)), C], [X, Y])).toEqual([]);
    // Held on another refund, it takes none of this one.
    expect(holding([A, held("B", 9, ["re_other"]), C], [X, Y])).toEqual(["re_y"]);
  });

  it("MUTATION: a debt held on one nobody can explain keeps the cents it needs of it, and only the rest holds another (ALP-1242)", () => {
    const by = (amountCents: number) => [refund("re_u", 5, { amountCents })];
    const cents = (amountCents: number) => [...reading([held("B", 9, ["re_u"]), C], by(amountCents)).cents];
    expect([cents(2_500), cents(OWED), cents(OWED + 1)]).toEqual([[], [], [["re_u", 1]]]);
    // Not held yet, B keeps none of it: the first to ask is held, on all of it.
    expect([...reading([B, C], by(2_500)).cents]).toEqual([["re_u", 2_500]]);
  });

  it("MUTATION: a held debt uses only what it needs, and a second refund left over holds the next", () => {
    expect(holding([A, held("B", 9, ["re_y"], sizes(1_000)), C], [X, Y])).toEqual(["re_y"]);
    expect(holding([A, held("B", 9, ["re_y", "re_z"]), C], [X, Y, refund("re_z", 4)])).toEqual(["re_z"]);
  });

  it("MUTATION: a held debt needs only what is still unsent of it, by its slices, its charge's ledger or a refund that pays it", () => {
    const names = (over: Partial<PaymentRecoveryOperation>) => holding([A, held("B", 9, ["re_y"], over), C], [X, Y]);
    expect(names({ ...sizes(5_000), allocationPlan: [slice(undefined, { amountCents: 1_000 }), slice("re_b"), slice(undefined, { owedAgain: true })] as unknown as Prisma.JsonArray })).toEqual(["re_y"]);
    const planless = held("B", 9, ["re_y"], { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-2" });
    expect(holding([A, planless, C], [X, Y])).toEqual([]);
    expect(holding([A, planless, C], [X, Y], { unsentOnLedger: new Map([["B", 1_000]]) })).toEqual(["re_y"]);
    // B's own refund was recorded and its reply lost: it is held still, and nothing of it is unsent.
    expect(holding([A, held("B", 9, ["re_y"]), C], [X, Y, refund("re_b", 10)], { made: { re_b: sentFor(B) } })).toEqual(["re_y"]);
    // 20.00 of A was paid by bank and 20.00 left on R, held on the 40.00 that then turned up: that pays R once, and its other 20.00 is left over.
    const rest = held("R", 5, ["re_y"], { idempotencyKey: buildCardRefundStillOwedRecoveryKey("record-1"), ...sizes(2_000) });
    const late = refund("re_y", 7, { stripeCreatedAt: at(2) });
    expect(holding([closed("A", 0, 5), rest, C], [late], { bankCloses: byBankAt("A", 5), carriedTo: new Map([["A", [rest]]]) })).toEqual(["re_y"]);
  });

  it("MUTATION: a held debt keeps the refund the amounts place on the one being sent", () => {
    expect(holding([A, row("B", 1), held("D", 9, ["re_y"])], [X, Y], { sending: "B", made: { re_y: sentFor(A) } })).toEqual([]);
  });

  it("MUTATION: once an officer closed the held debt as paid in part, what the club kept is what the refund paid", () => {
    const words = closedAfterHold(held("B", 9, ["re_y"]).lastError, "Closed.");
    const byBank = closed("B", 9, 11, undefined, { ...sizes(5_000), lastError: words });
    const bank = { bankCloses: byBankAt("B", 11) };
    expect(holding([A, byBank, C], [X, Y], { ...bank, keptAtClose: new Map([["B", OWED]]) })).toEqual([]);
    // Paid by bank in full: the officer found the refund was not for it.
    expect(holding([A, byBank, C], [X, Y], { ...bank, keptAtClose: new Map([["B", 0]]) })).toEqual(["re_y"]);
    // Closed for another reason than this refund: what the club kept says nothing of it.
    expect(holding([A, { ...byBank, lastError: closedAfterHold("card_declined", "Closed.") }, C], [X, Y], { ...bank, keptAtClose: new Map([["B", OWED]]) })).toEqual(["re_y"]);
  });

  it("MUTATION: what a refund came off a row that keeps no plan is not left over for another debt, once the debt it was named for has had its own (INV-PAY-190)", () => {
    const S = row("S", 1, { type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-s", amountCents: 2_000 });
    const R = (amountCents: number) => refund("re_r", 5, { paymentTransactionId: "txn-s", amountCents });
    const names = (debt: string) => ({ answers: [{ stripeRefundId: "re_r", answered: true, source: "officer", paymentRecoveryOperationId: debt }] as unknown as CardRefundLiveAnswerRow[] });
    expect(holding([A, S, B], [X, R(2_000)], names("A"))).toEqual([]); // it came off S
    expect(holding([A, S, B], [X, R(3_000)], names("A"))).toEqual(["re_r"]); // but for 10.00 of it
    expect(holding([A, S, B], [X, R(3_000)], names("S"))).toEqual(["re_r"]); // S had its 20.00, once
    expect(holding([A, S, B], [X, R(2_000)], names("B"))).toEqual(["re_r"]); // B is the debt it was named for
  });

  it("MUTATION: what a bank close left out, the refunds it names or an officer named it for paid, once between them (INV-PAY-190)", () => {
    const D = closed("D", 1, 6, undefined, { lastError: closedAfterHold(null, "Closed.", ["re_h"]) });
    const bank = { bankCloses: byBankAt("D", 6, OWED - 1_000) }; // 10.00 less than the debt, and nothing said to be kept
    const names = (stripeRefundId: string, debt: string) => ({ stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: debt }) as unknown as CardRefundLiveAnswerRow;
    const ten = (id: string) => refund(id, 5, { amountCents: 1_000 });
    expect(holding([A, D, B], [X, ten("re_h")], { ...bank, answers: [names("re_h", "A")] })).toEqual([]);
    expect(holding([A, D, B], [X, ten("re_g"), ten("re_h")], { ...bank, answers: [names("re_g", "D"), names("re_h", "A")] })).toEqual(["re_h"]);
    expect(holding([A, { ...D, lastError: "Closed." }, B], [X, ten("re_h")], { ...bank, answers: [names("re_h", "A")] })).toEqual(["re_h"]);
    expect(holding([A, D, B], [X, ten("re_h")], { answers: [names("re_h", "A")] })).toEqual(["re_h"]); // closed another way: nothing was left out
  });

  it("MUTATION: a debt a door may be sending does not keep a refund the amounts place on it, until it is held on it", () => {
    const made = { re_y: sentFor(A) };
    expect(holding([A, row("C", 1, { status: "PENDING", attempts: 0 }), B], [X, Y], { made })).toEqual(["re_y"]);
    expect(holding([A, row("C", 1, { attempts: 5, nextRetryAt: null }), B], [X, Y], { made })).toEqual([]);
    expect(holding([A, row("C", 1, { status: "PROCESSING", attempts: 1 }), B], [X, Y], { made })).toEqual(["re_y"]);
    expect(holding([A, held("C", 1, ["re_y"]), B], [X, Y], { made })).toEqual([]);
  });

  it("MUTATION: slices of the plan being sent that are already made take none of it, and the plan is this run's, not the stored one", () => {
    const two = row("B", 9, { amountCents: 8_000, allocationPlan: [slice("re_b"), slice()] as unknown as Prisma.JsonArray });
    expect(holding([A, two], [X, Y, refund("re_b", 10)])).toEqual(["re_y"]);
    // The refund a made slice is marked with paid that slice, and is not left over.
    const part = row("B", 9, { amountCents: 5_000, allocationPlan: [slice("re_b", { amountCents: 1_000 }), slice()] as unknown as Prisma.JsonArray });
    expect(holding([A, part], [X, refund("re_b", 10, { amountCents: 1_000 })])).toEqual([]);
    // This run has just found the second slice's refund too: nothing is left to send, so nothing to hold.
    expect(holding([A, two], [X, Y, refund("re_b", 10), refund("re_b2", 11)], { plan: [slice("re_b"), slice("re_b2")] as Rule["plan"] })).toEqual([]);
  });
});
