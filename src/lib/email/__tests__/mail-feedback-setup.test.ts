import { beforeEach, describe, expect, it, vi } from "vitest";

// #5520: what the Email Deliverability page is told about the relay services'
// stored webhook secrets. Every stored secret is listed, the declared
// service's or not, so none is left stored unseen. Metadata only.
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  readIntegrationCredentialRow: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: { integrationCredential: { findMany: mocks.findMany } } }));
vi.mock("@/lib/integration-credentials", () => ({
  getIntegrationCredentialValue: vi.fn(),
  providerUnreadableKeys: vi.fn(),
  readIntegrationCredentialRow: mocks.readIntegrationCredentialRow,
}));

import { getConnectedMailFeedbackServices } from "@/lib/email/mail-feedback/credentials";
import { getMailFeedbackSetup } from "@/lib/email/mail-feedback/setup";

const SET_AT = new Date("2026-06-30T00:00:00.000Z");
const RELAY = {
  USE_SMTP_RELAY: "true",
  EMAIL_FROM: "club@example.test",
  EMAIL_SERVER_HOST: "smtp.example.test",
  EMAIL_SERVER_PORT: "2525",
  EMAIL_SERVER_USER: "relay-user",
  EMAIL_SERVER_PASSWORD: "relay-pass",
} as unknown as NodeJS.ProcessEnv;

/** The store holds these keys; `unreadable` ones no longer decrypt. */
function storeHolds(keys: string[], unreadable: string[] = []) {
  mocks.findMany.mockResolvedValue(keys.map((key) => ({ key, updatedAt: SET_AT })));
  mocks.readIntegrationCredentialRow.mockImplementation(async (_db: unknown, _provider: string, key: string) =>
    unreadable.includes(key)
      ? { status: "needs_reentry", reason: "key changed", version: `${key}-version` }
      : { status: "configured", value: "never-returned", version: `${key}-version` },
  );
}

describe("getMailFeedbackSetup (#5520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeHolds([]);
  });

  it("MUTATION: the declared service's stored secret is the connection, with the version a removal names", async () => {
    storeHolds(["postmark_webhook_password"]);

    await expect(getMailFeedbackSetup({ ...RELAY, EMAIL_RELAY_SERVICE: "postmark" })).resolves.toEqual({
      kind: "relay",
      service: "postmark",
      serviceLabel: "Postmark",
      webhookPath: "/api/webhooks/mail-feedback/postmark",
      credentialKey: "postmark_webhook_password",
      secretState: "set",
      secretSetAt: SET_AT.toISOString(),
      secretVersion: "postmark_webhook_password-version",
      unusedSecrets: [],
    });
  });

  it("MUTATION: a secret stored for another service is listed as unused, and is not the connection", async () => {
    storeHolds(["smtp2go_webhook_password", "mailgun_signing_key"], ["mailgun_signing_key"]);

    const setup = await getMailFeedbackSetup({ ...RELAY, EMAIL_RELAY_SERVICE: "postmark" });

    expect(setup).toMatchObject({ kind: "relay", secretState: "not_set", secretSetAt: null, secretVersion: null });
    expect(setup.unusedSecrets).toEqual([
      {
        service: "smtp2go",
        serviceLabel: "SMTP2GO",
        credentialKey: "smtp2go_webhook_password",
        state: "set",
        setAt: SET_AT.toISOString(),
        version: "smtp2go_webhook_password-version",
      },
      {
        service: "mailgun",
        serviceLabel: "Mailgun",
        credentialKey: "mailgun_signing_key",
        state: "needs_reentry",
        setAt: SET_AT.toISOString(),
        version: "mailgun_signing_key-version",
      },
    ]);
  });

  it.each([
    ["the relay names no service", RELAY, "relay-undeclared"],
    ["email goes through SES", { USE_AWS_SES: "true", EMAIL_FROM: "club@example.test", AWS_REGION: "ap-southeast-2" }, "aws-ses"],
  ])("MUTATION: every stored secret is unused when %s", async (_label, env, kind) => {
    storeHolds(["postmark_webhook_password", "resend_signing_secret"]);

    const setup = await getMailFeedbackSetup(env as unknown as NodeJS.ProcessEnv);

    expect(setup.kind).toBe(kind);
    expect(setup.unusedSecrets.map((secret) => secret.service)).toEqual(["postmark", "resend"]);
  });

  it("never carries a secret's value", async () => {
    storeHolds(["postmark_webhook_password", "smtp2go_webhook_password"]);

    const setup = await getMailFeedbackSetup({ ...RELAY, EMAIL_RELAY_SERVICE: "postmark" });

    expect(JSON.stringify(setup)).not.toContain("never-returned");
  });

  it("leaves out a secret removed while the page was being read", async () => {
    mocks.findMany.mockResolvedValue([{ key: "postmark_webhook_password", updatedAt: SET_AT }]);
    mocks.readIntegrationCredentialRow.mockResolvedValue({ status: "not_configured" });

    const setup = await getMailFeedbackSetup({ ...RELAY, EMAIL_RELAY_SERVICE: "postmark" });

    expect(setup).toMatchObject({ kind: "relay", secretState: "not_set", unusedSecrets: [] });
  });
});

describe("getConnectedMailFeedbackServices (#5520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeHolds([]);
  });

  it("MUTATION: a stored secret that no longer decrypts does not count as connected", async () => {
    storeHolds(["postmark_webhook_password", "mailgun_signing_key"], ["mailgun_signing_key"]);

    await expect(getConnectedMailFeedbackServices()).resolves.toEqual(["postmark"]);
  });

  it("counts nothing as connected when the only stored secret no longer decrypts", async () => {
    storeHolds(["postmark_webhook_password"], ["postmark_webhook_password"]);

    await expect(getConnectedMailFeedbackServices()).resolves.toEqual([]);
  });
});
