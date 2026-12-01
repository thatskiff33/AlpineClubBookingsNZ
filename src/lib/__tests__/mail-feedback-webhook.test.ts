import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// #5520: the relay services' bounce and complaint webhook. Rate limited, then
// let in only for the service the relay declares, then authenticated with the
// stored secret before anything is read; each report the rule acts on claims
// the shared processing lease (`INV-INT-039`) and goes to the one rule
// (`INV-INT-044`).
const mocks = vi.hoisted(() => ({
  applyRateLimit: vi.fn(),
  getIntegrationCredentialValue: vi.fn(),
  applyDeliveryFeedback: vi.fn(),
  claimWebhookEventLease: vi.fn(),
  completeWebhookEventLease: vi.fn(),
  releaseWebhookEventLease: vi.fn(),
  recordWebhookLog: vi.fn(),
  reportWebhookError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mocks.applyRateLimit,
  rateLimiters: { mailFeedbackWebhook: { id: "mail-feedback-webhook", limit: 300, windowSeconds: 60 } },
}));
vi.mock("@/lib/integration-credentials", () => ({
  getIntegrationCredentialValue: mocks.getIntegrationCredentialValue,
  providerUnreadableKeys: vi.fn(),
}));
vi.mock("@/lib/email/delivery-feedback", () => ({ applyDeliveryFeedback: mocks.applyDeliveryFeedback }));
vi.mock("@/lib/webhook-claim-lease", () => ({
  claimWebhookEventLease: mocks.claimWebhookEventLease,
  completeWebhookEventLease: mocks.completeWebhookEventLease,
  releaseWebhookEventLease: mocks.releaseWebhookEventLease,
}));
vi.mock("@/lib/webhook-log", () => ({ recordWebhookLog: mocks.recordWebhookLog }));
vi.mock("@/lib/observability-bridge", () => ({ reportWebhookError: mocks.reportWebhookError }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { POST } from "@/app/api/webhooks/mail-feedback/[service]/route";

const PASSWORD = "w".repeat(40);
const LEASE = new Date("2026-07-01T00:00:00.000Z");
const HARD_BOUNCE = {
  RecordType: "Bounce",
  ID: 692560173,
  Type: "HardBounce",
  TypeCode: 1,
  Metadata: { "club-email-id": "0b6f2f8e-2a4c-4b47-9f3e-1d2c3b4a5f60" },
  Email: "member@example.test",
};

const BASIC = `Basic ${Buffer.from(`webhook:${PASSWORD}`).toString("base64")}`;

function post(service: string, body: unknown, authorization: string | null = BASIC, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
  if (authorization) headers.authorization = authorization;
  return POST(
    new NextRequest(`http://localhost/api/webhooks/mail-feedback/${service}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ service }) },
  );
}

/** The club's relay, declared as going through `service` (`EMAIL_RELAY_SERVICE`); none when null. */
function declareRelayService(service: string | null) {
  vi.stubEnv("USE_SMTP_RELAY", "true");
  vi.stubEnv("EMAIL_FROM", "club@example.test");
  vi.stubEnv("EMAIL_SERVER_HOST", "smtp.example.test");
  vi.stubEnv("EMAIL_SERVER_PORT", "2525");
  vi.stubEnv("EMAIL_SERVER_USER", "relay-user");
  vi.stubEnv("EMAIL_SERVER_PASSWORD", "relay-pass");
  vi.stubEnv("EMAIL_RELAY_SERVICE", service ?? "");
}

/** Nothing the report names was changed, and no lease was taken. */
function expectNothingChanged() {
  expect(mocks.claimWebhookEventLease).not.toHaveBeenCalled();
  expect(mocks.applyDeliveryFeedback).not.toHaveBeenCalled();
}

describe("the relay services' bounce and complaint webhook (#5520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.applyRateLimit.mockResolvedValue(null);
    mocks.getIntegrationCredentialValue.mockResolvedValue(PASSWORD);
    mocks.applyDeliveryFeedback.mockResolvedValue({});
    mocks.claimWebhookEventLease.mockResolvedValue({ outcome: "claimed", leaseToken: LEASE });
    mocks.completeWebhookEventLease.mockResolvedValue(undefined);
    mocks.releaseWebhookEventLease.mockResolvedValue(undefined);
    mocks.recordWebhookLog.mockResolvedValue(undefined);
    declareRelayService("postmark");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("MUTATION: applies a verified report through the one rule, under the service's own lease", async () => {
    const response = await post("postmark", HARD_BOUNCE);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true, processed: 1, duplicates: 0, ignored: 0 });
    expect(mocks.getIntegrationCredentialValue).toHaveBeenCalledWith("mail-feedback", "postmark_webhook_password");
    expect(mocks.claimWebhookEventLease).toHaveBeenCalledWith(
      expect.objectContaining({ source: "mail-feedback-postmark", eventId: "Bounce:692560173", eventType: "postmark.permanent-bounce" }),
    );
    expect(mocks.applyDeliveryFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ service: "postmark", kind: "permanent-bounce", recipients: ["member@example.test"] }),
    );
    expect(mocks.completeWebhookEventLease).toHaveBeenCalledWith({
      source: "mail-feedback-postmark",
      eventId: "Bounce:692560173",
      leaseToken: LEASE,
    });
  });

  it.each([
    ["a wrong password", `Basic ${Buffer.from(`webhook:${PASSWORD}x`).toString("base64")}`],
    ["no credentials", null],
  ])("MUTATION: refuses a report with %s and changes nothing", async (_label, authorization) => {
    const response = await post("postmark", HARD_BOUNCE, authorization);

    expect(response.status).toBe(401);
    expectNothingChanged();
    expect(mocks.recordWebhookLog).toHaveBeenCalledWith(expect.objectContaining({ source: "mail-feedback-postmark", status: "failure" }));
  });

  it("MUTATION: refuses every report for a service that is not connected, so a club not using it sees no change", async () => {
    declareRelayService("smtp2go");
    mocks.getIntegrationCredentialValue.mockResolvedValue(null);

    const response = await post("smtp2go", { event: "bounce", bounce: "hard", rcpt: "member@example.test", id: "w-1" });

    expect(response.status).toBe(401);
    expectNothingChanged();
  });

  it("MUTATION: a stored secret lets nothing in for a service the relay does not declare", async () => {
    // The club moved from SMTP2GO to Postmark; SMTP2GO's password is still stored and still correct.
    const response = await post("smtp2go", { event: "bounce", bounce: "hard", rcpt: "member@example.test", id: "w-1" });

    expect(response.status).toBe(401);
    expect(mocks.getIntegrationCredentialValue).not.toHaveBeenCalled();
    expectNothingChanged();
    expect(mocks.recordWebhookLog).toHaveBeenCalledWith(
      expect.objectContaining({ source: "mail-feedback-smtp2go", status: "failure", error: expect.stringContaining("EMAIL_RELAY_SERVICE") }),
    );
  });

  it.each([
    ["the relay declares no service", () => declareRelayService(null)],
    ["the relay is not how email is sent", () => vi.stubEnv("USE_SMTP_RELAY", "")],
  ])("MUTATION: refuses every report when %s, whatever is stored", async (_label, arrange) => {
    arrange();

    const response = await post("postmark", HARD_BOUNCE);

    expect(response.status).toBe(401);
    expect(mocks.getIntegrationCredentialValue).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("MUTATION: answers alike for an undeclared service, an unconnected one and a wrong password", async () => {
    const answer = async (response: Response) => ({ status: response.status, body: await response.text() });

    const wrongPassword = await answer(await post("postmark", HARD_BOUNCE, `Basic ${Buffer.from("webhook:wrong").toString("base64")}`));
    const undeclared = await answer(await post("mailgun", HARD_BOUNCE));
    mocks.getIntegrationCredentialValue.mockResolvedValue(null);
    const unconnected = await answer(await post("postmark", HARD_BOUNCE));

    expect(wrongPassword).toEqual({ status: 401, body: JSON.stringify({ error: "Webhook authentication failed" }) });
    expect(undeclared).toEqual(wrongPassword);
    expect(unconnected).toEqual(wrongPassword);
  });

  describe("the 1 MiB body cap", () => {
    const CAP = 1024 * 1024;
    /** A real hard-bounce report padded to exactly `bytes` long. */
    const reportOfSize = (bytes: number) => {
      const empty = JSON.stringify({ ...HARD_BOUNCE, Details: "" });
      return JSON.stringify({ ...HARD_BOUNCE, Details: "x".repeat(bytes - empty.length) });
    };

    it("MUTATION: reads a report of exactly the cap", async () => {
      const body = reportOfSize(CAP);
      expect(Buffer.byteLength(body)).toBe(CAP);

      const response = await post("postmark", body);

      expect(response.status).toBe(200);
      expect(mocks.applyDeliveryFeedback).toHaveBeenCalledTimes(1);
    });

    it("MUTATION: refuses a report one byte over the cap with 413 and changes nothing", async () => {
      const response = await post("postmark", reportOfSize(CAP + 1));

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({ error: "Webhook payload too large" });
      expectNothingChanged();
      expect(mocks.recordWebhookLog).toHaveBeenCalledWith(
        expect.objectContaining({ source: "mail-feedback-postmark", status: "failure", error: "Payload too large" }),
      );
    });

    it("MUTATION: refuses a declared length over the cap without reading the body", async () => {
      const response = await post("postmark", HARD_BOUNCE, BASIC, { "content-length": String(CAP + 1) });

      expect(response.status).toBe(413);
      expectNothingChanged();
    });

    it("MUTATION: answers a too-large body alike for the connected service and one that is not declared", async () => {
      const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
      const oversize = { "content-length": String(CAP + 1) };

      const connected = await answer(await post("postmark", HARD_BOUNCE, BASIC, oversize));
      const undeclared = await answer(await post("mailgun", HARD_BOUNCE, BASIC, oversize));

      expect(connected.status).toBe(413);
      expect(undeclared).toEqual(connected);
      expect(mocks.getIntegrationCredentialValue).not.toHaveBeenCalled();
    });

    it("MUTATION: answers an invalid content-length alike for the connected service and one that is not declared", async () => {
      const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
      const invalid = { "content-length": "not-a-length" };

      const connected = await answer(await post("postmark", HARD_BOUNCE, BASIC, invalid));
      const undeclared = await answer(await post("mailgun", HARD_BOUNCE, BASIC, invalid));

      expect(connected).toEqual({ status: 400, body: JSON.stringify({ error: "Invalid content-length header" }) });
      expect(undeclared).toEqual(connected);
      expect(mocks.getIntegrationCredentialValue).not.toHaveBeenCalled();
      expectNothingChanged();
    });
  });

  it("MUTATION: the same report delivered twice changes nothing the second time", async () => {
    mocks.claimWebhookEventLease.mockResolvedValueOnce({ outcome: "claimed", leaseToken: LEASE });
    mocks.claimWebhookEventLease.mockResolvedValueOnce({ outcome: "duplicate_completed" });

    expect((await post("postmark", HARD_BOUNCE)).status).toBe(200);
    const again = await post("postmark", HARD_BOUNCE);

    expect(again.status).toBe(200);
    await expect(again.json()).resolves.toEqual({ received: true, processed: 0, duplicates: 1, ignored: 0 });
    expect(mocks.applyDeliveryFeedback).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: is rate limited before the secret is read", async () => {
    mocks.applyRateLimit.mockResolvedValue(new Response("slow down", { status: 429 }));

    const response = await post("postmark", HARD_BOUNCE);

    expect(response.status).toBe(429);
    expect(mocks.getIntegrationCredentialValue).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("MUTATION: a report the rule does not act on takes no lease and is counted as ignored", async () => {
    const response = await post("postmark", { ...HARD_BOUNCE, Type: "Transient", TypeCode: 2 });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true, processed: 0, duplicates: 0, ignored: 1 });
    expectNothingChanged();
    expect(mocks.completeWebhookEventLease).not.toHaveBeenCalled();
    expect(mocks.recordWebhookLog).toHaveBeenCalledWith(
      expect.objectContaining({ source: "mail-feedback-postmark", eventType: "postmark.ignored", status: "success" }),
    );
  });

  it("MUTATION: a service sending every delivery leaves no lease row behind", async () => {
    declareRelayService("smtp2go");

    const response = await post("smtp2go", {
      event: "delivered",
      rcpt: "member@example.test",
      email_id: "1TTTHD-0001Su-V0",
      time: "2026-07-01T00:00:05Z",
    });

    expect(response.status).toBe(200);
    expectNothingChanged();
  });

  it("MUTATION: releases the lease and answers 500 when the rule fails, so the service redelivers", async () => {
    mocks.applyDeliveryFeedback.mockRejectedValue(new Error("database unavailable"));

    const response = await post("postmark", HARD_BOUNCE);

    expect(response.status).toBe(500);
    expect(mocks.completeWebhookEventLease).not.toHaveBeenCalled();
    expect(mocks.releaseWebhookEventLease).toHaveBeenCalledWith({
      source: "mail-feedback-postmark",
      eventId: "Bounce:692560173",
      leaseToken: LEASE,
    });
  });

  it("MUTATION: answers 503 while another attempt holds the report's lease", async () => {
    mocks.claimWebhookEventLease.mockResolvedValue({ outcome: "in_progress" });

    const response = await post("postmark", HARD_BOUNCE);

    expect(response.status).toBe(503);
    expect(mocks.applyDeliveryFeedback).not.toHaveBeenCalled();
  });

  describe("a SendGrid batch", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const TIMESTAMP = "1782864000";
    const bounce = (id: string) => ({
      event: "bounce",
      type: "bounce",
      email: `${id}@example.test`,
      sg_event_id: id,
      sg_message_id: `${id}.filter0001`,
    });
    const postBatch = (events: unknown[]) => {
      const body = JSON.stringify(events);
      return post("sendgrid", body, null, {
        "x-twilio-email-event-webhook-timestamp": TIMESTAMP,
        "x-twilio-email-event-webhook-signature": sign("sha256", Buffer.from(TIMESTAMP + body), privateKey).toString("base64"),
      });
    };

    beforeEach(() => {
      declareRelayService("sendgrid");
      mocks.getIntegrationCredentialValue.mockResolvedValue(
        publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      );
    });

    it("MUTATION: a report that fails does not hold back the rest, and the batch is answered 500 for a redelivery", async () => {
      mocks.applyDeliveryFeedback.mockImplementation(async (event: { recipients: string[] }) => {
        if (event.recipients[0] === "second@example.test") throw new Error("database unavailable");
        return {};
      });

      const response = await postBatch([bounce("first"), bounce("second"), bounce("third")]);

      expect(response.status).toBe(500);
      expect(mocks.applyDeliveryFeedback).toHaveBeenCalledTimes(3);
      expect(mocks.completeWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual(["first", "third"]);
      expect(mocks.releaseWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual(["second"]);
    });

    it("MUTATION: a report another attempt holds does not hold back the rest, and the batch is answered 503", async () => {
      mocks.claimWebhookEventLease.mockImplementation(async ({ eventId }: { eventId: string }) =>
        eventId === "first" ? { outcome: "in_progress" } : { outcome: "claimed", leaseToken: LEASE },
      );

      const response = await postBatch([bounce("first"), bounce("second")]);

      expect(response.status).toBe(503);
      expect(mocks.applyDeliveryFeedback).toHaveBeenCalledTimes(1);
      expect(mocks.completeWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual(["second"]);
    });

    it("reads a batch of more than a thousand events", async () => {
      const events = Array.from({ length: 1200 }, (_unused, index) => ({ event: "delivered", sg_event_id: `d${index}` }));

      const response = await postBatch([...events, bounce("last")]);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ received: true, processed: 1, duplicates: 0, ignored: 1200 });
    });
  });

  it("refuses a verified body that is not a report the service sends", async () => {
    const response = await post("postmark", { hello: "world" });

    expect(response.status).toBe(400);
    expectNothingChanged();
  });

  it("answers 404 for a service the app does not know, before anything else", async () => {
    const response = await post("mailchimp", HARD_BOUNCE);

    expect(response.status).toBe(404);
    expect(mocks.applyRateLimit).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  describe("Mailgun, whose signature does not cover the report", () => {
    const KEY = "mailgun-signing-key-0123456789";
    const signed = (id: string, event = "failed") => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const token = "t".repeat(50);
      return {
        signature: { timestamp, token, signature: createHmac("sha256", KEY).update(timestamp + token).digest("hex") },
        "event-data": { event, severity: "permanent", reason: "bounce", id, recipient: "member@example.test" },
      };
    };

    beforeEach(() => {
      declareRelayService("mailgun");
      mocks.getIntegrationCredentialValue.mockResolvedValue(KEY);
    });

    it("MUTATION: a used signature carrying another report changes nothing", async () => {
      mocks.claimWebhookEventLease.mockImplementation(async ({ eventId }: { eventId: string }) =>
        eventId.startsWith("token:") ? { outcome: "duplicate_completed" } : { outcome: "claimed", leaseToken: LEASE },
      );

      const response = await post("mailgun", signed("forged-new-id"), null);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ received: true, processed: 0, duplicates: 1, ignored: 0 });
      expect(mocks.applyDeliveryFeedback).not.toHaveBeenCalled();
    });

    it("MUTATION: a fresh signature on a report already done is spent, not given back", async () => {
      mocks.claimWebhookEventLease.mockImplementation(async ({ eventId }: { eventId: string }) =>
        eventId.startsWith("token:") ? { outcome: "claimed", leaseToken: LEASE } : { outcome: "duplicate_completed" },
      );

      const response = await post("mailgun", signed("e-1"), null);

      expect(response.status).toBe(200);
      expect(mocks.applyDeliveryFeedback).not.toHaveBeenCalled();
      expect(mocks.releaseWebhookEventLease).not.toHaveBeenCalled();
      expect(mocks.completeWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual([`token:${"t".repeat(50)}`]);
    });

    it("claims and completes both the token's lease and the report's", async () => {
      expect((await post("mailgun", signed("e-1"), null)).status).toBe(200);

      expect(mocks.applyDeliveryFeedback).toHaveBeenCalledTimes(1);
      expect(mocks.completeWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual([`token:${"t".repeat(50)}`, "e-1"]);
    });

    it("MUTATION: spends the token of a report the rule does not act on, and takes no lease for the report", async () => {
      const response = await post("mailgun", signed("d-1", "delivered"), null);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ received: true, processed: 0, duplicates: 0, ignored: 1 });
      expect(mocks.applyDeliveryFeedback).not.toHaveBeenCalled();
      const token = `token:${"t".repeat(50)}`;
      expect(mocks.claimWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual([token]);
      expect(mocks.completeWebhookEventLease.mock.calls.map(([lease]) => lease.eventId)).toEqual([token]);
    });
  });
});
