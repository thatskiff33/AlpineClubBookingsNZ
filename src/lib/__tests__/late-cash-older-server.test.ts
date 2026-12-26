/**
 * What a server on the release before left on a late bank transfer, read by this
 * one (ALP-1136, `INV-PAY-186`). The whole case, in cents and on PostgreSQL, is
 * "OLDER SERVER" in `late-cash-never-arrived.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { IB_LATER_CASH_REASON, IB_RECEIPT_FROM_CASH_REASON } from "@/lib/xero-inbound/ib-receipt-reasons";
import type { LateCashTaskRow } from "@/lib/xero-inbound/late-cash-closed-tasks";
import { asLastDismissed, countedByOlderServerCents } from "@/lib/xero-inbound/late-cash-older-server";

const at = (hour: number) => new Date(Date.UTC(2026, 5, 30, hour));
const LATER_KEY = "later-cash-hand-back:payment-1:";

const task = (id: string, cents: number, overrides: Partial<LateCashTaskRow> = {}): LateCashTaskRow => ({
  id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: `${LATER_KEY}${id}`, partPaymentReviewPaymentId: null, amountCents: cents, raisedAmountCents: cents,
  reason: "A later transfer", createdAt: at(10), completedAt: null, completedByMemberId: null, dismissalOutcome: null, lateCashXeroPaymentIds: [], lateCashReceiptId: null, neverArrivedReceiptCents: null,
  ...overrides,
});
/** A mistake this release raised and an officer closed as never arrived: it names its payments and its receipt, now at 0. */
const neverArrived = (id: string, cents: number, closedAtHour: number, overrides: Partial<LateCashTaskRow> = {}) =>
  task(id, cents, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: cents, lateCashXeroPaymentIds: [`xero-${id}`], lateCashReceiptId: `receipt-${id}`, createdAt: at(closedAtHour - 1), completedAt: at(closedAtHour), completedByMemberId: "officer-1", ...overrides });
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

  it("MUTATION: one the app closed again itself, by no officer, was closed before that task whatever its date says now", () => {
    const reclosed = neverArrived("mistake", 18_000, 20, { completedByMemberId: null });
    expect(countedByOlderServerCents([reclosed, byOlderServer("real", 1_000, 8)], [MISTAKE_RECEIPT, receipt("r-real", 19_000, 8)])).toBe(18_000);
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

describe("a never-arrived task an older server put back and closed again as raised in error", () => {
  const reasons = (reason: string | null) => new Map([["mistake", reason]]);

  it("MUTATION: reads as raised in error, as its last close left it, and is named so its receipt reads as put back", () => {
    const { tasks, raisedInErrorIds } = asLastDismissed([MISTAKE, byOlderServer("real", 1_000, 8)], reasons("raised-in-error"));
    expect(tasks).toEqual([{ ...MISTAKE, neverArrivedReceiptCents: null }, byOlderServer("real", 1_000, 8)]);
    expect([...raisedInErrorIds]).toEqual(["mistake"]);
  });

  it.each<[string, Map<string, string | null>]>([
    ["its newest entry says never arrived", reasons("never-arrived")],
    ["its newest entry names no reason", reasons(null)],
    ["it has no entry", new Map()],
    ["only another task's entry says raised in error", new Map([["real", "raised-in-error"]])],
  ])("MUTATION: stays never arrived when %s", (_name, newest) => {
    expect(asLastDismissed([MISTAKE], newest)).toEqual({ tasks: [MISTAKE], raisedInErrorIds: new Set() });
  });

  it("MUTATION: only a task that reads as closed never arrived is re-read: one put back and still open keeps its cents", () => {
    const open = neverArrived("mistake", 18_000, 5, { status: "OPEN", dismissalOutcome: null });
    const keeps = neverArrived("mistake", 18_000, 5, { dismissalOutcome: "CLUB_KEEPS" });
    expect(asLastDismissed([open, keeps], reasons("raised-in-error"))).toEqual({ tasks: [open, keeps], raisedInErrorIds: new Set() });
  });
});
