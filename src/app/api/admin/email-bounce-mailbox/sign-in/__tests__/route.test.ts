import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminHref } from "@/lib/admin-hubs";

/**
 * #5518 (INV-INT-052): the bounce mailbox sign-in routes. Who may start and
 * finish one, the checks a start passes before anything is stored, the state
 * cookie, and that the callback returns to the page with a fixed code only.
 */

vi.mock("server-only", () => ({}));

const site = vi.hoisted(() => ({ origin: "https://bookings.example.org" as string | null }));

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireRecentAuth: vi.fn(),
  createAuditLog: vi.fn(),
  start: vi.fn(),
  complete: vi.fn(),
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: mocks.requireRecentAuth }));
vi.mock("@/lib/app-url", () => ({ getAppBaseUrl: () => "https://bookings.example.org" }));
vi.mock("@/config/app-origin", () => ({ configuredAppOrigin: () => site.origin }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/audit", () => ({
  createAuditLog: mocks.createAuditLog,
  getAuditRequestContext: () => ({ id: null, ipAddress: null, userAgent: null }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
// The real cookie name and options, so a cookie the callback is never sent fails here.
vi.mock("@/lib/email/bounce-mailbox-sign-in", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/bounce-mailbox-sign-in")),
  startBounceMailboxSignIn: mocks.start,
  completeBounceMailboxSignIn: mocks.complete,
}));

const { POST } = await import("../route");
const { GET } = await import("../callback/route");
const { BounceMailboxSignInFailure } = await import("@/lib/email/bounce-mailbox-oauth");
const { BOUNCE_MAILBOX_SIGN_IN_MIN_PROOF_MS } = await import("@/lib/email/bounce-mailbox-sign-in");
const { BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR } = await import("@/lib/email/bounce-mailbox-oauth-shared");

const PROOF_ENDS_AT_MS = Date.parse("2026-07-01T00:04:30.000Z");

const START = { provider: "MICROSOFT", clientId: "0000-app", tenant: "Club.onmicrosoft.com", clientSecret: "secret" };

function startRequest(body: unknown) {
  return new Request("https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function callback(query: string, cookie = "state-1") {
  return new NextRequest(`https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback?${query}`, {
    headers: cookie ? { cookie: `bounce_mailbox_oauth_state=${cookie}` } : {},
  });
}

function asAdmin(fullAdmin: boolean) {
  mocks.requireAdmin.mockResolvedValue({
    ok: true,
    session: { user: { id: "admin-1", accessRoles: fullAdmin ? ["ADMIN"] : ["ADMIN_BOOKINGS"] } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  asAdmin(true);
  site.origin = "https://bookings.example.org";
  mocks.requireRecentAuth.mockResolvedValue({ ok: true, proofEndsAtMs: PROOF_ENDS_AT_MS });
  mocks.start.mockResolvedValue({ state: "state-1", authorizationUrl: "https://login.microsoftonline.com/x", maxAgeSeconds: 270 });
  mocks.complete.mockResolvedValue({ provider: "MICROSOFT", address: "bounces@club.example.org", googleAccess: null });
});

describe("POST /api/admin/email-bounce-mailbox/sign-in", () => {
  it("starts the sign-in for a recently signed-in Full Admin, and sets the state cookie for the callback only", async () => {
    const res = await POST(startRequest(START));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ authorizationUrl: "https://login.microsoftonline.com/x" });
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: { provider: "MICROSOFT", clientId: "0000-app", tenant: "club.onmicrosoft.com", folder: "INBOX" },
        clientSecret: "secret",
        redirectUri: "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback",
        actor: { kind: "admin", memberId: "admin-1" },
        // The sign-in ends when the proof it was started with does.
        proofEndsAtMs: PROOF_ENDS_AT_MS,
      }),
    );
    // Starting needs enough of the proof left to finish at the provider.
    expect(mocks.requireRecentAuth).toHaveBeenCalledWith({ minRemainingMs: BOUNCE_MAILBOX_SIGN_IN_MIN_PROOF_MS });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("bounce_mailbox_oauth_state=state-1");
    expect(cookie).toContain("Path=/api/admin/email-bounce-mailbox/sign-in");
    // The cookie lasts exactly as long as the pending sign-in it must match.
    expect(cookie).toContain("Max-Age=270");
    expect(cookie.toLowerCase()).toContain("httponly");
    // The callback the provider returns to is beneath the cookie's path, so the browser sends it there.
    expect("/api/admin/email-bounce-mailbox/sign-in/callback".startsWith(/Path=([^;]+)/.exec(cookie)![1]!)).toBe(true);
  });

  it("refuses an admin who is not a Full Admin, and records it", async () => {
    asAdmin(false);
    expect((await POST(startRequest(START))).status).toBe(403);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.denied" }));
  });

  it("asks for a fresh sign-in first", async () => {
    mocks.requireRecentAuth.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) });
    expect((await POST(startRequest(START))).status).toBe(403);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each([
    ["a tenant that is not a directory name", { ...START, tenant: "evil.example/../x" }],
    ["a client id with a space", { ...START, clientId: "has space" }],
    ["a client secret with a line break", { ...START, clientSecret: "a\nb" }],
    ["another provider", { ...START, provider: "YAHOO" }],
  ])("refuses %s and stores nothing", async (_label, body) => {
    expect((await POST(startRequest(body))).status).toBe(400);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("refuses to start, saying why, while the site has no public address", async () => {
    site.origin = null;
    const res = await POST(startRequest(START));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("reuses the stored secret when none is entered", async () => {
    await POST(startRequest({ ...START, clientSecret: "" }));
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ clientSecret: null }));
  });
});

describe("GET /api/admin/email-bounce-mailbox/sign-in/callback", () => {
  it("finishes the sign-in and returns to the deliverability page, clearing the cookie", async () => {
    const res = await GET(callback("code=c1&state=state-1"));
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ state: "state-1", cookieState: "state-1", code: "c1", providerError: null }),
    );
    const location = new URL(res.headers.get("location")!);
    // The served address: the hub one while the hubs are live (C18 #4815).
    expect(location.pathname).toBe(adminHref("email-deliverability"));
    expect(location.searchParams.get("bounceMailboxConnected")).toBe("MICROSOFT");
    expect(location.searchParams.has("bounceMailboxGoogleAccess")).toBe(false);
    expect(res.headers.get("set-cookie")).toMatch(/bounce_mailbox_oauth_state=;.*Max-Age=0/i);
  });

  it("says, as a fixed code, what became of the Google access it replaced (ALP-1172)", async () => {
    mocks.complete.mockResolvedValue({ provider: "GOOGLE", address: "bounces@club.example.org", googleAccess: "not-confirmed" });
    const location = new URL((await GET(callback("code=c1&state=state-1"))).headers.get("location")!);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      bounceMailboxConnected: "GOOGLE",
      bounceMailboxGoogleAccess: "not-confirmed",
    });
  });

  it("returns a fixed reason, never the provider's words", async () => {
    mocks.complete.mockRejectedValue(new BounceMailboxSignInFailure("token-refused"));
    const res = await GET(callback("error=access_denied&error_description=%3Cscript%3E&state=state-1"));
    const location = new URL(res.headers.get("location")!);
    expect(location.searchParams.get("bounceMailboxError")).toBe("token-refused");
    expect(location.search).not.toContain("script");
  });

  it.each([
    ["not a Full Admin", () => asAdmin(false), "not-allowed"],
    ["an own sign-in that needs confirming again", () => mocks.requireRecentAuth.mockResolvedValue({ ok: false }), "confirm-again"],
  ])("refuses %s without finishing anything", async (_label, arrange, reason) => {
    arrange();
    const res = await GET(callback("code=c1&state=state-1"));
    expect(new URL(res.headers.get("location")!).searchParams.get("bounceMailboxError")).toBe(reason);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("finishes nothing while the site has no public address", async () => {
    site.origin = null;
    const res = await GET(callback("code=c1&state=state-1"));
    expect(new URL(res.headers.get("location")!).searchParams.get("bounceMailboxError")).toBe("not-started");
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("records a refused non-Full-Admin as the other bounce mailbox writes do", async () => {
    asAdmin(false);
    await GET(callback("code=c1&state=state-1"));
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.denied" }));
  });
});
