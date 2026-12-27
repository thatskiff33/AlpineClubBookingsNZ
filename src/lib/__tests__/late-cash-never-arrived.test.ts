/**
 * A late bank transfer whose money never arrived (ALP-1136, `INV-PAY-188`):
 * which receipt its task's close sets to 0, what refuses it, and what a reopen
 * puts back, on a fake store. The locks, the journal and the next delivery run
 * on PostgreSQL in `late-cash-never-arrived.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reconcilePaymentAggregates: vi.fn(), postBookingReceipts: vi.fn(), foldCorrectionBesideHandBack: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/member-money/doors", () => ({ postBookingReceipts: mocks.postBookingReceipts }));
vi.mock("@/lib/payment-transactions", () => ({ reconcilePaymentAggregates: mocks.reconcilePaymentAggregates }));
vi.mock("@/lib/xero-inbound/organisation-hand-back-fold", () => ({ foldCorrectionBesideHandBack: mocks.foldCorrectionBesideHandBack }));

import { findNeverArrivedReceipt, newerLateCashTaskMayHoldMoneyOf, putNeverArrivedReceiptBack, receiptsOfOtherUnpaidTasks, refuseIfNewerLateCashTask, refuseIfOlderServerSettledSameMoney, takeNeverArrivedReceiptOut } from "@/lib/late-cash-never-arrived";
import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import { HAND_BACK_NEVER_ARRIVED_PAID_BACK, HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN, MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE, MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE, REOPEN_NEWER_LATE_CASH_TASK_MESSAGE } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { IB_LATER_CASH_REASON, IB_RECEIPT_KEPT_REASON, isNeverArrivedReceipt, neverArrivedReceiptReason, reasonBeforeNeverArrived } from "@/lib/xero-inbound/ib-receipt-reasons";

const receiptFindMany = vi.fn();
const receiptFind = vi.fn();
const receiptUpdate = vi.fn();
const taskFindMany = vi.fn();
const entryFindMany = vi.fn();
const tx = {
  paymentTransaction: { findMany: receiptFindMany, findUniqueOrThrow: receiptFind, update: receiptUpdate },
  manualRefundTask: { findMany: taskFindMany },
  auditLog: { findMany: entryFindMany },
} as never;
const journal = { journal: true } as never;

type Task = Parameters<typeof findNeverArrivedReceipt>[1];
const task = (overrides: Partial<Task> = {}): Task => ({
  id: "task-1", paymentId: "payment-1", occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 30_000, null), amountCents: 18_000, raisedAmountCents: 18_000,
  lateCashXeroPaymentIds: ["xero-1", "xero-2"], lateCashReceiptId: "receipt-2", ...overrides,
});
const receipt = (id: string, amountCents: number, overrides: Record<string, unknown> = {}) => ({ id, amountCents, refundedAmountCents: 0, reason: IB_LATER_CASH_REASON, ...overrides });

beforeEach(() => {
  vi.resetAllMocks();
  receiptFindMany.mockResolvedValue([receipt("receipt-1", 12_000, { reason: null }), receipt("receipt-2", 18_000)]);
  taskFindMany.mockResolvedValue([]);
  entryFindMany.mockResolvedValue([]);
});

describe("which receipt the money that never arrived was recorded on", () => {
  it("is the one the task names, at its own cents", async () => {
    await expect(findNeverArrivedReceipt(tx, task())).resolves.toEqual({ receiptId: "receipt-2", cents: 18_000 });
  });

  it("is none when the task's receipts already held the cash, so 0 cents are taken out", async () => {
    await expect(findNeverArrivedReceipt(tx, task({ lateCashReceiptId: null }))).resolves.toEqual({ receiptId: null, cents: 0 });
    expect(receiptFindMany).not.toHaveBeenCalled();
  });

  const older = { lateCashXeroPaymentIds: [], lateCashReceiptId: null };
  it("a task raised before receipts were recorded: the one unrefunded receipt of its amount", async () => {
    await expect(findNeverArrivedReceipt(tx, task(older))).resolves.toEqual({ receiptId: "receipt-2", cents: 18_000 });
  });

  it.each<[string, Partial<Task>, ReturnType<typeof receipt>[], string[]]>([
    ["the named receipt is no longer captured", {}, [receipt("receipt-1", 12_000)], []],
    ["the named receipt was set to 0 already", {}, [receipt("receipt-2", 0, { reason: neverArrivedReceiptReason(IB_LATER_CASH_REASON) })], []],
    ["MUTATION: two receipts could be the older task's", older, [receipt("receipt-1", 18_000), receipt("receipt-2", 18_000)], []],
    ["MUTATION: the only match is another task's own receipt", older, [receipt("receipt-2", 18_000)], ["receipt-2"]],
    ["MUTATION: the only match is the first payment's receipt, not a later transfer's", older, [receipt("receipt-1", 18_000, { reason: null })], []],
    ["MUTATION: the only match is partly refunded", older, [receipt("receipt-2", 18_000, { refundedAmountCents: 1 })], []],
    ["no receipt holds the older task's amount", older, [receipt("receipt-2", 17_999)], []],
  ])("refuses when %s", async (_label, facts, receipts, namedByOthers) => {
    receiptFindMany.mockResolvedValue(receipts);
    taskFindMany.mockResolvedValue(namedByOthers.map((lateCashReceiptId) => ({ lateCashReceiptId })));
    await expect(findNeverArrivedReceipt(tx, task(facts))).rejects.toMatchObject({ status: 409, message: HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN });
  });

  it("an organisation's first receipt may carry another reason", async () => {
    receiptFindMany.mockResolvedValue([receipt("receipt-1", 18_000, { reason: IB_RECEIPT_KEPT_REASON })]);
    await expect(findNeverArrivedReceipt(tx, task({ ...older, occurrenceKey: null }))).resolves.toEqual({ receiptId: "receipt-1", cents: 18_000 });
  });

  it("MUTATION: refuses a receipt with money paid back, but not one that only carries an invoice correction", async () => {
    receiptFindMany.mockResolvedValue([receipt("receipt-2", 18_000, { refundedAmountCents: 2_000 })]);
    await expect(findNeverArrivedReceipt(tx, task())).resolves.toEqual({ receiptId: "receipt-2", cents: 18_000 });

    taskFindMany.mockResolvedValue([{ amountCents: 2_000, lateCashReceiptId: null }]);
    await expect(findNeverArrivedReceipt(tx, task())).rejects.toMatchObject({ status: 409, message: HAND_BACK_NEVER_ARRIVED_PAID_BACK });
    expect(taskFindMany.mock.lastCall?.[0].where).toEqual({ paymentId: "payment-1", status: "COMPLETED" });
    // Nor when the other receipt shows it: a later transfer's holds no correction, so its own refund is money.
    receiptFindMany.mockResolvedValue([receipt("receipt-1", 12_000, { refundedAmountCents: 12_000 }), receipt("receipt-2", 18_000, { refundedAmountCents: 2_000 })]);
    taskFindMany.mockResolvedValue([{ amountCents: 12_000, lateCashReceiptId: "receipt-1" }]);
    await expect(findNeverArrivedReceipt(tx, task())).rejects.toMatchObject({ status: 409, message: HAND_BACK_NEVER_ARRIVED_PAID_BACK });
  });

  it.each<[string, { amountCents: number | null; lateCashReceiptId: string | null }[], number, boolean]>([
    ["paid on another transfer's own receipt", [{ amountCents: 12_000, lateCashReceiptId: "receipt-1" }], 12_000, false],
    ["paid on another receipt, which does not show all of its money", [{ amountCents: 12_000, lateCashReceiptId: "receipt-1" }], 11_999, true],
    ["paid on this receipt", [{ amountCents: 2_000, lateCashReceiptId: "receipt-2" }], 12_000, true],
    ["one paid on its own receipt, and one that does not say", [{ amountCents: 12_000, lateCashReceiptId: "receipt-1" }, { amountCents: 2_000, lateCashReceiptId: null }], 12_000, true],
    ["paid at an amount not recorded", [{ amountCents: null, lateCashReceiptId: "receipt-1" }], 12_000, true],
  ])("MUTATION: an organisation's first receipt beside its invoice correction, another task %s", async (_name, paid, refundedOnTheOther, refused) => {
    receiptFindMany.mockResolvedValue([receipt("receipt-1", 12_000, { refundedAmountCents: refundedOnTheOther }), receipt("receipt-2", 18_000, { refundedAmountCents: 2_000, reason: IB_RECEIPT_KEPT_REASON })]);
    taskFindMany.mockResolvedValue(paid);
    const asked = findNeverArrivedReceipt(tx, task({ occurrenceKey: null }));
    await (refused ? expect(asked).rejects.toMatchObject({ status: 409, message: HAND_BACK_NEVER_ARRIVED_PAID_BACK }) : expect(asked).resolves.toEqual({ receiptId: "receipt-2", cents: 18_000 }));
  });
});

describe("taking the receipt out, and putting it back", () => {
  it("sets it to 0, still captured, remembers its reason, then recounts the payment and the journal", async () => {
    receiptFind.mockResolvedValue({ reason: IB_LATER_CASH_REASON });
    await takeNeverArrivedReceiptOut(tx, journal, { task: task(), receipt: { receiptId: "receipt-2", cents: 18_000 } });
    expect(receiptUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: "receipt-2" },
      data: { amountCents: 0, refundedAmountCents: 0, status: "SUCCEEDED", reason: neverArrivedReceiptReason(IB_LATER_CASH_REASON) },
    });
    expect(mocks.reconcilePaymentAggregates).toHaveBeenCalledExactlyOnceWith({ paymentId: "payment-1", store: tx });
    expect(mocks.postBookingReceipts).toHaveBeenCalledExactlyOnceWith(tx, journal, { paymentId: "payment-1" });
    expect(mocks.reconcilePaymentAggregates.mock.invocationCallOrder[0]).toBeLessThan(mocks.postBookingReceipts.mock.invocationCallOrder[0]!);
  });

  it("changes no row for a task that wrote no receipt", async () => {
    await takeNeverArrivedReceiptOut(tx, journal, { task: task({ lateCashReceiptId: null }), receipt: { receiptId: null, cents: 0 } });
    await putNeverArrivedReceiptBack(tx, journal, { ...task({ lateCashReceiptId: null }), neverArrivedReceiptCents: 0 });
    expect(receiptUpdate).not.toHaveBeenCalled();
    expect(mocks.postBookingReceipts).not.toHaveBeenCalled();
  });

  it("a reopen restores the receipt's own cents and reason, not the task's amount", async () => {
    receiptFind.mockResolvedValue({ reason: neverArrivedReceiptReason(IB_LATER_CASH_REASON) });
    await putNeverArrivedReceiptBack(tx, journal, { ...task({ amountCents: 5_000 }), neverArrivedReceiptCents: 18_000 });
    expect(receiptUpdate).toHaveBeenCalledExactlyOnceWith({ where: { id: "receipt-2" }, data: { amountCents: 18_000, status: "SUCCEEDED", reason: IB_LATER_CASH_REASON } });
    expect(mocks.foldCorrectionBesideHandBack).not.toHaveBeenCalled();
    expect(mocks.postBookingReceipts).toHaveBeenCalledExactlyOnceWith(tx, journal, { paymentId: "payment-1" });
  });

  it("MUTATION: an organisation's first receipt takes its invoice correction back too, before the journal is counted", async () => {
    receiptFind.mockResolvedValue({ reason: neverArrivedReceiptReason(IB_RECEIPT_KEPT_REASON) });
    await putNeverArrivedReceiptBack(tx, journal, { ...task({ occurrenceKey: null, amountCents: 25_000 }), neverArrivedReceiptCents: 30_000 });
    expect(mocks.foldCorrectionBesideHandBack).toHaveBeenCalledExactlyOnceWith(tx, { paymentId: "payment-1", handBackCents: 25_000 });
    expect(mocks.foldCorrectionBesideHandBack.mock.invocationCallOrder[0]).toBeLessThan(mocks.postBookingReceipts.mock.invocationCallOrder[0]!);
  });

  it.each([null, IB_LATER_CASH_REASON, IB_RECEIPT_KEPT_REASON])("a receipt's reason %s survives being set to 0 and put back", (reason) => {
    expect(isNeverArrivedReceipt({ reason })).toBe(false);
    expect(isNeverArrivedReceipt({ reason: neverArrivedReceiptReason(reason) })).toBe(true);
    expect(reasonBeforeNeverArrived(neverArrivedReceiptReason(reason))).toBe(reason);
    expect(reasonBeforeNeverArrived(reason)).toBe(reason);
  });
});

it("MUTATION: a refund goes last on the receipts of the payment's other tasks not paid yet: a dismissed one can be put back, but an open one can be closed as never arrived now, so its receipt is the very last", async () => {
  taskFindMany.mockResolvedValue([{ status: "OPEN", lateCashReceiptId: "receipt-3" }, { status: "DISMISSED", lateCashReceiptId: "receipt-2" }]);
  await expect(receiptsOfOtherUnpaidTasks(tx, { taskId: "task-1", paymentId: "payment-1" })).resolves.toEqual(["receipt-2", "receipt-3"]);
  expect(taskFindMany.mock.calls[0][0].where).toEqual({ paymentId: "payment-1", id: { not: "task-1" }, status: { not: "COMPLETED" }, lateCashReceiptId: { not: null } });
});

// The rule itself is pinned case by case in `late-cash-never-arrived-history.test.ts`.
const day = (date: number) => new Date(Date.UTC(2026, 5, date));
const LATER_KEY = laterCashHandBackOccurrenceKey("payment-1", 30_000, null);
const SELECT = { id: true, occurrenceKey: true, createdAt: true, lateCashXeroPaymentIds: true, lateCashReceiptId: true };
/** The older task's audit entries: closed as never arrived on the 12th, and put back by an older server on the 20th. */
const CLOSED_THE_12TH = { entityId: "task-1", action: "booking-payment.manual-refund-task.dismiss", createdAt: day(12), metadata: { dismissReason: "never-arrived" } };
const PUT_BACK_THE_20TH = { entityId: "task-1", action: "booking-payment.manual-refund-task.reopen", createdAt: day(20), metadata: { dismissalOutcome: "RAISED_IN_ERROR" } };
const later = (createdOn: number, overrides: Record<string, unknown> = {}) => ({ id: "task-2", occurrenceKey: LATER_KEY, createdAt: day(createdOn), lateCashXeroPaymentIds: ["first", "real"], lateCashReceiptId: "receipt-9", ...overrides });
const BY_OLDER_SERVER = { lateCashXeroPaymentIds: [], lateCashReceiptId: null };

describe("putting a task back beside a newer one", () => {
  const closed = { id: "task-1", paymentId: "payment-1", createdAt: day(10), completedAt: day(12) as Date | null, lateCashXeroPaymentIds: ["first", "mistake"] };

  it.each<[string, ReturnType<typeof later>[], boolean]>([
    ["no other task", [], false],
    ["one raised while it was closed so", [later(15)], true],
    ["one raised before that close", [later(11)], false],
    ["one raised after an older server put it back", [later(25)], false],
    ["two, and one of them raised while it was closed so", [later(25), later(15)], true],
    ["one an older server raised after it put the task back: its receipt holds that money", [later(25, BY_OLDER_SERVER)], true],
  ])("MUTATION: %s", async (_name, others, refused) => {
    taskFindMany.mockResolvedValue(others);
    entryFindMany.mockResolvedValue([CLOSED_THE_12TH, PUT_BACK_THE_20TH]);
    await expect(newerLateCashTaskMayHoldMoneyOf(tx, closed)).resolves.toBe(refused);
    const asked = refuseIfNewerLateCashTask(tx, closed);
    await (refused ? expect(asked).rejects.toMatchObject({ status: 409, message: REOPEN_NEWER_LATE_CASH_TASK_MESSAGE }) : expect(asked).resolves.toBeUndefined());
  });

  it("asks nothing for a task with no payment, and no entries where the payment has no other such task", async () => {
    await expect(newerLateCashTaskMayHoldMoneyOf(tx, { ...closed, paymentId: null })).resolves.toBe(false);
    expect(taskFindMany).not.toHaveBeenCalled();
    await expect(newerLateCashTaskMayHoldMoneyOf(tx, closed)).resolves.toBe(false);
    expect(taskFindMany).toHaveBeenCalledExactlyOnceWith({ where: { paymentId: "payment-1", id: { not: "task-1" }, occurrenceKey: { startsWith: "later-cash-hand-back:" } }, select: SELECT });
    expect(entryFindMany).not.toHaveBeenCalled();
  });
});

describe("returning a task's money beside an older one that an older server put back and settled", () => {
  const RAISED = { amountCents: 18_000, raisedAmountCents: 18_000 };
  const PAID = { id: "task-1", status: "COMPLETED", dismissalOutcome: null, neverArrivedReceiptCents: 18_000, ...RAISED, createdAt: day(10), completedAt: day(21), lateCashXeroPaymentIds: ["first", "mistake"] };
  const CLOSED = { ...PAID, status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" };
  const KEPT = { ...CLOSED, dismissalOutcome: "CLUB_KEEPS" };
  const AS = (dismissReason: string) => ({ ...CLOSED_THE_12TH, createdAt: day(21), metadata: { dismissReason } });
  /** The newer task that may hold the older one's money: raised on the 15th, while it stood closed so. */
  const HOLDER = later(15, { id: "task-holder" });
  const paying = (createdOn: number, overrides: Record<string, unknown> = {}) => ({ ...later(createdOn, overrides), paymentId: "payment-1", ...RAISED, ...overrides });
  const SAME = MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE;
  const UNSURE = MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE;

  const asked = (settled: Record<string, unknown>[], others: Record<string, unknown>[], task: ReturnType<typeof paying>, last?: Record<string, unknown>) => {
    taskFindMany.mockResolvedValueOnce(settled).mockResolvedValueOnce(others);
    const entries = [CLOSED_THE_12TH, PUT_BACK_THE_20TH, ...(last ? [last] : [])];
    entryFindMany.mockResolvedValue(settled.flatMap(({ id }) => entries.map((entry) => ({ ...entry, entityId: id }))));
    return refuseIfOlderServerSettledSameMoney(tx, task);
  };

  it.each<[string, Record<string, unknown>[], Record<string, unknown>[], ReturnType<typeof paying>, Record<string, unknown> | undefined, string | null]>([
    ["none settled so", [], [], paying(15), undefined, null],
    ["paid, the same amount, and this one raised while it was closed", [PAID], [], paying(15), undefined, SAME],
    ["paid, but this one is for more", [PAID], [], paying(15, { amountCents: 28_000, raisedAmountCents: 28_000 }), undefined, UNSURE],
    ["paid at a lowered amount, and this one is for that", [{ ...PAID, amountCents: 10_000 }], [], paying(15, { amountCents: 10_000, raisedAmountCents: 10_000 }), undefined, UNSURE],
    ["paid, and two of them", [PAID, { ...PAID, id: "task-0" }], [], paying(15), undefined, UNSURE],
    ["raised in error, and this one raised while it was closed", [CLOSED], [], paying(15), AS("raised-in-error"), UNSURE],
    ["kept by the club, and this one raised while it was closed", [KEPT], [], paying(15), AS("club-keeps"), UNSURE],
    ["paid, and this one raised since a newer task that may hold its money", [PAID], [HOLDER], paying(25), undefined, UNSURE],
    ["raised in error, and this one raised since such a task", [CLOSED], [HOLDER], paying(25), AS("raised-in-error"), UNSURE],
    ["raised since such a task, but listing every payment: those cents were taken off", [PAID], [HOLDER], paying(25, { lateCashXeroPaymentIds: ["first", "mistake", "real"] }), undefined, null],
    ["raised after it was put back, with no such task", [PAID], [], paying(25), undefined, null],
    ["raised after it was put back, beside a later task only", [PAID], [later(28, { id: "task-late" })], paying(25), undefined, null],
    ["raised before such a task", [PAID], [HOLDER], paying(11), undefined, null],
    ["raised since a task of the older server, which was sized with it counted", [PAID], [later(15, { id: "task-short", ...BY_OLDER_SERVER })], paying(25), undefined, null],
    ["raised by the older server itself", [PAID], [HOLDER], paying(25, BY_OLDER_SERVER), undefined, null],
    ["still closed as never arrived, by its last entry", [CLOSED], [HOLDER], paying(25), AS("never-arrived"), null],
  ])("MUTATION: %s", async (_name, settled, others, task, last, message) => {
    const answer = asked(settled, others, task, last);
    await (message ? expect(answer).rejects.toMatchObject({ status: 409, message }) : expect(answer).resolves.toBeUndefined());
  });

  it("MUTATION: raised since such a task was itself closed as never arrived: it was sized with the settled one counted, so it is paid", async () => {
    const holder = { ...CLOSED, id: "task-holder", createdAt: day(15), completedAt: day(22) };
    const entries = [CLOSED_THE_12TH, PUT_BACK_THE_20TH, { ...CLOSED_THE_12TH, entityId: "task-holder", createdAt: day(22) }];
    for (const [createdOn, refused] of [[21, true], [25, false]] as const) {
      taskFindMany.mockResolvedValueOnce([PAID, holder]).mockResolvedValueOnce([HOLDER]);
      entryFindMany.mockResolvedValue(entries);
      const answer = refuseIfOlderServerSettledSameMoney(tx, paying(createdOn));
      await (refused ? expect(answer).rejects.toMatchObject({ status: 409, message: UNSURE }) : expect(answer).resolves.toBeUndefined());
    }
  });

  it("asks only for tasks with the never-arrived cents still set, and nothing more when none was settled so", async () => {
    taskFindMany.mockResolvedValue([]);
    await refuseIfOlderServerSettledSameMoney(tx, paying(15));
    expect(taskFindMany).toHaveBeenCalledTimes(1);
    expect(taskFindMany.mock.calls[0][0].where).toEqual({ paymentId: "payment-1", id: { not: "task-2" }, neverArrivedReceiptCents: { not: null } });
    expect(entryFindMany).not.toHaveBeenCalled();
  });

  it("asks nothing for a task with no payment, or one that is not a later transfer's", async () => {
    for (const task of [{ ...paying(15), paymentId: null }, paying(15, { occurrenceKey: "cancel-hand-back:booking-1" }), paying(15, { occurrenceKey: null })]) {
      await expect(refuseIfOlderServerSettledSameMoney(tx, task)).resolves.toBeUndefined();
    }
    expect(taskFindMany).not.toHaveBeenCalled();
  });
});
