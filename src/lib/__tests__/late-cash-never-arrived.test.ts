/**
 * A late bank transfer whose money never arrived (ALP-1136, `INV-PAY-186`):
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

import { findNeverArrivedReceipt, putNeverArrivedReceiptBack, receiptsOfOtherOpenTasks, refuseIfNewerLateCashTask, replacementLateCashTaskRaisedAt, takeNeverArrivedReceiptOut } from "@/lib/late-cash-never-arrived";
import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import { HAND_BACK_NEVER_ARRIVED_PAID_BACK, HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN, REOPEN_NEWER_LATE_CASH_TASK_MESSAGE } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { IB_LATER_CASH_REASON, IB_RECEIPT_KEPT_REASON, isNeverArrivedReceipt, neverArrivedReceiptReason, reasonBeforeNeverArrived } from "@/lib/xero-inbound/ib-receipt-reasons";

const receiptFindMany = vi.fn();
const receiptFind = vi.fn();
const receiptUpdate = vi.fn();
const taskFindMany = vi.fn();
const taskCount = vi.fn();
const tx = {
  paymentTransaction: { findMany: receiptFindMany, findUniqueOrThrow: receiptFind, update: receiptUpdate },
  manualRefundTask: { findMany: taskFindMany, count: taskCount },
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
  taskCount.mockResolvedValue(0);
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

    taskCount.mockResolvedValue(1);
    await expect(findNeverArrivedReceipt(tx, task())).rejects.toMatchObject({ status: 409, message: HAND_BACK_NEVER_ARRIVED_PAID_BACK });
    expect(taskCount).toHaveBeenLastCalledWith({ where: { paymentId: "payment-1", status: "COMPLETED" } });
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

it("MUTATION: a refund goes last on the receipts the payment's other open tasks were raised with", async () => {
  taskFindMany.mockResolvedValue([{ lateCashReceiptId: "receipt-2" }, { lateCashReceiptId: "receipt-3" }]);
  await expect(receiptsOfOtherOpenTasks(tx, { taskId: "task-1", paymentId: "payment-1" })).resolves.toEqual(["receipt-2", "receipt-3"]);
  expect(taskFindMany.mock.calls[0][0].where).toEqual({ paymentId: "payment-1", id: { not: "task-1" }, status: "OPEN", lateCashReceiptId: { not: null } });
});

describe("putting a task back beside a newer one", () => {
  const closed = { id: "task-1", paymentId: "payment-1", createdAt: new Date("2026-06-10T00:00:00.000Z"), completedAt: new Date("2026-06-20T00:00:00.000Z") as Date | null, lateCashXeroPaymentIds: ["first", "mistake"] };

  it.each<[string, string[], string[][], boolean]>([
    ["no newer task", ["first", "mistake"], [], false],
    ["a newer one listing every payment this one recorded: it was sized with this one taken off", ["first", "mistake"], [["first", "mistake", "real"]], false],
    ["a newer one without the mistake: it may be the real transfer", ["first", "mistake"], [["first", "real"]], true],
    ["two newer ones, and one of them without the mistake", ["first", "mistake"], [["first", "mistake", "real"], ["first", "real"]], true],
    ["a newer one an older server raised, which records none", ["first", "mistake"], [[]], true],
    ["none recorded on this one", [], [["first", "real"]], true],
  ])("MUTATION: %s", async (_name, recorded, newer, refused) => {
    taskFindMany.mockResolvedValue(newer.map((lateCashXeroPaymentIds) => ({ createdAt: new Date("2026-06-21T00:00:00.000Z"), lateCashXeroPaymentIds })));
    const asked = refuseIfNewerLateCashTask(tx, { ...closed, lateCashXeroPaymentIds: recorded });
    await (refused ? expect(asked).rejects.toMatchObject({ status: 409, message: REOPEN_NEWER_LATE_CASH_TASK_MESSAGE }) : expect(asked).resolves.toBeUndefined());
  });

  it("MUTATION: dates the first that may hold its money, passing over one that lists every payment this one recorded", async () => {
    const at = (day: number) => new Date(Date.UTC(2026, 5, day));
    taskFindMany.mockResolvedValue([
      { createdAt: at(21), lateCashXeroPaymentIds: ["first", "mistake", "real"] },
      { createdAt: at(22), lateCashXeroPaymentIds: ["first", "real"] },
      { createdAt: at(23), lateCashXeroPaymentIds: [] },
    ]);
    await expect(replacementLateCashTaskRaisedAt(tx, closed)).resolves.toEqual(at(22));
    expect(taskFindMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    await expect(replacementLateCashTaskRaisedAt(tx, { ...closed, paymentId: null })).resolves.toBeNull();
  });

  it.each([["the close", closed.completedAt], ["the raise, once an older server's reopen cleared the close", null]] as const)("asks the payment's later-transfer tasks raised since %s, or whose key names this one", async (_name, completedAt) => {
    await refuseIfNewerLateCashTask(tx, { ...closed, completedAt });
    expect(taskFindMany.mock.calls[0][0].where).toEqual({
      paymentId: "payment-1", id: { not: "task-1" }, occurrenceKey: { startsWith: "later-cash-hand-back:" },
      OR: [{ occurrenceKey: { endsWith: ":after:task-1" } }, { createdAt: { gte: completedAt ?? closed.createdAt } }],
    });
  });
});
