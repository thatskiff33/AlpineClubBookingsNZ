/**
 * What a put-back for less records of the refund requests that took the rest
 * (ALP-1218, `INV-PAY-188`): each cent of a request once, across the payment's
 * tasks. The reading of later cash that counts it is in
 * `later-cash-hand-back.test.ts`, and the whole path runs on PostgreSQL in
 * `late-cash-never-arrived.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { loweredMetadata, MANUAL_REFUND_TASK_REOPEN_ACTION, readRequestTook } from "@/lib/manual-refund-task-reopen-audit";
import { cancelCardShortfallOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";

const day = (date: number) => new Date(Date.UTC(2026, 5, date));
const CLOSED_ON = day(20);

const taskFindMany = vi.fn();
const entryFindMany = vi.fn();
const tx = { manualRefundTask: { findMany: taskFindMany }, auditLog: { findMany: entryFindMany } } as never;

const request = (id: string, cents: number, overrides: Record<string, unknown> = {}) => ({
  id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: refundRequestHandBackOccurrenceKey(id), amountCents: cents, raisedAmountCents: cents, createdAt: day(21), ...overrides,
});
const own = (id: string, overrides: Record<string, unknown> = {}) => request(id, 6_000, { occurrenceKey: `later-cash-hand-back:pay-1:${id}`, createdAt: day(10), ...overrides });
const entry = (entityId: string, requestTook: unknown) => ({ entityId, metadata: { requestTook } });

/** What a task closed on the 20th records when it goes back `loweredCents` short. */
const took = async (loweredCents: number, task: { paymentId: string | null; completedAt: Date | null } = { paymentId: "pay-1", completedAt: CLOSED_ON }) =>
  ((await loweredMetadata(tx, task, { dismissedCents: loweredCents + 2_000, reopenedCents: 2_000 })) as { requestTook: unknown }).requestTook;

beforeEach(() => {
  vi.resetAllMocks();
  entryFindMany.mockResolvedValue([]);
});

describe("what a put-back for less records", () => {
  it("is both amounts and what the request took", async () => {
    taskFindMany.mockResolvedValue([own("t1"), request("r1", 4_000)]);
    await expect(loweredMetadata(tx, { paymentId: "pay-1", completedAt: CLOSED_ON }, { dismissedCents: 6_000, reopenedCents: 2_000 })).resolves.toEqual({
      dismissedAmountCents: 6_000, reopenedAmountCents: 2_000, requestTook: [{ requestTaskId: "r1", cents: 4_000 }],
    });
    // Oldest first is the database's own order, never one made here.
    expect(taskFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { paymentId: "pay-1" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
  });

  it("is nothing, and reads nothing, for a task that went back whole", async () => {
    await expect(loweredMetadata(tx, { paymentId: "pay-1", completedAt: CLOSED_ON }, null)).resolves.toEqual({});
    expect(taskFindMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no payment", { paymentId: null, completedAt: CLOSED_ON }],
    ["no close on record", { paymentId: "pay-1", completedAt: null }],
  ])("names no request for a task with %s", async (_name, task) => {
    await expect(took(4_000, task)).resolves.toEqual([]);
    expect(taskFindMany).not.toHaveBeenCalled();
  });

  it("MUTATION: one $40 request lowers two tasks by $40 each: the first records it, the second nothing", async () => {
    taskFindMany.mockResolvedValue([own("t1", { status: "DISMISSED" }), own("t2"), request("r1", 4_000)]);
    entryFindMany.mockResolvedValue([entry("t1", [{ requestTaskId: "r1", cents: 4_000 }])]);
    await expect(took(4_000)).resolves.toEqual([]);
    // Every task of the payment is asked about, whatever its status.
    expect(entryFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { entityType: "ManualRefundTask", entityId: { in: ["t1", "t2", "r1"] }, action: MANUAL_REFUND_TASK_REOPEN_ACTION } }));
  });

  it("MUTATION: two $40 requests lower two tasks: $40 each, from a request each", async () => {
    taskFindMany.mockResolvedValue([own("t1"), own("t2"), request("r1", 4_000), request("r2", 4_000)]);
    await expect(took(4_000)).resolves.toEqual([{ requestTaskId: "r1", cents: 4_000 }]);
    entryFindMany.mockResolvedValue([entry("t1", [{ requestTaskId: "r1", cents: 4_000 }])]);
    await expect(took(4_000)).resolves.toEqual([{ requestTaskId: "r2", cents: 4_000 }]);
  });

  it("one $100 request lowers two tasks: $40, $40, then the $20 it has left", async () => {
    taskFindMany.mockResolvedValue([own("t1"), own("t2"), request("r1", 10_000)]);
    const recorded = [entry("t1", [{ requestTaskId: "r1", cents: 4_000 }])];
    entryFindMany.mockResolvedValue(recorded);
    await expect(took(4_000)).resolves.toEqual([{ requestTaskId: "r1", cents: 4_000 }]);
    entryFindMany.mockResolvedValue([...recorded, entry("t2", [{ requestTaskId: "r1", cents: 4_000 }])]);
    await expect(took(4_000)).resolves.toEqual([{ requestTaskId: "r1", cents: 2_000 }]);
  });

  it("one put-back is shared over two requests, the oldest first, and never above what was lowered", async () => {
    taskFindMany.mockResolvedValue([own("t1"), request("r1", 3_000), request("r2", 3_000)]);
    await expect(took(4_000)).resolves.toEqual([{ requestTaskId: "r1", cents: 3_000 }, { requestTaskId: "r2", cents: 1_000 }]);
    await expect(took(9_000)).resolves.toEqual([{ requestTaskId: "r1", cents: 3_000 }, { requestTaskId: "r2", cents: 3_000 }]);
  });

  it.each<[string, Record<string, unknown>, unknown[]]>([
    ["raised before the task was closed", { createdAt: new Date(CLOSED_ON.getTime() - 1) }, []],
    ["raised at that very moment", { createdAt: CLOSED_ON }, [{ requestTaskId: "r1", cents: 4_000 }]],
    ["dismissed by now, so it holds no cash", { status: "DISMISSED" }, []],
    ["paid", { status: "COMPLETED" }, [{ requestTaskId: "r1", cents: 4_000 }]],
    ["with no amount raised on record, but one agreed", { raisedAmountCents: null, amountCents: 1_500 }, [{ requestTaskId: "r1", cents: 1_500 }]],
    ["that is another kind of refund task", { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank") }, []],
  ])("MUTATION: a request %s", async (_name, overrides, expected) => {
    taskFindMany.mockResolvedValue([own("t1"), request("r1", 4_000, overrides)]);
    await expect(took(4_000)).resolves.toEqual(expected);
  });
});

describe("reading what was recorded", () => {
  it("answers every item of every put-back, each with the task it was taken from", async () => {
    entryFindMany.mockResolvedValue([
      entry("t1", [{ requestTaskId: "r1", cents: 1_000 }, { requestTaskId: "r2", cents: 500 }]),
      entry("t1", [{ requestTaskId: "r1", cents: 2_000 }]),
      entry("t2", [{ requestTaskId: "r1", cents: 700 }]),
    ]);
    await expect(readRequestTook(tx, ["t1", "t2", "t3"])).resolves.toEqual([
      { taskId: "t1", requestTaskId: "r1", cents: 1_000 },
      { taskId: "t1", requestTaskId: "r2", cents: 500 },
      { taskId: "t1", requestTaskId: "r1", cents: 2_000 },
      { taskId: "t2", requestTaskId: "r1", cents: 700 },
    ]);
  });

  it("asks nothing for no tasks", async () => {
    await expect(readRequestTook(tx, [])).resolves.toEqual([]);
    expect(entryFindMany).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["no metadata", null],
    ["an entry from before the key", { dismissedAmountCents: 6_000, reopenedAmountCents: 2_000 }],
    ["a key that is no list", { requestTook: { r1: 4_000 } }],
    ["a redacted key", { requestTook: "[redacted]" }],
    ["items of another shape", { requestTook: [null, "r1", 4_000, {}, { cents: 4_000 }, { requestTaskId: 7, cents: 4_000 }, { requestTaskId: "r1" }] }],
    ["cents that are no whole, positive number", { requestTook: ["4000", 40.5, -1, 0, null, Number.NaN].map((cents) => ({ requestTaskId: "r1", cents })) }],
  ])("MUTATION: counts nothing for %s, and still counts the good one beside it", async (_name, metadata) => {
    entryFindMany.mockResolvedValue([{ entityId: "t1", metadata }, entry("t1", [{ requestTaskId: "r1", cents: 100 }])]);
    await expect(readRequestTook(tx, ["t1"])).resolves.toEqual([{ taskId: "t1", requestTaskId: "r1", cents: 100 }]);
  });
});
