/**
 * #5520: THE AUTHENTICITY CHECKS for the relay services' bounce and complaint
 * webhooks, one per signing scheme, each from the service's own documentation.
 * Every comparison is constant-time; every check fails closed on a missing or
 * malformed value. A report that fails is refused before anything is read
 * from it (`INV-INT-047`).
 */
import { createHmac, timingSafeEqual, verify as verifySignature } from "node:crypto";

import { parseSendGridVerificationKey, svixSecretBytes } from "./credentials";

export type WebhookVerification = { ok: true } | { ok: false; error: string };

const fail = (error: string): WebhookVerification => ({ ok: false, error });

/**
 * Constant-time equality of two strings. Only a difference in length answers
 * early, as in `isValidCronSecret`: the length of a webhook password or a hex
 * digest is not the secret.
 */
function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * SMTP2GO and Postmark do not sign their reports; both document credentials in
 * the webhook address, which they send as HTTP basic authentication (SMTP2GO,
 * "Webhooks overview", security; Postmark, "Webhooks overview", protecting
 * your webhook). SMTP2GO's webhook form also offers an `Authorization` header,
 * so a bearer token with the same password is accepted. The user name is not
 * checked: the password is the secret.
 */
export function verifyWebhookPassword(authorization: string | null, password: string): WebhookVerification {
  if (!authorization) return fail("Missing Authorization header");
  const basic = /^Basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(authorization);
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  let presented: string | null = null;
  if (basic?.[1]) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    presented = colon === -1 ? null : decoded.slice(colon + 1);
  } else if (bearer?.[1]) {
    presented = bearer[1];
  }
  if (presented === null) return fail("Malformed Authorization header");
  return sameText(presented, password) ? { ok: true } : fail("Wrong webhook password");
}

/**
 * How old a Mailgun signature may be. Mailgun signs `timestamp + token` only,
 * not the report, and says to check the timestamp without being "too
 * aggressive" because delivery can be delayed; it retries for eight hours.
 * A day bounds how long a signature is honoured; the webhook also honours
 * each signed token only once (`FeedbackReport.signatureId`).
 */
export const MAILGUN_SIGNATURE_MAX_AGE_SECONDS = 24 * 60 * 60;

/** How far in the future a signed timestamp may be, for clock drift. */
const FUTURE_SKEW_SECONDS = 5 * 60;

function timestampError(timestamp: string, now: Date, maxAgeSeconds: number): string | null {
  if (!/^\d{1,12}$/.test(timestamp)) return "Malformed signature timestamp";
  const age = Math.floor(now.getTime() / 1000) - Number(timestamp);
  if (age > maxAgeSeconds) return "Signature timestamp too old";
  if (age < -FUTURE_SKEW_SECONDS) return "Signature timestamp in the future";
  return null;
}

/**
 * Mailgun: `signature` is the hex HMAC-SHA256 of `timestamp + token`, keyed
 * with the account's HTTP webhook signing key (Mailgun, "Securing webhooks").
 */
export function verifyMailgunSignature(
  signature: unknown,
  signingKey: string,
  now: Date,
): WebhookVerification {
  if (!signature || typeof signature !== "object") return fail("Missing Mailgun signature");
  const { timestamp, token, signature: digest } = signature as Record<string, unknown>;
  if (typeof timestamp !== "string" || typeof token !== "string" || typeof digest !== "string" || !token) {
    return fail("Malformed Mailgun signature");
  }
  if (!/^[0-9a-f]{64}$/i.test(digest)) return fail("Malformed Mailgun signature");
  const expected = createHmac("sha256", signingKey).update(timestamp + token).digest("hex");
  if (!sameText(digest.toLowerCase(), expected)) return fail("Mailgun signature mismatch");
  const stale = timestampError(timestamp, now, MAILGUN_SIGNATURE_MAX_AGE_SECONDS);
  return stale ? fail(stale) : { ok: true };
}

export const SENDGRID_SIGNATURE_HEADER = "x-twilio-email-event-webhook-signature";
export const SENDGRID_TIMESTAMP_HEADER = "x-twilio-email-event-webhook-timestamp";

/**
 * SendGrid's signed event webhook: an ECDSA signature (base64, DER) over the
 * timestamp header followed by the raw body, checked with the public
 * verification key SendGrid shows when signing is switched on (Twilio
 * SendGrid, "Event webhook security features"). It covers the whole body, so
 * a replay can only repeat the same events, which the lease turns away.
 */
export function verifySendGridSignature(
  headers: Headers,
  rawBody: string,
  verificationKey: string,
): WebhookVerification {
  const signature = headers.get(SENDGRID_SIGNATURE_HEADER);
  const timestamp = headers.get(SENDGRID_TIMESTAMP_HEADER);
  if (!signature || !timestamp) return fail("Missing SendGrid signature");
  const key = parseSendGridVerificationKey(verificationKey);
  if (!key) return fail("Stored SendGrid verification key is unusable");
  try {
    const valid = verifySignature(
      "sha256",
      Buffer.from(timestamp + rawBody, "utf8"),
      key,
      Buffer.from(signature, "base64"),
    );
    return valid ? { ok: true } : fail("SendGrid signature mismatch");
  } catch {
    return fail("Malformed SendGrid signature");
  }
}

/** Svix's recommended tolerance for a signed timestamp. */
export const SVIX_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

/**
 * Resend signs through Svix: `svix-signature` lists `v1,<base64>` entries, each
 * an HMAC-SHA256 of `${svix-id}.${svix-timestamp}.${body}` keyed with the
 * base64-decoded part of the `whsec_` secret (Resend, "Verify webhook
 * requests"; Svix, "Verifying payloads manually"). Svix re-signs every
 * attempt, so the timestamp is held to its tolerance.
 */
export function verifySvixSignature(
  headers: Headers,
  rawBody: string,
  secret: string,
  now: Date,
): WebhookVerification {
  const id = headers.get("svix-id");
  const timestamp = headers.get("svix-timestamp");
  const signatures = headers.get("svix-signature");
  if (!id || !timestamp || !signatures) return fail("Missing Svix signature");
  const key = svixSecretBytes(secret);
  if (!key) return fail("Stored Resend signing secret is unusable");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
  const matched = signatures
    .split(" ")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("v1,"))
    .some((entry) => sameText(entry.slice(3), expected));
  if (!matched) return fail("Svix signature mismatch");
  const stale = timestampError(timestamp, now, SVIX_TIMESTAMP_TOLERANCE_SECONDS);
  return stale ? fail(stale) : { ok: true };
}
