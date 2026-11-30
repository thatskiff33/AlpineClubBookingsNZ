import { beforeEach, describe, expect, it, vi } from "vitest";

// #5520: a Full Admin removes one relay mail service's stored webhook secret,
// at the version the Email Deliverability page showed.
vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  isFullAdmin: vi.fn(),
  requireRecentAuth: vi.fn(),
  deleteIntegrationCredential: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/access-roles", () => ({ isFullAdmin: mocks.isFullAdmin }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: mocks.requireRecentAuth }));
vi.mock("@/lib/integration-credentials", () => ({
  deleteIntegrationCredential: mocks.deleteIntegrationCredential,
  getIntegrationCredentialValue: vi.fn(),
  providerUnreadableKeys: vi.fn(),
  readIntegrationCredentialRow: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({
  getAuditRequestContext: () => ({ id: null, ipAddress: "1.2.3.4", userAgent: "test" }),
}));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.loggerError, warn: vi.fn() } }));

import { StaleCredentialWriteError } from "@/lib/integration-credential-actor";
import { DELETE } from "../route";

const VERSION = "a".repeat(64);
const STORED = { key: "smtp2go_webhook_password", version: VERSION };
const remove = (query: Record<string, string>) =>
  DELETE(
    new Request(`https://club.example.test/api/admin/integrations/mail-feedback/credentials?${new URLSearchParams(query)}`, {
      method: "DELETE",
    }),
  );

function asAdmin(fullAdmin: boolean) {
  mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "admin-1" } } });
  mocks.isFullAdmin.mockReturnValue(fullAdmin);
}

describe("DELETE /api/admin/integrations/mail-feedback/credentials (#5520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asAdmin(true);
    mocks.requireRecentAuth.mockResolvedValue({ ok: true });
    mocks.deleteIntegrationCredential.mockResolvedValue(undefined);
  });

  it("MUTATION: removes the secret, as the admin, only at the version the page showed", async () => {
    const res = await remove(STORED);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, key: "smtp2go_webhook_password" });
    expect(mocks.deleteIntegrationCredential).toHaveBeenCalledTimes(1);
    expect(mocks.deleteIntegrationCredential).toHaveBeenCalledWith({
      provider: "mail-feedback",
      key: "smtp2go_webhook_password",
      actor: { kind: "admin", memberId: "admin-1" },
      expect: { expect: "version", version: VERSION },
      request: { id: null, ipAddress: "1.2.3.4", userAgent: "test" },
    });
  });

  it.each([
    ["smtp2go_webhook_password"],
    ["mailgun_signing_key"],
    ["postmark_webhook_password"],
    ["sendgrid_verification_key"],
    ["resend_signing_secret"],
  ])("removes any relay service's secret (%s), whichever service is declared", async (key) => {
    expect((await remove({ key, version: VERSION })).status).toBe(200);
    expect(mocks.deleteIntegrationCredential).toHaveBeenCalledWith(expect.objectContaining({ provider: "mail-feedback", key }));
  });

  it("MUTATION: refuses someone who is not signed in as an admin, before anything else", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) });

    expect((await remove(STORED)).status).toBe(401);
    expect(mocks.deleteIntegrationCredential).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses an admin who is not a Full Admin with 403 and removes nothing", async () => {
    asAdmin(false);

    expect((await remove(STORED)).status).toBe(403);
    expect(mocks.requireRecentAuth).not.toHaveBeenCalled();
    expect(mocks.deleteIntegrationCredential).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a Full Admin who has not signed in recently and removes nothing", async () => {
    mocks.requireRecentAuth.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) });

    expect((await remove(STORED)).status).toBe(403);
    expect(mocks.deleteIntegrationCredential).not.toHaveBeenCalled();
  });

  it.each([
    ["another provider's key", { key: "client_secret", version: VERSION }],
    ["Stripe's signing secret", { key: "webhook_secret", version: VERSION }],
    ["no key", { version: VERSION }],
  ])("MUTATION: refuses to remove %s", async (_label, query) => {
    expect((await remove(query)).status).toBe(400);
    expect(mocks.deleteIntegrationCredential).not.toHaveBeenCalled();
  });

  it.each([
    ["no version", { key: "smtp2go_webhook_password" }],
    ["an oversized version", { ...STORED, version: "a".repeat(129) }],
  ])("MUTATION: refuses a removal naming %s, so an unconditional delete cannot be asked for", async (_label, query) => {
    expect((await remove(query)).status).toBe(400);
    expect(mocks.deleteIntegrationCredential).not.toHaveBeenCalled();
  });

  it("MUTATION: answers 409 when the secret was replaced since the page loaded", async () => {
    mocks.deleteIntegrationCredential.mockRejectedValue(
      new StaleCredentialWriteError({
        provider: "mail-feedback",
        key: "smtp2go_webhook_password",
        expectation: { expect: "version", version: VERSION },
        observedVersion: "b".repeat(64),
      }),
    );

    const res = await remove(STORED);

    expect(res.status).toBe(409);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("Reload the page");
    // The token now stored is not the caller's to learn.
    expect(body).not.toContain("b".repeat(64));
  });

  it("answers 500 without detail when the store fails", async () => {
    mocks.deleteIntegrationCredential.mockRejectedValue(new Error("connection lost: postgres://user:pw@db"));

    const res = await remove(STORED);

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("postgres://");
    expect(JSON.stringify(mocks.loggerError.mock.calls)).not.toContain("postgres://");
  });
});
