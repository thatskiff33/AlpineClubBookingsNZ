/**
 * Unit proof (no database) of #5228's stuck-row report and #5368's reviewed-ids
 * release, through their public doors: the command line, the release and the
 * two reads. The real-PostgreSQL proof is `xero-stuck-queued-request.realdb.test.ts`;
 * this file pins the rules without one, against a hand-built fake of the
 * `xeroSyncOperation` delegate whose `$transaction` hands its callback the same
 * fake and puts every row back when the callback throws.
 *
 * The fake evaluates only the Prisma filter shapes this module writes, and
 * throws on any other, so a filter it cannot read fails loudly instead of
 * matching by accident.
 */
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { XERO_STUCK_QUEUED_REQUEST_RELEASED_CODE } from "@/lib/xero-operation-error-codes";
import {
  NAMES_NO_QUEUE_TYPE,
  OUTBOX_PENDING_WHERE,
  STUCK_QUEUED_REQUEST_RELEASE_MESSAGE,
  countStuckQueuedRequestRows,
  findStuckQueuedRequestRows,
  releaseReviewedStuckQueuedRequestRows,
  runStuckQueuedRequestReportCli,
} from "@/lib/xero-stuck-queued-request";

// No database: a module the release imports reaches for the app client at load.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const QUEUE_TYPE = OUTBOX_PENDING_WHERE.queueType.in[0];
const NOW = new Date("2026-07-01T01:00:00.000Z");
const COMMAND = "pnpm run xero:stuck-queued-report";

interface FakeRow {
  id: string;
  direction: string;
  status: string;
  queueType: string | null;
  requestPayload: Prisma.JsonValue | null;
  manuallyResolvedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  localModel: string | null;
  localId: string | null;
  createdAt: Date;
}

let created = 0;
/** A row exactly as a give-back left it before #5228: PENDING, never claimed, its request naming no queue type. */
function stuckRow(id: string, overrides: Partial<FakeRow> = {}): FakeRow {
  created += 1;
  return {
    id,
    direction: "OUTBOUND",
    status: "PENDING",
    queueType: QUEUE_TYPE,
    requestPayload: { invoices: [{ reference: id }] },
    manuallyResolvedAt: null,
    startedAt: null,
    completedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    localModel: "Booking",
    localId: `booking-${id}`,
    createdAt: new Date(Date.UTC(2026, 5, 1, 0, created)),
    ...overrides,
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function matchesJson(value: unknown, filter: Record<string, unknown>): boolean {
  const { path, equals, ...rest } = filter;
  if (Object.keys(rest).length > 0) throw new Error(`fake: unsupported JSON filter ${Object.keys(rest).join(",")}`);
  let read = value;
  if (path !== undefined) {
    const [key, ...deeper] = path as string[];
    if (deeper.length > 0) throw new Error("fake: only one-key JSON paths are supported");
    read = read !== null && typeof read === "object" && !Array.isArray(read) ? (read as Record<string, unknown>)[key] : undefined;
  }
  if (equals === Prisma.AnyNull) return read === null || read === undefined;
  return read !== undefined && sameJson(read, equals);
}

function matches(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, filter]) => {
    if (key === "OR") return (filter as Record<string, unknown>[]).some((w) => matches(row, w));
    if (key === "AND") return (filter as Record<string, unknown>[]).every((w) => matches(row, w));
    if (!(key in row)) throw new Error(`fake: unknown column ${key}`);
    const value = row[key as keyof FakeRow];
    if (key === "requestPayload") return matchesJson(value, filter as Record<string, unknown>);
    if (filter !== null && typeof filter === "object" && !(filter instanceof Date)) {
      const { in: list, ...rest } = filter as { in?: unknown[] };
      if (list === undefined || Object.keys(rest).length > 0) throw new Error(`fake: unsupported filter on ${key}`);
      return list.includes(value);
    }
    return value === filter;
  });
}

type Call = { op: "count" | "findMany" | "updateMany"; args: Record<string, unknown> };

/**
 * The fake store. `beforeUpdate` runs between the release's read and its write,
 * as another writer would; `transactions` counts `$transaction` calls.
 */
function fakeDb(seed: FakeRow[], options: { beforeUpdate?: (rows: FakeRow[]) => void } = {}) {
  let rows = seed.map((row) => ({ ...row }));
  const calls: Call[] = [];
  let transactions = 0;
  const xeroSyncOperation = {
    async count(args: { where: Record<string, unknown> }) {
      calls.push({ op: "count", args });
      return rows.filter((row) => matches(row, args.where)).length;
    },
    async findMany(args: { where: Record<string, unknown>; select: Record<string, true>; orderBy?: Record<string, "asc">[] }) {
      calls.push({ op: "findMany", args });
      const found = rows.filter((row) => matches(row, args.where));
      for (const order of [...(args.orderBy ?? [])].reverse()) {
        const [[key]] = Object.entries(order);
        found.sort((a, b) => {
          const x = a[key as keyof FakeRow] as string | Date;
          const y = b[key as keyof FakeRow] as string | Date;
          return x < y ? -1 : x > y ? 1 : 0;
        });
      }
      return found.map((row) => Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key as keyof FakeRow]])));
    },
    async updateMany(args: { where: Record<string, unknown>; data: Partial<FakeRow> }) {
      calls.push({ op: "updateMany", args });
      options.beforeUpdate?.(rows);
      const hit = rows.filter((row) => matches(row, args.where));
      for (const row of hit) Object.assign(row, args.data);
      return { count: hit.length };
    },
  };
  const db = {
    xeroSyncOperation,
    async $transaction<T>(callback: (tx: unknown) => Promise<T>): Promise<T> {
      transactions += 1;
      const snapshot = rows.map((row) => ({ ...row }));
      try {
        return await callback(db);
      } catch (error) {
        rows = snapshot;
        throw error;
      }
    },
  };
  return {
    db: db as unknown as Parameters<typeof runStuckQueuedRequestReportCli>[1]["db"],
    calls,
    row: (id: string) => rows.find((row) => row.id === id),
    failed: () => rows.filter((row) => row.status === "FAILED").map((row) => row.id),
    get transactions() {
      return transactions;
    },
  };
}

async function cli(fake: ReturnType<typeof fakeDb>, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runStuckQueuedRequestReportCli(argv, { db: fake.db, now: () => NOW, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out, err };
}

/** A mixed table: two releasable rows, and every kind of row the report or release must leave alone. */
function mixedTable() {
  return [
    stuckRow("op-b"),
    stuckRow("op-a", { requestPayload: null }),
    stuckRow("op-claimed", { startedAt: new Date("2026-06-30T00:00:00.000Z") }),
    stuckRow("op-resolved", { manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z") }),
    stuckRow("op-queued", { requestPayload: { queueType: QUEUE_TYPE } }),
    stuckRow("op-running", { status: "RUNNING" }),
    stuckRow("op-inbound", { direction: "INBOUND" }),
  ];
}

const printedReleaseIds = (out: string[]) => {
  const line = out.find((text) => text.startsWith(`${COMMAND} --release `));
  return line?.slice(`${COMMAND} --release `.length).split(" ");
};

describe("the stuck-row reads share one definition (INV-SSOT)", () => {
  it("count, report and release select by the same filter, the release adding only 'never claimed'", async () => {
    const fake = fakeDb(mixedTable());
    await countStuckQueuedRequestRows(fake.db);
    await findStuckQueuedRequestRows(fake.db);
    await releaseReviewedStuckQueuedRequestRows(fake.db, ["op-a", "op-b"], NOW);

    const [count, reportList, reportReleasable, releaseRead, releaseWrite] = fake.calls;
    expect(fake.calls.map((call) => call.op)).toEqual(["count", "findMany", "findMany", "findMany", "updateMany"]);
    const stuck = { ...OUTBOX_PENDING_WHERE, manuallyResolvedAt: null, ...NAMES_NO_QUEUE_TYPE };
    expect(count.args.where).toEqual(stuck);
    // The same object, not a copy kept in step by hand.
    expect(reportList.args.where).toBe(count.args.where);
    expect(reportReleasable.args.where).toEqual({ ...stuck, startedAt: null });
    expect(releaseRead.args.where).toBe(reportReleasable.args.where);
    // #5742: the release reads in the report's order (the same object), so the
    // ids it answers with are in the order the report printed them, every time.
    expect(reportList.args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(releaseRead.args.orderBy).toBe(reportList.args.orderBy);
    // The write's guard is the read's filter plus one OR branch per reviewed row.
    expect(releaseWrite.args.where).toEqual({ ...(releaseRead.args.where as object), OR: expect.any(Array) });
  });

  it("counts only stuck rows: unresolved, outbound, PENDING, holding no queued request", async () => {
    expect(await countStuckQueuedRequestRows(fakeDb(mixedTable()).db)).toBe(3);
  });

  it("reports the stuck rows oldest first, marking a claimed one not releasable", async () => {
    const rows = await findStuckQueuedRequestRows(fakeDb(mixedTable()).db);
    expect(rows.map(({ id, releasable }) => ({ id, releasable }))).toEqual([
      { id: "op-b", releasable: true },
      { id: "op-a", releasable: true },
      { id: "op-claimed", releasable: false },
    ]);
    expect(rows[0]).toEqual({
      id: "op-b",
      queueType: QUEUE_TYPE,
      localModel: "Booking",
      localId: "booking-op-b",
      createdAt: expect.any(Date),
      releasable: true,
    });
  });
});

describe("releaseReviewedStuckQueuedRequestRows", () => {
  it("guards its write on each reviewed row's id, queue type and stored request, and returns the ids it released", async () => {
    const fake = fakeDb([stuckRow("op-1"), stuckRow("op-2", { requestPayload: null })]);
    const outcome = await releaseReviewedStuckQueuedRequestRows(fake.db, ["op-2", "op-1"], NOW);

    expect(outcome).toEqual({ released: ["op-1", "op-2"] });
    expect(fake.transactions).toBe(1);
    const write = fake.calls.find((call) => call.op === "updateMany")!;
    expect((write.args.where as { OR: unknown }).OR).toEqual([
      { id: "op-1", queueType: QUEUE_TYPE, AND: [{ requestPayload: { equals: { invoices: [{ reference: "op-1" }] } } }] },
      { id: "op-2", queueType: QUEUE_TYPE, AND: [{ requestPayload: { equals: Prisma.AnyNull } }] },
    ]);
    expect(write.args.data).toEqual({
      status: "FAILED",
      completedAt: NOW,
      lastErrorCode: XERO_STUCK_QUEUED_REQUEST_RELEASED_CODE,
      lastErrorMessage: STUCK_QUEUED_REQUEST_RELEASE_MESSAGE,
    });
    // Nothing else on the row is touched: Retry replays what it holds.
    expect(fake.row("op-1")).toMatchObject({ status: "FAILED", requestPayload: { invoices: [{ reference: "op-1" }] }, startedAt: null });
  });

  it("rolls the whole release back when a reviewed row's stored request changed after the read", async () => {
    const fake = fakeDb([stuckRow("op-1"), stuckRow("op-2")], {
      beforeUpdate: (rows) => {
        rows.find((row) => row.id === "op-2")!.requestPayload = { invoices: [{ reference: "rewritten" }] };
      },
    });
    const outcome = await releaseReviewedStuckQueuedRequestRows(fake.db, ["op-1", "op-2"], NOW);

    expect(outcome).toEqual({ refused: "changed-during-release" });
    // op-1 matched the guard and was written, then rolled back with the rest.
    expect(fake.failed()).toEqual([]);
    expect(fake.row("op-1")).toMatchObject({ status: "PENDING", completedAt: null, lastErrorCode: null });
  });

  it("rolls back when another writer claimed a reviewed row between the read and the write", async () => {
    const fake = fakeDb([stuckRow("op-1"), stuckRow("op-2")], {
      beforeUpdate: (rows) => {
        Object.assign(rows.find((row) => row.id === "op-1")!, { status: "RUNNING", startedAt: NOW });
      },
    });
    expect(await releaseReviewedStuckQueuedRequestRows(fake.db, ["op-1", "op-2"], NOW)).toEqual({ refused: "changed-during-release" });
    expect(fake.failed()).toEqual([]);
  });

  it("refuses, writing nothing, when a releasable row was not reviewed or a reviewed one is not releasable", async () => {
    const fake = fakeDb([stuckRow("op-1"), stuckRow("op-new"), stuckRow("op-claimed", { startedAt: NOW })]);
    const outcome = await releaseReviewedStuckQueuedRequestRows(fake.db, ["op-1", "op-claimed", "op-unknown"], NOW);

    expect(outcome).toEqual({ refused: "list-differs", unreviewed: ["op-new"], noLongerReleasable: ["op-claimed", "op-unknown"] });
    expect(fake.calls.some((call) => call.op === "updateMany")).toBe(false);
    expect(fake.failed()).toEqual([]);
  });

  it("releases nothing and writes nothing when nothing is stuck and no id is given", async () => {
    const fake = fakeDb([stuckRow("op-queued", { requestPayload: { queueType: QUEUE_TYPE } })]);
    expect(await releaseReviewedStuckQueuedRequestRows(fake.db, [], NOW)).toEqual({ released: [] });
    expect(fake.calls.some((call) => call.op === "updateMany")).toBe(false);
  });
});

describe("runStuckQueuedRequestReportCli", () => {
  it("with no arguments lists the stuck rows and prints the release command naming exactly the releasable ids, writing nothing", async () => {
    const fake = fakeDb(mixedTable());
    const { code, out, err } = await cli(fake, []);

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("3 PENDING Xero outbox row(s) hold no request the outbox can send.");
    expect(out.find((line) => line.startsWith("op-claimed "))).toContain("claimed by a run: not released by this command");
    expect(out).toContain("Nothing was changed.");
    expect(printedReleaseIds(out)).toEqual(["op-b", "op-a"]);
    expect(fake.calls.every((call) => call.op !== "updateMany")).toBe(true);
    expect(fake.failed()).toEqual([]);
  });

  it("prints no release command when no stuck row is releasable", async () => {
    const { code, out } = await cli(fakeDb([stuckRow("op-claimed", { startedAt: NOW })]), []);
    expect(code).toBe(0);
    expect(printedReleaseIds(out)).toBeUndefined();
  });

  it("the printed command is one the release accepts, and releases exactly those rows", async () => {
    const fake = fakeDb(mixedTable());
    const ids = printedReleaseIds((await cli(fake, [])).out)!;
    const { code, out, err } = await cli(fake, ["--release", ...ids]);

    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(out).toEqual(["Released 2 row(s) to FAILED. No Xero call was made.", "released op-b", "released op-a"]);
    expect(fake.failed().sort()).toEqual(["op-a", "op-b"]);
    expect(fake.row("op-claimed")?.status).toBe("PENDING");
  });

  it("refuses --release with no ids, says how to pass them, and writes nothing", async () => {
    const fake = fakeDb(mixedTable());
    const { code, out, err } = await cli(fake, ["--release"]);

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("--release needs the ids of the rows you reviewed");
    expect(err.join("\n")).toContain(`${COMMAND} --release <id> <id> ...`);
    expect(fake.calls).toEqual([]);
  });

  it("refuses ids given without --release", async () => {
    const fake = fakeDb(mixedTable());
    const { code, err } = await cli(fake, ["op-a"]);
    expect(code).toBe(1);
    expect(err[0]).toContain("Row ids are taken only with --release.");
    expect(fake.calls).toEqual([]);
  });

  it("refuses an id-looking flag, naming it, and writes nothing", async () => {
    const fake = fakeDb(mixedTable());
    const { code, err } = await cli(fake, ["--release", "op-a", "--op-b"]);
    expect(code).toBe(1);
    expect(err[0]).toMatch(/^Unknown argument --op-b\. Usage: /);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a release that leaves out a releasable row, naming it, and writes nothing", async () => {
    const fake = fakeDb(mixedTable());
    const { code, out, err } = await cli(fake, ["--release", "op-a"]);

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toContain("not reviewed: op-b can be released now but was not given");
    expect(err.at(-1)).toBe("Run the report again, review what it lists, and use the command it prints.");
    expect(fake.failed()).toEqual([]);
  });

  it("refuses an id no longer releasable, and an unknown id, naming each, and writes nothing", async () => {
    const fake = fakeDb(mixedTable());
    const { code, err } = await cli(fake, ["--release", "op-a", "op-b", "op-claimed", "op-unknown"]);

    expect(code).toBe(1);
    expect(err[0]).toBe("Nothing was released: the rows that can be released now are not the rows you reviewed.");
    expect(err.filter((line) => line.startsWith("not releasable now: "))).toEqual([
      "not releasable now: op-claimed was given but is not an unclaimed, unresolved PENDING row holding no queued request",
      "not releasable now: op-unknown was given but is not an unclaimed, unresolved PENDING row holding no queued request",
    ]);
    expect(fake.calls.some((call) => call.op === "updateMany")).toBe(false);
    expect(fake.failed()).toEqual([]);
  });

  it("treats a repeated id as the one row it names: the reviewed set is compared, and each row is released once", async () => {
    const fake = fakeDb([stuckRow("op-1"), stuckRow("op-2")]);
    const { code, out } = await cli(fake, ["--release", "op-1", "op-2", "op-1"]);
    expect(code).toBe(0);
    expect(out[0]).toBe("Released 2 row(s) to FAILED. No Xero call was made.");
    expect(fake.failed().sort()).toEqual(["op-1", "op-2"]);
  });

  it("says the release was undone when a reviewed row changed while it was being released", async () => {
    const fake = fakeDb([stuckRow("op-1")], {
      beforeUpdate: (rows) => {
        rows[0].manuallyResolvedAt = NOW;
      },
    });
    const { code, out, err } = await cli(fake, ["--release", "op-1"]);

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err[0]).toContain("a reviewed row changed while it was being released, or another release took it, so the release was undone");
    expect(fake.failed()).toEqual([]);
  });

  it("does not swallow a database error from the release", async () => {
    const fake = fakeDb([stuckRow("op-1")], {
      beforeUpdate: () => {
        throw new Error("connection lost");
      },
    });
    await expect(cli(fake, ["--release", "op-1"])).rejects.toThrow("connection lost");
  });
});
