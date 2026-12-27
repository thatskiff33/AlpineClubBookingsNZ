/**
 * What a server on the release before left on a late bank transfer, read by this
 * one (ALP-1136, `INV-PAY-186`). The whole case, in cents and on PostgreSQL, is
 * "OLDER SERVER" in `late-cash-never-arrived.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import type { NeverArrivedHistory } from "@/lib/late-cash-never-arrived-history";
import { IB_LATER_CASH_REASON, IB_RECEIPT_FROM_CASH_REASON } from "@/lib/xero-inbound/ib-receipt-reasons";
import type { LateCashTaskRow } from "@/lib/xero-inbound/late-cash-closed-tasks";
import { asOlderServerLeft, countedByOlderServerCents } from "@/lib/xero-inbound/late-cash-older-server";

const at = (hour: number) => new Date(Date.UTC(2026, 5, 30, hour));
const LATER_KEY = "later-cash-hand-back:payment-1:";

const task = (id: string, cents: number, overrides: Partial<LateCashTaskRow> = {}): LateCashTaskRow => ({
  id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: `${LATER_KEY}${id}`, partPaymentReviewPaymentId: null, amountCents: cents, raisedAmountCents: cents,
  reason: "A later transfer", createdAt: at(10), completedAt: null, dismissalOutcome: null, lateCashXeroPaymentIds: [], lateCashReceiptId: null, neverArrivedReceiptCents: null,
  ...overrides,
});
/** A mistake this release raised and an officer closed as never arrived: it names its payments and its receipt, now at 0. */
const neverArrived = (id: string, cents: number, closedAtHour: number, overrides: Partial<LateCashTaskRow> = {}) =>
  task(id, cents, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: cents, lateCashXeroPaymentIds: [`xero-${id}`], lateCashReceiptId: `receipt-${id}`, createdAt: at(closedAtHour - 1), completedAt: at(closedAtHour), ...overrides });
/** What the release before raises: a later transfer's task that records neither its payments nor its receipt. */
const byOlderServer = (id: string, cents: number, hour: number, overrides: Partial<LateCashTaskRow> = {}) => task(id, cents, { createdAt: at(hour), ...overrides });
const receipt = (id: string, amountCents: number, hour: number, reason: string | null = IB_LATER_CASH_REASON) => ({ id, reason, amountCents, createdAt: at(hour) });

const MISTAKE = neverArrived("mistake", 18_000, 5);
const MISTAKE_RECEIPT = receipt("receipt-mistake", 0, 4, `xero_invoice_cash_never_arrived:${IB_LATER_CASH_REASON}`);

describe("the cents an older server counted as dealt with that nobody dealt with", () => {
  it("MUTATION: 120 dollars credited, a mistaken 180 closed as never arrived, then a real 190: its 10 dollar task beside a 190 dollar receipt leaves 180", () => {
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8)], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(18_000);
  });

  it("nothing where this release raised the task: it names its payments, or its receipt", () => {
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8, { lateCashXeroPaymentIds: ["xero-real"] })], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(0);
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8, { lateCashReceiptId: "r-real" })], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(0);
  });

  it("nothing for a task that is not a later transfer's own, or with no receipt of a later transfer", () => {
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8, { occurrenceKey: "cancel-hand-back:booking-1" })], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(0);
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8)], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8, IB_RECEIPT_FROM_CASH_REASON)])).toBe(0);
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 1_000, 8)], [MISTAKE_RECEIPT])).toBe(0);
  });

  it("MUTATION: never more than was closed as never arrived: a task a reopen lowered is smaller than its receipt too, and the rest was returned by hand", () => {
    // No mistake at all: the 90 dollars between task and receipt were handed back by an officer.
    expect(countedByOlderServerCents([byOlderServer("lowered", 10_000, 8)], [receipt("r-lowered", 19_000, 8)])).toBe(0);
    // A 50 dollar mistake beside a task 180 short: only the 50.
    expect(countedByOlderServerCents([neverArrived("small", 5_000, 5), byOlderServer("real", 1_000, 8)], [receipt("r-real", 19_000, 8)])).toBe(5_000);
  });

  it("MUTATION: only the part the task is short by: a real 190 raised at 100 after a mistaken 180 leaves 90", () => {
    expect(countedByOlderServerCents([MISTAKE, byOlderServer("real", 10_000, 8)], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(9_000);
  });

  it("MUTATION: a mistake closed as never arrived AFTER the older server raised its task was not counted by it", () => {
    expect(countedByOlderServerCents([neverArrived("mistake", 18_000, 9), byOlderServer("lowered", 1_000, 8)], [receipt("r-lowered", 19_000, 8)])).toBe(0);
  });

  it("MUTATION: one put back and closed again since was counted from the day its receipt was first emptied, whatever its date says now", () => {
    const reclosed = neverArrived("mistake", 18_000, 20);
    const older = [byOlderServer("real", 1_000, 8)];
    const receipts = [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)];
    expect(countedByOlderServerCents([{ ...reclosed, neverArrivedSince: at(5) }, ...older], receipts)).toBe(18_000);
    expect(countedByOlderServerCents([{ ...reclosed, neverArrivedSince: at(9) }, ...older], receipts)).toBe(0);
  });

  it("MUTATION: each mistake is counted once across two tasks an older server raised, and each task is read with its own receipt", () => {
    const tasks = [MISTAKE, byOlderServer("real-1", 1_000, 8), byOlderServer("real-2", 5_000, 12)];
    const receipts = [MISTAKE_RECEIPT, receipt("r-1", 19_000, 8), receipt("r-2", 5_000, 12)];
    expect(countedByOlderServerCents(tasks, receipts)).toBe(18_000);
    // The second lowered by a reopen, 40 dollars of it returned by hand: the one mistake is not counted against it again.
    expect(countedByOlderServerCents(tasks, [...receipts.slice(0, 2), receipt("r-2", 9_000, 12)])).toBe(18_000);
    // The second is short too, by a second mistake closed between them.
    const second = neverArrived("mistake-2", 7_000, 10);
    expect(countedByOlderServerCents([...tasks.slice(0, 2), second, byOlderServer("real-2", 5_000, 12)], [...receipts.slice(0, 2), receipt("r-2", 12_000, 12)])).toBe(25_000);
    // And never the first task's receipt for the second: a task with none of its own is short by nothing.
    expect(countedByOlderServerCents([...tasks.slice(0, 2), second, byOlderServer("real-2", 5_000, 12)], receipts.slice(0, 2))).toBe(18_000);
  });

  it("the same rows read again, in any order, give the same answer", () => {
    const tasks = [MISTAKE, byOlderServer("real", 1_000, 8)];
    const receipts = [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)];
    expect(countedByOlderServerCents([...tasks].reverse(), [...receipts].reverse())).toBe(countedByOlderServerCents(tasks, receipts));
  });
});

describe("a never-arrived task an older server put back", () => {
  type Closes = [from: number, until: number | null][];
  const history = (lastReason: string | null, ...closes: Closes): NeverArrivedHistory => ({
    lastReason, closes: closes.map(([from, until]) => ({ from: at(from), until: until === null ? null : at(until) })) as unknown as NeverArrivedHistory["closes"],
  });
  const read = (tasks: LateCashTaskRow[], ...histories: [string, NeverArrivedHistory][]) => {
    const left = asOlderServerLeft(tasks, new Map(histories));
    return { tasks: left.tasks, putBackCents: Object.fromEntries(left.putBackCents) };
  };
  /** As that server left it: put back at 10 and then nothing, or closed another way or paid at 11. */
  const LEFT: [string, string, Partial<LateCashTaskRow>][] = [
    ["still open", "never-arrived", { status: "OPEN", dismissalOutcome: null, completedAt: null }],
    ["closed again as raised in error", "raised-in-error", { completedAt: at(11) }],
    ["closed again as kept by the club", "club-keeps", { dismissalOutcome: "CLUB_KEEPS", completedAt: at(11) }],
    ["marked paid", "never-arrived", { status: "COMPLETED", dismissalOutcome: null, completedAt: at(11) }],
  ];
  const PUT_BACK: Closes = [[5, 10]];
  const newer = (id: string, hour: number, ids: string[], overrides: Partial<LateCashTaskRow> = {}) => task(id, 19_000, { createdAt: at(hour), lateCashXeroPaymentIds: ids, lateCashReceiptId: `receipt-${id}`, ...overrides });

  it("MUTATION: stands closed as never arrived when nobody put it back, since its receipt was first emptied", () => {
    expect(read([MISTAKE], ["mistake", history("never-arrived", [5, null])])).toEqual({ tasks: [{ ...MISTAKE, neverArrivedSince: at(5) }], putBackCents: {} });
    expect(read([MISTAKE], ["mistake", history(null, [5, null])]).tasks).toEqual([{ ...MISTAKE, neverArrivedSince: at(5) }]);
    // Closed again by the app: counted from the first close, named by its last.
    expect(read([MISTAKE], ["mistake", history("never-arrived", [3, 4], [5, null])]).tasks).toEqual([{ ...MISTAKE, neverArrivedSince: at(3) }]);
  });

  it("a task that never closed so reads as its row does", () => {
    const plain = task("plain", 5_000);
    expect(read([plain])).toEqual({ tasks: [plain], putBackCents: {} });
  });

  it.each(LEFT)("MUTATION: %s, with no other task for its money: it stands as it was left, and its receipt holds its cents", (_name, reason, overrides) => {
    const left = { ...MISTAKE, ...overrides };
    expect(read([left], ["mistake", history(reason, ...PUT_BACK)])).toEqual({ tasks: [{ ...left, neverArrivedReceiptCents: null }], putBackCents: { "receipt-mistake": 18_000 } });
  });

  it.each(LEFT)("MUTATION: %s, beside one this release raised while it was closed so: it counts for nothing still", (_name, reason, overrides) => {
    const left = { ...MISTAKE, ...overrides };
    const real = newer("real", 8, ["xero-real"]);
    expect(read([left, real], ["mistake", history(reason, ...PUT_BACK)])).toEqual({
      tasks: [{ ...left, status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", completedAt: at(5), neverArrivedSince: at(5) }, real], putBackCents: {},
    });
  });

  it.each(LEFT)("MUTATION: %s, beside one an older server raised since: it stands, and that server's receipt holds its cents already", (_name, reason, overrides) => {
    const left = { ...MISTAKE, ...overrides };
    for (const hour of [8, 12]) {
      const real = byOlderServer("real", 1_000, hour);
      expect(read([left, real], ["mistake", history(reason, ...PUT_BACK)])).toEqual({ tasks: [{ ...left, neverArrivedReceiptCents: null }, real], putBackCents: {} });
    }
  });

  it("MUTATION: a newer task that was itself closed as never arrived holds no money, so it changes nothing", () => {
    const left = { ...MISTAKE, completedAt: at(11) };
    const second = neverArrived("second", 7_000, 9, { createdAt: at(8) });
    const both = read([left, second], ["mistake", history("raised-in-error", ...PUT_BACK)], ["second", history("never-arrived", [9, null])]);
    expect(both).toEqual({ tasks: [{ ...left, neverArrivedReceiptCents: null }, { ...second, neverArrivedSince: at(9) }], putBackCents: { "receipt-mistake": 18_000 } });
  });

  it("MUTATION: one raised since beside that newer task still holds its money once the newer one is closed as never arrived too, whichever task its key names", () => {
    const left = { ...MISTAKE, completedAt: at(11) };
    const second = neverArrived("second", 10_000, 14, { createdAt: at(8) });
    const since = newer("since", 12, ["xero-since"], { occurrenceKey: `${LATER_KEY}since:after:another` });
    const histories: [string, NeverArrivedHistory][] = [["mistake", history("raised-in-error", ...PUT_BACK)], ["second", history("never-arrived", [14, null])]];
    expect(read([left, second, since], ...histories).tasks[0]).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 18_000, completedAt: at(5) });
    // Raised after the newer one was closed so, it was sized with this one counted, and both stand.
    expect(read([left, second, { ...since, createdAt: at(15) }], ...histories).tasks[0]).toMatchObject({ neverArrivedReceiptCents: null });
  });

  it("puts nothing back for a task that wrote no receipt", () => {
    const left = { ...MISTAKE, lateCashReceiptId: null, neverArrivedReceiptCents: 0, completedAt: at(11) };
    expect(read([left], ["mistake", history("raised-in-error", ...PUT_BACK)]).putBackCents).toEqual({});
  });
});
