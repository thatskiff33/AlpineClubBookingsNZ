/**
 * #5228: THE OUTBOX ROWS A GIVE-BACK LEFT STUCK ON PENDING, AND THEIR RELEASE.
 *
 * Before #5228 a pre-HTTP cooldown refusal returned a queued Xero row to
 * PENDING still holding the execution request its handler had saved over the
 * queued one. The outbox claims from the immutable `queueType` column now, but
 * a row whose request names no queue type is not sent from a guess: the scan
 * leaves it out, the run counts it (`unclaimableRequest`, a cron warning), and
 * it is listed here.
 *
 * `findStuckQueuedRequestRows` only reads. `releaseReviewedStuckQueuedRequestRows`
 * moves the rows the owner reviewed, named by id, from PENDING to FAILED, so an
 * officer sees each and Retry replays it from what it holds (`INV-INT-025`).
 *
 * THE RELEASE TAKES THE REVIEWED IDS, AND ONLY THEM (#5368; engineering
 * decision of 22 Nov 2026). In one transaction it reads the releasable rows
 * (stuck, never claimed: `startedAt` null) and refuses, writing nothing, when
 * that set differs from the ids given in either direction: a row stranded
 * since the review (an old build in a blue-green overlap) is never released
 * unreviewed, and a reviewed row no longer stuck is named. When they match it
 * writes once, an `updateMany` limited to those ids and guarded on everything
 * read - outbound, PENDING, never claimed, unresolved, the same queue type and
 * the same stored request - and rolls the transaction back unless every row
 * was written, so a row an outbox pass, a cancel, a restate or a resolve
 * changed after the read leaves the whole release undone. A row stranded after
 * the read is not one of the ids, so the write cannot touch it. Nothing else on
 * a row is touched: its request, response, Xero ids, correlation and
 * idempotency keys stay, so Retry still answers to the same document and key.
 * Nothing calls Xero.
 *
 * Whether such a row ever reached Xero is not inferred from its request: a
 * pre-HTTP refusal is how it got here, but the message tells the officer to
 * check Xero before Retry, as for any FAILED row.
 *
 * Runbook (owner-only on a live site): docs/MAINTENANCE.md, "Release Xero
 * outbox rows stuck without a queued request (#5228)". No advisory lock: every
 * counterpart writer is a status-guarded compare-and-set on the same row
 * (`docs/CONCURRENCY_AND_LOCKING.md`).
 */
import { Prisma, type PrismaClient } from "@prisma/client";

import { XERO_STUCK_QUEUED_REQUEST_RELEASED_CODE } from "@/lib/xero-operation-error-codes";
import { sameStoredRequest } from "@/lib/xero-outbox-pending-request";
import { XERO_OUTBOX_QUEUE_TYPES } from "@/lib/xero-operation-outbox-payload";

type OperationStore = Pick<Prisma.TransactionClient, "xeroSyncOperation">;

/** The PENDING rows the outbox scan reads (`processQueuedXeroOutboxOperations`), before its spacing filters. */
export const OUTBOX_PENDING_WHERE = {
  direction: "OUTBOUND",
  status: "PENDING",
  queueType: { in: [...XERO_OUTBOX_QUEUE_TYPES] },
} satisfies Prisma.XeroSyncOperationWhereInput;

/**
 * A stored request that names no queue type - no request, or no `queueType`
 * key, or a null one: the execution request a give-back left before #5228.
 * The ONE definition of a stuck row (`INV-SSOT`): the outbox scan excludes it
 * (`NOT`, its exact complement, NULL-safe), so such rows never fill a batch
 * ahead of the work behind them; the count, the report and the release select
 * by it. A request naming a queue type is the scan's to claim, and one it
 * cannot read there fails visibly.
 */
export const NAMES_NO_QUEUE_TYPE = {
  requestPayload: { path: ["queueType"], equals: Prisma.AnyNull },
} satisfies Prisma.XeroSyncOperationWhereInput;

/** Stuck: left out of every scan and not resolved by an officer, whose resolve makes it done (`INV-INT-025`). */
const STUCK_WHERE = { ...OUTBOX_PENDING_WHERE, manuallyResolvedAt: null, ...NAMES_NO_QUEUE_TYPE } satisfies Prisma.XeroSyncOperationWhereInput;

/**
 * Releasable: stuck, and never claimed. The ONE definition (`INV-SSOT`): the
 * release selects and guards by it, and the report marks its rows by the same
 * filter, so the command the report prints is one the release accepts.
 */
const RELEASABLE_WHERE = { ...STUCK_WHERE, startedAt: null } satisfies Prisma.XeroSyncOperationWhereInput;

/**
 * The one order stuck rows are read in: oldest first, then id. The report lists
 * them this way and the release answers in the same order (`INV-SSOT`, #5742).
 */
const STUCK_ROW_ORDER = [{ createdAt: "asc" }, { id: "asc" }] satisfies Prisma.XeroSyncOperationOrderByWithRelationInput[];

export interface StuckQueuedRequestRow {
  id: string;
  queueType: string;
  localModel: string | null;
  localId: string | null;
  createdAt: Date;
  /** Matched by `RELEASABLE_WHERE` (never claimed): what `--release` can move. A claimed one is left to an officer. */
  releasable: boolean;
}

export const STUCK_QUEUED_REQUEST_RELEASE_MESSAGE =
  "Released from the outbox queue: its stored request was not one the outbox could send, so it was never sent from the queue. Check Xero for the document before you retry it.";

/** How many rows the outbox passes over for ever: its `unclaimableRequest`, and the cron run's warning. */
export function countStuckQueuedRequestRows(db: OperationStore): Promise<number> {
  return db.xeroSyncOperation.count({ where: STUCK_WHERE });
}

/**
 * Read-only: every stuck row, oldest first, each marked by whether
 * `RELEASABLE_WHERE` matches it. Two reads, so a row can change between them;
 * the release re-reads and compares inside its own transaction regardless.
 */
export async function findStuckQueuedRequestRows(db: OperationStore): Promise<StuckQueuedRequestRow[]> {
  const rows = await db.xeroSyncOperation.findMany({
    where: STUCK_WHERE,
    select: { id: true, queueType: true, localModel: true, localId: true, createdAt: true },
    orderBy: STUCK_ROW_ORDER,
  });
  const releasable = new Set(
    (await db.xeroSyncOperation.findMany({ where: RELEASABLE_WHERE, select: { id: true } })).map((row) => row.id),
  );
  return rows.flatMap((row) => (row.queueType ? [{ ...row, queueType: row.queueType, releasable: releasable.has(row.id) }] : []));
}

export type StuckQueuedRequestRelease =
  | { released: string[] }
  /** The releasable rows found are not the ids given: nothing was written. */
  | { refused: "list-differs"; unreviewed: string[]; noLongerReleasable: string[] }
  /** A reviewed row changed between the read and the write: the transaction was rolled back. */
  | { refused: "changed-during-release" };

/** Thrown inside the release's transaction to roll it back. */
class ReleaseLostARow extends Error {}

/**
 * PENDING -> FAILED for exactly `reviewedIds`, and only while they are exactly
 * the releasable rows: all of them in one transaction, or none.
 */
export async function releaseReviewedStuckQueuedRequestRows(
  db: Pick<PrismaClient, "$transaction">,
  reviewedIds: readonly string[],
  now: Date,
): Promise<StuckQueuedRequestRelease> {
  const reviewed = new Set(reviewedIds);
  try {
    return await db.$transaction(async (tx) => {
      // Read in the report's order (oldest first, then id), so the ids answered
      // and the lines the command prints come out the same every time (#5742).
      const rows = await tx.xeroSyncOperation.findMany({
        where: RELEASABLE_WHERE,
        select: { id: true, queueType: true, requestPayload: true },
        orderBy: STUCK_ROW_ORDER,
      });
      const found = new Set(rows.map((row) => row.id));
      const unreviewed = rows.filter((row) => !reviewed.has(row.id)).map((row) => row.id);
      const noLongerReleasable = [...reviewed].filter((id) => !found.has(id));
      if (unreviewed.length > 0 || noLongerReleasable.length > 0) {
        return { refused: "list-differs" as const, unreviewed, noLongerReleasable };
      }
      if (rows.length === 0) return { released: [] };
      const written = await tx.xeroSyncOperation.updateMany({
        where: {
          ...RELEASABLE_WHERE,
          OR: rows.map((row) => ({ id: row.id, queueType: row.queueType, AND: [{ requestPayload: sameStoredRequest(row.requestPayload) }] })),
        },
        data: {
          status: "FAILED",
          completedAt: now,
          lastErrorCode: XERO_STUCK_QUEUED_REQUEST_RELEASED_CODE,
          lastErrorMessage: STUCK_QUEUED_REQUEST_RELEASE_MESSAGE,
        },
      });
      if (written.count !== rows.length) throw new ReleaseLostARow();
      return { released: rows.map((row) => row.id) };
    });
  } catch (error) {
    if (error instanceof ReleaseLostARow) return { refused: "changed-during-release" };
    throw error;
  }
}

const COMMAND = "pnpm run xero:stuck-queued-report";

/** The command that releases exactly `ids`: what the report prints and `--release` accepts. */
function releaseCommand(ids: readonly string[]): string {
  return `${COMMAND} --release ${ids.join(" ")}`;
}

const ID_PLACEHOLDERS = ["<id>", "<id>", "..."];
const USAGE = `Usage: ${COMMAND} [--release ${ID_PLACEHOLDERS.join(" ")}]`;

/**
 * The command line (`scripts/xero-stuck-queued-request-report.ts`): the list by
 * default, ending with the exact `--release` command for the releasable rows;
 * `--release <id> ...` then releases exactly those ids, or refuses and names
 * what differs. Exit 0 done, 1 a refused argument or release. Output names rows
 * and the records they belong to, so it stays off public channels.
 */
export async function runStuckQueuedRequestReportCli(
  argv: readonly string[],
  io: { db: OperationStore & Pick<PrismaClient, "$transaction">; now: () => Date; out: (text: string) => void; err: (text: string) => void },
): Promise<number> {
  const release = argv.includes("--release");
  const unknown = argv.find((arg) => arg !== "--release" && arg.startsWith("-"));
  if (unknown !== undefined) {
    io.err(`Unknown argument ${unknown}. ${USAGE}`);
    return 1;
  }
  const ids = argv.filter((arg) => arg !== "--release");
  if (!release && ids.length > 0) {
    io.err(`Row ids are taken only with --release. ${USAGE}`);
    return 1;
  }
  if (release) {
    if (ids.length === 0) {
      io.err(
        `Nothing was changed: --release needs the ids of the rows you reviewed. Run the report without --release, check each row, then copy the command it prints: ${releaseCommand(ID_PLACEHOLDERS)}`,
      );
      return 1;
    }
    return releaseReviewed(ids, io);
  }

  const rows = await findStuckQueuedRequestRows(io.db);
  io.out(`${rows.length} PENDING Xero outbox row(s) hold no request the outbox can send.`);
  for (const row of rows) {
    const claimed = row.releasable ? "" : "  claimed by a run: not released by this command";
    io.out(`${row.id}  ${row.queueType}  ${row.localModel ?? "-"}:${row.localId ?? "-"}  created ${row.createdAt.toISOString()}${claimed}`);
  }
  const releasable = rows.filter((row) => row.releasable).map((row) => row.id);
  if (rows.length > 0) io.out("Nothing was changed.");
  if (releasable.length > 0) {
    io.out("To move exactly these rows to FAILED for an officer's Retry, once you have reviewed them, run:");
    io.out(releaseCommand(releasable));
  }
  return 0;
}

async function releaseReviewed(ids: readonly string[], io: Parameters<typeof runStuckQueuedRequestReportCli>[1]): Promise<number> {
  const outcome = await releaseReviewedStuckQueuedRequestRows(io.db, ids, io.now());
  if ("released" in outcome) {
    io.out(`Released ${outcome.released.length} row(s) to FAILED. No Xero call was made.`);
    for (const id of outcome.released) io.out(`released ${id}`);
    return 0;
  }
  if (outcome.refused === "list-differs") {
    io.err("Nothing was released: the rows that can be released now are not the rows you reviewed.");
    for (const id of outcome.unreviewed) io.err(`not reviewed: ${id} can be released now but was not given`);
    // The words of RELEASABLE_WHERE: stuck (STUCK_WHERE) and never claimed. Also an id that never existed.
    for (const id of outcome.noLongerReleasable) io.err(`not releasable now: ${id} was given but is not an unclaimed, unresolved PENDING row holding no queued request`);
  } else {
    io.err("Nothing was released: a reviewed row changed while it was being released, or another release took it, so the release was undone.");
  }
  io.err("Run the report again, review what it lists, and use the command it prints.");
  return 1;
}
