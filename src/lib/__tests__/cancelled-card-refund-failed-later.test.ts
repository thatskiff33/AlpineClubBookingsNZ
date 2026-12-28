import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentRecoveryOperationStatus } from "@prisma/client";

import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * #4166 (`INV-PAY-134`): `readCancelledCardRefund` finds the cancel's card
 * refunds that Stripe failed after a close recorded them - owed again on rows of
 * their own (`card_refund_failed_later_<refund>`, #4104) - and says where each
 * stands, for the narrative.
 *
 * MUTATION PROOF. Read every failed-later row of the booking and an edit's
 * failed refund is told as the cancel's; skip the marked slice and a slice made
 * beside a refusal is lost; skip the chain and a retry that failed too reads as
 * made again; drop the add-back and a paid-another-way close's made figure
 * loses the failed part twice.
 */
const db = vi.hoisted(() => ({ findMany: vi.fn(), findClose: vi.fn(), payments: vi.fn(), findOp: vi.fn(), findRecord: vi.fn(), findAnswer: vi.fn() }));
/** One link per id asked for, each from the double that answers for one. */
const linked = vi.hoisted(() => (one: (args: { where: { id: string } }) => Promise<object>) => async ({ where }: { where: { id: { in: string[] } } }) =>
  Promise.all(where.id.in.map(async (id) => ({ id, ...(await one({ where: { id } })) }))));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #4516: `findUnique` follows a still-owed rest back to the row it was first owed on; #5535: its links are read in batches.
    paymentRecoveryOperation: { findMany: db.findMany, findUnique: db.findOp },
    manualRefundTask: { findFirst: db.findClose, findMany: linked(db.findRecord) },
    payment: { findMany: db.payments },
    cardRefundDashboardAnswer: { findMany: linked(db.findAnswer) },
  },
}));

import { readCancelledCardRefund } from "@/lib/cancel-card-refund-shortfall-status";

const BOOKING = "booking-1";
const CANCEL_KEY = `booking_cancel_refund_recovery_${BOOKING}`;
const RAISED = new Date("2026-06-20T00:00:00.000Z");
const CLOSED = new Date("2026-06-20T00:00:10.000Z");
const MADE = new Date("2026-06-20T00:00:05.000Z");
const FAILED_AT = new Date("2026-06-25T00:00:00.000Z");
const RETRIED = new Date("2026-06-26T00:00:00.000Z");

type Op = {
  id: string;
  idempotencyKey: string;
  status: PaymentRecoveryOperationStatus;
  amountCents: number;
  allocationPlan: unknown;
  createdAt: Date;
  succeededAt: Date | null;
  attempts?: number;
  nextRetryAt?: Date | null;
};

/** The cancel's own row, closed by the close that recorded its REFUNDED event. */
const cancelRow = (plan: unknown = [{ paymentTransactionId: "txn-1", amountCents: 9_000 }], status: PaymentRecoveryOperationStatus = PaymentRecoveryOperationStatus.SUCCEEDED): Op => ({
  id: "op-cancel",
  idempotencyKey: CANCEL_KEY,
  status,
  amountCents: 9_000,
  allocationPlan: plan,
  createdAt: RAISED,
  succeededAt: status === PaymentRecoveryOperationStatus.SUCCEEDED ? CLOSED : null,
});

/** A failed-later row as the writer raises it: one slice, exactly the failed refund. */
const failedLaterRow = (refundId: string, extra: Partial<Op> = {}): Op => ({
  id: `op-fl-${refundId}`,
  idempotencyKey: `card_refund_failed_later_${refundId}`,
  status: PaymentRecoveryOperationStatus.PENDING,
  amountCents: 9_000,
  allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000 }],
  createdAt: FAILED_AT,
  succeededAt: null,
  attempts: 0,
  nextRetryAt: new Date("2026-07-01T00:05:00.000Z"),
  ...extra,
});

const asRow = (op: Op) => ({ paymentId: "pay-1", attempts: 0, nextRetryAt: null, ...op });

type Refund = { stripeRefundId: string; amountCents: number; status: string; createdAt: Date; stripeCreatedAt?: Date };
const refund = (stripeRefundId: string, status: string, createdAt = MADE, amountCents = 9_000): Refund => ({ stripeRefundId, amountCents, status, createdAt });

function payment(ops: Op[], refunds: Refund[]) {
  return {
    id: "pay-1",
    status: "PARTIALLY_REFUNDED",
    amountCents: 12_000,
    refundedAmountCents: 0,
    dashboardRefundAnswers: [],
    recoveryOperations: ops.map((op) => ({ type: "REFUND_BOOKING_MODIFICATION", paymentTransactionId: null, ...op })),
    refunds: refunds.map((each) => ({ ...each, paymentTransactionId: "txn-1", stripeCreatedAt: each.stripeCreatedAt ?? each.createdAt })),
  };
}

/** The booking's cancel rows, then its failed-later rows, then their payment. */
function rows(own: Op[], failedLater: Op[], refunds: Refund[], others: Op[] = [], dashboardRefundAnswers: object[] = []) {
  db.findMany.mockResolvedValueOnce(own.map(asRow)).mockResolvedValueOnce(failedLater.map(asRow));
  db.payments.mockResolvedValue([{ ...payment([...own, ...others, ...failedLater], refunds), dashboardRefundAnswers }]);
}

describe("readCancelledCardRefund reads the cancel's refunds that failed later (#4166)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.findClose.mockResolvedValue(null);
  });

  it("MUTATION: the refund the cancel's closed row made, failed later, is told by its row - found by an exact prefix on the booking", async () => {
    rows([cancelRow()], [failedLaterRow("re_cancel")], [refund("re_cancel", "failed")]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "settled",
      cardRefundFailedLater: [{ amountCents: 9_000, state: "on-its-way" }],
    });
    expect(db.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      // On the bookingId index; `_` escaped so LIKE matches it literally (#4146).
      where: { bookingId: BOOKING, idempotencyKey: { startsWith: "card\\_refund\\_failed\\_later\\_" } },
    }));
  });

  it.each([
    ["dead (retries spent, or raised dead)", { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS }, null, { state: "stalled" }],
    ["made again", { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null }, null, { state: "settled", madeAt: RETRIED }],
    [
      "closed paid another way, in part",
      { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null },
      { amountCents: 5_000, raisedAmountCents: 9_000 },
      { state: "paid-another-way", paidBackCents: 5_000, unpaidCents: 4_000 },
    ],
  ] as const)("its row %s", async (_label, extra, close, expected) => {
    rows([cancelRow()], [failedLaterRow("re_cancel", extra)], [refund("re_cancel", "failed")]);
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      where.occurrenceKey.in.some((key) => key.includes("op-fl-re_cancel")) ? close : null,
    );

    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, ...expected }]);
  });

  // #4516 (round-3 review 1): its row closed in part with the rest still owed on a row of its own
  // (`card_refund_still_owed_<record>`): that rest is a part of its own, said where it stands, or as a later close paid it.
  it("MUTATION: its row closed in part, the rest still owed, says the rest as a part of its own", async () => {
    const closedRow = failedLaterRow("re_cancel", { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null });
    const restRow = (status: PaymentRecoveryOperationStatus) => asRow({
      id: "op-rest", idempotencyKey: "card_refund_still_owed_close-fl", status, amountCents: 5_000, allocationPlan: null,
      createdAt: RETRIED, succeededAt: null, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null,
    });
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) => {
      const closed = (id: string) => where.occurrenceKey.in.some((key) => key.split(":")[1] === id);
      return closed("op-fl-re_cancel") ? { amountCents: 4_000, raisedAmountCents: 4_000 } : closed("op-rest") ? { amountCents: 5_000, raisedAmountCents: 5_000 } : null;
    });
    db.findRecord.mockResolvedValue({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-fl-re_cancel" });
    db.findOp.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === closedRow.id ? asRow(closedRow) : null));

    rows([cancelRow()], [closedRow], [refund("re_cancel", "failed")]);
    db.findMany.mockResolvedValueOnce([restRow(PaymentRecoveryOperationStatus.PENDING)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 4_000, state: "paid-another-way", paidBackCents: 4_000, unpaidCents: 0 },
      { amountCents: 5_000, state: "stalled" },
    ]);

    rows([cancelRow()], [closedRow], [refund("re_cancel", "failed")]);
    db.findMany.mockResolvedValueOnce([restRow(PaymentRecoveryOperationStatus.SUCCEEDED)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 4_000, state: "paid-another-way", paidBackCents: 4_000, unpaidCents: 0 },
      { amountCents: 5_000, state: "paid-another-way", paidBackCents: 5_000, unpaidCents: 0 },
    ]);
  });

  // #4516 round-4 review 1: a rest closed with no close record is never owed - it is a made part, by what its
  // slices took from the refunds recorded on the payment; round-4 review 2: a figureless record paid back its row whole.
  it("MUTATION: its row closed in part, the rest closed with no record, says the rest as made by its slices; a figureless record as the whole", async () => {
    const closedRow = failedLaterRow("re_cancel", { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null });
    const restOp: Op = {
      id: "op-rest", idempotencyKey: "card_refund_still_owed_close-fl", status: PaymentRecoveryOperationStatus.SUCCEEDED, amountCents: 5_000,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_rest" }], createdAt: RETRIED, succeededAt: new Date("2026-06-28T00:00:00.000Z"),
    };
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      where.occurrenceKey.in.some((key) => key.split(":")[1] === "op-fl-re_cancel") ? { amountCents: 4_000, raisedAmountCents: 4_000 } : null);
    db.findRecord.mockResolvedValue({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-fl-re_cancel" });
    db.findOp.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === closedRow.id ? asRow(closedRow) : null));

    rows([cancelRow()], [closedRow], [refund("re_cancel", "failed"), refund("re_rest", "succeeded", new Date("2026-06-27T00:00:00.000Z"), 5_000)], [restOp]);
    db.findMany.mockResolvedValueOnce([asRow(restOp)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 4_000, state: "paid-another-way", paidBackCents: 4_000, unpaidCents: 0 },
      { amountCents: 5_000, state: "settled" },
    ]);

    // Nothing recorded on the rest's slices: its cents come off what the event says was refunded, and are said as neither owed nor made.
    rows([cancelRow()], [closedRow], [refund("re_cancel", "failed")], [restOp]);
    db.findMany.mockResolvedValueOnce([asRow(restOp)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 4_000, state: "paid-another-way", paidBackCents: 4_000, unpaidCents: 0 },
      { amountCents: 5_000, state: "paid-another-way", paidBackCents: 0, unpaidCents: 0 },
    ]);

    // A record with no figure on the row: the whole of it paid back.
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      where.occurrenceKey.in.some((key) => key.split(":")[1] === "op-fl-re_cancel") ? { amountCents: null, raisedAmountCents: null } : null);
    rows([cancelRow()], [closedRow], [refund("re_cancel", "failed")]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 9_000, state: "paid-another-way", paidBackCents: 9_000, unpaidCents: 0 },
    ]);
  });

  it("MUTATION: another door's refund on the booking that failed later (an edit's) is not the cancel's", async () => {
    const edit: Op = {
      id: "op-edit",
      idempotencyKey: "payment_recovery_modification_refund_mod-1",
      status: PaymentRecoveryOperationStatus.SUCCEEDED,
      amountCents: 2_000,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2_000 }],
      createdAt: new Date("2026-06-10T00:00:00.000Z"),
      succeededAt: new Date("2026-06-10T00:00:10.000Z"),
    };
    rows(
      [cancelRow()],
      [failedLaterRow("re_edit", { amountCents: 2_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2_000 }] })],
      [refund("re_edit", "failed", new Date("2026-06-10T00:00:05.000Z"), 2_000), refund("re_cancel", "succeeded")],
      [edit],
    );

    expect(await readCancelledCardRefund(BOOKING)).toEqual({ cardRefundState: "settled" });
  });

  it("MUTATION: a slice the cancel marked made beside a refusal, failed later, is the cancel's", async () => {
    const plan = [
      { paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_marked" },
      { paymentTransactionId: "txn-1", amountCents: 6_000, stripeKeySuffix: "refused1" },
    ];
    rows(
      [cancelRow(plan)],
      [failedLaterRow("re_marked", { amountCents: 3_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000 }] })],
      [refund("re_marked", "failed", MADE, 3_000), refund("re_rest", "succeeded", MADE, 6_000)],
    );

    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 3_000, state: "on-its-way" }]);
  });

  it("MUTATION: a retry that failed later too is told by the row that owes it - stalled, not made again", async () => {
    const first = failedLaterRow("re_cancel", { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null });
    const second = failedLaterRow("re_retry", { createdAt: new Date("2026-06-28T00:00:00.000Z"), attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    rows([cancelRow()], [first, second], [refund("re_cancel", "failed"), refund("re_retry", "failed", new Date("2026-06-26T00:00:00.000Z"))]);

    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("MUTATION: a retry failed in Stripe's same second is still the chain's - the row owing it never made it", async () => {
    const first = failedLaterRow("re_cancel", { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null });
    const second = failedLaterRow("re_retry", { createdAt: RETRIED, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    rows([cancelRow()], [first, second], [refund("re_cancel", "failed"), refund("re_retry", "failed", RETRIED)]);

    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("a row the LIKE wildcard matched that is not a failed-later key is ignored", async () => {
    rows([cancelRow()], [failedLaterRow("re_cancel", { idempotencyKey: "cardXrefund_failed_later_re_cancel" })], [refund("re_cancel", "failed")]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({ cardRefundState: "settled" });
    expect(db.payments).not.toHaveBeenCalled();
  });

  it("an open cancel row reads no failed-later rows: it moves its own slice instead (#4104)", async () => {
    db.findMany.mockResolvedValueOnce([asRow(cancelRow(undefined, PaymentRecoveryOperationStatus.PENDING))]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({ cardRefundState: "on-its-way" });
    expect(db.findMany).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: a paid-another-way close's made figure counts its part that failed later, which the narrative says by its own row", async () => {
    const plan = [
      { paymentTransactionId: "txn-1", amountCents: 6_000, madeRefundId: "re_marked" },
      { paymentTransactionId: "txn-1", amountCents: 3_000 },
    ];
    rows(
      [cancelRow(plan)],
      [failedLaterRow("re_marked", { amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 6_000 }] })],
      [refund("re_marked", "failed", MADE, 6_000)],
    );
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      where.occurrenceKey.in.some((key) => key.includes("op-cancel")) ? { amountCents: 3_000, raisedAmountCents: 3_000 } : null,
    );

    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundFailedLater: [{ amountCents: 6_000, state: "on-its-way" }],
      cardRefundClose: { paidBackCents: 3_000, unpaidCents: 0, madeCents: 6_000 },
    });
  });
});

// `INV-PAY-190`: one hand-made refund had paid the cancel's card refund and an edit's, failed, and one row owes both again.
describe("readCancelledCardRefund tells only the cancel's part of a row that owes another card refund too", () => {
  const PAID = [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeRefundId: "re_hand" }];
  const edit: Op = { ...cancelRow(), id: "op-edit", idempotencyKey: "payment_recovery_modification_refund_mod-1", amountCents: 2_000, allocationPlan: [{ ...PAID[0], amountCents: 2_000 }] };
  const of = (makerId: string, amountCents: number, over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents, madeByOperationId: makerId, ...over });
  const both = (extra: Partial<Op> = {}) => failedLaterRow("re_hand", { amountCents: 11_000, allocationPlan: [of("op-edit", 2_000), of("op-cancel", 9_000)], ...extra });
  const closedRow = { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED, nextRetryAt: null };
  const failedRefunds = [refund("re_hand", "failed", MADE, 11_000)];
  const closes = (of: Record<string, object>) => db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
    of[Object.keys(of).find((id) => where.occurrenceKey.in.some((key) => key.split(":")[1] === id)) ?? ""] ?? null);
  beforeEach(() => {
    vi.clearAllMocks();
    db.findClose.mockResolvedValue(null);
  });

  it("MUTATION: on its way, and closed by a part payment that paid the edit's first", async () => {
    rows([cancelRow(PAID)], [both()], failedRefunds, [edit]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "on-its-way" }]);

    closes({ "op-fl-re_hand": { amountCents: 5_000, raisedAmountCents: 11_000 } });
    rows([cancelRow(PAID)], [both(closedRow)], failedRefunds, [edit]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "paid-another-way", paidBackCents: 3_000, unpaidCents: 6_000 }]);
  });

  it("MUTATION: the edit's debt paid again and failed again is not the cancel's, nor does it hide the cancel's", async () => {
    const first = both({ allocationPlan: [of("op-edit", 2_000, { madeRefundId: "re_again" }), of("op-cancel", 9_000)] });
    const second = failedLaterRow("re_again", { amountCents: 2_000, allocationPlan: [of(first.id, 2_000)], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    rows([cancelRow(PAID)], [first, second], [...failedRefunds, refund("re_again", "failed", RETRIED, 2_000)], [edit]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "on-its-way" }]);
  });

  it("MUTATION: the cancel's own row paid another way in part adds back its part of that refund once, though two rows tell it", async () => {
    const first = both({ allocationPlan: [of("op-edit", 2_000), of("op-cancel", 5_000, { madeRefundId: "re_again" }), of("op-cancel", 4_000)] });
    const second = failedLaterRow("re_again", { amountCents: 5_000, allocationPlan: [of(first.id, 5_000)], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    closes({ "op-cancel": { amountCents: 1_000, raisedAmountCents: 1_000 } });
    const cancel = { ...cancelRow([...PAID, { paymentTransactionId: "txn-1", amountCents: 1_000 }]), amountCents: 10_000 };
    rows([cancel], [first, second], [...failedRefunds, refund("re_again", "failed", RETRIED, 5_000)], [edit]);
    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundFailedLater: [{ amountCents: 4_000, state: "on-its-way" }, { amountCents: 5_000, state: "stalled" }],
      cardRefundClose: { paidBackCents: 1_000, unpaidCents: 0, madeCents: 9_000 },
    });
  });

  // Each debt is told by its own refund, not by where it stands on the row.
  const EDIT = ["op-edit", 2_000] as const, CANCEL = ["op-cancel", 9_000] as const;
  const owing = (first: readonly [string, number], firstPaidBy: string | null, second: readonly [string, number], secondPaidBy: string | null, extra: Partial<Op> = {}) =>
    both({ allocationPlan: [[...first, firstPaidBy], [...second, secondPaidBy]].map(([id, cents, by]) => of(id as string, cents as number, by ? { madeRefundId: by } : {})), ...extra });
  const told = async (failedLater: Op[], refunds: Refund[]) => {
    rows([cancelRow(PAID)], failedLater, [...failedRefunds, ...refunds], [edit]);
    return (await readCancelledCardRefund(BOOKING)).cardRefundFailedLater;
  };
  const again = (id: string, cents: number, status = "succeeded") => refund(id, status, RETRIED, cents);
  const raisedAgain = (id: string, from: Op, cents: number) => failedLaterRow(id, { amountCents: cents, allocationPlan: [of(from.id, cents)], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });

  it.each([["first", CANCEL, null, EDIT, "re_again"], ["last", EDIT, "re_again", CANCEL, null]] as const)("MUTATION: the edit's debt paid by card and the cancel's, %s on the row, by bank", async (_place, first, firstBy, second, secondBy) => {
    closes({ "op-fl-re_hand": { amountCents: 6_000, raisedAmountCents: 9_000 } });
    expect(await told([owing(first, firstBy, second, secondBy, closedRow)], [again("re_again", 2_000)]))
      .toEqual([{ amountCents: 9_000, state: "paid-another-way", paidBackCents: 6_000, unpaidCents: 3_000 }]);
  });

  it("MUTATION: the cancel's debt paid by card is made, whether the edit's was then paid by bank or is still owed", async () => {
    closes({ "op-fl-re_hand": { amountCents: 500, raisedAmountCents: 2_000 } });
    expect(await told([owing(EDIT, null, CANCEL, "re_again", closedRow)], [again("re_again", 9_000)])).toEqual([{ amountCents: 9_000, state: "settled" }]);
    expect(await told([owing(EDIT, null, CANCEL, "re_again", { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS })], [again("re_again", 9_000)])).toEqual([{ amountCents: 9_000, state: "settled" }]);
  });

  it("MUTATION: both debts paid again and one of those refunds failed too: only that debt went on", async () => {
    const row = owing(EDIT, "re_edit", CANCEL, "re_cancel", closedRow);
    expect(await told([row, raisedAgain("re_cancel", row, 9_000)], [again("re_edit", 2_000), again("re_cancel", 9_000, "failed")])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
    expect(await told([row, raisedAgain("re_edit", row, 2_000)], [again("re_edit", 2_000, "failed"), again("re_cancel", 9_000)])).toEqual([{ amountCents: 9_000, state: "settled", madeAt: RETRIED }]);
  });

  it.each([["cancel's", "re_mine", 9_000], ["edit's", "re_edit", 2_000]])("MUTATION: a bank payment closed the row, then the %s own late refund was recorded and failed: the bank paid the cancel's", async (_whose, id, cents) => {
    closes({ "op-fl-re_hand": { amountCents: 11_000, raisedAmountCents: 11_000 } });
    const byBank = [{ amountCents: 9_000, state: "paid-another-way", paidBackCents: 9_000, unpaidCents: 0 }];
    const late = { ...again(id, cents, "failed"), createdAt: new Date(RETRIED.getTime() + 1_000), stripeCreatedAt: RETRIED };
    for (const [mine, edits] of [[null, null], [id === "re_mine" ? id : null, id === "re_edit" ? id : null]]) {
      const row = owing(CANCEL, mine!, EDIT, edits!, closedRow);
      expect(await told([row, raisedAgain(id, row, cents)], [late])).toEqual(byBank);
      expect(await told([raisedAgain(id, row, cents), row], [late])).toEqual(byBank);
    }
  });

  // The bank paid the other debt: a refund counted on this one then, and the close says so on its slice (`countedAtClose`).
  describe.each([["cancel's", 9_000, 2_000], ["edit's", 2_000, 9_000]] as const)("a refund counted on the %s debt when the bank paid the other", (whose, cents, paid) => {
    const counted = (first: readonly [string, number], second: readonly [string, number]) =>
      both({ ...closedRow, allocationPlan: [first, second].map(([id, amount]) => of(id, amount, amount === cents ? { countedAtClose: "re_asked" } : {})) });
    const read = async (status: string, answer?: { paymentRecoveryOperationId: string | null }) => {
      closes({ "op-fl-re_hand": { amountCents: paid, raisedAmountCents: paid } });
      const answers = answer ? [{ stripeRefundId: "re_asked", answered: true, source: "officer", sliceIndex: null, ...answer }] : [{ stripeRefundId: "re_asked", answered: false, source: "automatic", paymentRecoveryOperationId: null, sliceIndex: null }];
      const told = [];
      for (const row of [counted(CANCEL, EDIT), counted(EDIT, CANCEL)]) {
        rows([cancelRow(PAID)], [row], [...failedRefunds, again("re_asked", cents, status)], [edit], answers);
        told.push((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater);
      }
      return told;
    };
    const twice = <T,>(told: T) => [told, told];
    const byBank = { amountCents: 9_000, state: "paid-another-way", paidBackCents: 9_000, unpaidCents: 0 };
    const nobodyPaid = { ...byBank, paidBackCents: 0 };

    it("MUTATION: it has failed since, or an officer said it paid another debt or none: the bank paid the other debt still", async () => {
      const told = twice([whose === "edit's" ? byBank : nobodyPaid]);
      expect(await read("failed")).toEqual(told);
      expect(await read("succeeded", { paymentRecoveryOperationId: null })).toEqual(told);
      expect(await read("succeeded", { paymentRecoveryOperationId: "op-other" })).toEqual(told);
    });

    it("MUTATION: it still counts, asked about or said to have repaid this row: that debt was paid by card", async () => {
      const told = twice([whose === "edit's" ? byBank : { amountCents: 9_000, state: "settled" }]);
      expect(await read("succeeded")).toEqual(told);
      expect(await read("succeeded", { paymentRecoveryOperationId: "op-fl-re_hand" })).toEqual(told);
    });
  });

  // The cancel's own row closed with $20.00 paid by bank and $70.00 counted on a refund that failed later; an officer has named it for another since.
  describe("a second refund an officer named the cancel's row for after the bank close", () => {
    const AFTER = new Date(CLOSED.getTime() + 3_600_000);
    const own = cancelRow([{ paymentTransactionId: "txn-1", amountCents: 7_000, countedAtClose: "re_first" }, { paymentTransactionId: "txn-1", amountCents: 2_000 }]);
    const owes = (id: string, cents: number) => failedLaterRow(id, { amountCents: cents, allocationPlan: [of("op-cancel", cents)], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    const read = async (second: Refund, named: boolean, failedLater: Op[] = []) => {
      closes({ "op-cancel": { amountCents: 2_000, raisedAmountCents: 2_000 } });
      rows([own], failedLater, [refund("re_first", "failed", MADE, 7_000), second], [], named ? [{ stripeRefundId: second.stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: "op-cancel", sliceIndex: null }] : []);
      return readCancelledCardRefund(BOOKING);
    };
    const byBank = { cardRefundState: "paid-another-way" };

    it("MUTATION: is told as made, and is not where nobody named it", async () => {
      expect(await read(refund("re_second", "succeeded", AFTER, 7_000), true)).toEqual({ ...byBank, cardRefundClose: { paidBackCents: 2_000, unpaidCents: 0, madeCents: 7_000 } });
      expect(await read(refund("re_second", "succeeded", AFTER, 7_000), false)).toEqual({ ...byBank, cardRefundClose: { paidBackCents: 2_000, unpaidCents: 0, madeCents: 0 } });
    });

    it("MUTATION: made part of it, and the row raised for the first owes the rest", async () => {
      expect(await read(refund("re_second", "succeeded", AFTER, 6_000), true, [owes("re_first", 1_000)])).toEqual({
        ...byBank, cardRefundFailedLater: [{ amountCents: 1_000, state: "stalled" }], cardRefundClose: { paidBackCents: 2_000, unpaidCents: 0, madeCents: 7_000 },
      });
    });

    it("MUTATION: made part of it and failed too, and an equal refund had paid an older edit's row: that one is still the edit's", async () => {
      const older: Op = { ...edit, status: PaymentRecoveryOperationStatus.FAILED, succeededAt: null, createdAt: new Date("2026-05-01T00:00:00.000Z"), attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, amountCents: 1_500, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 1_500 }] };
      closes({ "op-cancel": { amountCents: 2_000, raisedAmountCents: 2_000 } });
      rows([own], [owes("re_first", 5_500), owes("re_second", 1_500)], [refund("re_first", "failed", MADE, 7_000), refund("re_older", "succeeded", MADE, 1_500), refund("re_second", "failed", AFTER, 1_500)], [older]);
      expect((await readCancelledCardRefund(BOOKING)).cardRefundClose).toEqual({ paidBackCents: 2_000, unpaidCents: 0, madeCents: 7_000 });
    });

    it("MUTATION: failed too, so the row raised for it owes that debt again", async () => {
      expect(await read(refund("re_second", "failed", AFTER, 7_000), false, [owes("re_second", 7_000)])).toEqual({
        ...byBank, cardRefundFailedLater: [{ amountCents: 7_000, state: "stalled", dated: false }], cardRefundClose: { paidBackCents: 2_000, unpaidCents: 0, madeCents: 7_000 },
      });
    });
  });

  // The same on the raised row of both debts: the bank paid one of them, and the refund counted on the other has failed.
  it.each([["first", CANCEL, EDIT], ["last", EDIT, CANCEL]] as const)("MUTATION: a second refund named for a raised row the bank closed is told as made of the cancel's debt, %s on the row, or by the row raised for it once it fails", async (_place, first, second) => {
    const AFTER = new Date(RETRIED.getTime() + 3_600_000);
    const row = both({ ...closedRow, allocationPlan: [first, second].map(([id, cents]) => of(id, cents, id === "op-cancel" ? { countedAtClose: "re_first" } : {})) });
    const read = async (status: string, cents: number, failedLater: Op[] = []) => {
      closes({ "op-fl-re_hand": { amountCents: 2_000, raisedAmountCents: 2_000 } });
      rows([cancelRow(PAID)], [row, ...failedLater], [...failedRefunds, again("re_first", 9_000, "failed"), refund("re_second", status, AFTER, cents)], [edit],
        status === "failed" ? [] : [{ stripeRefundId: "re_second", answered: true, source: "officer", paymentRecoveryOperationId: row.id, sliceIndex: null }]);
      return (await readCancelledCardRefund(BOOKING)).cardRefundFailedLater;
    };
    expect(await read("succeeded", 9_000)).toEqual([{ amountCents: 9_000, state: "settled" }]);
    const part = await read("succeeded", 8_000, [raisedAgain("re_first", row, 1_000)]);
    expect(part).toHaveLength(2);
    expect(part).toEqual(expect.arrayContaining([{ amountCents: 8_000, state: "settled" }, { amountCents: 1_000, state: "stalled" }]));
    expect(await read("failed", 9_000, [raisedAgain("re_second", row, 9_000)])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  // The bank paid neither debt: one refund was counted on each, and both failed, as the one an officer named for the row did.
  it.each([["first", CANCEL, EDIT], ["last", EDIT, CANCEL]] as const)("MUTATION: that second refund paid both debts and failed too: only the cancel's is told as owed again, %s on the row", async (_place, first, second) => {
    const AFTER = new Date(RETRIED.getTime() + 3_600_000);
    const plan = [first, second].map(([id, cents]) => of(id, cents, { countedAtClose: `re_on_${id}` }));
    const row = both({ ...closedRow, allocationPlan: plan });
    const later = { ...raisedAgain("re_second", row, 11_000), allocationPlan: plan.map((slice) => ({ ...of(row.id, slice.amountCents), carriedDebt: raisedDebtKey(row.idempotencyKey, slice) })) };
    closes({ "op-fl-re_hand": { amountCents: 0, raisedAmountCents: 0 } });
    rows([cancelRow(PAID)], [row, later], [...failedRefunds, ...[CANCEL, EDIT].map(([id, cents]) => again(`re_on_${id}`, cents, "failed")), refund("re_second", "failed", AFTER, 11_000)], [edit]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("MUTATION: the cancel's own mark says that refund paid it, whatever other row closed by bank before it is marked too", async () => {
    closes({ "op-fl-re_older": { amountCents: 2_000, raisedAmountCents: 2_000 } });
    const older = failedLaterRow("re_older", { amountCents: 2_000, allocationPlan: [of("op-edit", 2_000, { madeRefundId: "re_hand" })], ...closedRow, succeededAt: new Date(MADE.getTime() - 1_000) });
    expect(await told([both(), older], [])).toEqual([{ amountCents: 9_000, state: "on-its-way" }]);
  });

  it("MUTATION: with no bank payment, a refund recorded just after its row closed and then failed is owed on the next row", async () => {
    const row = owing(CANCEL, "re_mine", EDIT, "re_edit", closedRow);
    const late = { ...again("re_mine", 9_000, "failed"), createdAt: new Date(RETRIED.getTime() + 1_000), stripeCreatedAt: RETRIED };
    expect(await told([row, raisedAgain("re_mine", row, 9_000)], [late, again("re_edit", 2_000)])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("MUTATION: a refund that counts on the row by its amount, not marked there yet, is the debt's it fills", async () => {
    const stalled = { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS };
    expect(await told([owing(CANCEL, null, EDIT, null, stalled)], [again("re_edit", 2_000)])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
    expect(await told([owing(EDIT, null, CANCEL, null, stalled)], [again("re_mine", 9_000)])).toEqual([{ amountCents: 9_000, state: "settled" }]);
  });

  it("MUTATION: a bank payment of what is left is not counted on a debt that went on", async () => {
    const row = both({ amountCents: 13_000, allocationPlan: [of("op-edit", 2_000, { madeRefundId: "re_edit" }), of("op-cancel", 9_000), of("op-edit", 2_000)], ...closedRow });
    closes({ "op-fl-re_hand": { amountCents: 9_000, raisedAmountCents: 11_000 } });
    expect(await told([row, raisedAgain("re_edit", row, 2_000)], [again("re_edit", 2_000, "failed")])).toEqual([{ amountCents: 9_000, state: "paid-another-way", paidBackCents: 9_000, unpaidCents: 0 }]);
  });

  // The row closed with $10.00 of the edit's debt paid by bank and the rest left owed, on a row of its own: $10.00 and the cancel's $90.00.
  describe("on what a part close left owed", () => {
    const raised = both(closedRow);
    const carried = (index: 0 | 1) => ({ carriedDebt: raisedDebtKey(raised.idempotencyKey, (raised.allocationPlan as RefundAllocationSlice[])[index]!) });
    const restOwing = (editBy: string | null, cancelBy: string | null, extra: Partial<Op> = {}): Op => ({
      id: "op-rest", idempotencyKey: "card_refund_still_owed_close-fl", status: PaymentRecoveryOperationStatus.PENDING, amountCents: 10_000, createdAt: RETRIED, succeededAt: null,
      attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 1_000, ...carried(0), ...(editBy ? { madeRefundId: editBy } : {}) }, { paymentTransactionId: "txn-1", amountCents: 9_000, ...carried(1), ...(cancelBy ? { madeRefundId: cancelBy } : {}) }],
      ...extra,
    });
    const toldOnRest = async (rest: Op, refunds: Refund[], later: Op[] = [], restClose: object | null = null) => {
      closes({ "op-fl-re_hand": { amountCents: 1_000, raisedAmountCents: 1_000 }, ...(restClose ? { "op-rest": restClose } : {}) });
      db.findRecord.mockResolvedValue({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `card-refund-paid-another-way:${raised.id}` });
      rows([cancelRow(PAID)], [raised, ...later], [...failedRefunds, ...refunds], [edit, rest]);
      db.findMany.mockResolvedValueOnce([asRow(rest)]);
      return (await readCancelledCardRefund(BOOKING)).cardRefundFailedLater;
    };

    it("MUTATION: the cancel's debt paid by card there is made, and the edit's never the cancel's, still owed or closed by bank", async () => {
      expect(await toldOnRest(restOwing(null, null), [])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
      expect(await toldOnRest(restOwing("re_edit", null), [again("re_edit", 1_000)])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
      expect(await toldOnRest(restOwing(null, "re_mine"), [again("re_mine", 9_000)])).toEqual([{ amountCents: 9_000, state: "settled" }]);
      expect(await toldOnRest(restOwing(null, "re_mine", closedRow), [again("re_mine", 9_000)], [], { amountCents: 1_000, raisedAmountCents: 1_000 })).toEqual([{ amountCents: 9_000, state: "settled" }]);
      expect(await toldOnRest(restOwing("re_edit", null, closedRow), [again("re_edit", 1_000)], [], { amountCents: 4_000, raisedAmountCents: 9_000 }))
        .toEqual([{ amountCents: 9_000, state: "paid-another-way", paidBackCents: 4_000, unpaidCents: 5_000 }]);
    });

    it("MUTATION: both paid by card there and one of those refunds failed too: only that debt went on", async () => {
      const rest = restOwing("re_edit", "re_mine", closedRow);
      const onto = (id: string, cents: number) => failedLaterRow(id, { amountCents: cents, allocationPlan: [of("op-rest", cents)], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
      expect(await toldOnRest(rest, [again("re_edit", 1_000), again("re_mine", 9_000, "failed")], [onto("re_mine", 9_000)])).toEqual([{ amountCents: 9_000, state: "stalled" }]);
      expect(await toldOnRest(rest, [again("re_edit", 1_000, "failed"), again("re_mine", 9_000)], [onto("re_edit", 1_000)])).toEqual([{ amountCents: 9_000, state: "settled" }]);
    });
  });
});

// The cancel's own row closed with $10.00 paid by bank and $80.00 left owed on a row of its own, which a refund made by hand then part repaid.
describe("readCancelledCardRefund tells what the card made of a part close's rest", () => {
  const close = { "op-cancel": { amountCents: 1_000, raisedAmountCents: 1_000 } };
  const rest = (over: Partial<Op> = {}): Op => ({
    id: "op-rest", idempotencyKey: "card_refund_still_owed_close-1", status: PaymentRecoveryOperationStatus.PENDING, amountCents: 8_000, createdAt: RETRIED, succeededAt: null, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_hand" }], ...over,
  });
  const read = async (refundStatus: string, own: Op, later: Op[] = [], closes: Record<string, object> = close, dates: Partial<Refund> = {}) => {
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      closes[Object.keys(closes).find((id) => where.occurrenceKey.in.some((key) => key.split(":")[1] === id)) ?? ""] ?? null);
    db.findRecord.mockResolvedValue({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-cancel" });
    rows([cancelRow()], later, [{ ...refund("re_hand", refundStatus, RETRIED, 5_000), ...dates }], [own]);
    db.findMany.mockResolvedValueOnce([asRow(own)]);
    return readCancelledCardRefund(BOOKING);
  };
  beforeEach(() => vi.resetAllMocks());

  it("MUTATION: only what it did not make is still owed, and a bank payment of the last of it leaves what it made told", async () => {
    expect(await read("succeeded", rest())).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundClose: { paidBackCents: 1_000, unpaidCents: 0, madeCents: 5_000, stillOwed: { amountCents: 3_000, state: "stalled" } },
    });
    const ended = rest({ status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: RETRIED });
    expect(await read("succeeded", ended, [], { ...close, "op-rest": { amountCents: 2_000, raisedAmountCents: 3_000 } })).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundClose: { paidBackCents: 3_000, unpaidCents: 1_000, madeCents: 5_000 },
    });
  });

  it("MUTATION: one this app first recorded after a bank payment had closed the rest takes nothing off that payment, nor does its failure", async () => {
    const hours = (after: number) => new Date(RETRIED.getTime() + after * 3_600_000);
    const ended = rest({ status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: hours(2), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000 }] });
    expect(await read("succeeded", ended, [], { ...close, "op-rest": { amountCents: 8_000, raisedAmountCents: 8_000 } }, { stripeCreatedAt: hours(1), createdAt: hours(3) })).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundClose: { paidBackCents: 9_000, unpaidCents: 0, madeCents: 0 },
    });
    const again = failedLaterRow("re_hand", { amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, madeByOperationId: "op-rest" }], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    expect(await read("failed", ended, [again], { ...close, "op-rest": { amountCents: 8_000, raisedAmountCents: 8_000 } }, { stripeCreatedAt: hours(1), createdAt: hours(3) })).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundClose: { paidBackCents: 9_000, unpaidCents: 0, madeCents: 0 },
    });
  });

  it("MUTATION: that refund failed too: its part is told by the row that owes it, and off the undated part of what was made", async () => {
    const again = failedLaterRow("re_hand", { amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, madeByOperationId: "op-rest" }], attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    expect(await read("failed", rest(), [again])).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundFailedLater: [{ amountCents: 5_000, state: "stalled", dated: false }],
      cardRefundClose: { paidBackCents: 1_000, unpaidCents: 0, madeCents: 5_000, stillOwed: { amountCents: 3_000, state: "stalled" } },
    });
  });
});

// #4166 round 2: the writer records which row made the refund (`madeByOperationId`),
// and the page prefers that record to matching by amount.
describe("readCancelledCardRefund prefers the row the writer recorded as the refund's maker (#4166, F1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.findClose.mockResolvedValue(null);
  });
  const recordedBy = (maker: string | null) => [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeByOperationId: maker }];
  /** R, another door's refund of the same amount on the same charge, recorded before X, the cancel's - both inside the cancel row's window. */
  const R_AT = new Date("2026-06-20T00:00:02.000Z");

  it("MUTATION: X (the cancel's) failed while R holds the cancel slice by amount - the recorded maker says it is the cancel's", async () => {
    rows([cancelRow()], [failedLaterRow("re_cancel", { allocationPlan: recordedBy("op-cancel") })], [refund("re_appeal", "succeeded", R_AT), refund("re_cancel", "failed")]);

    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "on-its-way" }]);
  });

  it("MUTATION: R (the other door's) failed and fills the cancel slice by amount - the writer recorded no maker, so it is not the cancel's", async () => {
    rows([cancelRow()], [failedLaterRow("re_appeal", { allocationPlan: recordedBy(null) })], [refund("re_appeal", "failed", R_AT), refund("re_cancel", "succeeded")]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({ cardRefundState: "settled" });
  });
});

// #4166 round 2 (F2): a "Paid another way" close counted only what Stripe had
// made by then, and dated only what was recorded by then.
describe("readCancelledCardRefund tells a paid-another-way close's failed refund only as that close counted it (#4166, F2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
      where.occurrenceKey.in.some((key) => key.includes("op-cancel")) ? { amountCents: 9_000, raisedAmountCents: 9_000 } : null,
    );
  });
  const byCancel = [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeByOperationId: "op-cancel" }];

  it("MUTATION: made by Stripe after the close - the close never counted it: not told, and not added to its made figure", async () => {
    const after = new Date("2026-06-21T00:00:00.000Z");
    rows([cancelRow()], [failedLaterRow("re_late", { allocationPlan: byCancel })], [refund("re_late", "failed", after)]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundClose: { paidBackCents: 9_000, unpaidCents: 0, madeCents: 0 },
    });
  });

  it("MUTATION: made before the close, recorded after it - counted but not dated: told as undated, and added back", async () => {
    rows([cancelRow()], [failedLaterRow("re_late", { allocationPlan: byCancel })], [{ ...refund("re_late", "failed", new Date("2026-06-21T00:00:00.000Z")), stripeCreatedAt: MADE }]);

    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundFailedLater: [{ amountCents: 9_000, state: "on-its-way", dated: false }],
      cardRefundClose: { paidBackCents: 9_000, unpaidCents: 0, madeCents: 9_000 },
    });
  });
});

/**
 * #5535 (`INV-PAY-176`): the cancel's row closed on a dashboard refund whose match an officer undid afterwards. The row
 * stays SUCCEEDED, so without the row that owes the part again the member's page would still say it was refunded.
 */
describe("readCancelledCardRefund tells a part whose dashboard-refund match was undone after the close (#5535)", () => {
  const undone = [{ paymentTransactionId: "txn-1", amountCents: 9_000, owedAgain: true }];
  const owedAgain = (extra: Partial<Op> = {}): Op => ({
    id: "op-again", idempotencyKey: "card_refund_still_owed_answer-ans1", status: PaymentRecoveryOperationStatus.PENDING, amountCents: 9_000,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: extra.amountCents ?? 9_000, undoneRefundId: "re_dash" }], createdAt: RETRIED, succeededAt: null,
    attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, ...extra,
  });
  const closedAgain = { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: new Date("2026-06-28T00:00:00.000Z") };
  /** When the refund a failed-later row was matched to was made: after that row was raised, before the Undo raised the next. */
  const MATCHED = new Date("2026-06-25T12:00:00.000Z");
  /** The cancel row, its failed-later rows, and the rows its undone matches owe again, as the reader asks for them. */
  function undoneRows(own: Op, failedLater: Op[], again: Op[], refunds: Refund[], closes: Record<string, { amountCents: number; raisedAmountCents: number }> = {}) {
    const ops = [own, ...failedLater, ...again];
    db.findMany.mockImplementation(async ({ where }: { where: { idempotencyKey?: { startsWith?: string } } }) => {
      const prefix = where.idempotencyKey?.startsWith ?? "";
      return (prefix.includes("still") ? again : prefix.includes("later") ? failedLater : [own]).map(asRow);
    });
    db.payments.mockResolvedValue([payment(ops, refunds)]);
    db.findOp.mockImplementation(async ({ where }: { where: { id: string } }) => {
      const found = ops.find((each) => each.id === where.id);
      return found ? asRow(found) : null;
    });
    db.findAnswer.mockImplementation(async ({ where }: { where: { id: string } }) => ({ paymentRecoveryOperationId: where.id === "ans1" ? own.id : (failedLater[0]?.id ?? null) }));
    db.findRecord.mockImplementation(async ({ where }: { where: { id: string } }) => ({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `card-refund-paid-another-way:${where.id.replace("close-", "")}` }));
    db.findClose.mockImplementation(async ({ where }: { where: { occurrenceKey: { in: string[] } } }) => {
      const id = Object.keys(closes).find((each) => where.occurrenceKey.in.some((key) => key.split(":")[1] === each));
      return id ? closes[id] : null;
    });
  }
  beforeEach(() => vi.resetAllMocks());

  it("MUTATION: owed again on its own row, it is stalled there - never refunded", async () => {
    undoneRows(cancelRow(undone), [], [owedAgain()], [refund("re_dash", "succeeded")]);
    expect(await readCancelledCardRefund(BOOKING)).toEqual({ cardRefundState: "settled", cardRefundFailedLater: [{ amountCents: 9_000, state: "stalled" }] });
  });

  it("MUTATION: once that row is paid another way, in two closes, it says both; once a refund pays it, it is made", async () => {
    const rest = owedAgain({ id: "op-rest", idempotencyKey: "card_refund_still_owed_close-op-again", amountCents: 4_000, ...closedAgain });
    undoneRows(cancelRow(undone), [], [owedAgain(closedAgain), rest], [refund("re_dash", "succeeded")], {
      "op-again": { amountCents: 5_000, raisedAmountCents: 5_000 }, "op-rest": { amountCents: 3_000, raisedAmountCents: 4_000 },
    });
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 5_000, state: "paid-another-way", paidBackCents: 5_000, unpaidCents: 0 },
      { amountCents: 4_000, state: "paid-another-way", paidBackCents: 3_000, unpaidCents: 1_000 },
    ]);

    const made = owedAgain({ ...closedAgain, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeRefundId: "re_again" }] });
    undoneRows(cancelRow(undone), [], [made], [refund("re_dash", "succeeded"), refund("re_again", "succeeded", RETRIED)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "settled" }]);
  });

  it("MUTATION: the refund that paid it again failed too: told by the row that owes that failure", async () => {
    const made = owedAgain({ ...closedAgain, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeRefundId: "re_again" }] });
    const failure = failedLaterRow("re_again", { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeByOperationId: "op-again" }] });
    undoneRows(cancelRow(undone), [failure], [made], [refund("re_dash", "succeeded"), refund("re_again", "failed", RETRIED)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("MUTATION: beside a part paid another way, it is a part of its own and the close's made figure still counts it", async () => {
    const plan = [{ paymentTransactionId: "txn-1", amountCents: 6_000, owedAgain: true }, { paymentTransactionId: "txn-1", amountCents: 3_000 }];
    undoneRows(cancelRow(plan), [], [owedAgain({ amountCents: 6_000 })], [refund("re_dash", "succeeded", MADE, 6_000)], { "op-cancel": { amountCents: 3_000, raisedAmountCents: 3_000 } });
    expect(await readCancelledCardRefund(BOOKING)).toEqual({
      cardRefundState: "paid-another-way",
      cardRefundFailedLater: [{ amountCents: 6_000, state: "stalled" }],
      cardRefundClose: { paidBackCents: 3_000, unpaidCents: 0, madeCents: 6_000 },
    });
  });

  it("MUTATION: a failed-later row closed on a dashboard refund whose match was undone is not made again", async () => {
    const retry = failedLaterRow("re_cancel", { ...closedAgain, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeByOperationId: "op-cancel", owedAgain: true }] });
    undoneRows(cancelRow(), [retry], [owedAgain({ idempotencyKey: "card_refund_still_owed_answer-ans2" })], [refund("re_cancel", "failed"), refund("re_dash", "succeeded", MATCHED)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ amountCents: 9_000, state: "stalled" }]);
  });

  it("MUTATION: where that match paid only part of the failed-later row, the rest of it is still made", async () => {
    const plan = [{ paymentTransactionId: "txn-1", amountCents: 6_000, madeByOperationId: "op-cancel", owedAgain: true }, { paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_rest" }];
    const again = owedAgain({ idempotencyKey: "card_refund_still_owed_answer-ans2", amountCents: 6_000 });
    undoneRows(cancelRow(), [failedLaterRow("re_cancel", { ...closedAgain, allocationPlan: plan })], [again], [refund("re_cancel", "failed"), refund("re_dash", "succeeded", MATCHED, 6_000), refund("re_rest", "succeeded", RETRIED, 3_000)]);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([
      { amountCents: 6_000, state: "stalled" }, { amountCents: 3_000, state: "settled", madeAt: closedAgain.succeededAt },
    ]);
  });

  it("MUTATION: once a bank payment closed that row, our own late refund marked there takes nothing off it, and failed too it is not told again", async () => {
    const LATE = new Date("2026-06-29T00:00:00.000Z");
    const paid = owedAgain({ ...closedAgain, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, undoneRefundId: "re_dash", madeRefundId: "re_own" }] });
    const own = (status: string) => ({ ...refund("re_own", status, LATE), stripeCreatedAt: MADE });
    const bank = { "op-again": { amountCents: 9_000, raisedAmountCents: 9_000 } };
    const byBank = { amountCents: 9_000, state: "paid-another-way", paidBackCents: 9_000, unpaidCents: 0 };
    undoneRows(cancelRow(undone), [], [paid], [refund("re_dash", "succeeded"), own("succeeded")], bank);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([byBank]);

    const failure = failedLaterRow("re_own", { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 9_000, madeByOperationId: "op-cancel" }] });
    undoneRows(cancelRow(undone), [failure], [paid], [refund("re_dash", "succeeded"), own("failed")], bank);
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([byBank]);
    // Beside a part of the cancel's row that the card had made, which is still on the card.
    const part = [{ paymentTransactionId: "txn-1", amountCents: 5_000, owedAgain: true }, { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_kept" }];
    const again = owedAgain({ ...closedAgain, amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, undoneRefundId: "re_dash", madeRefundId: "re_own" }] });
    const held = failedLaterRow("re_own", { amountCents: 5_000, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, madeByOperationId: "op-cancel" }] });
    undoneRows(cancelRow(part), [held], [again], [refund("re_dash", "succeeded", MADE, 5_000), refund("re_kept", "succeeded", MADE, 4_000), { ...own("failed"), amountCents: 5_000 }], { "op-again": { amountCents: 5_000, raisedAmountCents: 5_000 } });
    expect((await readCancelledCardRefund(BOOKING)).cardRefundFailedLater).toEqual([{ ...byBank, amountCents: 5_000, paidBackCents: 5_000 }]);
  });
});
