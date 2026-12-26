/**
 * #5433: WHETHER A MEMBER WAS TOLD, read from a keyed email's own `EmailLog`
 * row. An owed notice sends with an event key, so its email has at most one
 * row, at a known id (`durableEmailLogId`), and that row's status is the
 * answer, never the fact that a send returned: the email core returns without
 * throwing for a suppressed address (`BOUNCED`), a fail-closed "No emails"
 * read or an environment fault (`FAILED`), and an empty or placeholder
 * address (no row at all).
 *
 * One rule for every template that asks it (`INV-SSOT-001`): the waitlist
 * offer (`waitlist-offer-email-state.ts`, which adds what only an offer has)
 * and the paid booking confirmation (`paid-booking-confirmation-notice.ts`).
 *
 * - `sent`: `SENT`;
 * - `unconfirmed`: it may already have arrived, and nobody can say
 *   (`INV-INT-043`). `QUEUED` on its first attempt (the stated
 *   crash-during-the-provider-call limit: the provider may have it), or a row
 *   the stranded-email sweep has since flagged `UNCONFIRMED` (#5298). Nothing
 *   that then happens to a SECOND copy takes that back: an officer's Try again
 *   that fails (ALP-1121), that the booking's "No emails" withholds or that a
 *   blocked address stops (ALP-1141) leaves the first copy as likely to have
 *   arrived as before. Told, so nobody is told that nothing reached the member,
 *   but never reported as sent;
 * - `withheld`: held back by design, the booking's "No emails" or a
 *   non-production copy. Told, for every decision but the admin waitlist page,
 *   which still shows a live offer nobody was told about;
 * - `retrying`: the email retry cron holds it: `FAILED` and replayable
 *   (`isReplayableFailedEmail`), including an `unconfirmed` one an officer's
 *   Try again requeued, or `QUEUED` past its first attempt and
 *   claimed within `replayInFlightWindowMs()` (the cron claims a row as
 *   `QUEUED` while it replays it; the window is the longest a replay can still
 *   be sending, from the transport timeouts). An older such row is left
 *   `QUEUED` by a replay whose `SENT` write failed after the provider accepted
 *   it, or that died mid-send, until the stranded-email sweep flags it
 *   (`INV-INT-043`); it reads as `unconfirmed`, the same stated limit as a
 *   first attempt (round 3, item 1). A template whose body
 *   is never kept (`booking-confirmed`) is never replayed, so never `retrying`;
 * - `undeliverable`: `FAILED` with nothing left to replay it, or `BOUNCED`
 *   (refused for a suppressed address, or a bounce the mail provider reported
 *   for this very email after `SENT`; since #5469 a complaint marks no row, and
 *   a report about another email to the address leaves this row as it was).
 *   A report that names the row's own message clears `UNCONFIRMED`. A row cut
 *   off mid-send normally stored no message id, so a report about that first
 *   copy names no row and leaves the mark.
 *   An `undeliverable` email cannot be sent again under the same key;
 * - `not-sent`: no row.
 * Told means `sent`, `unconfirmed` or `withheld`, and nothing else. A row an
 * officer's Try again requeued is `retrying` by its state, which says to wait
 * for the retry cron, and told by `isKeyedEmailRowTold`, which asks only
 * whether the member may have been told.
 */
import { EmailLogStatus, type EmailHandoverState } from "@prisma/client";

import { replayInFlightWindowMs } from "@/lib/email/replay-in-flight";
import { firstCopyMayHaveArrived, isReplayableFailedEmail } from "@/lib/email/retry-selection";
import { prisma } from "@/lib/prisma";

export type KeyedEmailState = "sent" | "unconfirmed" | "withheld" | "retrying" | "undeliverable" | "not-sent";

/** What a row's status alone says; a `FAILED` row still needs its bodies to tell replayable from not. */
type StatusReading = "sent" | "unconfirmed" | "withheld" | "replaying" | "failed" | "undeliverable";

/**
 * The fields of a keyed email's row the told rule needs. All required, so a
 * read that leaves one out does not compile (ALP-1124): without
 * `handoverState` an email that may have arrived reads as one never sent.
 */
export type KeyedEmailRowStatus = {
  status: EmailLogStatus;
  attempts: number;
  lastAttemptAt: Date;
  handoverState: EmailHandoverState | null;
};

function readStatus(row: KeyedEmailRowStatus, now: Date): StatusReading {
  const { status, attempts, lastAttemptAt } = row;
  switch (status) {
    case EmailLogStatus.SENT:
      return "sent";
    case EmailLogStatus.QUEUED:
      return attempts > 1 && now.getTime() - lastAttemptAt.getTime() < replayInFlightWindowMs() ? "replaying" : "unconfirmed";
    // The rest say what became of the last copy; the mark is about the first.
    case EmailLogStatus.SKIPPED_NO_EMAILS:
    case EmailLogStatus.SKIPPED_NON_PRODUCTION:
      return firstCopyMayHaveArrived(row) ? "unconfirmed" : "withheld";
    case EmailLogStatus.FAILED:
      return firstCopyMayHaveArrived(row) ? "unconfirmed" : "failed";
    case EmailLogStatus.BOUNCED:
      return firstCopyMayHaveArrived(row) ? "unconfirmed" : "undeliverable";
    default: {
      // A status added later fails to compile here until it is classified.
      const unclassified: never = status;
      return unclassified;
    }
  }
}

const isTold = (reading: StatusReading | KeyedEmailState) => reading === "sent" || reading === "unconfirmed" || reading === "withheld";

/** Whether a row says the member was, or may have been, told: its status and hand-over alone decide. */
export function isKeyedEmailRowTold(row: KeyedEmailRowStatus, now: Date = new Date()): boolean {
  return isTold(readStatus(row, now));
}

/** A row's full state, or `not-sent` for none. */
export function keyedEmailRowState(
  row: (KeyedEmailRowStatus & { htmlBody: string | null; bookingRetryHtmlBody: string | null }) | null,
  now: Date = new Date(),
): KeyedEmailState {
  if (!row) return "not-sent";
  const reading = readStatus(row, now);
  switch (reading) {
    case "sent":
    case "withheld":
    case "undeliverable":
      return reading;
    case "replaying":
      return "retrying";
    case "unconfirmed":
      return isReplayableFailedEmail(row) ? "retrying" : "unconfirmed";
    case "failed":
      return isReplayableFailedEmail(row) ? "retrying" : "undeliverable";
  }
}

export const isToldKeyedEmailState = (state: KeyedEmailState): state is Extract<KeyedEmailState, "sent" | "unconfirmed" | "withheld"> => isTold(state);

/** The columns `isKeyedEmailRowTold` reads: no bodies, so a transaction can read many rows. */
export const KEYED_EMAIL_STATUS_SELECT = {
  status: true,
  attempts: true,
  lastAttemptAt: true,
  handoverState: true,
} as const satisfies Record<keyof KeyedEmailRowStatus, true>;

/** The columns `keyedEmailRowState` reads. */
export const KEYED_EMAIL_ROW_SELECT = {
  ...KEYED_EMAIL_STATUS_SELECT,
  htmlBody: true,
  bookingRetryHtmlBody: true,
} as const;

/** The state of the keyed email at `emailLogId`, read outside any transaction. */
export async function readKeyedEmailState(emailLogId: string): Promise<KeyedEmailState> {
  const row = await prisma.emailLog.findUnique({ where: { id: emailLogId }, select: KEYED_EMAIL_ROW_SELECT });
  return keyedEmailRowState(row);
}

/** `isKeyedEmailRowTold` for the keyed email at `emailLogId`; false for no row. */
export async function readKeyedEmailTold(emailLogId: string): Promise<boolean> {
  const row = await prisma.emailLog.findUnique({ where: { id: emailLogId }, select: KEYED_EMAIL_STATUS_SELECT });
  return row !== null && isKeyedEmailRowTold(row);
}
