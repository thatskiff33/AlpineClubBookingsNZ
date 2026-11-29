/**
 * #5520: THE SECRET EACH RELAY SERVICE'S WEBHOOK IS CHECKED WITH, held in the
 * encrypted credential store (`integration-credentials.ts`) under the
 * `mail-feedback` namespace, one key per service. Written write-only by a Full
 * Admin through the shared credentials route on the Email Deliverability page;
 * never in an environment variable, never returned.
 *
 * A service whose secret is not stored is not connected: its webhook refuses
 * every report, so a club that does not use it sees no change.
 */
import { createPublicKey, type KeyObject } from "node:crypto";

import { prisma } from "@/lib/prisma";
import { getIntegrationCredentialValue, providerUnreadableKeys } from "@/lib/integration-credentials";
import type { RelayMailService } from "@/lib/email/provider-message-id";

export const MAIL_FEEDBACK_PROVIDER = "mail-feedback" as const;

/**
 * What each service signs its reports with, and so what the club enters:
 * SMTP2GO and Postmark do not sign, so the club chooses a password that goes in
 * the webhook address (HTTP basic authentication, both services' documented
 * advice); Mailgun's HTTP webhook signing key; SendGrid's signed event webhook
 * public verification key; Resend's `whsec_` signing secret.
 */
export const MAIL_FEEDBACK_CREDENTIAL_KEYS: Readonly<Record<RelayMailService, string>> = {
  smtp2go: "smtp2go_webhook_password",
  mailgun: "mailgun_signing_key",
  postmark: "postmark_webhook_password",
  sendgrid: "sendgrid_verification_key",
  resend: "resend_signing_secret",
};

export const MAIL_FEEDBACK_WRITABLE_CREDENTIAL_KEYS = Object.values(MAIL_FEEDBACK_CREDENTIAL_KEYS);

/** The webhook address path for a service; the setup guide and the admin page show it. */
export function mailFeedbackWebhookPath(service: RelayMailService): string {
  return `/api/webhooks/mail-feedback/${service}`;
}

/**
 * A password the club chooses for a service that does not sign its reports. It
 * goes in the webhook address (`https://webhook:<password>@…`), so it is held
 * to characters that need no escaping there, and long enough not to be guessed.
 */
const WEBHOOK_PASSWORD = /^[A-Za-z0-9_-]{32,256}$/;
const MAILGUN_SIGNING_KEY = /^[A-Za-z0-9_-]{16,256}$/;
const SVIX_SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

/**
 * SendGrid shows its verification key as base64 of the DER public key; a PEM
 * block is accepted too. Null when it is not an elliptic-curve public key.
 */
export function parseSendGridVerificationKey(value: string): KeyObject | null {
  const text = value.trim();
  try {
    const key = text.startsWith("-----BEGIN")
      ? createPublicKey(text)
      : createPublicKey({ key: Buffer.from(text, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" ? key : null;
  } catch {
    return null;
  }
}

/** The bytes of a Resend (Svix) signing secret, or null when it is not one. */
export function svixSecretBytes(value: string): Buffer | null {
  const match = SVIX_SECRET.exec(value.trim());
  if (!match?.[1]) return null;
  const bytes = Buffer.from(match[1], "base64");
  return bytes.length >= 16 ? bytes : null;
}

const VALIDATE: Readonly<Record<RelayMailService, (value: string) => string | null>> = {
  smtp2go: (value) =>
    WEBHOOK_PASSWORD.test(value)
      ? null
      : "The webhook password must be 32 to 256 letters, digits, hyphens or underscores. Use Generate to make one.",
  postmark: (value) =>
    WEBHOOK_PASSWORD.test(value)
      ? null
      : "The webhook password must be 32 to 256 letters, digits, hyphens or underscores. Use Generate to make one.",
  mailgun: (value) =>
    MAILGUN_SIGNING_KEY.test(value)
      ? null
      : "That is not a Mailgun HTTP webhook signing key. Copy it from Settings, API Security in Mailgun.",
  sendgrid: (value) =>
    parseSendGridVerificationKey(value)
      ? null
      : "That is not a SendGrid verification key. Copy it from the Signed Event Webhook setting in SendGrid.",
  resend: (value) =>
    svixSecretBytes(value)
      ? null
      : "That is not a Resend signing secret: it starts with whsec_. Copy it from the webhook's page in Resend.",
};

/**
 * Why a value cannot be stored under a `mail-feedback` key, or null when it
 * can. The credentials route calls this before it writes.
 */
export function mailFeedbackCredentialError(key: string, value: string): string | null {
  const service = (Object.keys(MAIL_FEEDBACK_CREDENTIAL_KEYS) as RelayMailService[]).find(
    (candidate) => MAIL_FEEDBACK_CREDENTIAL_KEYS[candidate] === key,
  );
  return service ? VALIDATE[service](value) : "Unknown credential key.";
}

/** The stored secret for a service, or null when none is stored or it no longer decrypts. */
export async function getMailFeedbackSecret(service: RelayMailService): Promise<string | null> {
  return getIntegrationCredentialValue(MAIL_FEEDBACK_PROVIDER, MAIL_FEEDBACK_CREDENTIAL_KEYS[service]);
}

export type MailFeedbackSecretState = "set" | "not_set" | "needs_reentry";

/**
 * Whether a service's webhook secret is stored, and when, for the admin page
 * and the setup check. Metadata only: never the value.
 */
export async function getMailFeedbackSecretState(
  service: RelayMailService,
): Promise<{ state: MailFeedbackSecretState; setAt: string | null }> {
  const key = MAIL_FEEDBACK_CREDENTIAL_KEYS[service];
  const [row, unreadable] = await Promise.all([
    prisma.integrationCredential.findUnique({
      where: { provider_key: { provider: MAIL_FEEDBACK_PROVIDER, key } },
      select: { updatedAt: true },
    }),
    providerUnreadableKeys(MAIL_FEEDBACK_PROVIDER),
  ]);
  if (!row) return { state: "not_set", setAt: null };
  return {
    state: unreadable.includes(key) ? "needs_reentry" : "set",
    setAt: row.updatedAt.toISOString(),
  };
}

/** The relay services whose webhook secret is stored and readable: the connected ones (the setup check). */
export async function getConnectedMailFeedbackServices(): Promise<RelayMailService[]> {
  const [rows, unreadable] = await Promise.all([
    prisma.integrationCredential.findMany({
      where: { provider: MAIL_FEEDBACK_PROVIDER },
      select: { key: true },
    }),
    providerUnreadableKeys(MAIL_FEEDBACK_PROVIDER),
  ]);
  const readable = new Set(rows.map((row) => row.key).filter((key) => !unreadable.includes(key)));
  return (Object.keys(MAIL_FEEDBACK_CREDENTIAL_KEYS) as RelayMailService[]).filter((service) =>
    readable.has(MAIL_FEEDBACK_CREDENTIAL_KEYS[service]),
  );
}
