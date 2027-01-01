/**
 * ALP-1347 (`INV-PAY-190`): what an officer leaves out of a bank payment because a Stripe refund may have paid it is recorded as paid by that
 * refund. The dollars, and the journal, are proved on PostgreSQL in `card-refund-failed-after-bank-close.realdb.test.ts` and
 * `card-refund-dashboard-answer-journal.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const follow = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/card-refund-dashboard-answer-store", () => ({ followDashboardAnswersInJournal: follow }));

import type { DeadCardRefundOperation, DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { leaveToWarnedRefunds, planLeftToRefunds, warnedRefundsPaying } from "@/lib/card-refund-left-to-refunds";

const OWED = 8_000;
const operation = (over: object = {}) => ({
  id: "op", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, idempotencyKey: "payment_recovery_modification_refund_m", stripeKeyPrefix: "modify_dates_refund_m", bookingId: "b", paymentId: "pay",
  paymentTransactionId: null, amountCents: OWED, allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: OWED }], ...over,
}) as unknown as DeadCardRefundOperation;
const payment = { id: "pay", refunds: [{ stripeRefundId: "re_a", paymentTransactionId: "charge-1" }, { stripeRefundId: "re_b", paymentTransactionId: "charge-2" }, { stripeRefundId: "re_none", paymentTransactionId: null }] } as unknown as DeadCardRefundPayment;
const spare = (cents: Record<string, number>) => ({ cents: 0, paidByAnAnswer: false, centsByRefund: new Map(Object.entries(cents)) });
const paying = (stripeRefundId: string, cents: number, paymentTransactionId = "charge-1") => ({ stripeRefundId, paymentTransactionId, cents });
/** The payment with nothing recorded that fills a slice by its amount. */
const standing = { ...(payment as object), refunds: [], recoveryOperations: [], dashboardRefundAnswers: [] } as unknown as DeadCardRefundPayment;
const pieces = (plan: ReturnType<typeof planLeftToRefunds>) => plan?.map(({ amountCents, paymentTransactionId, madeRefundId, failedRefundIds }) => [amountCents, paymentTransactionId, madeRefundId, failedRefundIds]);

beforeEach(() => follow.mockClear());

describe("what the warned refunds pay", () => {
  it("MUTATION: is never more than the bank payment leaves, nor than each has to spare", () => {
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000 }), 5_000)).toEqual([paying("re_a", 5_000)]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000 }), 6_000)).toEqual([paying("re_a", 5_000)]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000, re_b: 4_000 }), 6_000)).toEqual([paying("re_a", 5_000), paying("re_b", 1_000, "charge-2")]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000, re_b: 4_000 }), 5_000)).toEqual([paying("re_a", 5_000)]);
  });

  it("is nothing for a refund that names no card payment, or that the payment does not have", () => {
    expect(warnedRefundsPaying(payment, spare({ re_none: 5_000, re_gone: 5_000, re_b: 1_000 }), 5_000)).toEqual([paying("re_b", 1_000, "charge-2")]);
  });
});

describe("the plan they leave", () => {
  it("MUTATION: marks the piece each paid, and only what the row still sends names the refund that failed (#4312)", () => {
    const resends = operation({ allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: OWED, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] });
    expect(pieces(planLeftToRefunds(standing, resends, [paying("re_a", 5_000)]))).toEqual([[3_000, "charge-1", undefined, ["re_old"]], [5_000, "charge-1", "re_a", undefined]]);
    // Paid whole, on its own charge or another.
    const whole = operation({ allocationPlan: [5_000, 3_000].map((amountCents) => ({ paymentTransactionId: "charge-1", amountCents, failedRefundIds: ["re_old"] })) });
    expect(pieces(planLeftToRefunds(standing, whole, [paying("re_a", 5_000), paying("re_b", 3_000, "charge-2")]))).toEqual([[5_000, "charge-1", "re_a", undefined], [3_000, "charge-2", "re_b", undefined]]);
  });

  it("MUTATION: a row that keeps no plan takes one, or what the refund paid would be waived with the rest", () => {
    expect(pieces(planLeftToRefunds(standing, operation({ allocationPlan: null }), [paying("re_b", 5_000, "charge-2")]))).toEqual([[3_000, "charge-2", undefined, undefined], [5_000, "charge-2", "re_b", undefined]]);
  });
});

describe("the write", () => {
  const created = new Date(Date.UTC(2026, 5, 20));
  const refund = (stripeRefundId: string, amountCents: number) => ({ stripeRefundId, paymentTransactionId: "charge-1", amountCents, status: "succeeded", createdAt: created, stripeCreatedAt: created });
  /** The payment with the row on this plan, holding all but what those refunds gave back. */
  const standingOn = (allocationPlan: unknown, refunds: object[], over: object = {}) => {
    const row = operation({ createdAt: created, succeededAt: null, lastError: "declined", ...over, allocationPlan });
    return { operation: row, booking: {}, payment: { id: "pay", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 5_000, additionalAmountCents: 0, additionalPaymentStatus: null, source: "STRIPE", transactions: [], _count: { transactions: 1 }, booking: { deletedAt: null, status: "CANCELLED", creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [], organiserSettled: false, parentBookingId: null }, recoveryOperations: [row], refunds, dashboardRefundAnswers: [] } } as never;
  };
  const withAnswers = <T extends { payment: object }>(locked: T, dashboardRefundAnswers: object[]): T => ({ ...locked, payment: { ...locked.payment, dashboardRefundAnswers } });
  const leave = ({ count = 1, over = {}, others = [], asked = [], since = {}, row = {}, warnedCents = 5_000 }: { count?: number; over?: object; others?: object[]; asked?: string[]; since?: object; row?: object; warnedCents?: number } = {}) => {
    const updateMany = vi.fn<(args: { where: object; data: { allocationPlan: unknown } }) => Promise<{ count: number }>>(async () => ({ count }));
    const refunds = [refund("re_a", warnedCents), ...others];
    const readLocked = async () => standingOn(updateMany.mock.calls[0]![0].data.allocationPlan, refunds, { ...row, ...since });
    const answers = asked.map((stripeRefundId) => ({ stripeRefundId, answered: false, source: "automatic", paymentRecoveryOperationId: null, sliceIndex: null }));
    const input = { locked: withAnswers(standingOn(operation(row).allocationPlan, refunds, row), answers), spare: spare({ re_a: warnedCents }), ownCents: OWED, bankCents: 3_000, readLocked, ...over };
    return { updateMany, done: leaveToWarnedRefunds({ paymentRecoveryOperation: { updateMany } } as never, {} as never, input) };
  };

  it("MUTATION: is on the row as it was read, the journal follows it, and the row is read again", async () => {
    const { updateMany, done } = leave();
    expect(await done).toMatchObject({ markedCents: 5_000, planBefore: [{ amountCents: OWED }], owed: { ownCents: 3_000, owedCents: 3_000 }, locked: { operation: { allocationPlan: [{ amountCents: 3_000 }, { amountCents: 5_000, madeRefundId: "re_a" }] } } });
    expect(updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "op", status: "FAILED", attempts: 5, allocationPlan: { equals: [{ paymentTransactionId: "charge-1", amountCents: OWED }] } }), data: { allocationPlan: [expect.objectContaining({ amountCents: 3_000 }), expect.objectContaining({ amountCents: 5_000, madeRefundId: "re_a" })] } });
    expect(follow).toHaveBeenCalledWith(expect.anything(), expect.anything(), { paymentId: "pay" });
  });

  it("MUTATION: refuses the close where the row was written meanwhile, and the journal posts nothing", async () => {
    await expect(leave({ count: 0 }).done).rejects.toMatchObject({ status: 409 });
    expect(follow).not.toHaveBeenCalled();
  });

  it("MUTATION: and where only its words were: a refund it names may have failed since (INV-PAY-186)", async () => {
    await expect(leave({ since: { lastError: "Stripe has since reported re_q failed" } }).done).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed while you were settling it") });
  });

  it("MUTATION: and where another refund an officer is asked about, of just what the bank pays, would then read as paying that too", async () => {
    await expect(leave({ others: [refund("re_y", 3_000)], asked: ["re_y"] }).done).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Another Stripe refund on this booking may also have paid part of this card refund") });
  });

  it("MUTATION: but not for one nobody is asked about, as the app's own is not: the bank pays that part, and the close counts no refund on it", async () => {
    const done = await leave({ others: [refund("re_app", 3_000)] }).done;
    expect(done).toMatchObject({ markedCents: 5_000, owed: { ownCents: 3_000, owedCents: 3_000 } });
    expect(done!.locked.payment.refunds.map(({ stripeRefundId }) => stripeRefundId)).toEqual(["re_a"]);
  });

  it("MUTATION: and passes by a slice a recorded refund already pays by its amount, which would be owed again once cut", async () => {
    // The app sent the $70.00 but never marked it. $20.00 is owed: $10.00 by bank, and $10.00 the warned refund has to spare.
    const plan = [7_000, 2_000].map((amountCents) => ({ paymentTransactionId: "charge-1", amountCents }));
    const { updateMany, done } = leave({ row: { amountCents: 9_000, allocationPlan: plan }, others: [refund("re_l", 7_000)], warnedCents: 1_000, over: { ownCents: 2_000, bankCents: 1_000 } });
    expect(await done).toMatchObject({ markedCents: 1_000, owed: { ownCents: 1_000, owedCents: 1_000 } });
    expect(updateMany.mock.calls[0]![0].data.allocationPlan).toEqual([plan[0], expect.objectContaining({ amountCents: 1_000 }), expect.objectContaining({ amountCents: 1_000, madeRefundId: "re_a" })]);
  });

  it("is none where no warned refund pays any of it", async () => {
    for (const over of [{ spare: spare({}) }, { bankCents: OWED }]) {
      const { updateMany, done } = leave({ over });
      expect(await done).toBeNull();
      expect(updateMany).not.toHaveBeenCalled();
    }
    expect(follow).not.toHaveBeenCalled();
  });
});
