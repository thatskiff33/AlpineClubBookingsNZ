import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The bounce mailbox setup route (#5517, INV-INT-048): who may name the
 * mailbox, and the checks a draft passes before anything is stored. The
 * server named here is where the stored password is sent, so the gate and the
 * refusal of private or local servers are what this pins.
 */

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireRecentAuth: vi.fn(),
  createAuditLog: vi.fn(),
  getBounceMailboxStatus: vi.fn(),
  saveBounceMailboxSettings: vi.fn(),
  turnOffBounceMailbox: vi.fn(),
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: mocks.requireRecentAuth }));
vi.mock("@/lib/audit", () => ({
  createAuditLog: mocks.createAuditLog,
  getAuditRequestContext: () => ({ id: null, ipAddress: null, userAgent: null }),
}));
vi.mock("@/lib/integration-credentials", () => ({ INTEGRATION_CREDENTIAL_VALUE_MAX_LENGTH: 4096 }));
vi.mock("@/lib/email/bounce-mailbox-config", async () => {
  class BounceMailboxPasswordRequiredError extends Error {
    constructor() {
      super("Enter the mailbox's password.");
    }
  }
  class BounceMailboxChangedError extends Error {
    constructor() {
      super("Someone else changed the bounce mailbox at the same time.");
    }
  }
  return {
    BounceMailboxChangedError,
    BounceMailboxPasswordRequiredError,
    getBounceMailboxStatus: mocks.getBounceMailboxStatus,
    saveBounceMailboxSettings: mocks.saveBounceMailboxSettings,
    turnOffBounceMailbox: mocks.turnOffBounceMailbox,
  };
});

const { BounceMailboxChangedError, BounceMailboxPasswordRequiredError } = await import("@/lib/email/bounce-mailbox-config");
const { DELETE, GET, PUT } = await import("../route");

const VALID = {
  host: "Mail.Club.Example.org",
  port: 993,
  tls: "IMPLICIT",
  username: "bounces@club.example.org",
  folder: "",
  password: "correct horse",
};

function request(method: "PUT" | "DELETE", body?: unknown) {
  return new Request("https://club.example.org/api/admin/email-bounce-mailbox", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A session past `support`; the real `isFullAdmin` reads its role token. */
function asAdmin(fullAdmin: boolean) {
  mocks.requireAdmin.mockResolvedValue({
    ok: true,
    session: { user: { id: "admin-1", accessRoles: fullAdmin ? ["ADMIN"] : ["ADMIN_BOOKINGS"] } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  asAdmin(true);
  mocks.requireRecentAuth.mockResolvedValue({ ok: true });
  mocks.getBounceMailboxStatus.mockResolvedValue({ settings: null, password: "not-set" });
  mocks.saveBounceMailboxSettings.mockResolvedValue({ changedFields: [], passwordReplaced: true, readPositionReset: true, googleAccess: null });
  mocks.turnOffBounceMailbox.mockResolvedValue({ googleAccess: null });
});

describe("GET /api/admin/email-bounce-mailbox", () => {
  it("answers with the status, behind the support view permission", async () => {
    const response = await GET();
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "support", level: "view" } });
    await expect(response.json()).resolves.toEqual({ settings: null, password: "not-set" });
  });
});

describe("PUT /api/admin/email-bounce-mailbox", () => {
  it("stores the normalised draft and the password for a Full Admin", async () => {
    const response = await PUT(request("PUT", VALID));
    expect(response.status).toBe(200);
    expect(mocks.saveBounceMailboxSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" },
        password: "correct horse",
        actor: { kind: "admin", memberId: "admin-1" },
      }),
    );
  });

  it("keeps the stored password when the box is left empty", async () => {
    await PUT(request("PUT", { ...VALID, password: "" }));
    expect(mocks.saveBounceMailboxSettings).toHaveBeenCalledWith(expect.objectContaining({ password: null }));
  });

  it("refuses, and records the refusal, for an admin who is not a Full Admin", async () => {
    asAdmin(false);
    const response = await PUT(request("PUT", VALID));
    expect(response.status).toBe(403);
    expect(mocks.saveBounceMailboxSettings).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "email.bounce_mailbox.denied", category: "security", outcome: "failure" }),
    );
  });

  it("asks for a fresh sign-in before changing anything", async () => {
    mocks.requireRecentAuth.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) });
    expect((await PUT(request("PUT", VALID))).status).toBe(403);
    expect(mocks.saveBounceMailboxSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["this machine by name", { host: "localhost" }],
    ["a loopback address", { host: "127.0.0.1" }],
    ["a private network address", { host: "10.1.2.3" }],
    ["a link-local address", { host: "169.254.169.254" }],
    ["an address with a scheme", { host: "imaps://mail.example.org" }],
    ["an address with a port", { host: "mail.example.org:993" }],
    ["no server", { host: " " }],
    ["port 0", { port: 0 }],
    ["a port past 65535", { port: 70000 }],
    ["no user name", { username: "" }],
    ["a folder with a line break", { folder: "INBOX\r\nA1 DELETE INBOX" }],
    ["a password with a line break", { password: "secret\r\nA1 LOGOUT" }],
    ["a cleartext connection", { tls: "NONE" }],
    ["a field the route does not know", { secure: false }],
  ])("refuses %s and stores nothing", async (_label, change) => {
    const response = await PUT(request("PUT", { ...VALID, ...change }));
    expect(response.status).toBe(400);
    expect(mocks.saveBounceMailboxSettings).not.toHaveBeenCalled();
  });

  it("says the password is needed when the save would pair a new server with the old one", async () => {
    mocks.saveBounceMailboxSettings.mockRejectedValue(new BounceMailboxPasswordRequiredError());
    const response = await PUT(request("PUT", { ...VALID, password: "" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Enter the mailbox's password." });
  });
});

describe("PUT racing another save", () => {
  it("answers 409 when someone else changed the mailbox first", async () => {
    mocks.saveBounceMailboxSettings.mockRejectedValue(new BounceMailboxChangedError());
    expect((await PUT(request("PUT", VALID))).status).toBe(409);
  });
});

describe("DELETE racing a first-ever setup (#5518 review)", () => {
  it("answers 409 in words, not an unworded failure, when the settings row changed under it", async () => {
    mocks.turnOffBounceMailbox.mockRejectedValueOnce(new BounceMailboxChangedError());
    const response = await DELETE(request("DELETE"));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Someone else changed the bounce mailbox at the same time." });
  });
});

describe("DELETE /api/admin/email-bounce-mailbox", () => {
  it("turns bounce reading off for a Full Admin", async () => {
    const response = await DELETE(request("DELETE"));
    expect(response.status).toBe(200);
    expect(mocks.turnOffBounceMailbox).toHaveBeenCalledWith(expect.objectContaining({ actor: { kind: "admin", memberId: "admin-1" } }));
  });

  it("refuses an admin who is not a Full Admin", async () => {
    asAdmin(false);
    expect((await DELETE(request("DELETE"))).status).toBe(403);
    expect(mocks.turnOffBounceMailbox).not.toHaveBeenCalled();
  });
});

describe("the answer after a Google sign-in is removed (ALP-1172)", () => {
  it.each([
    ["PUT", () => mocks.saveBounceMailboxSettings.mockResolvedValue({ changedFields: [], passwordReplaced: true, readPositionReset: true, googleAccess: "not-confirmed" }), () => PUT(request("PUT", VALID))],
    ["DELETE", () => mocks.turnOffBounceMailbox.mockResolvedValue({ googleAccess: "not-confirmed" }), () => DELETE(request("DELETE"))],
  ])("%s succeeds, and says Google did not confirm, even when the status cannot be read just then", async (_method, arrange, send) => {
    arrange();
    mocks.getBounceMailboxStatus.mockRejectedValue(new Error("database unavailable"));
    const response = await send();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ googleAccess: "not-confirmed" });
  });
});
