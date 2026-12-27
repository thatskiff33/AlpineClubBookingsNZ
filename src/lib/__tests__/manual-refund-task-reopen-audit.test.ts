/**
 * What a put-back for less records of the refund requests that took the rest
 * (ALP-1218, `INV-PAY-188`): each cent of a request once, across the payment's
 * tasks. The reading of later cash that counts it is in
 * `later-cash-hand-back.test.ts`, and the whole path runs on PostgreSQL in
 * `late-cash-never-arrived.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { loweredMetadata, MANUAL_REFUND_TASK_REOPEN_ACTION, readRequestTookCents } from "@/lib/manual-refund-task-reopen-audit";
import { cancelCardShortfallOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";

const day = (date: number) => new Date(Date.UTC(2026, 5, date));
const CLOSED_ON = day(20);

const taskFindMany = vi.fn();
const entryFindMany = vi.fn();
const tx = { manualRefundTask: { findMany: taskFindMany }, auditLog: { findMany: entryFindMany } } as never;

const row = (id: string, cents: number, overrides: Record<string, unknown> = {}) => ({
  id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", partPaymentReviewPaymentId: null, amountCents: cents, raisedAmountCents: cents, reason: "More money.",
  createdAt: day(1), completedAt: null, dismissalOutcome: null, neverArrivedReceiptCents: null, ...overrides,
});
/** A refund request's task, approved on the 21st. */
const request = (id: string, cents: number, overrides: Record<string, unknown> = {}) => row(id, cents, { occurrenceKey: refundRequestHandBackOccurrenceKey(id), createdAt: day(21), ...overrides });
/** One of the cancellation's own tasks. */
const own = (id: string, overrides: Record<string, unknown> = {}) => row(id, 2_000, { occurrenceKey: `later-cash-hand-back:pay-1:${id}`, ...overrides });
/** Another one, of $60, still closed. */
const closed = (id: string, completedAt: Date | null = CLOSED_ON, overrides: Record<string, unknown> = {}) => own(id, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", amountCents: 6_000, raisedAmountCents: 6_000, completedAt, ...overrides });
const NEVER_ARRIVED = { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 6_000, completedAt: day(23) };
type Took = { taskId: string; requestTaskId: string; cents: number };
const item = (taskId: string, requestTaskId: string, cents: number): Took => ({ taskId, requestTaskId, cents });
const entry = (entityId: string, requestTook: unknown, metadata: Record<string, unknown> = {}) => ({ entityId, createdAt: day(22), metadata: { requestTook, ...metadata } });
/** The entry of a task closed on the 20th and put back `loweredCents` short on the 22nd. */
const putBack = (entityId: string, loweredCents: number, requestTook: Took[] = [], metadata: Record<string, unknown> = {}) =>
  entry(entityId, requestTook, { dismissedAt: CLOSED_ON.toISOString(), dismissedAmountCents: loweredCents + 2_000, reopenedAmountCents: 2_000, ...metadata });

/** The entry of a request that went back whole on this day. */
const back = (entityId: string, date: number) => ({ ...entry(entityId, undefined), createdAt: day(date) });

/** What `t1`, closed on the 20th, records when it goes back `loweredCents` short. */
const took = async (loweredCents: number, task: Partial<{ id: string; paymentId: string | null; completedAt: Date | null; neverArrivedReceiptCents: number | null }> = {}) =>
  ((await loweredMetadata(tx, { id: "t1", paymentId: "pay-1", completedAt: CLOSED_ON, neverArrivedReceiptCents: null, ...task }, { dismissedCents: loweredCents + 2_000, reopenedCents: 2_000 })) as { requestTook: unknown }).requestTook;

beforeEach(() => {
  vi.resetAllMocks();
  entryFindMany.mockResolvedValue([]);
});

describe("what a put-back for less records", () => {
  it("is both amounts and what the request took", async () => {
    taskFindMany.mockResolvedValue([own("t1"), request("r1", 4_000)]);
    await expect(loweredMetadata(tx, { id: "t1", paymentId: "pay-1", completedAt: CLOSED_ON, neverArrivedReceiptCents: null }, { dismissedCents: 6_000, reopenedCents: 2_000 })).resolves.toEqual({
      dismissedAmountCents: 6_000, reopenedAmountCents: 2_000, requestTook: [item("t1", "r1", 4_000)],
    });
    expect(taskFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { paymentId: "pay-1" } }));
    // Every task of the payment is asked about, whatever its status.
    expect(entryFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { entityType: "ManualRefundTask", entityId: { in: ["t1", "r1"] }, action: MANUAL_REFUND_TASK_REOPEN_ACTION } }));
  });

  it("is nothing, and reads nothing, for a task that went back whole", async () => {
    await expect(loweredMetadata(tx, { id: "t1", paymentId: "pay-1", completedAt: CLOSED_ON, neverArrivedReceiptCents: null }, null)).resolves.toEqual({});
    expect(taskFindMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no payment", { paymentId: null }],
    ["no close on record", { completedAt: null }],
    ["money that never arrived until now: no request can have paid from it", { neverArrivedReceiptCents: 6_000 }],
  ])("MUTATION: names no request for a task with %s", async (_name, task) => {
    await expect(took(4_000, task)).resolves.toEqual([]);
    expect(taskFindMany).not.toHaveBeenCalled();
  });

  it("one put-back is shared over two requests, the oldest first, and never above what was lowered", async () => {
    // In whatever order they are read, and by id when approved at one moment.
    taskFindMany.mockResolvedValue([own("t1"), request("r2", 3_000), request("r1", 3_000)]);
    await expect(took(4_000)).resolves.toEqual([item("t1", "r1", 3_000), item("t1", "r2", 1_000)]);
    await expect(took(9_000)).resolves.toEqual([item("t1", "r1", 3_000), item("t1", "r2", 3_000)]);
  });

  it.each<[string, Record<string, unknown>, unknown[]]>([
    ["raised before the task was closed", { createdAt: new Date(CLOSED_ON.getTime() - 1) }, []],
    ["raised at that very moment", { createdAt: CLOSED_ON }, [item("t1", "r1", 4_000)]],
    ["dismissed by now, so it holds no cash", { status: "DISMISSED" }, []],
    ["paid", { status: "COMPLETED" }, [item("t1", "r1", 4_000)]],
    ["with no amount raised on record, but one agreed", { raisedAmountCents: null, amountCents: 1_500 }, [item("t1", "r1", 1_500)]],
    ["that is another kind of refund task", { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }, []],
  ])("MUTATION: a request %s", async (_name, overrides, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), request("r1", 4_000, overrides)]);
    await expect(took(4_000)).resolves.toEqual(expected);
  });

  /** Another of the payment's tasks beside `t1`. A request pays the closed ones it came after first: they count whole. */
  it.each<[string, ReturnType<typeof row>[], Took[]]>([
    ["closed before the request, and as large: it paid that one", [closed("t2"), request("r1", 6_000)], []],
    ["the same, closed at the very moment of the request", [closed("t2", day(21)), request("r1", 6_000)], []],
    ["the same, with no close on record: when it was raised", [closed("t2", null), request("r1", 6_000)], []],
    ["closed before a larger request: what that one left", [closed("t2"), request("r1", 9_000)], [item("t1", "r1", 3_000)]],
    ["closed only after the request: it answers for its own money", [closed("t2", day(22)), request("r1", 4_000)], [item("t1", "r1", 4_000)]],
    ["closed as never arrived: there was nothing to pay", [closed("t2", CLOSED_ON, { neverArrivedReceiptCents: 6_000 }), request("r1", 4_000)], [item("t1", "r1", 4_000)]],
    ["still open", [own("t2"), request("r1", 4_000)], [item("t1", "r1", 4_000)]],
    ["of another kind", [closed("t2", CLOSED_ON, { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }), request("r1", 4_000)], [item("t1", "r1", 4_000)]],
    ["paid once over two requests: the older one first, then the newer", [closed("t2"), request("r1", 4_000), request("r2", 4_000)], [item("t1", "r2", 2_000)]],
    ["paid whole by the older request", [closed("t2"), request("r1", 6_000), request("r2", 4_000)], [item("t1", "r2", 4_000)]],
    ["not paid by a request closed by now, so the newer one paid it", [closed("t2"), request("r1", 6_000, { status: "DISMISSED" }), request("r2", 6_000)], []],
    ["closed between two requests: the newer one's to pay", [closed("t2", day(22)), request("r1", 4_000), request("r2", 6_000, { createdAt: day(23) })], [item("t1", "r1", 4_000)]],
  ])("MUTATION: another task %s", async (_name, others, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), ...others]);
    await expect(took(4_000)).resolves.toEqual(expected);
  });

  /** A request that was closed and went back on the queue took its cash then, not when it was first approved. */
  it.each<[string, ReturnType<typeof row>[], ReturnType<typeof entry>[], Took[]]>([
    ["after another task was closed: it pays that one", [closed("t2", day(22)), request("r1", 6_000)], [back("r1", 23)], []],
    ["twice: the latest counts, in whatever order they are read", [closed("t2", day(23)), request("r1", 6_000)], [back("r1", 24), back("r1", 22)], []],
    ["after this one was closed, though approved before", [request("r1", 4_000, { createdAt: day(10) })], [back("r1", 21)], [item("t1", "r1", 4_000)]],
    ["before this one was closed", [request("r1", 4_000, { createdAt: day(10) })], [back("r1", 15)], []],
    ["after a newer request: that one pays the task closed before it, this one the next", [closed("t2"), closed("t3", day(23)), request("r1", 6_000), request("r2", 6_000, { createdAt: day(22) })], [back("r1", 24)], []],
  ])("MUTATION: a request put back %s", async (_name, others, entries, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), ...others]);
    entryFindMany.mockResolvedValue(entries);
    await expect(took(4_000)).resolves.toEqual(expected);
  });

  /** `t2` was put back $40 short on the 22nd. Now `t1` goes back $40 short as well. */
  it.each<[string, ReturnType<typeof row>[], ReturnType<typeof entry>[], Took[]]>([
    ["one $40 request, named by the first: nothing is left", [own("t2"), request("r1", 4_000)], [putBack("t2", 4_000, [item("t2", "r1", 4_000)])], []],
    ["a $40 request each", [own("t2"), request("r1", 4_000), request("r2", 4_000)], [putBack("t2", 4_000, [item("t2", "r1", 4_000)])], [item("t1", "r2", 4_000)]],
    ["one $100 request: $40 more, though it has $60", [own("t2"), request("r1", 10_000)], [putBack("t2", 4_000, [item("t2", "r1", 4_000)])], [item("t1", "r1", 4_000)]],
    ["one $40 request that had been paying this one: this one's now", [own("t2"), request("r1", 4_000)], [putBack("t2", 4_000)], [item("t1", "r1", 4_000)]],
    ["two that had been paying this one: what the first lost, with nobody named, is named now", [own("t2"), request("r1", 4_000), request("r2", 4_000)], [putBack("t2", 4_000, [item("t2", "r2", 2_000)])], [item("t1", "r1", 4_000), item("t2", "r2", 2_000)]],
    ["the same, with room for more than the first lost", [own("t2"), request("r1", 20_000)], [putBack("t2", 4_000, [item("t2", "r0", 1_000)])], [item("t1", "r1", 4_000), item("t2", "r1", 3_000)]],
    ["the first put back before the request: it took none of that", [own("t2"), request("r1", 9_000, { createdAt: day(23) })], [putBack("t2", 4_000)], [item("t1", "r1", 4_000)]],
    ["the first closed after the request: it took none of that either", [own("t2"), request("r1", 9_000)], [putBack("t2", 4_000, [], { dismissedAt: day(22).toISOString() })], [item("t1", "r1", 4_000)]],
    ["the first closed as never arrived since", [own("t2", NEVER_ARRIVED), request("r1", 9_000)], [putBack("t2", 4_000)], [item("t1", "r1", 4_000)]],
    ["the first of another kind", [own("t2", { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }), request("r1", 9_000)], [putBack("t2", 4_000)], [item("t1", "r1", 4_000)]],
    ["the first put back from never arrived: no request took its cents", [own("t2"), request("r1", 9_000)], [putBack("t2", 4_000, [], { receiptPutBackCents: 6_000 })], [item("t1", "r1", 4_000)]],
    ["the same by an older server, which leaves the figure on the task", [own("t2", { neverArrivedReceiptCents: 6_000 }), request("r1", 9_000)], [putBack("t2", 4_000)], [item("t1", "r1", 4_000)]],
    ["what a request is recorded for pays no closed task as well: the newer one pays that", [own("t2"), closed("t3"), request("r1", 4_000), request("r2", 6_000)], [putBack("t2", 4_000, [item("t2", "r1", 4_000)])], []],
    ["the first put back whole", [own("t2"), request("r1", 9_000)], [entry("t2", undefined, { dismissedAt: CLOSED_ON.toISOString() })], [item("t1", "r1", 4_000)]],
    ["an entry that does not say when it was closed", [own("t2"), request("r1", 9_000)], [putBack("t2", 4_000, [], { dismissedAt: null })], [item("t1", "r1", 4_000)]],
    ["one that says it badly", [own("t2"), request("r1", 9_000)], [putBack("t2", 4_000, [], { dismissedAt: "then" })], [item("t1", "r1", 4_000)]],
    ["the request itself put back since: it took none of that", [own("t2"), request("r1", 9_000)], [putBack("t2", 4_000), back("r1", 23)], [item("t1", "r1", 4_000)]],
    ["this one's own put-back before its last close: those cents are not these", [request("r0", 1_000, { createdAt: day(11) }), request("r1", 4_000)], [{ ...putBack("t1", 1_000, [item("t1", "r0", 1_000)], { dismissedAt: day(10).toISOString() }), createdAt: day(12) }], [item("t1", "r1", 4_000)]],
  ])("MUTATION: a second put-back, %s", async (_name, others, entries, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), ...others]);
    entryFindMany.mockResolvedValue(entries);
    await expect(took(4_000)).resolves.toEqual(expected);
  });

  /**
   * `t2` was put back $40 short on the 22nd, with $20 of that named. The task of a transfer that came after owes the other
   * $20 again, so nothing of `t2` is named any more. `t1` goes back $40 short, and the $70 request has $10 left over for it.
   */
  it.each<[string, ReturnType<typeof row>, Took[]]>([
    ["since that put-back", own("t3", { createdAt: day(23) }), []],
    ["at its very moment: in doubt it is owed again, not counted", own("t3", { createdAt: day(22) }), []],
    ["since, and closed again", own("t3", { createdAt: day(23), status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", completedAt: day(24) }), []],
    ["since, and closed as never arrived", own("t3", { createdAt: day(23), ...NEVER_ARRIVED, completedAt: day(24) }), []],
    ["just before it: that one counted those cents still", own("t3", { createdAt: new Date(day(22).getTime() - 1) }), [item("t2", "r1", 1_000)]],
    ["since, but no later transfer's: it owes none of them", own("t3", { createdAt: day(23), occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }), [item("t2", "r1", 1_000)]],
  ])("MUTATION OWED AGAIN ALREADY: another task raised %s", async (_name, newer, others) => {
    taskFindMany.mockResolvedValue([own("t1"), own("t2"), newer, request("r1", 7_000)]);
    entryFindMany.mockResolvedValue([putBack("t2", 4_000, [item("t2", "r1", 2_000)])]);
    await expect(took(4_000)).resolves.toEqual([item("t1", "r1", 4_000), ...others]);
  });

  /** The sequences seen on PostgreSQL: `t2` went back for less on the 22nd, a newer transfer's `t3` was raised, `t2` was closed again and `t1` goes back. */
  it.each<[string, { requests: readonly number[]; status: string; earlier: { lowered: number; took: Took[] }; newerCents: number; loweredCents: number }, Took[]]>([
    ["a $70 request, open", { requests: [7_000], status: "OPEN", earlier: { lowered: 4_000, took: [item("t2", "r1", 2_000)] }, newerCents: 6_000, loweredCents: 3_000 }, [item("t1", "r1", 3_000)]],
    ["two $60 requests, open", { requests: [6_000, 6_000], status: "OPEN", earlier: { lowered: 4_000, took: [] }, newerCents: 5_000, loweredCents: 9_000 }, [item("t1", "r1", 6_000), item("t1", "r2", 3_000)]],
    ["two $60 requests, paid", { requests: [6_000, 6_000], status: "COMPLETED", earlier: { lowered: 4_000, took: [] }, newerCents: 5_000, loweredCents: 9_000 }, [item("t1", "r1", 6_000), item("t1", "r2", 3_000)]],
  ])("MUTATION OWED AGAIN ALREADY: %s: only what this one loses now is named", async (_name, { requests, status, earlier, newerCents, loweredCents }, expected) => {
    taskFindMany.mockResolvedValue([
      own("t1"), closed("t2", day(25), { amountCents: 2_000, raisedAmountCents: 2_000 }), own("t3", { createdAt: day(23), amountCents: newerCents, raisedAmountCents: newerCents }),
      ...requests.map((cents, index) => request(`r${index + 1}`, cents, { status })),
    ]);
    entryFindMany.mockResolvedValue([putBack("t2", earlier.lowered, earlier.took)]);
    await expect(took(loweredCents)).resolves.toEqual(expected);
  });

  /** `t1` itself went back $20 short on the 22nd, before this key was written. It was closed again on the 25th, and goes back $5 short. */
  it.each<[string, Date, Took[]]>([
    ["since: it owes that $20 again", day(23), []],
    ["before: nobody owes it, so it is named now", day(21), [item("t1", "r1", 2_000)]],
  ])("MUTATION OWED AGAIN ALREADY, this one's own earlier put-back: a newer task raised %s", async (_name, createdAt, expected) => {
    const newer = own("t3", { createdAt, status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", amountCents: 3_000, raisedAmountCents: 3_000, completedAt: day(26) });
    taskFindMany.mockResolvedValue([own("t1"), newer, request("r1", 2_000), request("r2", 1_500, { createdAt: day(27) })]);
    entryFindMany.mockResolvedValue([putBack("t1", 2_000, [], { requestTook: undefined })]);
    await expect(took(500, { completedAt: day(25) })).resolves.toEqual(expected);
  });

  /** `t2` was put back $40 short on the 22nd, naming `r1`, which was closed on the 23rd. Then `r2` was approved, and `t1` goes back $40 short. */
  it.each<[string, number, Record<string, unknown>, Record<string, unknown>, Took[]]>([
    ["as large: it took those same cents again, which count already", 4_000, {}, {}, []],
    ["larger: only what it took beyond them", 6_000, {}, {}, [item("t1", "r2", 2_000)]],
    ["approved at the very moment of that close", 4_000, { completedAt: day(24) }, {}, []],
    ["approved before that close: its cash is its own", 4_000, { completedAt: day(25) }, {}, [item("t1", "r2", 4_000)]],
    ["beside the older one still open", 4_000, { status: "OPEN", completedAt: null }, {}, [item("t1", "r2", 4_000)]],
    ["the named task closed as never arrived since, so its cents no longer count", 4_000, {}, NEVER_ARRIVED, [item("t1", "r2", 4_000)]],
  ])("MUTATION: a request after an older one was closed, %s", async (_name, cents, older, first, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), own("t2", first), request("r1", 4_000, { status: "DISMISSED", completedAt: day(23), ...older }), request("r2", cents, { createdAt: day(24) })]);
    entryFindMany.mockResolvedValue([putBack("t2", 4_000, [item("t2", "r1", 4_000)])]);
    await expect(took(4_000)).resolves.toEqual(expected);
  });
});

describe("reading what was recorded", () => {
  it("adds up each task's own cents, whichever task's put-back named them, and answers 0 for one with none", async () => {
    entryFindMany.mockResolvedValue([
      entry("t1", [item("t1", "r1", 1_000), item("t1", "r2", 500)]),
      entry("t1", [item("t1", "r1", 2_000)]),
      entry("t2", [item("t2", "r1", 700), item("t1", "r1", 30)]),
    ]);
    await expect(readRequestTookCents(tx, ["t1", "t2", "t3"])).resolves.toEqual(new Map([["t1", 3_530], ["t2", 700], ["t3", 0]]));
  });

  it("asks nothing for no tasks", async () => {
    await expect(readRequestTookCents(tx, [])).resolves.toEqual(new Map());
    expect(entryFindMany).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["no metadata", null],
    ["an entry from before the key", { dismissedAmountCents: 6_000, reopenedAmountCents: 2_000 }],
    ["a key that is no list", { requestTook: { r1: 4_000 } }],
    ["a redacted key", { requestTook: "[redacted]" }],
    ["items of another shape", { requestTook: [null, "r1", 4_000, {}, { taskId: "t1", cents: 4_000 }, { requestTaskId: "r1", cents: 4_000 }, { taskId: "t1", requestTaskId: 7, cents: 4_000 }, { taskId: "t1", requestTaskId: "r1" }] }],
    ["cents that are no whole, positive number", { requestTook: ["4000", 40.5, -1, 0, null, Number.NaN].map((cents) => ({ taskId: "t1", requestTaskId: "r1", cents })) }],
  ])("MUTATION: counts nothing for %s, and still counts the good one beside it", async (_name, metadata) => {
    entryFindMany.mockResolvedValue([{ entityId: "t1", createdAt: day(22), metadata }, entry("t1", [item("t1", "r1", 100)])]);
    await expect(readRequestTookCents(tx, ["t1"])).resolves.toEqual(new Map([["t1", 100]]));
  });
});
