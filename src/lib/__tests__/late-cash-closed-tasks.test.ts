/**
 * What a late bank transfer's closed task says about the cash on the invoice now
 * (ALP-1136, `INV-PAY-188`): the figures, over plain rows. The settle that reads
 * them is in `later-cash-hand-back.test.ts`, and the whole path runs on PostgreSQL
 * in `late-cash-never-arrived.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import { cancelCardShortfallOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { IB_LATER_CASH_REASON, IB_RECEIPT_FROM_CASH_REASON, IB_RECEIPT_KEPT_REASON, neverArrivedReceiptReason } from "@/lib/xero-inbound/ib-receipt-reasons";
import { isClosedAsNeverArrived, type LateCashTaskRow, mistakeStillListedCents, nextLaterCashOccurrenceKey, receiptsAsPutBack, requestTookCentsOf, restingOnClosedTasks, restingStillToTell, toldPaymentGone } from "@/lib/xero-inbound/late-cash-closed-tasks";

const task = (cents: number, overrides: Partial<LateCashTaskRow> = {}): LateCashTaskRow => ({
  id: "task-1",
  kind: "CANCELLED_BOOKING_HAND_BACK",
  status: "DISMISSED",
  occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 30_000, null),
  partPaymentReviewPaymentId: null,
  amountCents: cents,
  raisedAmountCents: cents,
  reason: "More money.",
  createdAt: new Date("2026-06-01T00:00:00.000Z"),
  completedAt: new Date("2026-06-05T00:00:00.000Z"),
  dismissalOutcome: "RAISED_IN_ERROR",
  lateCashXeroPaymentIds: ["first", "false"],
  lateCashReceiptId: "receipt-2",
  neverArrivedReceiptCents: null,
  ...overrides,
});
const neverArrived = (cents: number, overrides: Partial<LateCashTaskRow> = {}) => task(cents, { neverArrivedReceiptCents: cents, ...overrides });
const cash = (knownCents: number, listedIds?: string[] | null) => ({ knownCents, complete: true, listedIds });

describe("closed as money that never arrived", () => {
  it.each<[string, Partial<LateCashTaskRow>, boolean]>([
    ["closed so", {}, true],
    ["closed so with no receipt of its own", { neverArrivedReceiptCents: 0 }, true],
    ["closed as raised in error", { neverArrivedReceiptCents: null }, false],
    ["put back by an older server, which leaves the figure", { status: "OPEN", dismissalOutcome: null }, false],
    ["put back by an older server and closed again as kept", { dismissalOutcome: "CLUB_KEEPS" }, false],
  ])("MUTATION: %s reads %s", (_name, overrides, expected) => {
    expect(isClosedAsNeverArrived(neverArrived(18_000, overrides))).toBe(expected);
  });

  it.each<[string, string[] | null | undefined, string[], number]>([
    ["every payment still listed, beside another", ["first", "false", "real"], ["first", "false"], 18_000],
    ["the mistake gone", ["first", "real"], ["first", "false"], 0],
    ["another recorded payment gone", ["false"], ["first", "false"], 0],
    ["Xero naming none", null, ["first", "false"], 0],
    ["a report that does not say", undefined, ["first", "false"], 0],
    ["none recorded", ["first"], [], 0],
  ])("MUTATION: comes off the invoice's cash only while the mistake is still in Xero: %s", (_name, listedIds, recorded, expected) => {
    expect(mistakeStillListedCents({ tasks: [neverArrived(18_000, { lateCashXeroPaymentIds: recorded }), task(5_000)], receipts: [], cash: cash(48_000, listedIds), listedCorrectionCents: 0 })).toBe(expected);
  });

  it.each<[string, Partial<LateCashTaskRow>, string, number, number]>([
    ["a later transfer's, put back for less before it was closed so: all its receipt held", { amountCents: 12_000, raisedAmountCents: 12_000 }, IB_LATER_CASH_REASON, 0, 18_000],
    ["the same beside invoice corrections, which a later transfer's receipt never holds", { amountCents: 12_000, raisedAmountCents: 12_000 }, IB_LATER_CASH_REASON, 2_000, 18_000],
    ["one with no receipt of its own", { lateCashReceiptId: null, neverArrivedReceiptCents: 0 }, IB_LATER_CASH_REASON, 0, 18_000],
    ["an organisation's first, whose receipt was kept at the stored figure, corrections and all", { occurrenceKey: null, amountCents: 16_000, raisedAmountCents: 16_000 }, IB_RECEIPT_KEPT_REASON, 2_000, 16_000],
    ["the same, put back for less", { occurrenceKey: null, amountCents: 5_000, raisedAmountCents: 5_000 }, IB_RECEIPT_KEPT_REASON, 2_000, 16_000],
    ["an organisation's first recorded from the invoice's cash, put back for less beside a correction it never held", { occurrenceKey: null, amountCents: 5_000, raisedAmountCents: 5_000 }, IB_RECEIPT_FROM_CASH_REASON, 2_000, 18_000],
  ])("MUTATION: the cents that come off for %s", (_name, overrides, reason, listedCorrectionCents, expected) => {
    const mistaken = neverArrived(18_000, { lateCashReceiptId: "receipt-2", ...overrides });
    const receipt = { id: "receipt-2", kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason: neverArrivedReceiptReason(reason) } as const;
    expect(mistakeStillListedCents({ tasks: [mistaken], receipts: [receipt], cash: cash(48_000, ["first", "false"]), listedCorrectionCents })).toBe(expected);
  });

  const nextKey = (tasks: LateCashTaskRow[], listedIds?: string[] | null) => nextLaterCashOccurrenceKey(tasks, "payment-1", cash(48_000, listedIds));
  const day = (date: number) => new Date(Date.UTC(2026, 5, date));

  it("MUTATION: the one closed last names the next task, whichever was raised first, and one closed another way does not", () => {
    const raisedFirst = neverArrived(18_000, { id: "raised-first", createdAt: day(1), completedAt: day(9) });
    const raisedLater = neverArrived(18_000, { id: "raised-later", createdAt: day(2), completedAt: day(8) });
    expect(nextKey([raisedLater, raisedFirst, task(5_000, { id: "error", completedAt: day(10) })])).toBe("later-cash-hand-back:payment-1:48000:after:raised-first");
    expect(nextKey([task(5_000)])).toBe("later-cash-hand-back:payment-1:48000");
  });

  const KEY = "later-cash-hand-back:payment-1:48000";
  const mistake = neverArrived(18_000, { id: "mistake", completedAt: day(9) });
  const MISTAKE_GONE = ["first", "third", "real"];
  const holder = (overrides: Partial<LateCashTaskRow> = {}) => task(10_000, { id: "holder", occurrenceKey: `${KEY}:after:mistake`, createdAt: day(10), lateCashXeroPaymentIds: ["first", "false", "third"], ...overrides });

  it("MUTATION: a key that a never-arrived task holds is not used again", () => {
    expect(nextKey([mistake, holder({ neverArrivedReceiptCents: 10_000, completedAt: day(8) })])).toBe(`${KEY}:after:holder`);
  });

  it.each<[string, Partial<LateCashTaskRow>, string[] | null | undefined, string]>([
    ["all its payments still listed: it answers for them", {}, ["first", "false", "third"], `${KEY}:after:mistake`],
    ["and beside another", {}, ["first", "false", "third", "more"], `${KEY}:after:mistake`],
    ["the mistake it was raised beside gone, and a real payment of its size there", {}, ["first", "third", "real"], `${KEY}:changed:holder`],
    ["the same while it is still open", { status: "OPEN", dismissalOutcome: null }, ["first", "third", "real"], `${KEY}:changed:holder`],
    ["Xero naming none", {}, null, `${KEY}:after:mistake`],
    ["a report that does not say", {}, undefined, `${KEY}:after:mistake`],
    ["none recorded on it", { lateCashXeroPaymentIds: [] }, ["first", "third", "real"], `${KEY}:after:mistake`],
  ])("MUTATION: a key another task holds, %s", (_name, overrides, listedIds, expected) => {
    expect(nextKey([mistake, holder(overrides)], listedIds)).toBe(expected);
  });

  it.each<[string, Partial<LateCashTaskRow>, string]>([
    ["before that close: the close uncounted cents it was sized beside", { createdAt: day(8) }, `${KEY}:changed:holder`],
    ["before it, still open", { createdAt: day(8), status: "OPEN", dismissalOutcome: null, completedAt: null }, `${KEY}:changed:holder`],
    ["before it, with no payments recorded", { createdAt: day(8), lateCashXeroPaymentIds: [] }, `${KEY}:changed:holder`],
    ["at that very moment: it was sized with the close counted", { createdAt: day(9) }, `${KEY}:after:mistake`],
    ["after it", {}, `${KEY}:after:mistake`],
  ])("MUTATION: with the mistake gone from the invoice, a key held by a task raised %s", (_name, overrides, expected) => {
    expect(nextKey([mistake, holder({ lateCashXeroPaymentIds: MISTAKE_GONE, ...overrides })], MISTAKE_GONE)).toBe(expected);
  });

  it("MUTATION STILL LISTED: a close whose payments are all still listed uncounts nothing new, so a holder raised before it answers; one that has left still counts", () => {
    const lowered = holder({ createdAt: day(8), status: "OPEN", dismissalOutcome: null, completedAt: null, amountCents: 6_000, raisedAmountCents: 6_000 });
    expect(nextKey([mistake, lowered], ["first", "false", "third"])).toBe(`${KEY}:after:mistake`);
    const gone = neverArrived(5_000, { id: "gone", completedAt: day(7), lateCashXeroPaymentIds: ["first", "gone"] });
    expect(nextKey([mistake, gone, lowered], ["first", "false", "third"])).toBe(`${KEY}:after:mistake`);
    expect(nextKey([mistake, { ...gone, completedAt: new Date(day(8).getTime() + 1) }, lowered], ["first", "false", "third"])).toBe(`${KEY}:changed:holder`);
  });

  it("MUTATION: the task raised past such a holder answers for the total itself, so a repeat raises nothing", () => {
    const earlier = holder({ createdAt: day(8), lateCashXeroPaymentIds: MISTAKE_GONE });
    const raised = holder({ id: "raised", createdAt: day(10), occurrenceKey: `${KEY}:changed:holder`, lateCashXeroPaymentIds: MISTAKE_GONE });
    expect(nextKey([mistake, earlier, raised], MISTAKE_GONE)).toBe(`${KEY}:changed:holder`);
  });

  it("MUTATION: a total swapped twice names the second task; with none closed as never arrived, one key for each total stands", () => {
    const second = holder({ id: "second", createdAt: day(11), occurrenceKey: `${KEY}:changed:holder`, lateCashXeroPaymentIds: ["first", "third", "real"] });
    expect(nextKey([mistake, holder(), second], ["first", "third", "real"])).toBe(`${KEY}:changed:holder`);
    expect(nextKey([mistake, holder(), second], ["first", "third", "other"])).toBe(`${KEY}:changed:second`);
    expect(nextKey([task(18_000, { occurrenceKey: KEY })], ["first", "other"])).toBe(KEY);
  });

  it("MUTATION: a receipt an older server left at 0 reads as holding the cents named for it, and no other receipt does", () => {
    const zeroed = { id: "receipt-2", amountCents: 0, reason: "xero_invoice_cash_never_arrived:xero_invoice_later_cash" };
    const other = { id: "receipt-1", amountCents: 12_000, reason: null };
    expect(receiptsAsPutBack([other, zeroed], new Map([["receipt-2", 18_000]]))).toEqual([other, { id: "receipt-2", amountCents: 18_000, reason: "xero_invoice_later_cash" }]);
    expect(receiptsAsPutBack([other, zeroed], new Map())).toEqual([other, zeroed]);
    expect(receiptsAsPutBack([other, zeroed], new Map([["receipt-1", 18_000]]))).toEqual([other, zeroed]);
  });
});

describe("what refund requests took from tasks put back for less (ALP-1218)", () => {
  const day = (date: number) => new Date(Date.UTC(2026, 5, date));
  /** Raised on the 1st; put back for $20 after giving up what `took` says. */
  const lowered = (took: Record<string, number>, overrides: Partial<LateCashTaskRow> = {}) =>
    task(2_000, { id: "lowered", status: "OPEN", dismissalOutcome: null, completedAt: null, requestTook: Object.entries(took).map(([requestTaskId, cents]) => ({ requestTaskId, cents })), ...overrides });
  const closedOn = (date: number, cents = 6_000, overrides: Partial<LateCashTaskRow> = {}) => task(cents, { id: `closed-${date}`, completedAt: day(date), ...overrides });
  /** Raised on the 10th. */
  const request = (id: string, cents: number, overrides: Partial<LateCashTaskRow> = {}) =>
    task(cents, { id, status: "OPEN", dismissalOutcome: null, completedAt: null, createdAt: day(10), occurrenceKey: refundRequestHandBackOccurrenceKey(id), ...overrides });
  const DISMISSED = { status: "DISMISSED", completedAt: day(25) } as const;

  it.each<[string, LateCashTaskRow[], number]>([
    ["no request, nothing recorded", [lowered({}), closedOn(5)], 0],
    ["one lowered task", [lowered({ r1: 4_000 }), request("r1", 4_000)], 4_000],
    ["the same with the request closed since", [lowered({ r1: 4_000 }), request("r1", 4_000, DISMISSED)], 4_000],
    ["the lowered task closed again since: an answer for its own money", [closedOn(20, 2_000, { requestTook: [{ requestTaskId: "r1", cents: 4_000 }] }), request("r1", 4_000)], 4_000],
    ["the lowered task closed as never arrived", [closedOn(20, 2_000, { neverArrivedReceiptCents: 6_000, requestTook: [{ requestTaskId: "r1", cents: 4_000 }] }), request("r1", 4_000)], 0],
    ["another closed task the request came after, as large as it: it paid that one", [lowered({ r1: 4_000 }), closedOn(5), request("r1", 6_000)], 0],
    ["the same closed at that very moment", [lowered({ r1: 4_000 }), closedOn(10), request("r1", 6_000)], 0],
    ["the same with no close on record: when it was raised", [lowered({ r1: 4_000 }), closedOn(5, 6_000, { completedAt: null }), request("r1", 6_000)], 0],
    ["the same with the request closed since", [lowered({ r1: 4_000 }), closedOn(5), request("r1", 6_000, DISMISSED)], 0],
    ["a larger request: only what that one left", [lowered({ r1: 4_000 }), closedOn(5), request("r1", 9_000)], 3_000],
    ["another task closed only after the request: it answers for its own money", [lowered({ r1: 4_000 }), closedOn(11), request("r1", 4_000)], 4_000],
    ["another closed before it as never arrived: there was nothing to pay", [lowered({ r1: 4_000 }), closedOn(5, 6_000, { neverArrivedReceiptCents: 6_000 }), request("r1", 4_000)], 4_000],
    ["another still open", [lowered({ r1: 4_000 }), closedOn(5, 6_000, { status: "OPEN" }), request("r1", 4_000)], 4_000],
    ["another kind of refund task closed before it", [lowered({ r1: 4_000 }), closedOn(5, 6_000, { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }), request("r1", 4_000)], 4_000],
    ["an older request paid the closed one, so this one is whole", [lowered({ r2: 4_000 }), closedOn(5), request("r1", 6_000), request("r2", 4_000, { createdAt: day(12) })], 4_000],
    ["an older request, closed having taken nothing, paid none of it", [lowered({ r2: 4_000 }), closedOn(5), request("r1", 6_000, DISMISSED), request("r2", 6_000, { createdAt: day(12) })], 0],
    ["a task closed between two requests is the newer one's to pay", [lowered({ r1: 4_000 }), closedOn(11), request("r1", 4_000), request("r2", 6_000, { createdAt: day(12) })], 4_000],
    ["a request that is not on the payment", [lowered({ gone: 4_000 }), request("r1", 4_000)], 0],
  ])("MUTATION: %s", (_name, tasks, expected) => {
    expect(requestTookCentsOf(tasks)).toBe(expected);
  });
});

describe("cash that rests on a task closed as raised in error", () => {
  const day = (date: number) => new Date(Date.UTC(2026, 5, date));
  const SWAPPED = ["first", "real"];
  const rests = (tasks: LateCashTaskRow[], cashCents: number, handledCents: number, listedIds: string[] | null = SWAPPED) =>
    restingOnClosedTasks({ tasks, cash: cash(cashCents, listedIds), cashCents, handledCents })?.restingCents ?? 0;
  const appeal = (cents: number, status: LateCashTaskRow["status"] = "OPEN", overrides: Partial<LateCashTaskRow> = {}) => task(cents, { id: "appeal", status, dismissalOutcome: null, occurrenceKey: refundRequestHandBackOccurrenceKey("request-1"), ...overrides });

  it("names the task, its cents, what rests on it and the payments listed now", () => {
    expect(restingOnClosedTasks({ tasks: [task(18_000)], cash: cash(30_000, SWAPPED), cashCents: 30_000, handledCents: 30_000 }))
      .toEqual({ taskIds: ["task-1"], taskCents: 18_000, restingCents: 18_000, listedIds: SWAPPED });
  });

  it.each<[string, LateCashTaskRow[], number, number, string[] | null, number]>([
    ["cash that covers only part of it", [task(18_000)], 20_000, 30_000, SWAPPED, 8_000],
    ["cash that other money given back covers", [task(18_000)], 12_000, 30_000, SWAPPED, 0],
    ["cash above everything handled: a task of its own owes that", [task(18_000)], 35_000, 30_000, SWAPPED, 18_000],
    ["its payments all still listed", [task(18_000)], 30_000, 30_000, ["first", "false"], 0],
    ["none recorded for it", [task(18_000, { lateCashXeroPaymentIds: [] })], 30_000, 30_000, SWAPPED, 18_000],
    ["Xero naming none", [task(18_000)], 30_000, 30_000, null, 18_000],
    ["an approved request that paid it", [task(18_000), appeal(18_000)], 30_000, 30_000, SWAPPED, 0],
    ["an approved request that paid part of it", [task(18_000), appeal(10_000)], 30_000, 30_000, SWAPPED, 8_000],
    ["a request itself dismissed", [task(18_000), appeal(18_000, "DISMISSED")], 30_000, 30_000, SWAPPED, 18_000],
    ["one put back for less beside a request still open, then closed again (ALP-1218): the request covers what it took first", [task(8_000, { requestTook: [{ requestTaskId: "appeal", cents: 10_000 }] }), appeal(10_000, "OPEN", { createdAt: day(4) })], 30_000, 30_000, SWAPPED, 8_000],
    ["the same with the request closed since", [task(8_000, { requestTook: [{ requestTaskId: "appeal", cents: 10_000 }] }), appeal(10_000, "DISMISSED", { createdAt: day(4) })], 30_000, 30_000, SWAPPED, 8_000],
    ["the same lowered with no request behind it", [task(8_000)], 20_000, 20_000, SWAPPED, 8_000],
    ["one the club kept", [task(18_000, { dismissalOutcome: "CLUB_KEEPS" })], 30_000, 30_000, SWAPPED, 0],
    ["one closed before outcomes were recorded", [task(18_000, { dismissalOutcome: null })], 30_000, 30_000, SWAPPED, 0],
    ["one still open", [task(18_000, { status: "OPEN", dismissalOutcome: null })], 30_000, 30_000, SWAPPED, 0],
    ["one that never arrived", [neverArrived(18_000)], 30_000, 12_000, SWAPPED, 0],
    ["another kind of refund task", [task(18_000, { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") })], 30_000, 30_000, SWAPPED, 0],
  ])("MUTATION: %s", (_name, tasks, cashCents, handledCents, listedIds, expected) => {
    expect(rests(tasks, cashCents, handledCents, listedIds)).toBe(expected);
  });

  const notice = (invoiceCashCents: number, restingCents: number, listedIds: string[] | null) => ({ taskIds: ["task-1"], taskCents: 18_000, restingCents, listedIds, invoiceCashCents });
  const stillToTell = (invoiceCashCents: number, restingCents: number, listedIds: string[] | null, told: ReturnType<typeof notice>[]) =>
    restingStillToTell({ taskIds: ["task-1"], taskCents: 18_000, restingCents, listedIds }, invoiceCashCents, told);

  it.each<[string, boolean, number, number, string[] | null, ReturnType<typeof notice>[]]>([
    ["nothing told yet", true, 30_000, 18_000, SWAPPED, []],
    ["the same payments again", false, 30_000, 18_000, SWAPPED, [notice(30_000, 18_000, SWAPPED)]],
    ["a payment no notice listed", true, 30_000, 18_000, ["first", "third"], [notice(30_000, 18_000, SWAPPED)]],
    ["a payment one notice listed and another did not", false, 30_000, 18_000, SWAPPED, [notice(30_000, 18_000, SWAPPED), notice(30_000, 18_000, ["first", "third"])]],
    ["a payment only taken off", false, 18_000, 6_000, ["real"], [notice(30_000, 18_000, SWAPPED)]],
    ["more beside payments already told of for as much: its own task owes it", false, 35_000, 18_000, [...SWAPPED, "more"], [notice(30_000, 18_000, SWAPPED)]],
    ["more that rests on the task, beside payments told of for less", true, 30_000, 18_000, [...SWAPPED, "more"], [notice(20_000, 8_000, SWAPPED)]],
    ["Xero naming none, for a total told before", false, 30_000, 18_000, null, [notice(30_000, 18_000, SWAPPED)]],
    ["Xero naming none, for a higher total", true, 35_000, 18_000, null, [notice(30_000, 18_000, SWAPPED)]],
  ])("MUTATION: %s: told again is %s", (_name, expected, invoiceCashCents, restingCents, listedIds, told) => {
    expect(stillToTell(invoiceCashCents, restingCents, listedIds, told)).toBe(expected);
  });

  it.each<[string, boolean, string[] | null, ReturnType<typeof notice>[]]>([
    ["nothing told yet", false, SWAPPED, []],
    ["more beside the same payments", false, [...SWAPPED, "more"], [notice(30_000, 18_000, SWAPPED)]],
    ["one of them gone", true, ["first", "third"], [notice(30_000, 18_000, SWAPPED)]],
    ["one an earlier notice of two listed gone", true, ["first", "third"], [notice(30_000, 18_000, SWAPPED), notice(35_000, 18_000, ["first", "third"])]],
    ["Xero naming none now", false, null, [notice(30_000, 18_000, SWAPPED)]],
    ["Xero naming none then", false, SWAPPED, [notice(30_000, 18_000, null)]],
  ])("MUTATION: a payment already told of is gone, %s: %s", (_name, expected, listedIds, told) => {
    expect(toldPaymentGone({ taskIds: ["task-1"], taskCents: 18_000, restingCents: 18_000, listedIds }, told)).toBe(expected);
  });
});
