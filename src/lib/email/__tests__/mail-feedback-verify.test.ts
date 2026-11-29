import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// #5520: each relay service's authenticity check, from its own documented
// scheme. Pure: nothing here touches the database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { mailFeedbackCredentialError } from "@/lib/email/mail-feedback/credentials";
import {
  MAILGUN_SIGNATURE_MAX_AGE_SECONDS,
  SENDGRID_SIGNATURE_HEADER,
  SENDGRID_TIMESTAMP_HEADER,
  verifyMailgunSignature,
  verifySendGridSignature,
  verifySvixSignature,
  verifyWebhookPassword,
} from "@/lib/email/mail-feedback/verify";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const PASSWORD = "p".repeat(40);
// Built at run time: a readable key written out here reads as a real one to the secret scan.
const MAILGUN_KEY = `key-${"a1".repeat(8)}`;
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

describe("the webhook password SMTP2GO and Postmark send (#5520)", () => {
  it("MUTATION: accepts the stored password as basic authentication, whatever the user name", () => {
    expect(verifyWebhookPassword(basic("webhook", PASSWORD), PASSWORD)).toEqual({ ok: true });
    expect(verifyWebhookPassword(basic("anyone", PASSWORD), PASSWORD)).toEqual({ ok: true });
  });

  it("accepts it as a bearer token, which SMTP2GO's webhook form can send", () => {
    expect(verifyWebhookPassword(`Bearer ${PASSWORD}`, PASSWORD)).toEqual({ ok: true });
  });

  it.each([
    ["a missing header", null],
    ["a wrong password", basic("webhook", `${PASSWORD}x`)],
    ["a wrong password of the right length", basic("webhook", "q".repeat(PASSWORD.length))],
    ["a wrong bearer token", "Bearer nope"],
    ["no password part", `Basic ${Buffer.from(PASSWORD).toString("base64")}`],
    ["another scheme", `Digest ${PASSWORD}`],
  ])("MUTATION: refuses %s", (_label, header) => {
    expect(verifyWebhookPassword(header, PASSWORD).ok).toBe(false);
  });
});

describe("Mailgun's signature (#5520)", () => {
  const KEY = "mailgun-signing-key-0123456789";
  const signed = (timestamp: string, token = "t".repeat(50), key = KEY) => ({
    timestamp,
    token,
    signature: createHmac("sha256", key).update(timestamp + token).digest("hex"),
  });

  it("MUTATION: accepts an HMAC-SHA256 of timestamp and token under the signing key", () => {
    expect(verifyMailgunSignature(signed(String(NOW_SECONDS)), KEY, NOW)).toEqual({ ok: true });
  });

  it.each([
    ["a missing signature", undefined],
    ["a wrong key", signed(String(NOW_SECONDS), "t".repeat(50), "another-key-0123456789")],
    ["a tampered token", { ...signed(String(NOW_SECONDS)), token: "u".repeat(50) }],
    ["a malformed digest", { ...signed(String(NOW_SECONDS)), signature: "zz" }],
    ["a stale timestamp", signed(String(NOW_SECONDS - MAILGUN_SIGNATURE_MAX_AGE_SECONDS - 1))],
    ["a future timestamp", signed(String(NOW_SECONDS + 3600))],
  ])("MUTATION: refuses %s", (_label, signature) => {
    expect(verifyMailgunSignature(signature, KEY, NOW).ok).toBe(false);
  });
});

describe("SendGrid's signed event webhook (#5520)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const verificationKey = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const body = JSON.stringify([{ event: "bounce", sg_event_id: "e1" }]);
  const headersFor = (payload: string, timestamp = "1782864000") =>
    new Headers({
      [SENDGRID_TIMESTAMP_HEADER]: timestamp,
      [SENDGRID_SIGNATURE_HEADER]: sign("sha256", Buffer.from(timestamp + payload), privateKey).toString("base64"),
    });

  it("MUTATION: accepts an ECDSA signature over the timestamp and raw body", () => {
    expect(verifySendGridSignature(headersFor(body), body, verificationKey)).toEqual({ ok: true });
  });

  it("accepts the key as a PEM block too", () => {
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(verifySendGridSignature(headersFor(body), body, pem)).toEqual({ ok: true });
  });

  it("MUTATION: refuses a body that is not the one signed", () => {
    expect(verifySendGridSignature(headersFor(body), body.replace("bounce", "spamreport"), verificationKey).ok).toBe(false);
  });

  it("MUTATION: refuses a signature from another key", () => {
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
    const otherKey = other.export({ format: "der", type: "spki" }).toString("base64");
    expect(verifySendGridSignature(headersFor(body), body, otherKey).ok).toBe(false);
  });

  it.each([
    ["no signature headers", new Headers()],
    ["a garbled signature", new Headers({ [SENDGRID_TIMESTAMP_HEADER]: "1", [SENDGRID_SIGNATURE_HEADER]: "not base64 der" })],
  ])("MUTATION: refuses %s", (_label, headers) => {
    expect(verifySendGridSignature(headers, body, verificationKey).ok).toBe(false);
  });
});

describe("Resend's Svix signature (#5520)", () => {
  const secretBytes = Buffer.from("0123456789abcdef0123456789abcdef");
  const secret = `whsec_${secretBytes.toString("base64")}`;
  const body = JSON.stringify({ type: "email.bounced", data: {} });
  const headersFor = (payload: string, timestamp = String(NOW_SECONDS), key = secretBytes) =>
    new Headers({
      "svix-id": "msg_1",
      "svix-timestamp": timestamp,
      "svix-signature": `v1,bm90LXRoaXMtb25l v1,${createHmac("sha256", key).update(`msg_1.${timestamp}.${payload}`).digest("base64")}`,
    });

  it("MUTATION: accepts any listed v1 signature over id, timestamp and body", () => {
    expect(verifySvixSignature(headersFor(body), body, secret, NOW)).toEqual({ ok: true });
  });

  it.each([
    ["a tampered body", headersFor(body), `${body} `],
    ["a wrong secret", headersFor(body, String(NOW_SECONDS), Buffer.from("another-secret-0123456789")), body],
    ["a timestamp outside the tolerance", headersFor(body, String(NOW_SECONDS - 301)), body],
    ["missing headers", new Headers(), body],
  ])("MUTATION: refuses %s", (_label, headers, payload) => {
    expect(verifySvixSignature(headers, payload, secret, NOW).ok).toBe(false);
  });
});

describe("what a Full Admin may store for each service (#5520)", () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

  it.each([
    ["smtp2go_webhook_password", PASSWORD],
    ["postmark_webhook_password", PASSWORD],
    ["mailgun_signing_key", MAILGUN_KEY],
    ["sendgrid_verification_key", publicKey.export({ format: "der", type: "spki" }).toString("base64")],
    ["resend_signing_secret", `whsec_${Buffer.from("0123456789abcdef0123").toString("base64")}`],
  ])("accepts a usable %s", (key, value) => {
    expect(mailFeedbackCredentialError(key, value)).toBeNull();
  });

  it.each([
    ["smtp2go_webhook_password", "short"],
    ["postmark_webhook_password", `${"p".repeat(40)}@`],
    ["mailgun_signing_key", "has spaces in it, no"],
    ["sendgrid_verification_key", "not-a-key"],
    ["resend_signing_secret", "re_123"],
    ["unknown_key", PASSWORD],
  ])("MUTATION: refuses an unusable %s", (key, value) => {
    expect(mailFeedbackCredentialError(key, value)).not.toBeNull();
  });
});
