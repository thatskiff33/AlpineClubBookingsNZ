import "server-only";

import { resolveEmailDeliveryConfigFromEnv } from "@/lib/email-delivery";
import { MAIL_SERVICE_LABEL, type RelayMailService } from "@/lib/email/provider-message-id";
import {
  MAIL_FEEDBACK_CREDENTIAL_KEYS,
  listStoredMailFeedbackSecrets,
  mailFeedbackWebhookPath,
  type MailFeedbackSecretState,
  type StoredMailFeedbackSecret,
} from "./credentials";

/** A stored webhook secret for a service the relay does not declare: it lets nothing in, and can be removed. */
export type UnusedMailFeedbackSecret = StoredMailFeedbackSecret & { serviceLabel: string };

/**
 * #5520: whether the configured mail service's bounce and complaint reports
 * are connected, for the Email Deliverability page. Metadata only.
 *
 * - `relay`: an SMTP relay whose service `EMAIL_RELAY_SERVICE` declares; its
 *   webhook is connected once its secret is stored.
 * - `relay-undeclared`: an SMTP relay naming no service, so no reports are read.
 * - `aws-ses`: SES reports arrive through SNS (`SES_SNS_TOPIC_ARN`), not here.
 * - `none`: a capture mailbox or no usable delivery; nothing to connect.
 *
 * Whatever the kind, `unusedSecrets` lists every stored secret for a service
 * that is not the declared one (a club that changed service, or stopped using
 * a relay), so the page can show it and a Full Admin can remove it.
 */
export type MailFeedbackSetup = (
  | {
      kind: "relay";
      service: RelayMailService;
      serviceLabel: string;
      webhookPath: string;
      credentialKey: string;
      secretState: MailFeedbackSecretState;
      secretSetAt: string | null;
      /** Null when no secret is stored. */
      secretVersion: string | null;
    }
  | { kind: "relay-undeclared" }
  | { kind: "aws-ses" }
  | { kind: "none" }
) & { unusedSecrets: UnusedMailFeedbackSecret[] };

export async function getMailFeedbackSetup(env: NodeJS.ProcessEnv = process.env): Promise<MailFeedbackSetup> {
  const config = resolveEmailDeliveryConfigFromEnv(env);
  const service = config.mode === "smtp-relay" ? config.relayService : null;
  const stored = await listStoredMailFeedbackSecrets();
  const unusedSecrets = stored
    .filter((secret) => secret.service !== service)
    .map((secret) => ({ ...secret, serviceLabel: MAIL_SERVICE_LABEL[secret.service] }));

  if (config.mode === "aws-ses") return { kind: "aws-ses", unusedSecrets };
  if (config.mode !== "smtp-relay") return { kind: "none", unusedSecrets };
  if (!service) return { kind: "relay-undeclared", unusedSecrets };
  const declared = stored.find((secret) => secret.service === service);
  return {
    kind: "relay",
    service,
    serviceLabel: MAIL_SERVICE_LABEL[service],
    webhookPath: mailFeedbackWebhookPath(service),
    credentialKey: MAIL_FEEDBACK_CREDENTIAL_KEYS[service],
    secretState: declared?.state ?? "not_set",
    secretSetAt: declared?.setAt ?? null,
    secretVersion: declared?.version ?? null,
    unusedSecrets,
  };
}
