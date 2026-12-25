import {
  adminEmailDeliveryFailedTemplate,
  adminEmailInterruptedTemplate,
} from "@/lib/email-templates/admin-ops";
import { renderEmailHtml } from "@/lib/email-theme";
import { INTERRUPTED_EMAIL_WORDING, type InterruptedEmailOutcome } from "./interrupted-email-wording";

const DELIVERY_FAILED_ALERT_TEMPLATE = "admin-email-failure";
const INTERRUPTED_ALERT_TEMPLATE = "admin-email-interrupted";

/** The alerts about an undelivered email: an alert about a failed alert is never raised. */
const FAILURE_ALERT_TEMPLATES: ReadonlySet<string> = new Set([
  DELIVERY_FAILED_ALERT_TEMPLATE,
  INTERRUPTED_ALERT_TEMPLATE,
  "admin-email-withheld",
]);

type UndeliveredEmail = { recipient: string; templateName: string } & (
  | { /** Its retries ran out after this many attempts. */ attemptCount: number; stranded?: undefined }
  | { /** The stranded-email sweep stopped it (#5298, INV-INT-043), or a Try again on one it flagged unconfirmed failed (ALP-1121). */ stranded: InterruptedEmailOutcome }
);

/**
 * The alert for each way an email goes undelivered. Each has its own template:
 * a club's saved wording for one replaces its whole body, and "failed, and will
 * not be retried" is untrue of an email that may already have arrived (ALP-1115).
 */
async function composeAlert(email: UndeliveredEmail): Promise<{
  templateName: string;
  subject: string;
  html: string;
  templateData: Record<string, string | number>;
}> {
  const original = {
    originalRecipient: email.recipient,
    originalTemplateName: email.templateName,
  };
  if (email.stranded) {
    const { label, outcome, whatToDo } = INTERRUPTED_EMAIL_WORDING[email.stranded];
    return {
      templateName: INTERRUPTED_ALERT_TEMPLATE,
      subject: label,
      html: await renderEmailHtml(() => adminEmailInterruptedTemplate(email)),
      templateData: {
        ...original,
        interruptedLabel: label,
        interruptedOutcome: outcome,
        interruptedWhatToDo: whatToDo,
      },
    };
  }
  return {
    templateName: DELIVERY_FAILED_ALERT_TEMPLATE,
    subject: "Email delivery permanently failed",
    html: await renderEmailHtml(() => adminEmailDeliveryFailedTemplate(email)),
    templateData: { ...original, attemptCount: email.attemptCount },
  };
}

/**
 * Tell every officer that an email will not reach its recipient without them:
 * its retries ran out, or (#5298, INV-INT-043) a send interrupted by a crash
 * was found stranded, or was tried again and failed. One writer for all, so the audience, the locked
 * templates and the never-throw rule cannot drift apart.
 *
 * Never throws: it is called from a cron loop that must carry on. Skipped for
 * these alerts' own templates, so a failing alert cannot raise another.
 */
export async function alertOfficersOfUndeliveredEmail(email: UndeliveredEmail): Promise<void> {
  if (FAILURE_ALERT_TEMPLATES.has(email.templateName)) return;
  try {
    // Imported dynamically: the mailer's barrel reaches the retry cron's callers.
    const { sendEmail, getAdminEmails } = await import("@/lib/email");
    // #2548: the shared resolver, so this system-failure alert reaches the
    // same audience as every other one - access-role resolved, with
    // definition-backed custom roles included.
    const admins = await getAdminEmails();
    const { templateName, subject, html, templateData } = await composeAlert(email);
    for (const adminEmail of admins) {
      await sendEmail({
        to: adminEmail,
        subject,
        html,
        // Admin failure alert: never withheld by a booking flag (#2258).
        bookingContext: "none",
        templateName,
        templateData,
      }).catch(() => {}); // Don't let alert failure break the cron
    }
  } catch {
    // Non-critical
  }
}
