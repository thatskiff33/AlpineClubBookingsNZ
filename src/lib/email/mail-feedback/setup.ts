import "server-only";

import { resolveEmailDeliveryConfigFromEnv } from "@/lib/email-delivery";
import { MAIL_SERVICE_LABEL, type RelayMailService } from "@/lib/email/provider-message-id";
import {
  MAIL_FEEDBACK_CREDENTIAL_KEYS,
  getMailFeedbackSecretState,
  mailFeedbackWebhookPath,
  type MailFeedbackSecretState,
} from "./credentials";

/**
 * #5520: whether the configured mail service's bounce and complaint reports
 * are connected, for the Email Deliverability page. Metadata only.
 *
 * - `relay`: an SMTP relay whose service `EMAIL_RELAY_SERVICE` declares; its
 *   webhook is connected once its secret is stored.
 * - `relay-undeclared`: an SMTP relay naming no service, so no reports are read.
 * - `aws-ses`: SES reports arrive through SNS (`SES_SNS_TOPIC_ARN`), not here.
 * - `none`: a capture mailbox or no usable delivery; nothing to connect.
 */
export type MailFeedbackSetup =
  | {
      kind: "relay";
      service: RelayMailService;
      serviceLabel: string;
      webhookPath: string;
      credentialKey: string;
      secretState: MailFeedbackSecretState;
      secretSetAt: string | null;
    }
  | { kind: "relay-undeclared" }
  | { kind: "aws-ses" }
  | { kind: "none" };

export async function getMailFeedbackSetup(env: NodeJS.ProcessEnv = process.env): Promise<MailFeedbackSetup> {
  const config = resolveEmailDeliveryConfigFromEnv(env);
  if (config.mode === "aws-ses") return { kind: "aws-ses" };
  if (config.mode !== "smtp-relay") return { kind: "none" };
  const service = config.relayService;
  if (!service) return { kind: "relay-undeclared" };
  const { state, setAt } = await getMailFeedbackSecretState(service);
  return {
    kind: "relay",
    service,
    serviceLabel: MAIL_SERVICE_LABEL[service],
    webhookPath: mailFeedbackWebhookPath(service),
    credentialKey: MAIL_FEEDBACK_CREDENTIAL_KEYS[service],
    secretState: state,
    secretSetAt: setAt,
  };
}
