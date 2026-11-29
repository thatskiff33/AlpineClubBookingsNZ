import type { BounceMailboxCheckOutcome } from "@prisma/client";

import logger from "@/lib/logger";
import {
  recordBounceMailboxCheck,
  resolveBounceMailboxConnection,
  type BounceMailboxConnection,
  type BounceMailboxReadProgress,
} from "./bounce-mailbox-config";
import {
  BounceMailboxOpenError,
  openBounceMailbox,
  type BounceMailboxSession,
  type OpenBounceMailbox,
} from "./bounce-mailbox-reader";
import { applyMailboxBounce, mailboxBounceWindowStart } from "./mailbox-bounce-feedback";

/**
 * #5517: THE BOUNCE MAILBOX JOB, every 30 minutes (`instrumentation.node.ts`,
 * `INV-INT-046`). Reads the club's bounce mailbox from where the last run
 * stopped, and hands each delivery status notification to the mailbox adapter
 * (`mailbox-bounce-feedback.ts`), which decides what it changes.
 *
 * - Every message is one of two things (owner decisions, 29 Nov 2026). A
 *   BOUNCE REPORT, a delivery status notification that reports a failure, is
 *   marked as read in the mailbox once it has been handled, whether or not it
 *   named an email the app sent. ANYTHING ELSE, ordinary mail and a
 *   notification that reports no failure alike, is left exactly as it was and
 *   counted; only that count is kept, never who sent it or what it said.
 * - A server that will not set the read flag (the mailbox user may not) does
 *   not fail the run: the bounce still counted, and the run says how many
 *   reports it could not mark.
 * - No mailbox named, or no password: SKIPPED, with no connection made.
 * - Bounded per run: `BOUNCE_MAILBOX_RUN_LIMITS` messages, bytes of each and
 *   minutes, and only mail from the matching window; the rest wait, still
 *   unread by the job, for the next run.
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
  /**
   * How much of one report is read. Its human-readable part comes first and is
   * normally short; one past this is read as no report (a stated limit). The
   * returned headers come after the status part, before any attachment.
   */
  maxSourceBytes: 256 * 1024,
  /** Checked between messages: the rest wait for the next run. */
  budgetMs: 2 * 60 * 1000,
  /** After this the reader closes the connection, whatever is in flight, so a trickling server cannot hold the job. */
  sessionDeadlineMs: 3 * 60 * 1000,
} as const;


export type BounceMailboxRunSummary = {
  messagesRead: number;
  deliveryReports: number;
  bouncesApplied: number;
  emailsMarked: number;
  reportsNamingNoEmail: number;
  /** Messages that were not bounce reports: left untouched, and only counted. */
  nonBounceMessages: number;
  /** Bounce reports handled that the server would not mark as read. */
  reportsNotMarkedRead: number;
  /** Messages left for the next run because a limit was reached. */
  stoppedEarly: boolean;
};

export type BounceMailboxJobResult =
  | { status: "SKIPPED"; reason: "no-mailbox" }
  | ({ status: "SUCCESS" } & BounceMailboxRunSummary);

/** A failed run; its message, recorded on the cron run, names the outcome. */
export class BounceMailboxRunError extends Error {
  constructor(readonly outcome: Exclude<BounceMailboxCheckOutcome, "OK">) {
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
  // Mail older than the matching window cannot be about an email it matches,
  // so it is not listed: a first read of a busy mailbox starts there.
  const since = mailboxBounceWindowStart(now);
  const uids = await session.uidsAfter(startAfter, BOUNCE_MAILBOX_RUN_LIMITS.maxMessages, since);
  progress.summary.stoppedEarly = uids.length === BOUNCE_MAILBOX_RUN_LIMITS.maxMessages;
  const reports = await session.deliveryReports(uids);
  for (const uid of uids) {
    if (elapsedMs() > BOUNCE_MAILBOX_RUN_LIMITS.budgetMs) {
      progress.summary.stoppedEarly = true;
      return;
    }
    if (!reports.has(uid)) {
      progress.summary.nonBounceMessages++;
    } else {
      const raw = await session.source(uid, BOUNCE_MAILBOX_RUN_LIMITS.maxSourceBytes);
      // A message gone since it was listed is neither kind: nothing to count.
      if (raw) {
        progress.summary.deliveryReports++;
        const result = await applyMailboxBounce(raw, now);
        if (result.outcome === "not-a-bounce") {
          progress.summary.nonBounceMessages++;
        } else {
          if (result.outcome === "applied") progress.summary.bouncesApplied++;
          if (result.outcome === "names-no-email") progress.summary.reportsNamingNoEmail++;
          progress.summary.emailsMarked += result.emailLogsMarked;
          // After its handling is saved and before the position moves past it:
          // a run that dies here reads the report again, changes nothing, and
          // marks it then.
          if (!(await session.markSeen(uid))) progress.summary.reportsNotMarkedRead++;
        }
      }
    }
    progress.summary.messagesRead++;
    progress.lastSeenUid = uid;
  }
}

async function checkMailbox(connection: BounceMailboxConnection, deps: JobDeps): Promise<BounceMailboxJobResult> {
  const now = deps.now();
  const elapsedMs = deps.elapsedMs ?? elapsedSince();
  const record = (outcome: BounceMailboxCheckOutcome, bouncesApplied: number | null, progress?: BounceMailboxReadProgress) =>
    recordBounceMailboxCheck({ mailbox: connection, checkedAt: now, outcome, bouncesApplied, progress });

  let session: BounceMailboxSession;
  try {
    session = await deps.open(connection, { sessionDeadlineMs: BOUNCE_MAILBOX_RUN_LIMITS.sessionDeadlineMs });
  } catch (error) {
    const outcome = error instanceof BounceMailboxOpenError ? error.outcome : "FAILED";
    await record(outcome, null);
    throw new BounceMailboxRunError(outcome);
  }

  // The saved position counts only in the folder generation it was saved in.
  const samePositionSpace = connection.uidValidity !== null && connection.uidValidity === session.uidValidity;
  const startAfter = samePositionSpace && connection.lastSeenUid !== null ? connection.lastSeenUid : 0n;
  const progress = {
    lastSeenUid: startAfter,
    summary: {
      messagesRead: 0,
      deliveryReports: 0,
      bouncesApplied: 0,
      emailsMarked: 0,
      reportsNamingNoEmail: 0,
      nonBounceMessages: 0,
      reportsNotMarkedRead: 0,
      stoppedEarly: false,
    },
  };
  /** How far this run got, claimed on the position it started from. */
  const readSoFar = (): BounceMailboxReadProgress => ({
    from: { uidValidity: connection.uidValidity, lastSeenUid: connection.lastSeenUid },
    uidValidity: session.uidValidity,
    lastSeenUid: progress.lastSeenUid,
    nonBounceMessages: progress.summary.nonBounceMessages,
  });
  try {
    await readNewMessages(session, startAfter, now, elapsedMs, progress);
  } catch (error) {
    await record("FAILED", progress.summary.bouncesApplied, readSoFar());
    logger.error(
      { job: BOUNCE_MAILBOX_JOB_NAME, err: error instanceof Error ? error.name : "unknown", ...progress.summary },
      "The bounce mailbox check stopped part-way; it carries on from the last message it finished next run (#5517)",
    );
    throw new BounceMailboxRunError("FAILED");
  } finally {
    if (progress.summary.reportsNotMarkedRead > 0) {
      logger.warn(
        { job: BOUNCE_MAILBOX_JOB_NAME, reportsNotMarkedRead: progress.summary.reportsNotMarkedRead },
        "The bounce mailbox would not mark bounce reports as read; its user needs permission to set flags. The bounces still counted (#5517)",
      );
    }
    await session.close();
  }

  await record("OK", progress.summary.bouncesApplied, readSoFar());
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
    throw new BounceMailboxRunError("SIGN_IN_FAILED");
  }
  return checkMailbox(resolution.connection, resolved);
}
