import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { normalizeEmailAddress } from "@/lib/email-suppression";
import {
  applyDeliveryFeedback,
  BOUNCE_MARKABLE_STATUSES,
  headerIdCandidates,
  type DeliveryFeedbackEvent,
} from "./delivery-feedback";
import { parseDeliveryStatusNotification, type DsnRecipient } from "./delivery-status-notification";

/**
 * #5517: THE BOUNCE MAILBOX ADAPTER (`INV-INT-046`). Turns one message read
 * from the club's bounce mailbox into the service-neutral bounce event the one
 * rule acts on (`delivery-feedback.ts`, `INV-INT-044`), or into nothing.
 *
 * The mailbox is an ordinary inbox: anyone can send it a message that looks
 * like a bounce. So a message changes something only when it is a standard
 * delivery status notification (`delivery-status-notification.ts`) whose
 * failed recipient is the address of an email the app sent, within the last
 * `MAILBOX_BOUNCE_MATCH_WINDOW_DAYS` days, under the very Message-ID the
 * report returns. That id is random and travels only with the email, so an
 * outsider cannot name one; the recipient, who can, can block only their own
 * address. The event then names exactly that address and that email, so the
 * rule blocks and marks nothing else. Anything short of that, a delay warning,
 * a report with no returned headers, an id the app never issued, or one sent
 * to someone else, changes nothing.
 *
 * Read twice, a bounce changes nothing the second time: its email is already
 * `BOUNCED`, which is not a status a bounce matches, so no event is built and
 * the suppression is not counted again. The rule marks the email and writes
 * the suppression as one transaction, the suppression only when its own mark
 * moved the row: a run that died part-way left neither, so the next read does
 * both, and two runs reading one report at once count it once.
 */

/** How far back an email may have been sent for a bounce to be about it. Servers give up retrying within days. */
export const MAILBOX_BOUNCE_MATCH_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The start of the matching window at `now`: the oldest an email, or a report about one, can be and still count. */
export function mailboxBounceWindowStart(now: Date): Date {
  return new Date(now.getTime() - MAILBOX_BOUNCE_MATCH_WINDOW_DAYS * DAY_MS);
}

/** At most this many emails share one Message-ID; it is one message, so one is the norm. */
const MAX_ROWS_PER_MESSAGE_ID = 10;

export type MailboxBounceOutcome =
  /** Not a delivery status notification, or one that reports no failure. */
  | "not-a-bounce"
  /**
   * A failure report that names no email the app sent to that address, or one
   * already marked, by an earlier read or by another run reading it just now.
   */
  | "names-no-email"
  /** At least one email was matched and this call applied its bounce. */
  | "applied";

export type MailboxBounceResult = { outcome: MailboxBounceOutcome; emailLogsMarked: number };

type FailedRecipient = DsnRecipient & { status: string };

/** A recipient the report says failed, with an outcome code that says whether for good. */
function isFailure(recipient: DsnRecipient): recipient is FailedRecipient {
  return recipient.action === "failed" && /^[45]\./.test(recipient.status ?? "");
}

/**
 * A `5.x.x` status is a permanent failure; a `4.x.x` one on a failed recipient
 * is a server that gave up retrying, which the suppression rule reads as a
 * temporary bounce, blocking the address from the second.
 */
function bounceKind(status: string): "permanent-bounce" | "temporary-bounce" {
  return status.startsWith("5.") ? "permanent-bounce" : "temporary-bounce";
}

type MatchedEmail = { id: string; to: string; messageId: string; providerMessageId: string | null };

/**
 * The neutral event for one failed recipient matched to one email. It names
 * that row, so the rule marks it and no other. The id it carries is what the
 * suppression tells one bounce from the next by (`INV-INT-039`): the row's
 * stored server id when it has one (SES's, for a club on SES that also names
 * a mailbox, so a mailbox report and an SES report of one bounce count once),
 * else the Message-ID the app sent, the only id an ordinary mail server's
 * report has.
 */
function mailboxBounceEvent(recipient: FailedRecipient, email: MatchedEmail): DeliveryFeedbackEvent {
  const kind = bounceKind(recipient.status);
  return {
    service: "bounce-mailbox",
    kind,
    recipients: [normalizeEmailAddress(email.to)],
    providerMessageId: email.providerMessageId ?? email.messageId,
    sentMessageIds: [email.messageId],
    emailLogId: email.id,
    reportId: null,
    // The suppression's display labels, in the words the deliverability page
    // already shows for SES: the kind, and the server's status code.
    providerDetail: {
      bounceType: kind === "permanent-bounce" ? "Permanent" : "Transient",
      bounceSubType: recipient.status,
      complaintFeedbackType: null,
    },
  };
}

/**
 * Apply one mailbox message. `raw` is the message as the mailbox returned it,
 * perhaps cut short by the job's size limit. Throws only when the database
 * does, so the job can stop and read the message again on its next run.
 */
export async function applyMailboxBounce(raw: Buffer | string, now: Date): Promise<MailboxBounceResult> {
  const report = parseDeliveryStatusNotification(raw);
  const failed = report?.recipients.filter(isFailure) ?? [];
  if (!report || failed.length === 0) return { outcome: "not-a-bounce", emailLogsMarked: 0 };
  if (!report.originalMessageId) return { outcome: "names-no-email", emailLogsMarked: 0 };

  const emails = await prisma.emailLog.findMany({
    where: {
      messageId: { in: headerIdCandidates([report.originalMessageId]) },
      status: { in: [...BOUNCE_MARKABLE_STATUSES] },
      createdAt: { gte: mailboxBounceWindowStart(now) },
    },
    select: { id: true, to: true, messageId: true, providerMessageId: true },
    orderBy: { createdAt: "desc" },
    take: MAX_ROWS_PER_MESSAGE_ID,
  });

  const matched = new Set<string>();
  let emailLogsMarked = 0;
  for (const recipient of failed) {
    const reported = [recipient.finalRecipient, recipient.originalRecipient]
      .filter((address): address is string => Boolean(address))
      .map(normalizeEmailAddress);
    const email = emails.find(
      (row) => !matched.has(row.id) && row.messageId && reported.includes(normalizeEmailAddress(row.to)),
    );
    if (!email?.messageId) continue;
    matched.add(email.id);
    // 0 when another run marked the row first: that run wrote the suppression.
    const outcome = await applyDeliveryFeedback(mailboxBounceEvent(recipient, { ...email, messageId: email.messageId }));
    emailLogsMarked += outcome.emailLogsMarked;
  }

  if (emailLogsMarked === 0) {
    // Counts only: the report's addresses and ids are a stranger's to choose.
    logger.info(
      { failedRecipients: failed.length, emailsWithThatId: emails.length, emailsMarkedElsewhere: matched.size },
      "A bounce in the club's bounce mailbox named no email the app sent to that address, or one already marked; nothing changed (#5517)",
    );
    return { outcome: "names-no-email", emailLogsMarked: 0 };
  }
  return { outcome: "applied", emailLogsMarked };
}
