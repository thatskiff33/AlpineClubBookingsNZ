import type { EmailHandoverState, Prisma } from "@prisma/client";

/**
 * The email retry ceiling: the cron replays a `FAILED` row only while
 * `attempts` is below it, and at it the row enters the operator's
 * email-failure review queue. The environment gate writes a body-less blocked
 * row straight to it, a waitlist offer's email reads as exhausted at it, and the
 * waitlist page's "retrying (n/max)" label shows it to the officer, and the
operator's "Try again" (`requeueExhaustedEmailFailure`) hands a row back one
below it.
 *
 * One number for all of them, so a row cannot leave the retry query without
 * entering the review queue (#3035). It lives here, beside the retry selection
 * and free of runtime imports (a type-only Prisma import is erased), so the
 * mailer and a client component can import it without depending on the cron
 * that depends on the mailer.
 */
export const EMAIL_RETRY_MAX_ATTEMPTS = 3;

/**
 * A row a sender or the email retry job has claimed and may have handed to the
 * mail server (#5298, #5569, `INV-INT-043`). Each claim writes this with its
 * own stamp, and every write after the claim is guarded on it at that stamp,
 * so a claim and its guard come from one object and cannot drift.
 */
export const HANDED_OVER = { status: "QUEUED", handoverState: "STARTED" } as const;

/** `EmailLog.attempts`'s default: a row no retry has claimed yet. */
export const FIRST_EMAIL_ATTEMPT = 1;

/**
 * A row recorded and never handed over: `PENDING`, and still at its first
 * attempt. The attempts matter while the previous release is draining: its
 * retry job claims a row the sweep handed back without moving it off
 * `PENDING`, and raises attempts as it does, so neither a sender that stalled
 * nor the sweep may take that row for one nobody has sent.
 */
export const NEVER_HANDED_OVER = { status: "QUEUED", handoverState: "PENDING", attempts: FIRST_EMAIL_ATTEMPT } as const;

/** `NEVER_HANDED_OVER` for a caller that holds the row: nothing of it has gone, and the stranded-email sweep settles it. */
export function isNeverHandedOver(row: { status: string; attempts: number; handoverState: EmailHandoverState | null }): boolean {
  return (
    row.status === NEVER_HANDED_OVER.status &&
    row.handoverState === NEVER_HANDED_OVER.handoverState &&
    row.attempts === NEVER_HANDED_OVER.attempts
  );
}

/**
 * A `FAILED` row exactly as a caller read it: its attempts and both bodies.
 * The guard on the email retry job's pre-send claim (F33, #1885), which adds
 * `handoverState` (ALP-1121), on every write that job makes before its claim
 * (#5569), and on a retirement
 * (`retireReplayableEmailRow`). A row another run claimed, or whose body
 * `releaseUnreceivedAlertCopies` dropped (#4669), matches nothing, so of two
 * writers that read the same row only the first one's write lands.
 */
export function emailRetryClaimWhere(row: {
  id: string;
  attempts: number;
  htmlBody: string | null;
  bookingRetryHtmlBody: string | null;
}): Prisma.EmailLogWhereInput {
  return {
    id: row.id,
    status: "FAILED",
    attempts: row.attempts,
    htmlBody: row.htmlBody,
    bookingRetryHtmlBody: row.bookingRetryHtmlBody,
  };
}

/**
 * How old a stranded `QUEUED` row may be and still be swept up (`handover.ts`).
 * Older ones are left alone: a week-old email is stale news, and flagging months
 * of history at the first run would bury the review queue.
 */
export const STRANDED_QUEUED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * THE rule for "an earlier copy of this email may already have arrived"
 * (`INV-INT-043`, ALP-1141), whatever the row's status says of the last one.
 * The stranded-email sweep sets the mark; stopping a second copy leaves it.
 */
export function firstCopyMayHaveArrived(row: { handoverState: EmailHandoverState | null }): boolean {
  return row.handoverState === "UNCONFIRMED";
}

/**
 * #5298 (INV-INT-043): a `FAILED` row the stranded-email sweep flagged as
 * possibly delivered, still waiting for an officer. An officer's Try again
 * hands it back below the ceiling, where it is an ordinary retry; if that
 * retry fails, it is flagged again (ALP-1121), since the first copy may still
 * have arrived.
 */
export function isUnconfirmedDeliveryAwaitingOfficer(row: {
  attempts: number;
  handoverState: EmailHandoverState | null;
}): boolean {
  return firstCopyMayHaveArrived(row) && row.attempts >= EMAIL_RETRY_MAX_ATTEMPTS;
}

/**
 * The email retry cron replays a `FAILED` row only while it holds a body in one
 * of these columns (`retryFailedEmails`'s selection), and nothing it writes once
 * it has claimed a row drops that body.
 *
 * So among one attempt's rows, which all start at `attempts: 1`, a row past its
 * first attempt that still holds a body is one the cron claimed. A row written
 * straight to the retry ceiling WITHOUT a body - the environment gate's record
 * of a fault on a message that keeps none - is not one, and must not be read as
 * one (`caller-retried-alert.ts`, #4669).
 */
export const RETAINS_REPLAYABLE_EMAIL_BODY = {
  OR: [{ htmlBody: { not: null } }, { bookingRetryHtmlBody: { not: null } }],
} satisfies Prisma.EmailLogWhereInput;

/**
 * #5433 review (`INV-SSOT`): THE RULE for "the email retry cron can still
 * replay this row": `FAILED`, below the attempt ceiling, and a body kept to
 * replay. In two forms over one set of constants: the filter the cron selects
 * with (beside its backoff, which is when, not whether), and the predicate a
 * caller holding a row applies (the waitlist offer email's state, its admin
 * page). `retry-selection.test.ts` holds the two to the same answers.
 */
export const REPLAYABLE_FAILED_EMAIL_WHERE = {
  status: "FAILED",
  attempts: { lt: EMAIL_RETRY_MAX_ATTEMPTS },
  ...RETAINS_REPLAYABLE_EMAIL_BODY,
} satisfies Prisma.EmailLogWhereInput;

export function isReplayableFailedEmail(row: {
  status: string;
  attempts: number;
  htmlBody: string | null;
  bookingRetryHtmlBody: string | null;
}): boolean {
  return (
    row.status === "FAILED" &&
    row.attempts < EMAIL_RETRY_MAX_ATTEMPTS &&
    (row.htmlBody !== null || row.bookingRetryHtmlBody !== null)
  );
}

/**
 * How long the email retry cron waits after a row's last attempt before it
 * selects the row again. The operator's "Try again" on an exhausted failure
 * (`requeueExhaustedEmailFailure`) dates the row back past it, so the next run
 * admits the row; both read this one value so they cannot drift apart.
 */
export const EMAIL_RETRY_BACKOFF_MS = 15 * 60 * 1000;
