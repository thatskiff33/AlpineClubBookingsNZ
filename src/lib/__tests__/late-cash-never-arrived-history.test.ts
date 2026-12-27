/**
 * When a late bank transfer's task stood closed as "The money never arrived", from its audit entries, and which newer
 * task may hold its money (ALP-1136, `INV-PAY-186`). The cases in cents and on PostgreSQL are the "OLDER SERVER" ones in
 * `late-cash-never-arrived.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { mayHoldMoneyOf, type NeverArrivedHistory, neverArrivedHistoryOf, raisedByOlderServer, type RaisedLateCashTask, readNeverArrivedHistories, tasksThatMayHoldMoneyOf } from "@/lib/late-cash-never-arrived-history";

const at = (hour: number) => new Date(Date.UTC(2026, 5, 30, hour));
const DISMISS = "booking-payment.manual-refund-task.dismiss";
const REOPEN = "booking-payment.manual-refund-task.reopen";
type Entry = Parameters<typeof neverArrivedHistoryOf>[1][number];
const dismissed = (hour: number, dismissReason?: string): Entry => ({ action: DISMISS, createdAt: at(hour), metadata: dismissReason ? { dismissReason } : { note: "before reasons were recorded" } });
const reopened = (hour: number, metadata: Entry["metadata"] = { dismissalOutcome: "RAISED_IN_ERROR" }): Entry => ({ action: REOPEN, createdAt: at(hour), metadata });
const TASK = { id: "mistake", createdAt: at(1), completedAt: at(20) as Date | null };

describe("the closes as never arrived a task's audit entries record", () => {
  it.each<[string, Entry[], NeverArrivedHistory]>([
    ["closed so and left", [dismissed(5, "never-arrived")], { lastReason: "never-arrived", closes: [{ from: at(5), until: null }] }],
    ["put back by an older server", [dismissed(5, "never-arrived"), reopened(8)], { lastReason: "never-arrived", closes: [{ from: at(5), until: at(8) }] }],
    ["put back by it and closed again as raised in error", [dismissed(5, "never-arrived"), reopened(8), dismissed(9, "raised-in-error")], { lastReason: "raised-in-error", closes: [{ from: at(5), until: at(8) }] }],
    ["put back by it twice: the first reopen ended that close", [dismissed(5, "never-arrived"), reopened(8), dismissed(9, "raised-in-error"), reopened(11)], { lastReason: "raised-in-error", closes: [{ from: at(5), until: at(8) }] }],
    ["put back by it and closed again so by the app", [dismissed(5, "never-arrived"), reopened(8), dismissed(12, "never-arrived")], { lastReason: "never-arrived", closes: [{ from: at(5), until: at(8) }, { from: at(12), until: null }] }],
    ["put back by this release, which restored its receipt, then closed so again", [dismissed(5, "never-arrived"), reopened(8, { receiptPutBackCents: 18_000 }), dismissed(12, "never-arrived")], { lastReason: "never-arrived", closes: [{ from: at(12), until: null }] }],
    ["the same for one that wrote no receipt", [dismissed(5, "never-arrived"), reopened(8, { receiptPutBackCents: 0 }), dismissed(12, "never-arrived")], { lastReason: "never-arrived", closes: [{ from: at(12), until: null }] }],
    ["raised in error first, then so", [dismissed(3, "raised-in-error"), reopened(4), dismissed(5, "never-arrived")], { lastReason: "never-arrived", closes: [{ from: at(5), until: null }] }],
    ["a dismissal that named no reason", [dismissed(5, "never-arrived"), reopened(8, null), dismissed(9)], { lastReason: null, closes: [{ from: at(5), until: at(8) }] }],
  ])("MUTATION: %s", (_name, entries, expected) => {
    expect(neverArrivedHistoryOf(TASK, entries)).toEqual(expected);
  });

  it("with no such entry, the task's own dates stand in", () => {
    expect(neverArrivedHistoryOf(TASK, [])).toEqual({ lastReason: null, closes: [{ from: at(20), until: null }] });
    expect(neverArrivedHistoryOf({ ...TASK, completedAt: null }, [])).toEqual({ lastReason: null, closes: [{ from: at(1), until: null }] });
  });

  it("MUTATION: reads the dismissals and reopens of the tasks asked for, oldest first, and gives each its own", async () => {
    const findMany = vi.fn().mockResolvedValue([{ entityId: "a", ...dismissed(5, "never-arrived") }, { entityId: "b", ...dismissed(6, "never-arrived") }, { entityId: "a", ...reopened(8) }]);
    const tx = { auditLog: { findMany } } as never;
    await expect(readNeverArrivedHistories(tx, [{ ...TASK, id: "a" }, { ...TASK, id: "b" }, { ...TASK, id: "c" }])).resolves.toEqual(new Map([
      ["a", { lastReason: "never-arrived", closes: [{ from: at(5), until: at(8) }] }],
      ["b", { lastReason: "never-arrived", closes: [{ from: at(6), until: null }] }],
      ["c", { lastReason: null, closes: [{ from: at(20), until: null }] }],
    ]));
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { entityType: "ManualRefundTask", entityId: { in: ["a", "b", "c"] }, action: { in: [DISMISS, REOPEN] } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { entityId: true, action: true, createdAt: true, metadata: true },
    });
  });

  it("asks nothing for no tasks", async () => {
    await expect(readNeverArrivedHistories({} as never, [])).resolves.toEqual(new Map());
  });
});

describe("whether a newer task may hold the same money", () => {
  const closed = { id: "mistake", lateCashXeroPaymentIds: ["first", "mistake"] };
  const KEY = "later-cash-hand-back:payment-1:31000";
  const raised = (hour: number, overrides: Partial<RaisedLateCashTask> = {}): RaisedLateCashTask => ({ id: "real", occurrenceKey: KEY, createdAt: at(hour), lateCashXeroPaymentIds: ["first", "real"], lateCashReceiptId: "receipt-real", ...overrides });
  const NONE = { lateCashXeroPaymentIds: [], lateCashReceiptId: null };
  const named = { occurrenceKey: `${KEY}:after:mistake` };
  const closes = (...spans: [number, number | null][]): NeverArrivedHistory => ({ lastReason: "never-arrived", closes: spans.map(([from, until]) => ({ from: at(from), until: until === null ? null : at(until) })) as unknown as NeverArrivedHistory["closes"] });
  const PUT_BACK = closes([5, 10]);

  it.each<[string, NeverArrivedHistory, RaisedLateCashTask, boolean]>([
    ["raised while it was closed so", PUT_BACK, raised(7), true],
    ["at the moment of the close", PUT_BACK, raised(5), true],
    ["the same, the close still standing", closes([5, null]), raised(30), true],
    ["raised before the close: sized beside it", PUT_BACK, raised(4), false],
    ["raised after the task was put back: sized beside it", PUT_BACK, raised(10), false],
    ["raised between two closes", closes([5, 10], [15, null]), raised(12), false],
    ["raised in the second", closes([5, 10], [15, null]), raised(16), true],
    ["listing every payment it recorded: sized with it taken off", PUT_BACK, raised(7, { lateCashXeroPaymentIds: ["first", "mistake", "real"] }), false],
    ["its key naming this one, dated before the close by another clock", PUT_BACK, raised(4, named), true],
    ["its key naming this one, raised after the put-back: that one counted for nothing then too", PUT_BACK, raised(12, named), true],
    ["its key naming this one, but listing every payment it recorded", PUT_BACK, raised(12, { ...named, lateCashXeroPaymentIds: ["first", "mistake", "real"] }), false],
    ["its key naming another", PUT_BACK, raised(4, { occurrenceKey: `${KEY}:after:other` }), false],
    ["not a later transfer's task", PUT_BACK, raised(7, { occurrenceKey: "cancel-hand-back:booking-1" }), false],
    ["the task itself", PUT_BACK, raised(7, { id: "mistake" }), false],
    ["an older server's, raised while it was closed so: its receipt holds that money", PUT_BACK, raised(7, NONE), true],
    ["an older server's, raised after the put-back: the receipt was still at 0", PUT_BACK, raised(12, NONE), true],
    ["an older server's, raised before the close", PUT_BACK, raised(4, NONE), false],
  ])("MUTATION: %s", (_name, history, other, expected) => {
    expect(mayHoldMoneyOf(closed, history, other)).toBe(expected);
  });

  /** The 180's own task was put back at 10. `HOLDER` was raised at 7, while it was closed; `SINCE` at 12, its key naming another. */
  const HOLDER = raised(7, { id: "holder" });
  const SINCE = raised(12, { id: "since", occurrenceKey: `${KEY}:after:other` });
  it.each<[string, RaisedLateCashTask[], Record<string, NeverArrivedHistory>, string[]]>([
    ["one raised while it was closed, and one raised since beside that one", [SINCE, HOLDER], {}, ["holder", "since"]],
    ["the first was itself closed as never arrived later: the second was sized before that", [HOLDER, SINCE], { holder: closes([13, null]) }, ["holder", "since"]],
    ["the first was closed so before the second was raised: the settled one counted again", [HOLDER, SINCE], { holder: closes([8, null]) }, ["holder"]],
    ["the same, but that one had been put back by then", [HOLDER, SINCE], { holder: closes([8, 11]) }, ["holder", "since"]],
    ["a third, beside the second alone", [HOLDER, SINCE, raised(15, { id: "third" })], { holder: closes([13, null]) }, ["holder", "since", "third"]],
    ["one raised since that lists every payment", [HOLDER, { ...SINCE, lateCashXeroPaymentIds: ["first", "mistake", "real"] }], {}, ["holder"]],
    ["beside an older server's only, which was sized with it counted", [{ ...HOLDER, ...NONE }, SINCE], {}, ["holder"]],
    ["raised since, with none before it", [SINCE], {}, []],
    ["raised before the only one that may", [raised(4, { id: "early" }), HOLDER], {}, ["holder"]],
    ["another kind of task, beside one that may", [HOLDER, { ...SINCE, occurrenceKey: "cancel-hand-back:booking-1" }], {}, ["holder"]],
    ["the task itself, among the rows", [HOLDER, raised(12, { id: "mistake" })], {}, ["holder"]],
  ])("MUTATION: all that may hold it, oldest first: %s", (_name, tasks, histories, expected) => {
    expect(tasksThatMayHoldMoneyOf(closed, new Map([["mistake", PUT_BACK], ...Object.entries(histories)]), tasks).map((task) => task.id)).toEqual(expected);
  });

  it("none for a task that never stood closed so", () => {
    expect(tasksThatMayHoldMoneyOf(closed, new Map(), [HOLDER])).toEqual([]);
  });

  it("MUTATION: one with no payments recorded can't tell, so any raised while it was closed so may hold its money", () => {
    expect(mayHoldMoneyOf({ ...closed, lateCashXeroPaymentIds: [] }, PUT_BACK, raised(7))).toBe(true);
  });

  it.each<[string, Partial<RaisedLateCashTask>, boolean]>([
    ["neither payments nor receipt recorded", NONE, true],
    ["its payments recorded", { ...NONE, lateCashXeroPaymentIds: ["first"] }, false],
    ["its receipt recorded", { ...NONE, lateCashReceiptId: "receipt-real" }, false],
    ["neither, but its key names a task closed so, which that release never writes", { ...NONE, ...named }, false],
    ["neither, but not a later transfer's", { ...NONE, occurrenceKey: "cancel-hand-back:booking-1" }, false],
  ])("MUTATION: raised by an older server: %s", (_name, overrides, expected) => {
    expect(raisedByOlderServer(raised(7, overrides))).toBe(expected);
  });
});
