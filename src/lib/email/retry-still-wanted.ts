/**
 * #5433 (round 3, item 2): "is this email still wanted?", asked by the email
 * retry job before it claims a row, for the templates that register an answer.
 *
 * A retained body is replayed as it was rendered. For most emails that is
 * right whenever it goes; for a few it stops being true once the thing it is
 * about has moved on (a waitlist offer that was confirmed, declined, cancelled
 * or lapsed states a deadline that no longer exists; an officers' complaint
 * alert reports a block that has since been lifted, #5568; a payment request
 * states an amount the booking may no longer owe; a lodge-full cancellation says
 * where a refund and the member's own place stood, ALP-1376; a waitlist notice says
 * which lodge cannot offer a place, and why, ALP-1447). Those templates register
 * a check here, keyed by template name, and the job retires an unwanted row
 * instead of sending it. Every other template has no entry and is untouched.
 *
 * The checks are imported lazily, so the retry job depends only on this module
 * and never on the domain code that answers.
 */

import type { Prisma } from "@prisma/client";

import { BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME } from "@/lib/email/booking-change-payment-request-template";
import { EMAIL_COMPLAINT_TEMPLATE_NAME } from "@/lib/email/complaint-alert-template";
import { BOOKING_LODGE_FULL_CANCELLED_TEMPLATE, WAITLIST_OFFER_BLOCKED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import { retireReplayableEmailRow } from "@/lib/email/retire-replayable";
import { WAITLIST_OFFER_TEMPLATE_NAME } from "@/lib/email/waitlist-offer-template";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/** A row the job is about to claim: its id, the booking or address block it is about, and when it was written. */
export interface RetryCandidate {
  id: string;
  bookingId: string | null;
  reportedSuppressionId: string | null;
  reportedBlockLiftCount: number | null;
  createdAt: Date;
}

/**
 * `true` to send; otherwise why the email is no longer wanted, and, where the
 * template needs one, a write that must commit with the row's retirement.
 */
export type EmailStillWantedAnswer = true | string | { why: string; retireWith: (tx: Prisma.TransactionClient) => Promise<unknown> };

/** May throw; the job then leaves the row as found. */
export type EmailStillWantedCheck = (row: RetryCandidate) => Promise<EmailStillWantedAnswer>;

// A Map, not an object literal: a template name such as "constructor" must find nothing.
const STILL_WANTED_CHECKS: ReadonlyMap<string, () => Promise<EmailStillWantedCheck>> = new Map<string, () => Promise<EmailStillWantedCheck>>([
  [WAITLIST_OFFER_TEMPLATE_NAME, async () => (await import("@/lib/waitlist-offer-email-state")).waitlistOfferEmailStillWanted],
  [EMAIL_COMPLAINT_TEMPLATE_NAME, async () => (await import("@/lib/email/complaint-alert-wanted")).complaintAlertStillWanted],
  [BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME, async () => (await import("@/lib/silent-edit-payment-request")).silentEditPaymentRequestStillWanted],
  [BOOKING_LODGE_FULL_CANCELLED_TEMPLATE, async () => (await import("@/lib/lodge-full-cancellation-notices")).lodgeFullCancelledEmailStillWanted],
  [WAITLIST_OFFER_BLOCKED_TEMPLATE, async () => (await import("@/lib/waitlist-refusal-notices")).waitlistRefusalEmailStillWanted],
]);

/** The templates that register a check. */
export const STILL_WANTED_TEMPLATE_NAMES: readonly string[] = [...STILL_WANTED_CHECKS.keys()];

/** Whether the job should still replay this row: `true` for a template with no check. */
export async function emailStillWanted(row: RetryCandidate & { templateName: string }): Promise<EmailStillWantedAnswer> {
  const load = STILL_WANTED_CHECKS.get(row.templateName);
  if (!load) return true;
  const { id, bookingId, reportedSuppressionId, reportedBlockLiftCount, createdAt } = row;
  return (await load())({ id, bookingId, reportedSuppressionId, reportedBlockLiftCount, createdAt });
}

/**
 * The retry job's question, answered before it claims the row: replay it
 * (`true`), or not (`false`). A row no longer wanted is retired through the
 * job's own guarded retirement, so the job's claim and this cannot both win; a
 * check that cannot answer leaves the row as found for a later run. Never
 * throws.
 */
export async function replayStillWanted(row: RetryCandidate & {
  templateName: string;
  to: string;
  attempts: number;
  htmlBody: string | null;
  bookingRetryHtmlBody: string | null;
}): Promise<boolean> {
  let answer: EmailStillWantedAnswer;
  try {
    answer = await emailStillWanted(row);
  } catch (err) {
    logger.error({ err, emailLogId: row.id }, "Skipped email retry: could not tell whether it is still wanted");
    return false;
  }
  if (answer === true) return true;
  const { why, retireWith } = typeof answer === "string" ? { why: answer, retireWith: null } : answer;
  const retirement = { ...row, errorMessage: `Not retried: no longer wanted (${why}).` };
  const retired = await (retireWith
    ? prisma.$transaction(async (tx) => {
      const result = await retireReplayableEmailRow(retirement, tx);
      if (result.count === 1) await retireWith(tx);
      return result;
    })
    : retireReplayableEmailRow(retirement)
  ).catch((err) => {
    logger.error({ err, emailLogId: row.id }, "Failed to retire an email that is no longer wanted");
    return { count: 0 };
  });
  if (retired.count === 1) logger.warn({ emailLogId: row.id, bookingId: row.bookingId, templateName: row.templateName, to: row.to }, "Retired an email that is no longer wanted");
  return false;
}
