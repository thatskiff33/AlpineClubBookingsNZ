/**
 * #5535 (`INV-PAY-176`): where a failed refund's debt is once an Undo or a part close moved it (`whereMovedDebtIs`), what
 * an open row is left holding when its mark comes off (`planOnceMarkReleased`), and which moved debt a late refund of the
 * app's own paid (`markOwnRefundsOnMovedDebts`). Each decides whether the member is owed 80.00 once, twice or not at all;
 * the real-PostgreSQL suites run the same decisions under their locks.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { markOwnRefundsOnMovedDebts, planOnceMarkReleased, whereMovedDebtIs } from "@/lib/card-refund-moved-debt";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import { cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";

const RAISED = new Date("2026-06-20T00:00:00.000Z");
const REFUNDED = new Date("2026-06-20T01:00:00.000Z");
const CLOSED = new Date("2026-06-20T02:00:00.000Z");
const LATER = new Date("2026-06-20T03:00:00.000Z");
const OWED = 8_000;

const row = (over: Partial<PaymentRecoveryOperation> = {}) => ({
  id: "op-c", type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 1, idempotencyKey: "payment_recovery_modification_refund_mod-1", stripeKeyPrefix: null,
  amountCents: OWED, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED, owedAgain: true }], bookingId: "b-1", paymentId: "pay-1",
  paymentTransactionId: null, paymentIntentId: "pi_1", createdAt: RAISED, succeededAt: CLOSED, lastError: null, ...over,
}) as PaymentRecoveryOperation;
/** The row that made the refund and closed on another; `raised`, the one the Undo raised for its debt; `rest`, what a part close of `from` left owed. */
const closed = (over: Partial<PaymentRecoveryOperation> = {}) => row(over);
const raised = (over: Partial<PaymentRecoveryOperation> = {}) => row({ id: "op-e", status: "PENDING", attempts: 5, idempotencyKey: "card_refund_still_owed_answer-ans1", createdAt: CLOSED, succeededAt: null,
  allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED, undoneRefundId: "re_dash" }], ...over });
const rest = (amountCents: number, over: Partial<PaymentRecoveryOperation> = {}) => row({ id: "op-rest", status: "PENDING", attempts: 5, idempotencyKey: "card_refund_still_owed_rec1", createdAt: LATER, succeededAt: null,
  amountCents, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents }], ...over });
/** Another debt of the same amount, which no Undo moved. */
const twin = (over: Partial<PaymentRecoveryOperation> = {}) => row({ id: "op-d", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED }], ...over });
const keyOf = (from: PaymentRecoveryOperation, index = 0) => recoveryRowSlices(from).slices[index]!.attemptKey;

describe("where a failed refund's debt is now", () => {
  type Where = Parameters<typeof whereMovedDebtIs>[0];
  const where = (rows: PaymentRecoveryOperation[], over: Partial<Omit<Where, "refund">> & { refund?: Partial<Where["refund"]>; bankPaid?: string[] } = {}) => {
    const { refund, bankPaid = [], ...input } = over;
    return whereMovedDebtIs({ rows, carriedTo: new Map([["op-c", rows.filter(({ id }) => id === "op-e")], ["op-e", rows.filter(({ id }) => id === "op-rest")]]), senderIds: ["op-c"], filled: null,
      paidAnotherWay: async (ids) => ids.some((id) => bankPaid.includes(id)), ...input,
      refund: { id: "re_own", paymentTransactionId: "txn-1", amountCents: OWED, sliceKey: undefined, recordedAt: REFUNDED, ...refund } });
  };

  it("MUTATION: is owed on the row the Undo raised while that one is open, so no third row owes it", async () => {
    expect(await where([closed(), raised()])).toBe("still-owed");
    expect(await where([closed(), raised()], { filled: { operationId: "op-e", sliceIndex: 0 } })).toBe("still-owed");
  });

  it("MUTATION: waits for a person once a bank transfer closed that row, and is owed again once it closed on this refund", async () => {
    const paid = raised({ status: "SUCCEEDED", succeededAt: LATER });
    expect(await where([closed(), paid], { bankPaid: ["op-e"] })).toBe("paid-another-way");
    expect(await where([closed(), paid])).toBe("still-owed"); // closed on another card refund
    const filled = { operationId: "op-e", sliceIndex: 0 };
    expect(await where([closed(), paid], { filled })).toBeNull();
    expect(await where([closed(), paid], { filled, bankPaid: ["op-e"] })).toBe("paid-another-way");
  });

  it("MUTATION: follows the debt on through a part close: 30.00 paid by bank, 50.00 still owed", async () => {
    const part = raised({ status: "SUCCEEDED", succeededAt: LATER });
    expect(await where([closed(), part, rest(5_000)], { bankPaid: ["op-e"] })).toBe("still-owed");
    expect(await where([closed(), part, rest(5_000, { status: "SUCCEEDED" })], { bankPaid: ["op-e", "op-rest"] })).toBe("paid-another-way");
  });

  it("MUTATION: a part close alone moved the debt only of a refund recorded after it", async () => {
    const part = closed({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED }] });
    const carriedTo = new Map([["op-c", [rest(5_000)]]]);
    expect(await where([part, rest(5_000)], { carriedTo, refund: { recordedAt: LATER } })).toBe("still-owed");
    expect(await where([part, rest(5_000)], { carriedTo })).toBeNull(); // the close had counted it
  });

  it("MUTATION: is no moved debt's when nothing of its amount and charge was sent, or no debt moved", async () => {
    expect(await where([closed(), raised()], { refund: { amountCents: 7_999 } })).toBeNull();
    expect(await where([closed(), raised()], { refund: { paymentTransactionId: "txn-2" } })).toBeNull();
    expect(await where([closed(), raised()], { senderIds: [] })).toBeNull();
    expect(await where([twin()], { senderIds: ["op-d"] })).toBeNull();
  });

  it("MUTATION: waits for a person when a debt that never moved could have sent it; its slice's key says which did", async () => {
    const rows = [closed(), raised(), twin()];
    expect(await where(rows, { senderIds: ["op-c", "op-d"] })).toBe("unclear");
    expect(await where(rows, { senderIds: ["op-c", "op-d"], refund: { sliceKey: keyOf(closed()) } })).toBe("still-owed");
    expect(await where(rows, { senderIds: ["op-c", "op-d"], refund: { sliceKey: keyOf(twin()) } })).toBeNull();
  });

  // 80.00 owed on each of two debts, one refund, which by its amount alone had counted on the other.
  it("MUTATION: where it had counted on another debt, that one is owed: by itself while open, on a row of its own once closed on it", async () => {
    const filled = { operationId: "op-d", sliceIndex: 0 };
    expect(await where([closed(), raised(), twin({ status: "FAILED", succeededAt: null })], { filled })).toBe("still-owed");
    expect(await where([closed(), raised(), twin()], { filled })).toBeNull();
    expect(await where([closed(), raised(), twin({ succeededAt: new Date(REFUNDED.getTime() - 1) })], { filled })).toBe("still-owed"); // that one closed without it
    expect(await where([closed(), raised(), twin({ status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED, madeRefundId: "re_own" }] })], { filled })).toBeNull(); // marked: that row re-plans it
  });
});

type Db = { rows?: PaymentRecoveryOperation[]; refunds?: Array<{ stripeRefundId: string; amountCents?: number; status?: string; createdAt?: Date; stripeCreatedAt?: Date }>; bankPaid?: string[]; claims?: number };
/** The rows as stored, and what is written to them. `ans1` had paid op-c; `rec1` is a part close of op-e. */
const txOf = ({ rows = [closed(), raised()], refunds = [{ stripeRefundId: "re_own" }], bankPaid = [], claims = 1 }: Db = {}) => {
  let stored = rows;
  const recorded = refunds.map((refund) => ({ paymentTransactionId: "txn-1", amountCents: OWED, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED, ...refund }));
  const updateMany = vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<PaymentRecoveryOperation> }) => {
    if (claims === 1) stored = stored.map((each) => (each.id === where.id ? { ...each, ...data } : each));
    return { count: claims };
  });
  const payment = () => ({ id: "pay-1", bookingId: "b-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 16_000, additionalAmountCents: 0, additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
    booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
    recoveryOperations: stored, refunds: recorded, dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: false, source: "undo", paymentRecoveryOperationId: null }] });
  const tx = {
    paymentRecoveryOperation: { findMany: async () => stored, findUnique: async ({ where }: { where: { id: string } }) => stored.find(({ id }) => id === where.id) ?? null, updateMany },
    cardRefundDashboardAnswer: { findMany: async () => [{ id: "ans1", paymentRecoveryOperationId: "op-c" }] },
    manualRefundTask: { findMany: async ({ where }: { where: { id?: unknown } }) => (where.id ? [{ id: "rec1", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-e:no-xero-note" }]
      : bankPaid.map((id) => ({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `card-refund-paid-another-way:${id}:no-xero-note` }))) },
    paymentRefund: { findMany: async ({ where }: { where: { stripeRefundId: { in: string[] } } }) => recorded.filter(({ stripeRefundId }) => where.stripeRefundId.in.includes(stripeRefundId)) },
    payment: { findUniqueOrThrow: async () => payment() },
  } as unknown as Prisma.TransactionClient;
  return { tx, updateMany, planOf: (id: string) => stored.find((each) => each.id === id)?.allocationPlan };
};
const owing = (over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents: OWED, undoneRefundId: "re_dash", ...over });

describe("an open row whose mark came off", () => {
  const release = async (by: "undo" | "failure", marked: object, db: Db = {}) => {
    const operation = raised({ allocationPlan: [marked] as never });
    const { tx } = txOf({ rows: [closed(), operation], refunds: [{ stripeRefundId: "re_own", createdAt: LATER }, { stripeRefundId: "re_second" }], ...db });
    return planOnceMarkReleased(tx, { paymentId: "pay-1", operation, stripeRefundId: "re_second", sliceIndex: 0, released: [owing()] as never, by });
  };

  it("MUTATION: an Undo owes 80.00 no more where the app's own refund had paid it before it moved, and marks that refund", async () => {
    expect(await release("undo", owing({ madeRefundId: "re_second" }))).toEqual({ plan: [owing({ madeRefundId: "re_own" })], paidBy: { stripeRefundId: "re_own", mark: { madeRefundId: "re_own" }, owedElsewhere: [], countedLate: false } });
  });

  it("MUTATION: a failure, which nobody watches, marks only a refund noted as the app's own", async () => {
    expect(await release("failure", owing({ madeRefundId: "re_second" }))).toEqual({ plan: [owing()], paidBy: null });
    expect((await release("failure", owing({ madeRefundId: "re_second", ownRefundIds: ["re_own"] }))).plan).toEqual([owing({ madeRefundId: "re_own" })]);
  });

  it("owes the 80.00 where no other refund paid it, and on a row no Undo raised", async () => {
    expect(await release("undo", owing({ madeRefundId: "re_second" }), { refunds: [{ stripeRefundId: "re_second" }] })).toEqual({ plan: [owing()], paidBy: null });
    const operation = twin({ status: "FAILED", succeededAt: null });
    const { tx } = txOf({ rows: [operation] });
    expect(await planOnceMarkReleased(tx, { paymentId: "pay-1", operation, stripeRefundId: "re_second", sliceIndex: 0, released: [owing()] as never, by: "undo" })).toEqual({ plan: [owing()], paidBy: null });
  });
});

// Lane round 2, M2: D and E owe 80.00 each. E was paid by bank, and D's own refund was recorded after that.
describe("an open row no Undo raised, its own refund counted by amount on an equal one closed without it", () => {
  const matched = row({ id: "op-m", status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED, madeRefundId: "re_second" }] as never });
  const released = [{ paymentTransactionId: "txn-1", amountCents: OWED }];
  const release = (by: "undo" | "failure", refund: { createdAt?: Date } = {}, twinPlan?: object) => {
    const equal = twin({ createdAt: new Date(RAISED.getTime() + 60_000), ...(twinPlan ? { allocationPlan: [twinPlan] as never } : {}) });
    const { tx } = txOf({ rows: [matched, equal], refunds: [{ stripeRefundId: "re_own", createdAt: LATER, ...refund }, { stripeRefundId: "re_second" }] });
    return planOnceMarkReleased(tx, { paymentId: "pay-1", operation: matched, stripeRefundId: "re_second", sliceIndex: 0, released, by });
  };

  it("MUTATION: an Undo owes no third 80.00: that refund is marked here, as the dialog said it paid this one", async () => {
    expect(await release("undo")).toMatchObject({ plan: [{ ...released[0], madeRefundId: "re_own" }], paidBy: { stripeRefundId: "re_own", owedElsewhere: [], countedLate: true } });
  });

  it("MUTATION: marks nothing where that refund counts on this row by its amount alone, once the match is off it", async () => {
    const { tx } = txOf({ rows: [matched], refunds: [{ stripeRefundId: "re_own", createdAt: LATER }, { stripeRefundId: "re_second" }] });
    expect(await planOnceMarkReleased(tx, { paymentId: "pay-1", operation: matched, stripeRefundId: "re_second", sliceIndex: 0, released, by: "undo" })).toEqual({ plan: released, paidBy: null });
  });

  it("MUTATION: owes the 80.00 where the other row closed on it, where a mark says it paid that row, and after a failure, which nobody watches", async () => {
    expect(await release("undo", { createdAt: REFUNDED })).toEqual({ plan: released, paidBy: null });
    expect(await release("undo", {}, { ...released[0], madeRefundId: "re_own" })).toEqual({ plan: released, paidBy: null });
    expect(await release("failure")).toEqual({ plan: released, paidBy: null });
  });
});

describe("the app's own refund, first recorded after the Undo", () => {
  const mark = async (db: Db = {}, sent: Array<{ id: string; sliceKey?: string; metadata?: Record<string, string> }> = [{ id: "re_own", sliceKey: keyOf(closed()) }]) => {
    const store = txOf(db);
    await markOwnRefundsOnMovedDebts(store.tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", sent: sent.map((each) => ({ sliceKey: undefined, metadata: null, ...each })) });
    return store;
  };

  it("MUTATION: pays the 80.00 on the row the Undo raised, by its slice's key or by its metadata", async () => {
    expect((await mark()).planOf("op-e")).toEqual([owing({ madeRefundId: "re_own" })]);
    expect((await mark({}, [{ id: "re_own", metadata: cardRefundOperationRefundMetadata(closed()) }])).planOf("op-e")).toEqual([owing({ madeRefundId: "re_own" })]);
  });

  it("MUTATION: is noted beside a refund already recorded there, and a second delivery writes nothing", async () => {
    const taken = raised({ allocationPlan: [owing({ madeRefundId: "re_second" })] as never });
    expect((await mark({ rows: [closed(), taken] })).planOf("op-e")).toEqual([owing({ madeRefundId: "re_second", ownRefundIds: ["re_own"] })]);
    const noted = raised({ allocationPlan: [owing({ madeRefundId: "re_second", ownRefundIds: ["re_own"] })] as never });
    expect((await mark({ rows: [closed(), noted] })).updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: is marked on a row a bank transfer closed, so the 80.00 shows as paid twice, and not on one closed another way or already marked", async () => {
    const paid = raised({ status: "SUCCEEDED", succeededAt: LATER });
    expect((await mark({ rows: [closed(), paid], bankPaid: ["op-e"] })).planOf("op-e")).toEqual([owing({ madeRefundId: "re_own" })]);
    expect((await mark({ rows: [closed(), paid] })).updateMany).not.toHaveBeenCalled();
    const marked = raised({ status: "SUCCEEDED", succeededAt: LATER, allocationPlan: [owing({ madeRefundId: "re_second" })] as never });
    expect((await mark({ rows: [closed(), marked], bankPaid: ["op-e"] })).updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: marks nothing for a refund that is not the app's, failed, of another amount or key, or while the row is being sent", async () => {
    const writes = async (...args: Parameters<typeof mark>) => (await mark(...args)).updateMany.mock.calls.length;
    expect(await writes({}, [{ id: "re_own", metadata: {} }])).toBe(0);
    expect(await writes({ refunds: [{ stripeRefundId: "re_own", status: "failed" }] })).toBe(0);
    expect(await writes({ refunds: [{ stripeRefundId: "re_own", amountCents: 7_999 }] })).toBe(0);
    expect(await writes({}, [{ id: "re_own", sliceKey: "another_key" }])).toBe(0);
    expect(await writes({ rows: [closed(), raised({ status: "PROCESSING" })] })).toBe(0);
    expect(await writes({ rows: [twin()] }, [{ id: "re_own", sliceKey: keyOf(twin()) }])).toBe(0); // no Undo moved a debt here
  });

  it("MUTATION: marks nothing where another debt of the same amount sent the same metadata, or has been settled on it", async () => {
    const same = { type: "REFUND_BOOKING_MODIFICATION" as const, idempotencyKey: "payment_recovery_modification_refund_mod-3" };
    const metadata = cardRefundOperationRefundMetadata(closed());
    const unmoved = await mark({ rows: [closed(), raised(), twin(same)] }, [{ id: "re_own", metadata }]);
    expect(unmoved.updateMany).not.toHaveBeenCalled();
    // The other debt closed after the refund was recorded, counting it; then one still open, with this one paid by bank.
    expect((await mark({ rows: [twin({ succeededAt: LATER }), closed(), raised()] })).updateMany).not.toHaveBeenCalled();
    expect((await mark({ rows: [twin({ status: "FAILED", succeededAt: null }), closed(), raised({ status: "SUCCEEDED", succeededAt: LATER })], bankPaid: ["op-e"] })).updateMany).not.toHaveBeenCalled();
    // Closed before the app recorded the refund, it was settled without it: the 80.00 is this debt's.
    expect((await mark({ rows: [twin({ succeededAt: new Date(REFUNDED.getTime() - 1) }), closed(), raised()] })).planOf("op-e")).toEqual([owing({ madeRefundId: "re_own" })]);
  });

  it("MUTATION: leaves two rows that could each be the one it paid to an officer, and a row that changed as it is", async () => {
    const two = [closed({ amountCents: 16_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: OWED, owedAgain: true }, { paymentTransactionId: "txn-1", amountCents: OWED }] as never }), raised()];
    expect((await mark({ rows: two }, [{ id: "re_own", metadata: cardRefundOperationRefundMetadata(two[0]!) }])).updateMany).not.toHaveBeenCalled();
    const lost = await mark({ claims: 0 });
    expect(lost.updateMany).toHaveBeenCalledTimes(1);
    expect(lost.planOf("op-e")).toEqual([owing()]);
  });
});
