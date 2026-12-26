/**
 * What a late bank transfer's closed task says about the cash on the invoice now
 * (ALP-1136, `INV-PAY-184`): the figures, over plain rows. The settle that reads
 * them is in `later-cash-hand-back.test.ts`, and the whole path runs on PostgreSQL
 * in `late-cash-never-arrived.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import { cancelCardShortfallOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { isClosedAsNeverArrived, type LateCashTaskRow, latestNeverArrivedTaskId, mistakeStillListedCents, restingOnClosedTasks, restingStillToTell } from "@/lib/xero-inbound/late-cash-closed-tasks";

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
  dismissalOutcome: "RAISED_IN_ERROR",
  lateCashXeroPaymentIds: ["first", "false"],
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
    expect(mistakeStillListedCents([neverArrived(18_000, { lateCashXeroPaymentIds: recorded }), task(5_000)], cash(48_000, listedIds))).toBe(expected);
  });

  it("MUTATION: the latest one names the next task, and one closed another way does not", () => {
    const older = neverArrived(18_000, { id: "older" });
    const later = neverArrived(18_000, { id: "later", createdAt: new Date("2026-06-02T00:00:00.000Z") });
    expect(latestNeverArrivedTaskId([later, older, task(5_000, { id: "error", createdAt: new Date("2026-06-03T00:00:00.000Z") })])).toBe("later");
    expect(latestNeverArrivedTaskId([task(5_000)])).toBeNull();
  });
});

describe("cash that rests on a task closed as raised in error", () => {
  const SWAPPED = ["first", "real"];
  const rests = (tasks: LateCashTaskRow[], cashCents: number, handledCents: number, listedIds: string[] | null = SWAPPED) =>
    restingOnClosedTasks({ tasks, cash: cash(cashCents, listedIds), cashCents, handledCents })?.restingCents ?? 0;
  const appeal = (cents: number, status: LateCashTaskRow["status"] = "OPEN") => task(cents, { id: "appeal", status, dismissalOutcome: null, occurrenceKey: refundRequestHandBackOccurrenceKey("request-1") });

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
    ["one paid another way", [task(18_000, { dismissalOutcome: "PAID_ANOTHER_WAY" })], 30_000, 30_000, SWAPPED, 0],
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
});
