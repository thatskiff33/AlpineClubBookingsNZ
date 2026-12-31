/**
 * #5535 (`INV-PAY-185`): one 40.00 card debt, two 40.00 refunds in Stripe, and one of them fails. Who else pays the debt, or
 * already owes it (`card-refund-debt-still-paid.ts`), and whether the booking's money was worked out while both counted
 * (`moneySizedSince`). The real-PostgreSQL proof, in dollars, is `card-refund-earlier-key.realdb.test.ts`.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { moneySizedSince } from "@/lib/card-refund-counted-while-sized";
import { centsClosedUnexplained, equalRefundPaysNothingKnown, failedRefundDebtStillPaid, openSliceMadeFor, raisedForSameDebt, refundTakingFreedSlice, rowOwingSliceCountedAtClose } from "@/lib/card-refund-debt-still-paid";
import type { CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { recoveryRowSlices } from "@/lib/member-money/doors";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
const OWED = 4_000;
const DEBT = { paymentTransactionId: "txn-1", amountCents: OWED };

type Payment = Parameters<typeof failedRefundDebtStillPaid>[0]["payment"];
const slice = (madeRefundId?: string, over: object = {}) => ({ ...DEBT, ...(madeRefundId ? { madeRefundId } : {}), ...over });
const row = (over: Partial<PaymentRecoveryOperation> = {}) => ({
  id: "op-edit", type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 1, idempotencyKey: "payment_recovery_modification_refund_mod-1", stripeKeyPrefix: null,
  amountCents: OWED, allocationPlan: [slice()], bookingId: "b-1", paymentId: "pay-1", paymentTransactionId: null, paymentIntentId: "pi_1",
  createdAt: at(0), succeededAt: over.status && over.status !== "SUCCEEDED" ? null : at(30), lastError: null, ...over,
}) as PaymentRecoveryOperation;
const open = (over: Partial<PaymentRecoveryOperation> = {}) => row({ status: "FAILED", ...over });
/** The row raised because `refundId` failed. */
const raisedFor = (refundId: string, over: Partial<PaymentRecoveryOperation> = {}) =>
  open({ id: `op-${refundId}`, idempotencyKey: `card_refund_failed_later_${refundId}`, createdAt: at(40), allocationPlan: [slice(undefined, { madeByOperationId: "op-edit" })], ...over });
const refund = (stripeRefundId: string, minute: number, over: Partial<Payment["refunds"][number]> = {}) => ({ stripeRefundId, ...DEBT, status: "succeeded", createdAt: at(minute), stripeCreatedAt: at(minute), ...over });
const failed = (stripeRefundId: string, minute: number) => refund(stripeRefundId, minute, { status: "failed" });
const payment = (recoveryOperations: PaymentRecoveryOperation[], refunds: Payment["refunds"], dashboardRefundAnswers: CardRefundLiveAnswerRow[] = []): Payment =>
  ({ status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 0, recoveryOperations, refunds, dashboardRefundAnswers }) as Payment;

describe("whether the debt a failed refund was made for is still paid without it", () => {
  const still = (of: Payment, { senderIds = ["op-edit"], sliceKey = undefined as string | undefined, recordedAt = at(5) as Date | null, amountCents = OWED, alsoFailing = [] as string[] } = {}) =>
    failedRefundDebtStillPaid({ payment: of, senderIds, refund: { id: "re_own", ...DEBT, amountCents, sliceKey, recordedAt }, alsoFailing: new Set(alsoFailing) }).stillPaid;

  it("MUTATION: is paid while the dashboard refund marked on the closed row counts, so the 40.00 is not owed again", () => {
    expect(still(payment([row({ allocationPlan: [slice("re_dash")] })], [failed("re_own", 5), refund("re_dash", 6)]))).toBe("paid");
  });

  it("MUTATION: is owed on one row when the marked refund failed first, or fails in the same delivery", () => {
    const marked = row({ allocationPlan: [slice("re_dash")] });
    const both = [failed("re_own", 5), failed("re_dash", 6)];
    expect(still(payment([marked, raisedFor("re_dash")], both))).toBe("paid");
    expect(still(payment([marked], both), { alsoFailing: ["re_dash"] })).toBe("paid");
    expect(still(payment([marked], both))).toBe("unclear"); // failed, and nothing owes it
  });

  it("MUTATION: follows the row raised for the marked refund to what pays that one", () => {
    const marked = row({ allocationPlan: [slice("re_dash")] });
    const refunds = [failed("re_own", 5), failed("re_dash", 6)];
    const settled = (madeRefundId?: string) => raisedFor("re_dash", { status: "SUCCEEDED", succeededAt: at(50), allocationPlan: [slice(madeRefundId)] });
    expect(still(payment([marked, settled("re_again")], [...refunds, refund("re_again", 45)]))).toBe("paid");
    expect(still(payment([marked, settled()], refunds))).toBe("unclear"); // closed with no refund that says so
    // Marks that name each other end in a person, not in a loop.
    expect(still(payment([marked, settled("re_dash")], refunds))).toBe("unclear");
  });

  it("MUTATION: follows each debt the marked refund had paid to its own slice of the row raised, and every piece of one cut since", () => {
    const marked = [row({ allocationPlan: [slice("re_dash")] }), row({ id: "op-other", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [slice("re_dash")] })];
    const refunds = [failed("re_own", 5), failed("re_dash", 6), refund("re_again", 45)];
    const both = (...allocationPlan: object[]) => raisedFor("re_dash", { status: "SUCCEEDED", succeededAt: at(50), amountCents: 2 * OWED, allocationPlan: allocationPlan as unknown as Prisma.JsonArray });
    const [again, unsaid] = [slice("re_again", { madeByOperationId: "op-other" }), slice(undefined, { madeByOperationId: "op-edit" })];
    for (const raised of [both(again, unsaid), both(unsaid, again)]) {
      expect(still(payment([...marked, raised], refunds), { senderIds: ["op-other"] })).toBe("paid");
      expect(still(payment([...marked, raised], refunds))).toBe("unclear"); // closed with no refund that says so
    }
    const cutFrom = [{ ...DEBT, stripeKey: "cut" }];
    const pieces = [slice("re_again", { amountCents: 1_000, cutFrom }), slice(undefined, { amountCents: 3_000, cutFrom })].map((each) => ({ ...each, madeByOperationId: "op-edit" }));
    expect(still(payment([...marked, both(again, ...pieces)], refunds))).toBe("unclear");
  });

  it("MUTATION: an open row it could have been made for owes what is owed on it by itself", () => {
    expect(still(payment([open()], [failed("re_own", 5)]))).toBe("paid");
  });

  it("MUTATION: names the open rows that owe it, and the refunds that fail with it, for whoever was told to wait", () => {
    const standing = (of: Payment, alsoFailing: string[] = []) =>
      failedRefundDebtStillPaid({ payment: of, senderIds: ["op-edit"], refund: { id: "re_own", ...DEBT, sliceKey: undefined, recordedAt: at(5) }, alsoFailing: new Set(alsoFailing) });
    const marked = row({ allocationPlan: [slice("re_dash")] });
    const both = [failed("re_own", 5), failed("re_dash", 6)];
    expect(standing(payment([marked, raisedFor("re_dash")], both))).toEqual({ stillPaid: "paid", owedOn: ["op-re_dash"], failingToo: [] });
    expect(standing(payment([marked], both), ["re_dash"])).toEqual({ stillPaid: "paid", owedOn: [], failingToo: ["re_dash"] });
    expect(standing(payment([open()], [failed("re_own", 5)]))).toEqual({ stillPaid: "paid", owedOn: ["op-edit"], failingToo: [] });
    // Paid by a refund that counts, no row owes it. And a chain of failures ends at the last row raised.
    expect(standing(payment([marked], [failed("re_own", 5), refund("re_dash", 6)]))).toEqual({ stillPaid: "paid", owedOn: [], failingToo: [] });
    const again = raisedFor("re_dash", { status: "SUCCEEDED", succeededAt: at(50), allocationPlan: [slice("re_again")] });
    expect(standing(payment([marked, again, raisedFor("re_again")], [...both, failed("re_again", 45)]))).toEqual({ stillPaid: "paid", owedOn: ["op-re_again"], failingToo: [] });
  });

  it("MUTATION: is owed when nothing else pays it", () => {
    expect(still(payment([row()], [failed("re_own", 31)]), { recordedAt: at(31) })).toBeNull();
    expect(still(payment([row()], [failed("re_own", 5)]))).toBeNull(); // the row closed on it
    expect(still(payment([row()], [failed("re_own", 5)]), { senderIds: [] })).toBeNull(); // no row sent it
    expect(still(payment([row()], [failed("re_own", 5)]), { amountCents: 1_000 })).toBeNull(); // no slice of its amount
  });

  it("MUTATION: owes all it paid of a closed row in one sum, so an equal refund for one of its two debts leaves an officer to check", () => {
    // The edit's own 40.00, made last, paid the 30.00 and the 10.00 a failed refund's row owed, and that row closed on it.
    const both = [slice(undefined, { amountCents: 3_000 }), slice(undefined, { amountCents: 1_000 })];
    const paidInOne = raisedFor("re_first", { status: "SUCCEEDED", createdAt: at(2), succeededAt: at(30), allocationPlan: both });
    const of = (...others: Payment["refunds"]) => payment([open({ allocationPlan: [slice("re_dash")] }), paidInOne], [failed("re_own", 5), refund("re_dash", 3), ...others]);
    expect(still(of())).toBeNull();
    expect(still(of(refund("re_30", 7, { amountCents: 3_000 })))).toBe("unclear");
  });

  it("MUTATION: is a person's when another refund only by its amount takes the place of the one that failed", () => {
    expect(still(payment([row()], [failed("re_own", 5), refund("re_dash", 6)]))).toBe("unclear");
    expect(still(payment([row()], [failed("re_own", 31), refund("re_dash", 6)]), { recordedAt: at(31) })).toBe("unclear");
  });

  it("MUTATION: a closed row two refunds paid is counted in cents: one that takes the smaller part's place does not pay the larger", () => {
    // A superseded charge's row, closed on 70.00 (the one that fails) and 30.00: another 10.00 pays nothing of the 70.00 but its own 10.00.
    const superseded = row({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", amountCents: 10_000 });
    const of = (...more: Payment["refunds"]) => payment([superseded], [refund("re_own", 5, { status: "failed", amountCents: 7_000 }), refund("re_30", 6, { amountCents: 3_000 }), ...more]);
    expect(still(of(), { amountCents: 7_000 })).toBeNull();
    expect(still(of(refund("re_10", 7, { amountCents: 1_000 })), { amountCents: 7_000 })).toBe("unclear");
  });

  it("MUTATION: two debts could each have made it, and one is not paid: a person's, unless its key says which", () => {
    const paid = row({ allocationPlan: [slice("re_dash")] });
    const other = row({ id: "op-edit-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", createdAt: at(1), succeededAt: at(4) });
    const both = payment([paid, other], [failed("re_own", 5), refund("re_dash", 6)]);
    const senderIds = ["op-edit", "op-edit-2"];
    expect(still(both, { senderIds })).toBe("unclear");
    expect(still(both, { senderIds, sliceKey: recoveryRowSlices(paid).slices[0]!.attemptKey })).toBe("paid");
    expect(still(both, { senderIds, sliceKey: recoveryRowSlices(other).slices[0]!.attemptKey })).toBeNull();
  });

  it("MUTATION: a row raised after Stripe made the refund did not send it, so it does not owe its debt", () => {
    const first = row({ succeededAt: at(4) });
    const later = open({ id: "op-edit-2", createdAt: at(20) });
    expect(still(payment([first, later], [failed("re_own", 5)]), { senderIds: ["op-edit", "op-edit-2"] })).toBeNull();
  });

  it("a superseded charge's row keeps no plan: open, it re-derives what is owed", () => {
    const superseded = open({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1" });
    expect(still(payment([superseded], [failed("re_own", 5)]))).toBe("paid");
    expect(still(payment([{ ...superseded, paymentTransactionId: "txn-2" } as PaymentRecoveryOperation], [failed("re_own", 5)]))).toBeNull();
  });
});

it("MUTATION: an open row's unmarked slice owes the failure where it alone can have been sent", () => {
  const from = (rows: PaymentRecoveryOperation[], sliceKey?: string, others: Payment["refunds"] = []) =>
    openSliceMadeFor(payment(rows, [failed("re_own", 5), ...others]), rows.map(({ id }) => id), { id: "re_own", ...DEBT, sliceKey });
  const twin = open({ id: "op-twin", idempotencyKey: "payment_recovery_modification_refund_mod-2", stripeKeyPrefix: "modify_dates_refund_mod-2" });
  expect(from([open()])).toMatchObject({ row: { id: "op-edit" }, sliceIndex: 0 });
  expect(from([open(), twin])).toBeNull(); // either can have sent it
  expect(from([open(), twin], `modify_dates_refund_mod-2_${DEBT.paymentTransactionId}_${OWED}`)).toMatchObject({ row: { id: "op-twin" } });
  expect(from([row()])).toBeNull(); // closed
  expect(from([open({ allocationPlan: [slice("re_dash")] })])).toBeNull(); // marked with another
  expect(from([open()], undefined, [refund("re_dash", 4)])).toMatchObject({ row: { id: "op-edit" }, paidBy: "re_dash" }); // recorded first, and marked nowhere
  expect(from([open()], undefined, [refund("re_dash", 4, { status: "failed" })])).toMatchObject({ row: { id: "op-edit" }, paidBy: undefined });
});

describe("the refund that would pay an open row's slice once the one marked on it has failed", () => {
  const taking = (of: Payment) => refundTakingFreedSlice(of, { failedRefundId: "re_dash", operationId: "op-edit", sliceIndex: 0, replanned: [slice(undefined, { stripeKeySuffix: "refused1", failedRefundIds: ["re_dash"] })] });

  it("is the app's own, and when the app first recorded it", () => {
    expect(taking(payment([open({ allocationPlan: [slice("re_dash")] })], [refund("re_own", 5), failed("re_dash", 6)]))).toEqual({ stripeRefundId: "re_own", recordedAt: at(5), owedInstead: [] });
  });

  it("is one that had paid a debt that closed on it", () => {
    const closedOnIt = row({ id: "op-other", idempotencyKey: "payment_recovery_modification_refund_mod-0", createdAt: new Date(at(0).getTime() - 60_000) });
    expect(taking(payment([closedOnIt, open({ allocationPlan: [slice("re_dash")] })], [refund("re_own", 5), failed("re_dash", 6)]))).toEqual({ stripeRefundId: "re_own", recordedAt: at(5), owedInstead: [] });
  });

  const marked = open({ allocationPlan: [slice("re_dash")] });
  const equal = (id: string, minutesBefore: number, over: Partial<PaymentRecoveryOperation> = {}) => open({ id, idempotencyKey: `payment_recovery_modification_refund_${id}`, createdAt: new Date(at(0).getTime() - minutesBefore * 60_000), ...over });

  it("is none where nothing would pay it", () => {
    expect(taking(payment([marked], [failed("re_dash", 6)]))).toBeNull();
  });

  it("MUTATION: had counted on another open row, which owes it instead, and not one that already owed", () => {
    const [owing, counted] = [equal("op-owing", 2), equal("op-counted", 1)];
    expect(taking(payment([owing, counted, marked], [refund("re_own", 5), failed("re_dash", 6)]))).toEqual({ stripeRefundId: "re_own", recordedAt: at(5), owedInstead: [{ operationId: "op-counted", cents: OWED }] });
  });
});

// ALP-1286: a bank payment closed 60.00, 40.00 of it counted on a dashboard refund that has failed since. The app's own 40.00 landed after the close.
describe("what a bank close left unexplained, once the app's own refund lands late", () => {
  const closes = { carriedTo: new Map(), bankCloses: new Map([["op-edit", { closedAt: at(30), paidCents: 2_000 }]]), keptAtClose: new Map() };
  /** Stripe made it before the close; the app recorded it at that minute. */
  const left = (over: object, options?: Parameters<typeof centsClosedUnexplained>[3], recordedMinute = 40) => {
    const closed = row({ amountCents: 6_000, allocationPlan: [slice(undefined, over), { ...DEBT, amountCents: 2_000 }] });
    return centsClosedUnexplained(payment([closed], [failed("re_dash", 5), refund("re_own", recordedMinute, { stripeCreatedAt: at(10) })]), closed, closes, options);
  };
  const late = { countsLateOnCounted: true };

  it("MUTATION: is paid by it only for a failure that asks, whether or not the row is marked with it", () => {
    for (const mark of [{}, { madeRefundId: "re_own" }]) {
      expect(left({ countedAtClose: "re_dash", ...mark }, late)).toBe(0);
      expect(left({ countedAtClose: "re_dash", ...mark })).toBe(OWED);
    }
  });

  it("MUTATION: and only on a part the close counted a refund on; one recorded before the close always pays", () => {
    expect(left({}, late)).toBe(OWED);
    expect(left({}, undefined, 10)).toBe(0);
  });
});

// ALP-1286: the dashboard refund that close counted on failed first, and the row raised for it owes the 40.00. The app's own then lands, and fails.
describe("the row that already owes what a late refund of the app's own was for", () => {
  const counted = (mark: object = {}, more: object[] = []) => row({ allocationPlan: [slice(undefined, { countedAtClose: "re_dash", ...mark }), ...more] as unknown as Prisma.JsonArray });
  const owing = (over: Partial<PaymentRecoveryOperation> = {}, owed: object = {}) =>
    raisedFor("re_dash", { allocationPlan: [slice(undefined, { madeByOperationId: "op-edit", carriedDebt: raisedDebtKey(row().idempotencyKey, slice()), ...owed })], ...over });
  const found = (rows: PaymentRecoveryOperation[], filled: { operationId: string; sliceIndex: number } | null = null) =>
    rowOwingSliceCountedAtClose(payment(rows, [failed("re_dash", 5), failed("re_own", 20)]), ["op-edit"], { id: "re_own", ...DEBT, sliceKey: undefined }, filled)?.id;

  it("MUTATION: is the one raised for the refund the close counted there, whether or not the slice is marked with the late one", () => {
    expect(found([counted(), owing()])).toBe("op-re_dash");
    expect(found([counted({ madeRefundId: "re_own" }), owing()], { operationId: "op-edit", sliceIndex: 0 })).toBe("op-re_dash");
    // An earlier release's close names no debt on it; a replaced payment's row keeps no plan.
    expect(found([row(), owing({}, { carriedDebt: undefined })])).toBe("op-re_dash");
    const superseded = row({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1" });
    expect(found([superseded, owing({}, { carriedDebt: undefined, amountCents: 1_000 })])).toBe("op-re_dash");
  });

  it("MUTATION: is none where that row has closed, none was raised, it owes another part, or the slice is another refund's", () => {
    expect(found([counted(), owing({ status: "SUCCEEDED", succeededAt: at(50) })])).toBeUndefined();
    expect(found([counted()])).toBeUndefined();
    expect(found([counted(), owing({}, { carriedDebt: "another" })])).toBeUndefined();
    expect(found([counted({ madeRefundId: "re_app" }), owing()])).toBeUndefined();
  });

  it("MUTATION: is none where it does not say which of two parts alike it owes, whichever the late one reads as paying", () => {
    for (const sliceIndex of [0, 1]) expect(found([counted({}, [slice()]), owing({}, { carriedDebt: undefined })], { operationId: "op-edit", sliceIndex })).toBeUndefined();
  });

  it("MUTATION: of two parts alike, asks only of the one it reads as paying, and with none, of both", () => {
    const two = counted({}, [slice()]);
    const one = owing({}, { carriedDebt: "first" });
    const first = row({ allocationPlan: [slice(undefined, { cutFrom: [{ ...DEBT, stripeKey: "first" }] }), slice(undefined, { cutFrom: [{ ...DEBT, stripeKey: "second" }] })] as unknown as Prisma.JsonArray });
    expect(found([first, one], { operationId: "op-edit", sliceIndex: 0 })).toBe("op-re_dash");
    expect(found([first, one], { operationId: "op-edit", sliceIndex: 1 })).toBeUndefined();
    expect(found([first, one])).toBeUndefined();
    expect(found([two, owing()], { operationId: "op-edit", sliceIndex: 0 })).toBe("op-re_dash");
  });
});

describe("an equal refund that pays nothing the app knows of", () => {
  const closedOnOwn = row({ allocationPlan: [slice("re_own")] });
  const stands = (of: Payment, alsoFailing: string[] = [], { failedRefundId = "re_own", ours = true } = {}) =>
    equalRefundPaysNothingKnown(of, { rowIds: ["op-edit"], debt: DEBT, failedRefundId, ours, alsoFailing: new Set(alsoFailing) });

  it("MUTATION: may have paid the debt the app's own did, so the 40.00 is a person's", () => {
    expect(stands(payment([closedOnOwn], [failed("re_own", 5), refund("re_dash", 6)]))).toBe(true);
  });

  it.each([
    ["it failed too", refund("re_dash", 6, { status: "failed" }), [], []],
    ["it fails in the same delivery", refund("re_dash", 6), [], ["re_dash"]],
    ["it is of another amount", refund("re_dash", 6, { amountCents: 1_000 }), [], []],
    ["it is of another charge", refund("re_dash", 6, { paymentTransactionId: "txn-2" }), [], []],
    ["Stripe made it before the debt was raised", refund("re_dash", -5), [], []],
    ["an officer said it paid none of the debts here", refund("re_dash", 6), [{ stripeRefundId: "re_dash", answered: true, source: "officer", paymentRecoveryOperationId: null, sliceIndex: null }], []],
  ] as const)("MUTATION: not when %s", (_why, other, answers, alsoFailing) => {
    expect(stands(payment([closedOnOwn], [failed("re_own", 5), other], [...answers]), [...alsoFailing])).toBe(false);
  });

  // Rows here have no `attempts` when a door closed them itself, in the request that raised them.
  it.each([
    ["the app's own failed, its row closed by its door, and it was made later", true, 0, 5, 6, true],
    ["the app's own failed, its row closed by its door, and it was made earlier", true, 0, 6, 5, false],
    ["the app's own failed, its row closed by a worker, and it was made earlier", true, 1, 6, 5, true],
    ["a dashboard refund failed, and it was made later", false, 1, 5, 6, true],
    ["a dashboard refund failed, and it was made earlier", false, 1, 6, 5, false],
    ["a dashboard refund failed, and both were made in one second", false, 1, 5, 5, false],
  ] as const)("MUTATION: when %s", (_when, ours, attempts, failedAt, otherAt, expected) => {
    const closed = row({ allocationPlan: [slice("re_gone")], attempts });
    expect(stands(payment([closed], [failed("re_gone", failedAt), refund("re_other", otherAt)]), [], { failedRefundId: "re_gone", ours })).toBe(expected);
  });

  it("MUTATION: not when another row is marked with it, or it pays one by its amount", () => {
    const refunds = [failed("re_own", 5), refund("re_dash", 6)];
    const other = (allocationPlan: object[]) => row({ id: "op-other", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: allocationPlan as unknown as Prisma.JsonValue });
    expect(stands(payment([closedOnOwn, other([slice("re_dash")])], refunds))).toBe(false);
    expect(stands(payment([closedOnOwn, other([slice()])], refunds))).toBe(false);
  });
});

it("MUTATION: a row raised for the same debt is told by its charge and amount", () => {
  const rows = [raisedFor("re_own")];
  expect(raisedForSameDebt(rows, ["op-re_own"], DEBT)).toBe(true);
  expect(raisedForSameDebt(rows, [], DEBT)).toBe(false);
  expect(raisedForSameDebt(rows, ["op-re_own"], { ...DEBT, amountCents: 1_000 })).toBe(false);
  expect(raisedForSameDebt(rows, ["op-re_own"], { ...DEBT, paymentTransactionId: "txn-2" })).toBe(false);
});

describe("whether the booking's money was worked out while the refund counted", () => {
  const SINCE = at(10);
  type Made = { createdAt: Date; updatedAt?: Date };
  type Reads = { free?: boolean; cancelled?: Date[]; reversed?: Date[]; status?: string; group?: "OPEN" | "CANCELLED"; organiserSettled?: boolean; edits?: Made[]; tasks?: Made[]; credits?: Made[]; rows?: PaymentRecoveryOperation[]; refunds?: Array<Made & { stripeRefundId: string; status: string }> };
  /** Each read answers by the dates it asks for, so one that stops asking for them fails here. */
  type Dates = Partial<Record<keyof Made, { gte: Date }>>;
  const fits = (each: Made, where: Dates) => (["createdAt", "updatedAt"] as const).every((key) => where[key] === undefined || (each[key] !== undefined && each[key] >= where[key].gte));
  const asked = <T extends Made>(all: T[], where: Dates) => all.filter((each) => fits(each, where));
  const counts = (all: Made[]) => ({ count: async ({ where }: { where: Dates }) => asked(all, where).length });
  const sized = ({ free = true, cancelled = [], reversed = [], status = "PAID", group, organiserSettled = group !== undefined, edits = [], tasks = [], credits = [], rows = [], refunds = [] }: Reads, since: Date | null = SINCE) => {
    const tx = {
      $queryRaw: async () => [{ acquired: free }],
      bookingEvent: { findMany: async ({ where }: { where: object }) => [...cancelled, ...("NOT" in where || "OR" in where || "AND" in where ? [] : reversed)].map((occurredAt) => ({ occurredAt })) },
      booking: { findUnique: async () => ({ status, organiserSettled, parentBookingId: group ? "b-host" : null }) },
      groupBooking: { findUnique: async ({ where }: { where: { organiserBookingId: string } }) => (group && where.organiserBookingId === "b-host" ? { status: group } : null) },
      bookingModification: counts(edits),
      manualRefundTask: counts(tasks),
      memberCredit: counts(credits),
      paymentRecoveryOperation: { findMany: async () => rows },
      paymentRefund: { findMany: async ({ where }: { where: Dates }) => asked(refunds, where) },
    };
    return moneySizedSince(tx as unknown as Prisma.TransactionClient, { paymentId: "pay-1", bookingId: "b-1", stripeRefundId: "re_own", since });
  };
  const debt = (over: Partial<PaymentRecoveryOperation> = {}) => row({ allocationPlan: [slice("re_dash")], ...over });

  it("is no when nothing but the debt's own rows and refunds is there", async () => {
    expect(await sized({ rows: [debt(), raisedFor("re_dash"), raisedFor("re_x", { idempotencyKey: "card_refund_still_owed_rec1" })], refunds: [{ stripeRefundId: "re_own", status: "succeeded", createdAt: at(10) }, { stripeRefundId: "re_dash", status: "succeeded", createdAt: at(11) }] })).toBe(false);
    expect(await sized({ cancelled: [at(5)], status: "CANCELLED" })).toBe(false); // cancelled before it was recorded
  });

  it("MUTATION: is no for what was worked out before the refund was recorded, or a reversed cash payment", async () => {
    const before = { createdAt: at(9) };
    expect(await sized({ edits: [before], tasks: [{ ...before, updatedAt: at(9) }], credits: [before], refunds: [{ ...before, stripeRefundId: "re_other", status: "succeeded" }] })).toBe(false);
    expect(await sized({ reversed: [at(11)] })).toBe(false);
    expect(await sized({ group: "OPEN" })).toBe(false); // settled by its organiser, and nobody is cancelling the group
    expect(await sized({ group: "CANCELLED", organiserSettled: false })).toBe(false); // paid for by its own member: the group's cancellation leaves it alone
    expect(await sized({ group: "CANCELLED", cancelled: [at(5)], status: "CANCELLED" })).toBe(false);
  });

  it.each<[string, Reads]>([
    ["a cancellation since", { cancelled: [at(11)], status: "CANCELLED" }],
    ["a cancelled booking with no event to date it", { status: "CANCELLED" }],
    ["a booking change part way through", { free: false }],
    ["a group's cancellation that has not yet cancelled this booking, whether or not it has stored a refund", { group: "CANCELLED" }],
    ["an edit since", { edits: [{ createdAt: SINCE }] }],
    ["money handed to a person since", { tasks: [{ createdAt: SINCE, updatedAt: SINCE }] }],
    ["money handed to a person before, and settled or put back for less since", { tasks: [{ createdAt: at(9), updatedAt: SINCE }] }],
    ["account credit given since", { credits: [{ createdAt: SINCE }] }],
    ["a cancellation's card refund still open with no plan", { rows: [open({ allocationPlan: null })] }],
    ["an open card refund planned for less than it owed", { rows: [open({ allocationPlan: [slice("re_dash")], amountCents: OWED + 1 })] }],
    ["a card refund planned for less than it owed and closed since", { rows: [debt({ amountCents: OWED + 1 })] }],
    ["another card refund raised since", { rows: [debt(), row({ id: "op-new", createdAt: at(12), allocationPlan: [slice("re_new")] })] }],
    ["a card refund closed since on no named refund", { rows: [row()] }],
    ["a card refund an older release closed with no time", { rows: [row({ succeededAt: null })] }],
    ["a superseded charge's refund closed since", { rows: [row({ allocationPlan: null })] }],
    ["a refund made since that no row names", { rows: [debt()], refunds: [{ stripeRefundId: "re_other", status: "succeeded", createdAt: SINCE }] }],
  ])("MUTATION: is yes after %s", async (_what, reads) => {
    expect(await sized(reads)).toBe(true);
  });

  it("MUTATION: is no for a card refund planned for less than it owed that closed before, or one raised for a failure", async () => {
    expect(await sized({ rows: [debt({ amountCents: OWED + 1, succeededAt: at(9) })] })).toBe(false);
    expect(await sized({ rows: [raisedFor("re_dash", { amountCents: OWED + 1 })] })).toBe(false);
  });

  it("is yes when the app does not know when it recorded the refund, and no for a refund that failed or that a row counts as its own", async () => {
    expect(await sized({}, null)).toBe(true);
    expect(await sized({ rows: [debt()], refunds: [{ stripeRefundId: "re_other", status: "failed", createdAt: SINCE }] })).toBe(false);
    expect(await sized({ rows: [debt({ allocationPlan: [slice("re_dash", { ownRefundIds: ["re_other"] })] as unknown as Prisma.JsonValue })], refunds: [{ stripeRefundId: "re_other", status: "succeeded", createdAt: SINCE }] })).toBe(false);
  });
});
