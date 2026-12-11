/**
 * The setup page's Email Delivery step (`email-ses`), out of
 * `setup-readiness.ts` so that file stays within its ceiling. Pure over an
 * injected environment and the connected relay services the snapshot read;
 * the caller applies the operator's progress.
 */
import { adminHref } from "@/lib/admin-hubs";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { resolveEmailDeliveryConfigFromEnv } from "@/lib/email-delivery";
import { MAIL_SERVICE_LABEL, type RelayMailService } from "@/lib/email/provider-message-id";
import { readEnv, type EnvMap } from "@/lib/email-transport-timeouts";

export interface EmailDeliveryCheckResult {
  id: "email-ses";
  title: string;
  description: string;
  status: "complete" | "warning" | "blocked";
  required: true;
  message: string;
  details: string[];
  href: string;
  action: { type: "provider-test"; provider: "smtp"; label: string };
}

/**
 * #5520: what the step says about a declared relay service's bounce reports.
 * `connected` is null when the snapshot could not read the credentials.
 */
function relayFeedbackDetail(
  mode: string,
  relayService: RelayMailService | null,
  connected: boolean | null,
): string | null {
  if (!relayService) {
    return mode === "smtp-relay"
      ? `Bounce and complaint reports: not read. If the relay is SMTP2GO, Mailgun, Postmark, SendGrid or Resend, set EMAIL_RELAY_SERVICE and connect it under ${adminMenuPath("email-deliverability")}.`
      : null;
  }
  const label = MAIL_SERVICE_LABEL[relayService];
  if (connected === null) return `Bounce and complaint reports from ${label}: unknown (could not be read).`;
  return connected
    ? `Bounce and complaint reports from ${label}: connected.`
    : `Bounce and complaint reports from ${label}: not connected. Connect them under ${adminMenuPath("email-deliverability")}, or bounced addresses keep being emailed.`;
}

export function buildEmailDeliveryCheck(
  env: EnvMap,
  mailFeedbackConnectedServices: readonly RelayMailService[] | undefined,
): EmailDeliveryCheckResult {
  const emailDelivery = resolveEmailDeliveryConfigFromEnv(env);
  const issues = [...emailDelivery.issues];
  const details = [
    `Selected delivery mode: ${emailDelivery.modeLabel}`,
    ...emailDelivery.warnings.map((warning) => `Warning: ${warning}`),
  ];

  if (!readEnv(env, "EMAIL_FROM")) {
    issues.push("EMAIL_FROM is missing");
  }

  if (emailDelivery.mode === "aws-ses" && !readEnv(env, "SES_SNS_TOPIC_ARN")) {
    issues.push("SES_SNS_TOPIC_ARN is missing for deployed SES feedback");
  }

  // #5520: not connected is a warning, never a block: email still goes out.
  const { relayService } = emailDelivery;
  const feedbackConnected = relayService ? mailFeedbackConnectedServices?.includes(relayService) ?? null : null;
  const feedbackDetail = relayFeedbackDetail(emailDelivery.mode, relayService, feedbackConnected);
  if (feedbackDetail) details.push(feedbackDetail);

  if (issues.length === 0) {
    details.push("Secrets are set; values are not displayed.");
  }

  return {
    id: "email-ses",
    title: "Email Delivery",
    description:
      "Email sending via AWS SES or SMTP relay, plus bounce and complaint feedback (SES through SNS, a relay service through its webhook).",
    status: issues.length > 0 ? "blocked" : feedbackConnected === false ? "warning" : "complete",
    required: true,
    message:
      issues.length === 0
        ? `Email delivery is configured (${emailDelivery.modeLabel}).`
        : `Email delivery setup needs attention (${emailDelivery.modeLabel}).`,
    details: issues.length === 0 ? details : [...details, ...issues],
    href: adminHref("health"),
    action: { type: "provider-test", provider: "smtp", label: "Test Email" },
  };
}
