import { ALERT_WITHDRAWN, sendReplayableAdminAlertOnceEver, type EmailComplaintReplayAlert } from "@/lib/admin-alert-once-replayable";
import { adminHref } from "@/lib/admin-hubs";
import { getAppBaseUrl } from "@/lib/app-url";
import {
  EMAIL_COMPLAINT_BLOCK_NOTE,
  emailComplaintEmailNote,
  emailComplaintMemberNames,
  emailComplaintTypeLabel,
} from "@/lib/email-complaint-note";
import { findStandingEmailBlock, type ReportedEmailBlock } from "@/lib/email-suppression";
import { getEmailTemplateDefinition } from "@/lib/email-message-registry";
import { adminEmailComplaintTemplate } from "@/lib/email-templates/admin-email-complaint";
import { emailClubDateTime } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import logger from "@/lib/logger";
import { shouldSendAdminSystemEmail } from "@/lib/notification-delivery-policies";
import { prisma } from "@/lib/prisma";
import { getAdminAlertEmails, sendToAdmins } from "./admin-alerts-shared";
import { EMAIL_COMPLAINT_TEMPLATE_NAME } from "./complaint-alert-template";
import type { AdminAlertRecipientsResult } from "./admin-alert-send-result";
import type { ComplaintFeedbackEvent } from "./delivery-feedback";

/** The officers who receive it: "Reported issues", Support & System edit (owner decision D4). */
const EMAIL_COMPLAINT_PREFERENCE = "adminIssueReport" as const;

/** At most this many member names are listed; the rest are counted. */
const MAX_MEMBER_NAMES = 5;

/**
 * THE ONE PLACE THE ALERT'S ONCE-ONLY KEY IS MADE: one alert per complaint
 * report (owner decision D6, 28 Nov 2026), keyed on the address's suppression
 * row (never the address itself, which must not sit in `AlertCooldown`) and
 * the service's id for the report. A report delivered again after its block
 * was lifted can block the address again; that is another block, whose alert
 * the first one's claim must not swallow, so each lift the block has seen makes
 * a new key (#5568). If another complaint blocked it again first, officers
 * hear of that block twice: a second true alert, rather than a lost one. A block never
 * lifted keeps the previous release's key, so that release's claims still count.
 */
function emailComplaintAlertKey({ suppressionId, liftCount }: ReportedEmailBlock, event: ComplaintFeedbackEvent): string {
  const reportKey = `email-complaint:${suppressionId}:${event.reportId ?? event.providerMessageId ?? "no-report-id"}`;
  return liftCount === 0 ? reportKey : `${reportKey}:lift-${liftCount}`;
}

/**
 * #5469 (owner decision D3, 27 Nov 2026): tell officers once that a recipient
 * complained about a club email (usually by marking it as spam), now that the
 * address is blocked. The caller has written the suppression and read it
 * active, outside any transaction.
 *
 * A muted template or an audience nobody is in is final: nothing is stored or
 * sent. Otherwise the alert goes through `sendReplayableAdminAlertOnceEver`,
 * which stores it first and lets the payments cron's sweep re-send it until an
 * officer has it (`INV-INT-042`), so a send that fails, reaches nobody for a
 * passing reason, or whose claim cannot be given back is not lost; a
 * redelivered report finds the claim kept and sends nothing, unless the block
 * was lifted in between and the address is blocked again (#5568). Throws
 * only when the alert could not even be stored and was not kept
 * (`throwIfUnstored`), so the webhook answers with an error and SNS delivers
 * the report again.
 */
export async function alertOfficersOfComplaint({
  event,
  block,
  complainedEmailLogId,
}: {
  event: ComplaintFeedbackEvent;
  block: ReportedEmailBlock;
  complainedEmailLogId: string | null;
}): Promise<void> {
  const { suppressionId, liftCount } = block;
  const context = { mailService: event.service, reportId: event.reportId, suppressionId };
  try {
    const delivery = await shouldSendAdminSystemEmail({ templateName: EMAIL_COMPLAINT_TEMPLATE_NAME });
    if (!delivery.send || (await getAdminAlertEmails(EMAIL_COMPLAINT_PREFERENCE)).length === 0) {
      logger.info({ ...context, deliveryMode: delivery.mode }, "No officer receives email complaint alerts; none raised");
      return;
    }
  } catch (err) {
    // The replayable send below asks the same questions and keeps the alert for the sweep.
    logger.error({ ...context, err }, "Failed to read who receives email complaint alerts");
  }
  await sendReplayableAdminAlertOnceEver({
    key: emailComplaintAlertKey(block, event),
    label: "email complaint alert",
    context,
    throwIfUnstored: true,
    alert: {
      kind: "email-complaint",
      suppressionId,
      complaintType: event.complaintType,
      complainedEmailLogId,
      liftCount,
    },
  });
}

async function memberNamesForAddress(recipient: string): Promise<string> {
  const where = { email: { equals: recipient, mode: "insensitive" as const } };
  const [members, total] = await Promise.all([
    prisma.member.findMany({
      where,
      select: { firstName: true, lastName: true },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      take: MAX_MEMBER_NAMES,
    }),
    prisma.member.count({ where }),
  ]);
  return emailComplaintMemberNames(
    members.map((member) => `${member.firstName} ${member.lastName}`.trim()),
    total,
  );
}

/**
 * Build and send the alert from its stored ids, on the first attempt and on
 * every re-send by the sweep. The address is read from the suppression row
 * now. If the block has been lifted since the alert was raised, every sentence
 * about it would be false, so the alert is withdrawn for good
 * (`ALERT_WITHDRAWN`), even if the address was blocked again meanwhile: a new
 * complaint raises its own alert, and a bounce raises none. Each copy's row
 * keeps the block as read here, so the email retry job applies the same rule
 * before it replays one (`email/complaint-alert-wanted.ts`, #5568).
 */
export async function sendAdminEmailComplaintAlert(
  alert: EmailComplaintReplayAlert,
): Promise<AdminAlertRecipientsResult | typeof ALERT_WITHDRAWN> {
  const suppression = await findStandingEmailBlock({
    id: alert.suppressionId,
    liftCount: alert.liftCount ?? null,
  });
  if (!suppression) return ALERT_WITHDRAWN;

  const complainedEmail = alert.complainedEmailLogId
    ? await prisma.emailLog.findUnique({
        where: { id: alert.complainedEmailLogId },
        select: { templateName: true, sentAt: true },
      })
    : null;
  const recipient = suppression.email;
  const data = {
    recipientEmail: recipient,
    complaintType: emailComplaintTypeLabel(alert.complaintType),
    memberNames: await memberNamesForAddress(recipient),
    emailNote: emailComplaintEmailNote(
      complainedEmail && {
        label: getEmailTemplateDefinition(complainedEmail.templateName)?.label ?? complainedEmail.templateName,
        sentAt: complainedEmail.sentAt ? emailClubDateTime(complainedEmail.sentAt) : null,
      },
    ),
    blockNote: EMAIL_COMPLAINT_BLOCK_NOTE,
    deliverabilityUrl: `${getAppBaseUrl()}${adminHref("email-deliverability")}`,
  };
  return sendToAdmins({
    subject: `Complaint about a club email: ${recipient}`,
    html: await renderEmailHtml(() => adminEmailComplaintTemplate(data)),
    templateName: EMAIL_COMPLAINT_TEMPLATE_NAME,
    templateData: data,
    preferenceKey: EMAIL_COMPLAINT_PREFERENCE,
    reportedBlock: { suppressionId: suppression.id, liftCount: suppression.liftCount },
  });
}
