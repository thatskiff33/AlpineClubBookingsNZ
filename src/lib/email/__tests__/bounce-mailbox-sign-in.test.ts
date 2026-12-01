import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5518 (INV-INT-049): connecting a Google or Microsoft bounce mailbox, with
 * the provider stubbed. A sign-in finishes only for the administrator who
 * started it, from the browser it started in, within 10 minutes, and once;
 * when it does, the mailbox, the app's secret and the refresh token are
 * written together and any password goes.
 */

vi.mock("server-only", () => ({}));

type Credential = { status: string; value?: string; version?: string };

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  credentials: {} as Record<string, Credential>,
}));

const mocks = vi.hoisted(() => ({
  setCredential: vi.fn(),
  deleteCredential: vi.fn(),
  createAuditLog: vi.fn(),
}));

const tx = vi.hoisted(() => ({
  bounceMailboxSettings: {
    findUnique: vi.fn(async () => state.row),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      state.row = { ...data };
      return state.row;
    }),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      state.row = { ...state.row, ...data };
      return state.row;
    }),
    updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (!state.row) return { count: 0 };
      state.row = { ...state.row, ...data };
      return { count: 1 };
    }),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/integration-credentials", () => ({
  withCredentialTransaction: async (_providers: unknown, work: (client: typeof tx) => Promise<unknown>) => work(tx),
  readIntegrationCredentialRow: async (_db: unknown, _provider: string, key: string) =>
    state.credentials[key] ?? { status: "not_configured" },
  setIntegrationCredentialInTransaction: mocks.setCredential,
  deleteIntegrationCredentialInTransaction: mocks.deleteCredential,
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));

const { startBounceMailboxSignIn, completeBounceMailboxSignIn, BounceMailboxClientSecretRequiredError } = await import(
  "../bounce-mailbox-sign-in"
);
const { BounceMailboxSignInFailure } = await import("../bounce-mailbox-oauth");
const { StaleCredentialWriteError } = await import("@/lib/integration-credential-actor");

const NOW = new Date("2026-07-01T00:00:00.000Z");
const ACTOR = { kind: "admin", memberId: "admin-1" } as const;
const REDIRECT = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";
const DRAFT = { provider: "GOOGLE", clientId: "123.apps.googleusercontent.com", tenant: null, folder: "INBOX" } as const;

function idToken(claims: Record<string, unknown>): string {
  return `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

/** The token endpoint, granting `refresh-1` for the account `address`. */
function grants(address = "bounces@club.example.org") {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
    new Response(JSON.stringify({ access_token: "a", refresh_token: "refresh-1", id_token: idToken({ email: address, email_verified: true }) }), {
      status: 200,
    }),
  );
}

/** Start a sign-in, and keep what was stored as pending, as the store would. */
async function started(clientSecret: string | null = "client secret") {
  mocks.setCredential.mockImplementationOnce(async ({ key, value }: { key: string; value: string }) => {
    state.credentials[key] = { status: "configured", value, version: "p1" };
  });
  const result = await startBounceMailboxSignIn({ draft: DRAFT, clientSecret, redirectUri: REDIRECT, actor: ACTOR, now: NOW });
  vi.clearAllMocks();
  return result;
}

function finish(overrides: Partial<Parameters<typeof completeBounceMailboxSignIn>[0]> & { state: string }) {
  return completeBounceMailboxSignIn({
    cookieState: overrides.state,
    code: "code-1",
    providerError: null,
    redirectUri: REDIRECT,
    actor: ACTOR,
    now: new Date(NOW.getTime() + 60_000),
    fetchImpl: grants(),
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.row = null;
  state.credentials = {};
  mocks.deleteCredential.mockResolvedValue(true);
});

describe("startBounceMailboxSignIn", () => {
  it("stores the app, its secret, the state and PKCE verifier, who and until when, and changes nothing the job reads", async () => {
    mocks.setCredential.mockImplementationOnce(async () => undefined);
    const { state: signInState, authorizationUrl } = await startBounceMailboxSignIn({
      draft: DRAFT,
      clientSecret: "client secret",
      redirectUri: REDIRECT,
      actor: ACTOR,
      now: NOW,
    });
    const write = mocks.setCredential.mock.calls[0]![0] as { key: string; value: string; actor: unknown };
    expect(write).toMatchObject({ key: "oauth-pending-sign-in", actor: ACTOR, expect: { expect: "any" } });
    const pending = JSON.parse(write.value) as Record<string, string>;
    expect(pending).toMatchObject({ ...DRAFT, clientSecret: "client secret", state: signInState, memberId: "admin-1", expiresAt: "2026-07-01T00:10:00.000Z" });

    const url = new URL(authorizationUrl);
    expect(url.searchParams.get("state")).toBe(signInState);
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(pending.codeVerifier!).digest("base64url"));
    expect(authorizationUrl).not.toContain("client%20secret");
    expect(tx.bounceMailboxSettings.update).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.sign_in_started" }), tx);
  });

  it("reuses the stored secret only for the app already connected", async () => {
    state.row = { signIn: "GOOGLE", oauthClientId: DRAFT.clientId, oauthTenant: null };
    state.credentials["oauth-client-secret"] = { status: "configured", value: "stored secret", version: "s1" };
    await startBounceMailboxSignIn({ draft: DRAFT, clientSecret: null, redirectUri: REDIRECT, actor: ACTOR, now: NOW });
    expect(JSON.parse((mocks.setCredential.mock.calls[0]![0] as { value: string }).value)).toMatchObject({ clientSecret: "stored secret" });

    vi.clearAllMocks();
    await expect(
      startBounceMailboxSignIn({ draft: { ...DRAFT, clientId: "another-app" }, clientSecret: null, redirectUri: REDIRECT, actor: ACTOR, now: NOW }),
    ).rejects.toBeInstanceOf(BounceMailboxClientSecretRequiredError);
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });
});

describe("completeBounceMailboxSignIn", () => {
  it("connects the account that signed in, with the app's secret and the refresh token, and removes any password", async () => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(finish({ state: signInState, fetchImpl })).resolves.toEqual({ provider: "GOOGLE", address: "bounces@club.example.org" });

    const sent = new URLSearchParams(String(fetchImpl.mock.calls[0]![1].body));
    expect(sent.get("client_secret")).toBe("client secret");
    expect(sent.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state.row).toMatchObject({
      host: "imap.gmail.com",
      port: 993,
      tls: "IMPLICIT",
      username: "bounces@club.example.org",
      folder: "INBOX",
      signIn: "GOOGLE",
      oauthClientId: DRAFT.clientId,
      uidValidity: null,
      lastSeenUid: null,
    });
    expect(mocks.deleteCredential).toHaveBeenCalledWith(
      expect.objectContaining({ key: "oauth-pending-sign-in", expect: { expect: "version", version: "p1" } }),
    );
    expect(mocks.setCredential.mock.calls.map(([call]) => [call.key, call.value])).toEqual([
      ["oauth-client-secret", "client secret"],
      ["oauth-refresh-token", "refresh-1"],
    ]);
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ key: "password" }));
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.connect" }), tx);
  });

  it("locks the settings row before claiming the sign-in, the order a save and a turn-off take", async () => {
    state.row = { signIn: "PASSWORD", username: "old@club.example.org", folder: "INBOX" };
    const { state: signInState } = await started();
    await finish({ state: signInState });
    expect(tx.bounceMailboxSettings.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteCredential.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the read position when the same account signs in again", async () => {
    state.row = { signIn: "GOOGLE", username: "bounces@club.example.org", folder: "INBOX", uidValidity: 7n, lastSeenUid: 42n };
    const { state: signInState } = await started();
    await finish({ state: signInState });
    expect(state.row).toMatchObject({ uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: null });
  });

  it.each([
    ["a state the browser's cookie does not carry", (s: string) => ({ state: s, cookieState: "another" })],
    ["no cookie at all", (s: string) => ({ state: s, cookieState: null })],
    ["another administrator", (s: string) => ({ state: s, actor: { kind: "admin", memberId: "admin-2" } as const })],
    ["a sign-in older than 10 minutes", (s: string) => ({ state: s, now: new Date(NOW.getTime() + 10 * 60_000 + 1) })],
    ["a state that is not the pending one", () => ({ state: "forged", cookieState: "forged" })],
  ])("refuses %s, without asking the provider or writing anything", async (_label, override) => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(finish({ ...override(signInState), fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("not-started"));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.setCredential).not.toHaveBeenCalled();
    expect(state.row).toBeNull();
  });

  it("changes nothing when the person cancelled at the provider", async () => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(finish({ state: signInState, code: null, providerError: "access_denied", fetchImpl })).rejects.toEqual(
      new BounceMailboxSignInFailure("cancelled"),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("changes nothing when a second finish, a save or a turn-off claimed the sign-in first", async () => {
    const { state: signInState } = await started();
    mocks.deleteCredential.mockRejectedValueOnce(
      new StaleCredentialWriteError({ provider: "bounce-mailbox", key: "oauth-pending-sign-in", expectation: { expect: "version", version: "p1" }, observedVersion: "p2" }),
    );
    await expect(finish({ state: signInState })).rejects.toEqual(new BounceMailboxSignInFailure("changed"));
    mocks.deleteCredential.mockResolvedValueOnce(false);
    await expect(finish({ state: signInState })).rejects.toEqual(new BounceMailboxSignInFailure("changed"));
    expect(mocks.setCredential).not.toHaveBeenCalled();
    expect(state.row).toBeNull();
  });
});
