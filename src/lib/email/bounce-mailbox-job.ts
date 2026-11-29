import type { BounceMailboxCheckOutcome } from "@prisma/client";

import logger from "@/lib/logger";
import {
  recordBounceMailboxCheck,
  resolveBounceMailboxConnection,
  type BounceMailboxConnection,
} from "./bounce-mailbox-config";
import {
  BounceMailboxOpenError,
  openBounceMailbox,
  type BounceMailboxSession,
  type OpenBounceMailbox,
} from "./bounce-mailbox-reader";
import { applyMailboxBounce } from "./mailbox-bounce-feedback";

/**
 * #5517: THE BOUNCE MAILBOX JOB, every 30 minutes (`instrumentation.node.ts`,
 * `INV-INT-045`). Reads the club's bounce mailbox, read-only, from where the
 * last run stopped, and hands each delivery status notification to the
 * mailbox adapter (`mailbox-bounce-feedback.ts`), which decides what it
 * changes.
 *
 * - No mailbox named, or no password: SKIPPED, with no connection made.
 * - Bounded per run: `BOUNCE_MAILBOX_RUN_LIMITS` messages, bytes of each and
 *   minutes; the rest wait, still unread by the job, for the next run.
 * - Where it got to (the folder's UIDVALIDITY and the last UID it finished)
 *   is saved even when the run fails part-way, so a message is read again
 *   only if its own handling did not finish. A message read again changes
 *   nothing the second time (the adapter's rule), so a lost position, or a
 *   folder whose UIDVALIDITY changed, costs only a re-read.
 * - A mailbox that cannot be reached, signed in to or opened records why on
 *   the settings row, for the admin screen, and fails the run, so the cron
 *   health page shows it. No server text, address or password is logged.
 */

export const BOUNCE_MAILBOX_JOB_NAME = "bounce-mailbox";

export const BOUNCE_MAILBOX_RUN_LIMITS = {
  maxMessages: 200,
  /** A DSN's report part comes first; the returned headers follow within this, attachments of the original rarely matter. */
  maxSourceBytes: 256 * 1024,
  budgetMs: 2 * 60 * 1000,
} as const;

export type BounceMailboxRunSummary = {
  messagesRead: number;
  deliveryReports: number;
  bouncesApplied: number;
  emailsMarked: number;
  reportsNamingNoEmail: number;
  /** Messages left for the next run because a limit was reached. */
  stoppedEarly: boolean;
};

export type BounceMailboxJobResult =
  | { status: "SKIPPED"; reason: "no-mailbox" }
  | ({ status: "SUCCESS" } & BounceMailboxRunSummary);

/** A failed run, carrying what it managed for the cron-run record (`resultSummary`). */
export class BounceMailboxRunError extends Error {
  constructor(
    readonly outcome: Exclude<BounceMailboxCheckOutcome, "OK">,
    readonly resultSummary: Record<string, unknown>,
  ) {
    super(`The bounce mailbox check failed: ${outcome}`);
    this.name = "BounceMailboxRunError";
  }
}

type JobDeps = {
  open: OpenBounceMailbox;
  now: () => Date;
  /** Time since the run began; `performance.now()` based unless a test supplies one. */
  elapsedMs?: () => number;
};

function elapsedSince(): () => number {
  const started = performance.now();
  return () => performance.now() - started;
}

async function readNewMessages(
  session: BounceMailboxSession,
  startAfter: bigint,
  now: Date,
  elapsedMs: () => number,
  progress: { lastSeenUid: bigint; summary: BounceMailboxRunSummary },
): Promise<void> {
  const uids = await session.uidsAfter(startAfter, BOUNCE_MAILBOX_RUN_LIMITS.maxMessages);
  progress.summary.stoppedEarly = uids.length === BOUNCE_MAILBOX_RUN_LIMITS.maxMessages;
  const reports = await session.deliveryReports(uids);
  for (const uid of uids) {
    if (elapsedMs() > BOUNCE_MAILBOX_RUN_LIMITS.budgetMs) {
      progress.summary.stoppedEarly = true;
      return;
    }
    if (reports.has(uid)) {
      const raw = await session.source(uid, BOUNCE_MAILBOX_RUN_LIMITS.maxSourceBytes);
      if (raw) {
        progress.summary.deliveryReports++;
        const result = await applyMailboxBounce(raw, now);
        if (result.outcome === "applied") progress.summary.bouncesApplied++;
        if (result.outcome === "names-no-email") progress.summary.reportsNamingNoEmail++;
        progress.summary.emailsMarked += result.emailLogsMarked;
      }
    }
    progress.summary.messagesRead++;
    progress.lastSeenUid = uid;
  }
}

async function checkMailbox(connection: BounceMailboxConnection, deps: JobDeps): Promise<BounceMailboxJobResult> {
  const now = deps.now();
  const elapsedMs = deps.elapsedMs ?? elapsedSince();
  const record = (outcome: BounceMailboxCheckOutcome, bouncesApplied: number | null, position?: { uidValidity: bigint; lastSeenUid: bigint }) =>
    recordBounceMailboxCheck({ mailbox: connection, checkedAt: now, outcome, bouncesApplied, position });

  let session: BounceMailboxSession;
  try {
    session = await deps.open(connection);
  } catch (error) {
    const outcome = error instanceof BounceMailboxOpenError ? error.outcome : "FAILED";
    await record(outcome, null);
    throw new BounceMailboxRunError(outcome, { outcome });
  }

  // The saved position counts only in the folder generation it was saved in.
  const samePositionSpace = connection.uidValidity !== null && connection.uidValidity === session.uidValidity;
  const startAfter = samePositionSpace && connection.lastSeenUid !== null ? connection.lastSeenUid : 0n;
  const progress = {
    lastSeenUid: startAfter,
    summary: { messagesRead: 0, deliveryReports: 0, bouncesApplied: 0, emailsMarked: 0, reportsNamingNoEmail: 0, stoppedEarly: false },
  };
  try {
    await readNewMessages(session, startAfter, now, elapsedMs, progress);
  } catch (error) {
    await record("FAILED", progress.summary.bouncesApplied, { uidValidity: session.uidValidity, lastSeenUid: progress.lastSeenUid });
    logger.error(
      { job: BOUNCE_MAILBOX_JOB_NAME, err: error instanceof Error ? error.name : "unknown", ...progress.summary },
      "The bounce mailbox check stopped part-way; it carries on from the last message it finished next run (#5517)",
    );
    throw new BounceMailboxRunError("FAILED", { outcome: "FAILED", ...progress.summary });
  } finally {
    await session.close();
  }

  await record("OK", progress.summary.bouncesApplied, { uidValidity: session.uidValidity, lastSeenUid: progress.lastSeenUid });
  return { status: "SUCCESS", ...progress.summary };
}

export async function runBounceMailboxJob(deps?: Partial<JobDeps>): Promise<BounceMailboxJobResult> {
  const resolved: JobDeps = {
    open: deps?.open ?? openBounceMailbox,
    now: deps?.now ?? (() => new Date()),
    elapsedMs: deps?.elapsedMs,
  };
  const resolution = await resolveBounceMailboxConnection();
  if (resolution.state === "not-configured") return { status: "SKIPPED", reason: "no-mailbox" };
  if (resolution.state === "password-unreadable") {
    // The key it was stored under changed: only an admin re-entering it helps.
    await recordBounceMailboxCheck({ mailbox: resolution.mailbox, checkedAt: resolved.now(), outcome: "SIGN_IN_FAILED", bouncesApplied: null });
    throw new BounceMailboxRunError("SIGN_IN_FAILED", { outcome: "SIGN_IN_FAILED", reason: "password-unreadable" });
  }
  return checkMailbox(resolution.connection, resolved);
}
