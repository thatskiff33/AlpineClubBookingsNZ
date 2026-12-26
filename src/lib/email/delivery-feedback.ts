import type { Prisma } from "@prisma/client";

import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  getActiveEmailSuppression,
  normalizeEmailAddress,
  recordEmailFeedbackSuppression,
  type EmailFeedbackSuppressionEvent,
} from "@/lib/email-suppression";
import { MAIL_SERVICE_LABEL, type MailService } from "./provider-message-id";

/**
 * #5469: THE ONE RULE FOR A BOUNCE OR COMPLAINT REPORT, whichever mail service
 * sent it (`INV-INT-044`). Each service has an adapter that turns its own
 * report into a `DeliveryFeedbackEvent` (SES: `ses-feedback.ts`, reached from
 * the SNS webhook; any other mail server: `mailbox-bounce-feedback.ts`, for
 * the "delivery failed" messages it sends to the club's bounce mailbox, #5517,
 * `INV-INT-048`); this module is the only place the event is acted on.
 * Adding a service is an adapter, a route and a `provider-message-id.ts`
 * entry; nothing here changes.
 *
 * - Suppression, as before: a complaint or a permanent bounce suppresses the
 *   address at once, a temporary bounce from the second one
 *   (`email-suppression.ts`). Further sends are stopped by that record, which
 *   the email core and the retry job check before every send, not by any row's
 *   status.
 * - A bounce marks `BOUNCED` only the email the report names (owner decision,
 *   option A, 27 Nov 2026): the row whose stored server id matches, or else
 *   the one whose Message-ID header the report carries. Every other row to the
 *   address keeps its status. A report that names no email we can find marks
 *   nothing.
 * - A bounce whose adapter already matched its email (the bounce mailbox,
 *   #5517) is claimed on that row: the mark and the suppression are one
 *   transaction, and the suppression is written only by the call whose mark
 *   moved the row. Two readers of one report count it once, and a run that
 *   dies part-way leaves neither write.
 * - A complaint marks nothing (owner decision D3, 27 Nov 2026): the email
 *   arrived, so its row keeps saying sent. Officers are told once per report,
 *   for each address it names, instead (`alertOfficersOfComplaint`, D4, D6).
 * - A "not spam" report (owner decision D5, 28 Nov 2026), the recipient
 *   moving a club email out of their spam folder, changes nothing: no block,
 *   no mark, no alert.
 */

/**
 * A complaint's type in the app's own words, mapped from the service's by its
 * adapter: `not-given` when the report carries none, `unrecognised` when it
 * carries one the app does not know.
 */
export type ComplaintType = "abuse" | "fraud" | "virus" | "auth-failure" | "other" | "not-given" | "unrecognised";

/**
 * Who reported: a mail service that reports by notification, or the club's
 * bounce mailbox, read for the delivery status notifications any mail server
 * sends (#5517).
 */
export type DeliveryFeedbackSource = MailService | "bounce-mailbox";

/** How each source is named in the note a bounced email's row carries. */
const DELIVERY_FEEDBACK_SOURCE_LABEL: Readonly<Record<DeliveryFeedbackSource, string>> = {
  ...MAIL_SERVICE_LABEL,
  "bounce-mailbox": "the club's bounce mailbox",
};

/** What every report carries, whatever it says happened. */
type DeliveryFeedbackReport = {
  service: DeliveryFeedbackSource;
  /** The addresses the report is about, as the service gave them. */
  recipients: string[];
  /**
   * The id the service gave the message when it accepted it
   * (`EmailLog.providerMessageId`). The mailbox adapter, whose mail server may
   * have given none, falls back to the Message-ID the app sent, so the
   * suppression still records which message its last bounce was about.
   */
  providerMessageId: string | null;
  /** Message-ID headers the app sent, when the report carries the original headers. */
  sentMessageIds: string[];
  /**
   * The email an adapter has already matched the report to itself, or null.
   * The mailbox adapter sets it (#5517): it matches on the recipient as well,
   * so the rule must mark that row and not re-choose by the ids alone, and it
   * writes the suppression only when its own mark moved that row. Adapters
   * that match by ids alone (SES, the relay services, #5520) leave it unset.
   */
  emailLogId?: string | null;
  /** The service's own id for this report, which makes one complaint one alert. */
  reportId: string | null;
  /** The service's own labels, recorded on the suppression for operators to read; never decides anything. */
  providerDetail: {
    bounceType: string | null;
    bounceSubType: string | null;
    complaintFeedbackType: string | null;
  };
};

/**
 * What a report says happened, one shape per kind, so a complaint type on a
 * bounce cannot be built. A service's "undetermined" bounce is a temporary
 * one, as the suppression rule has always read it.
 */
export type DeliveryFeedbackEvent = DeliveryFeedbackReport &
  (
    | { kind: "permanent-bounce" | "temporary-bounce" }
    | { kind: "complaint"; complaintType: ComplaintType }
    | { kind: "not-spam-report" }
  );

export type ComplaintFeedbackEvent = Extract<DeliveryFeedbackEvent, { kind: "complaint" }>;

/**
 * Statuses a bounce may move to `BOUNCED`. A row already `BOUNCED` is not
 * matched, so a repeat of the same report writes nothing (`INV-INT-039`); a
 * withheld row's last copy was never sent, and it keeps saying so.
 */
export const BOUNCE_MARKABLE_STATUSES = ["QUEUED", "SENT", "FAILED"] as const;

/**
 * Each header id bare and in angle brackets, so the form a report uses does
 * not decide the match. Blank values are dropped.
 */
export function headerIdCandidates(sentMessageIds: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const value of sentMessageIds) {
    const bare = value.trim().replace(/^<\s*/, "").replace(/\s*>$/, "").trim();
    if (!bare) continue;
    ids.add(bare);
    ids.add(`<${bare}>`);
  }
  return Array.from(ids);
}

/**
 * THE ONE ANSWER TO "WHICH EMAIL IS THIS REPORT ABOUT": the row the adapter
 * already matched, when it did (the mailbox adapter, #5517); else the newest row whose
 * stored server id matches; failing that, the newest whose Message-ID header
 * the report carries (a Message-ID names one message), whatever id that row
 * stored. A header match on a row whose stored id differs from the report's
 * means the stored id is not the id the service reports by, so it is logged
 * as a warning. The address never decides: the contact form logs a label in
 * place of it. Null when the report names nothing we can find.
 */
async function findNamedEmailId(event: DeliveryFeedbackEvent): Promise<string | null> {
  if (event.emailLogId) return event.emailLogId;
  const serverId = event.providerMessageId?.trim();
  if (serverId) {
    const byStoredId = await prisma.emailLog.findFirst({
      where: { providerMessageId: serverId },
      select: { id: true },
      orderBy: { createdAt: "desc" },
    });
    if (byStoredId) return byStoredId.id;
  }
  const headerIds = headerIdCandidates(event.sentMessageIds);
  if (headerIds.length === 0) return null;
  const byHeader = await prisma.emailLog.findFirst({
    where: { messageId: { in: headerIds } },
    select: { id: true, providerMessageId: true },
    orderBy: { createdAt: "desc" },
  });
  if (byHeader && serverId && byHeader.providerMessageId) {
    logger.warn(
      { mailService: event.service, emailLogId: byHeader.id, reportedId: serverId, storedId: byHeader.providerMessageId },
      "A delivery report's Message-ID matched an email whose stored server id differs from the report's; the stored id may not be the id the service reports by (#5469)",
    );
  }
  return byHeader?.id ?? null;
}

type BounceFeedbackEvent = DeliveryFeedbackEvent & { kind: "permanent-bounce" | "temporary-bounce" };

/**
 * Move one email to `BOUNCED`, guarded on its status: 1 when this call moved
 * it, 0 when it is already marked, was never sent, or is gone.
 */
async function markEmailBounced(db: Pick<Prisma.TransactionClient, "emailLog">, id: string, event: BounceFeedbackEvent): Promise<number> {
  const { count } = await db.emailLog.updateMany({
    where: { id, status: { in: [...BOUNCE_MARKABLE_STATUSES] } },
    data: {
      status: "BOUNCED",
      // ALP-1141: a report naming this row's own message says what became of it,
      // so it is no longer one that may have arrived. A row cut off mid-send
      // normally stored no message id, so a report about that copy never gets here.
      // Stated limit: when an officer's Try again sent a SECOND copy, that retry's
      // claim had already replaced the mark, so a bounce of the second copy leaves
      // the row undeliverable although the first copy may have arrived.
      handoverState: null,
      errorMessage: `${event.kind === "permanent-bounce" ? "Permanent" : "Temporary"} bounce reported by ${DELIVERY_FEEDBACK_SOURCE_LABEL[event.service]}`,
    },
  });
  return count;
}

/** Mark the email a bounce names; 0 when it names none, or it is already marked. */
async function markBouncedEmail(event: BounceFeedbackEvent): Promise<number> {
  const id = await findNamedEmailId(event);
  return id ? markEmailBounced(prisma, id, event) : 0;
}

/**
 * The suppression writer's input. Whether it suppresses at once follows the
 * event's kind alone; the service's labels ride along for display.
 */
function suppressionEvent(
  event: DeliveryFeedbackEvent & { kind: "permanent-bounce" | "temporary-bounce" | "complaint" },
  email: string,
): EmailFeedbackSuppressionEvent {
  const labels = {
    email,
    providerMessageId: event.providerMessageId,
    bounceType: event.providerDetail.bounceType,
    bounceSubType: event.providerDetail.bounceSubType,
    complaintFeedbackType: event.providerDetail.complaintFeedbackType,
  };
  return event.kind === "complaint"
    ? { ...labels, reason: "COMPLAINT", eventType: "complaint" }
    : { ...labels, reason: "BOUNCE", eventType: "bounce", permanentBounce: event.kind === "permanent-bounce" };
}

export async function applyDeliveryFeedback(event: DeliveryFeedbackEvent) {
  const recipients = Array.from(
    new Set(event.recipients.map(normalizeEmailAddress).filter(Boolean)),
  );

  if (event.kind === "not-spam-report") {
    logger.info(
      { mailService: event.service, providerMessageId: event.providerMessageId, reportId: event.reportId },
      "A recipient marked a club email as not spam; nothing changed (#5469 D5)",
    );
    return { recipients, emailLogsMarked: 0, suppressionsProcessed: 0, suppressionsActive: 0 };
  }

  const suppressionEvents = recipients.map((email) => suppressionEvent(event, email));
  const matchedEmailLogId = event.kind === "complaint" ? null : (event.emailLogId ?? null);
  let suppressionResult: Awaited<ReturnType<typeof recordEmailFeedbackSuppression>>;
  let emailLogsMarked = 0;
  if (event.kind !== "complaint" && matchedEmailLogId) {
    // The adapter matched the email itself, so the mark is the claim: the
    // suppression is written only by the call that moved the row, in the same
    // transaction. A second reader of the same report waits on the row, finds
    // it marked, and writes nothing; a run that dies leaves neither write, so
    // the next read does both.
    ({ emailLogsMarked, suppressionResult } = await prisma.$transaction(async (tx) => {
      const marked = await markEmailBounced(tx, matchedEmailLogId, event);
      if (marked === 0) return { emailLogsMarked: 0, suppressionResult: { processed: 0, suppressed: 0 } };
      return { emailLogsMarked: marked, suppressionResult: await recordEmailFeedbackSuppression(suppressionEvents, tx) };
    }));
  } else {
    // A report matched here by its ids: the suppression first, which the
    // service's redelivery of the report is recognised by (`INV-INT-039`),
    // then the mark.
    suppressionResult = await recordEmailFeedbackSuppression(suppressionEvents);
    if (event.kind !== "complaint") emailLogsMarked = await markBouncedEmail(event);
  }

  // After the suppression is written, outside any transaction (there is none
  // here), and only while it is active, so the alert never says an address is
  // blocked when it is not. One alert per report for each address it names.
  if (event.kind === "complaint") {
    const { alertOfficersOfComplaint } = await import("./admin-alerts-email-complaint");
    const complainedEmailLogId = await findNamedEmailId(event);
    for (const recipient of recipients) {
      const suppression = await getActiveEmailSuppression(recipient);
      if (!suppression) continue;
      await alertOfficersOfComplaint({ event, block: { suppressionId: suppression.id, liftCount: suppression.liftCount }, complainedEmailLogId });
    }
  }

  logger.warn(
    {
      mailService: event.service,
      feedbackKind: event.kind,
      providerMessageId: event.providerMessageId,
      recipients,
      emailLogsMarked,
      suppressionsProcessed: suppressionResult.processed,
      suppressionsActive: suppressionResult.suppressed,
    },
    "Processed email delivery feedback",
  );

  return {
    recipients,
    emailLogsMarked,
    suppressionsProcessed: suppressionResult.processed,
    suppressionsActive: suppressionResult.suppressed,
  };
}
