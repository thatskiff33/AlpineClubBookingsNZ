import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { declareEnvironmentRole, expectEnvironmentRolePremise } from "@/lib/__tests__/helpers/environment-role";

/**
 * #5518 (INV-INT-052): connecting a Google or Microsoft bounce mailbox, with
 * the provider stubbed. A sign-in finishes only for the administrator who
 * started it, from the browser it started in, while the recent-auth proof it
 * started with lasts, and once; when it does, the mailbox, the app's secret
 * and the refresh token are written together and any password goes. Every
 * other way it ends removes the pending sign-in, unless it was not theirs.
 */

vi.mock("server-only", () => ({}));

type Credential = { status: "configured"; value: string; version: string };

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  credentials: {} as Record<string, Credential>,
  versions: 0,
}));

const mocks = vi.hoisted(() => ({
  setCredential: vi.fn(),
  deleteCredential: vi.fn(),
  createAuditLog: vi.fn(),
}));

const tx = vi.hoisted(() => ({
  bounceMailboxSettings: {
    findUnique: vi.fn(async () => state.row),
    upsert: vi.fn(async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
      state.row = state.row ? { ...state.row, ...update } : { signIn: "PASSWORD", host: null, username: null, folder: null, ...create };
      return state.row;
    }),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      state.row = { ...state.row, ...data };
      return state.row;
    }),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: { environmentSafetySettings: { findUnique: async () => null } } }));
vi.mock("@/lib/integration-credentials", () => ({
  withCredentialTransaction: async (_providers: unknown, work: (client: typeof tx) => Promise<unknown>) => work(tx),
  readIntegrationCredentialRow: async (_db: unknown, _provider: string, key: string) =>
    state.credentials[key] ?? { status: "not_configured" },
  setIntegrationCredentialInTransaction: mocks.setCredential,
  deleteIntegrationCredentialInTransaction: mocks.deleteCredential,
}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));

const { startBounceMailboxSignIn, completeBounceMailboxSignIn, BounceMailboxClientSecretRequiredError } = await import(
  "../bounce-mailbox-sign-in"
);
const { BounceMailboxSignInFailure } = await import("../bounce-mailbox-oauth");
const { StaleCredentialWriteError } = await import("@/lib/integration-credential-actor");
const { RECENT_AUTH_WINDOW_MS } = await import("@/lib/recent-auth");

const NOW = new Date("2026-07-01T00:00:00.000Z");
const ACTOR = { kind: "admin", memberId: "admin-1" } as const;
const REDIRECT = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";
const DRAFT = { provider: "GOOGLE", clientId: "123.apps.googleusercontent.com", tenant: null, folder: "INBOX" } as const;
const PENDING = "oauth-pending-sign-in";

type Expectation = { expect: "any" } | { expect: "version"; version: string };

/** The credential store as it behaves: versions move on every write, and a version claim on a moved row loses. */
function storeBehaves() {
  const stale = (key: string, expectation: Expectation) =>
    new StaleCredentialWriteError({ provider: "bounce-mailbox", key, expectation, observedVersion: state.credentials[key]?.version ?? null });
  mocks.setCredential.mockImplementation(async ({ key, value, expect: expectation }: { key: string; value: string; expect: Expectation }) => {
    if (expectation.expect === "version" && state.credentials[key]?.version !== expectation.version) throw stale(key, expectation);
    const version = `v${++state.versions}`;
    state.credentials[key] = { status: "configured", value, version };
    return { version };
  });
  mocks.deleteCredential.mockImplementation(async ({ key, expect: expectation }: { key: string; expect: Expectation }) => {
    const current = state.credentials[key];
    if (!current) return false;
    if (expectation.expect === "version" && current.version !== expectation.version) throw stale(key, expectation);
    delete state.credentials[key];
    return true;
  });
}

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

function start(overrides: Partial<Parameters<typeof startBounceMailboxSignIn>[0]> = {}) {
  return startBounceMailboxSignIn({
    draft: DRAFT,
    clientSecret: "client secret",
    redirectUri: REDIRECT,
    actor: ACTOR,
    now: NOW,
    proofEndsAtMs: null,
    ...overrides,
  });
}

/** Start a sign-in, as the store would keep it, and forget the calls it made. */
async function started(clientSecret: string | null = "client secret") {
  const result = await start({ clientSecret });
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
  mocks.createAuditLog.mockResolvedValue(undefined);
  state.row = null;
  state.credentials = {};
  state.versions = 0;
  storeBehaves();
});

describe("startBounceMailboxSignIn", () => {
  it("stores the app, its secret, the state and PKCE verifier, who and until when, and changes nothing the job reads", async () => {
    const { state: signInState, authorizationUrl } = await start();
    const write = mocks.setCredential.mock.calls[0]![0] as { key: string; value: string; actor: unknown };
    expect(write).toMatchObject({ key: PENDING, actor: ACTOR, expect: { expect: "any" } });
    const pending = JSON.parse(write.value) as Record<string, string>;
    expect(pending).toMatchObject({ ...DRAFT, clientSecret: "client secret", state: signInState, memberId: "admin-1" });

    const url = new URL(authorizationUrl);
    expect(url.searchParams.get("state")).toBe(signInState);
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(pending.codeVerifier!).digest("base64url"));
    expect(authorizationUrl).not.toContain("client%20secret");
    expect(tx.bounceMailboxSettings.update).not.toHaveBeenCalled();
    expect(tx.bounceMailboxSettings.upsert).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.sign_in_started" }), tx);
  });

  it("ends the sign-in and its cookie when the recent-auth proof it started with runs out", async () => {
    const proofEndsAtMs = NOW.getTime() + 4.5 * 60_000;
    const { maxAgeSeconds } = await start({ proofEndsAtMs });
    expect(JSON.parse(state.credentials[PENDING]!.value)).toMatchObject({ expiresAt: "2026-07-01T00:04:30.000Z" });
    expect(maxAgeSeconds).toBe(270);
  });

  it("lasts one recent-auth window when there is no proof to end with (officer sign-in rolled back)", async () => {
    const { maxAgeSeconds } = await start({ proofEndsAtMs: null });
    expect(JSON.parse(state.credentials[PENDING]!.value)).toMatchObject({
      expiresAt: new Date(NOW.getTime() + RECENT_AUTH_WINDOW_MS).toISOString(),
    });
    expect(maxAgeSeconds).toBe(RECENT_AUTH_WINDOW_MS / 1000);
  });

  it("reuses the stored secret only for the app already connected", async () => {
    state.row = { signIn: "GOOGLE", oauthClientId: DRAFT.clientId, oauthTenant: null };
    state.credentials["oauth-client-secret"] = { status: "configured", value: "stored secret", version: "s1" };
    await start({ clientSecret: null });
    expect(JSON.parse(state.credentials[PENDING]!.value)).toMatchObject({ clientSecret: "stored secret" });

    vi.clearAllMocks();
    await expect(start({ draft: { ...DRAFT, clientId: "another-app" }, clientSecret: null })).rejects.toBeInstanceOf(
      BounceMailboxClientSecretRequiredError,
    );
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });

  it("reads a Microsoft directory as the screen does when deciding it is the same app", async () => {
    state.row = { signIn: "MICROSOFT", oauthClientId: "ms-app", oauthTenant: "example.onmicrosoft.com" };
    state.credentials["oauth-client-secret"] = { status: "configured", value: "stored secret", version: "s1" };
    await start({
      draft: { provider: "MICROSOFT", clientId: "ms-app", tenant: "Example.onmicrosoft.com", folder: "INBOX" },
      clientSecret: null,
    });
    expect(JSON.parse(state.credentials[PENDING]!.value)).toMatchObject({ clientSecret: "stored secret" });
  });
});

describe("completeBounceMailboxSignIn", () => {
  it("connects the account that signed in, with the app's secret and the refresh token, and removes any password", async () => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(finish({ state: signInState, fetchImpl })).resolves.toEqual({
      provider: "GOOGLE",
      address: "bounces@club.example.org",
      googleAccess: null,
    });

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
    expect(state.credentials[PENDING]).toBeUndefined();
    expect(state.credentials["oauth-client-secret"]?.value).toBe("client secret");
    expect(state.credentials["oauth-refresh-token"]?.value).toBe("refresh-1");
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ key: "password" }));
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.connect" }), tx);
  });

  it("marks the sign-in as exchanging before asking the provider, then claims it as marked", async () => {
    const { state: signInState } = await started();
    const fetchImpl = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      expect(JSON.parse(state.credentials[PENDING]!.value)).toMatchObject({ exchanging: true });
      return grants()("", {});
    });
    await finish({ state: signInState, fetchImpl });
    const marked = mocks.setCredential.mock.calls[0]![0] as { key: string; expect: Expectation };
    expect(marked).toMatchObject({ key: PENDING, expect: { expect: "version", version: "v1" } });
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ key: PENDING, expect: { expect: "version", version: "v2" } }));
  });

  it("locks the settings row, creating it on a first setup, before claiming the sign-in", async () => {
    const { state: signInState } = await started();
    await finish({ state: signInState });
    const claim = mocks.deleteCredential.mock.calls.findIndex(([call]) => call.key === PENDING);
    expect(tx.bounceMailboxSettings.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteCredential.mock.invocationCallOrder[claim]!,
    );
  });

  it("keeps the read position when the same account signs in again", async () => {
    state.row = { signIn: "GOOGLE", username: "bounces@club.example.org", folder: "INBOX", uidValidity: 7n, lastSeenUid: 42n };
    const { state: signInState } = await started();
    await finish({ state: signInState });
    expect(state.row).toMatchObject({ uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: null });
  });

  it.each([
    ["another account", { username: "someone-else@club.example.org" }],
    ["another folder", { folder: "Bounces" }],
    ["another provider", { signIn: "MICROSOFT" }],
  ])("reads the mailbox from its start after a sign-in to %s", async (_label, differs) => {
    state.row = { signIn: "GOOGLE", username: "bounces@club.example.org", folder: "INBOX", uidValidity: 7n, lastSeenUid: 42n, nonBounceMessagesSeen: 5, ...differs };
    const { state: signInState } = await started();
    await finish({ state: signInState });
    expect(state.row).toMatchObject({ uidValidity: null, lastSeenUid: null, nonBounceMessagesSeen: 0 });
  });

  it.each([
    ["a state the browser's cookie does not carry", (s: string) => ({ state: s, cookieState: "another" })],
    ["no cookie at all", (s: string) => ({ state: s, cookieState: null })],
    ["another administrator", (s: string) => ({ state: s, actor: { kind: "admin", memberId: "admin-2" } as const })],
    ["a state that is not the pending one", () => ({ state: "forged", cookieState: "forged" })],
  ])("refuses %s without asking the provider, writing or removing anything", async (_label, override) => {
    const { state: signInState } = await started();
    const before = structuredClone(state.credentials);
    const fetchImpl = grants();
    await expect(finish({ ...override(signInState), fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("not-started"));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.setCredential).not.toHaveBeenCalled();
    expect(mocks.deleteCredential).not.toHaveBeenCalled();
    // The sign-in is left for the administrator and browser it belongs to.
    expect(state.credentials).toEqual(before);
    expect(state.row).toBeNull();
  });

  it("removes a sign-in that ran out, without asking the provider", async () => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(
      finish({ state: signInState, now: new Date(NOW.getTime() + RECENT_AUTH_WINDOW_MS + 1), fetchImpl }),
    ).rejects.toEqual(new BounceMailboxSignInFailure("not-started"));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(state.credentials[PENDING]).toBeUndefined();
    expect(state.row).toBeNull();
  });

  it("removes the sign-in, and asks the provider nothing, when the person cancelled at the provider", async () => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    await expect(finish({ state: signInState, code: null, providerError: "access_denied", fetchImpl })).rejects.toEqual(
      new BounceMailboxSignInFailure("cancelled"),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(state.credentials[PENDING]).toBeUndefined();
  });

  it.each([
    ["token-refused", async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })],
    ["unreachable", async () => Promise.reject(new TypeError("fetch failed"))],
    ["no-address-google", async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "refresh-1" }), { status: 200 })],
    [
      "no-refresh-token",
      async () =>
        new Response(JSON.stringify({ access_token: "a", id_token: idToken({ email: "bounces@club.example.org", email_verified: true }) }), {
          status: 200,
        }),
    ],
  ] as const)("removes the sign-in and its client secret when the exchange ends %s", async (reason, answer) => {
    const { state: signInState } = await started();
    const fetchImpl = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(answer);
    await expect(finish({ state: signInState, fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure(reason));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(state.credentials[PENDING]).toBeUndefined();
    expect(state.credentials["oauth-client-secret"]).toBeUndefined();
    expect(state.row).toBeNull();
  });

  it("makes no token call for a second finish of the same sign-in while the first exchanges its code", async () => {
    const { state: signInState } = await started();
    const second = grants();
    let secondFinish: Promise<unknown> = Promise.resolve();
    const first = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      // A reload lands while the first callback is at the provider.
      secondFinish = finish({ state: signInState, fetchImpl: second });
      // It says the sign-in is finishing, not that someone else changed the mailbox.
      await expect(secondFinish).rejects.toEqual(new BounceMailboxSignInFailure("in-progress"));
      return grants()("", {});
    });
    await expect(finish({ state: signInState, fetchImpl: first })).resolves.toMatchObject({ provider: "GOOGLE" });
    await secondFinish.catch(() => undefined);
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledTimes(1);
    expect(state.credentials["oauth-refresh-token"]?.value).toBe("refresh-1");
  });

  it("makes no token call for a second finish that read the sign-in before the first marked it", async () => {
    const { state: signInState } = await started();
    // Both callbacks read version v1; the first marks it, then the second's mark loses.
    const fetchImpl = grants();
    mocks.setCredential.mockImplementationOnce(async ({ key, value }: { key: string; value: string }) => {
      // The other callback's mark: the same sign-in, now exchanging.
      state.credentials[key] = { ...state.credentials[key]!, value, version: "moved-by-the-other-callback" };
      throw new StaleCredentialWriteError({
        provider: "bounce-mailbox",
        key,
        expectation: { expect: "version", version: "v1" },
        observedVersion: "moved-by-the-other-callback",
      });
    });
    await expect(finish({ state: signInState, fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("in-progress"));
    expect(fetchImpl).not.toHaveBeenCalled();
    // The winner's sign-in is not removed by the loser.
    expect(state.credentials[PENDING]).toBeDefined();
  });

  it.each([
    [
      "a newer start replaced it",
      (key: string) => {
        const newer = { ...JSON.parse(state.credentials[key]!.value), state: "a-newer-start" };
        state.credentials[key] = { ...state.credentials[key]!, value: JSON.stringify(newer), version: "newer-start" };
      },
    ],
    [
      "it was rewritten without the mark",
      (key: string) => {
        state.credentials[key] = { ...state.credentials[key]!, version: "rewritten-unmarked" };
      },
    ],
    [
      "a save or a turn-off removed it",
      (key: string) => {
        delete state.credentials[key];
      },
    ],
  ] as const)("says the mailbox changed, not that the sign-in is finishing, when %s before the mark", async (_what, change) => {
    const { state: signInState } = await started();
    const fetchImpl = grants();
    mocks.setCredential.mockImplementationOnce(async ({ key }: { key: string }) => {
      change(key);
      throw new StaleCredentialWriteError({
        provider: "bounce-mailbox",
        key,
        expectation: { expect: "version", version: "v1" },
        observedVersion: state.credentials[key]?.version ?? null,
      });
    });
    await expect(finish({ state: signInState, fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("changed"));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("changes nothing when a newer start, a save or a turn-off replaced the sign-in during the exchange", async () => {
    const { state: signInState } = await started();
    const fetchImpl = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      // A password save removes the pending sign-in while the code is exchanged.
      delete state.credentials[PENDING];
      return grants()("", {});
    });
    // Google had already given access, which the reason says how to remove.
    await expect(finish({ state: signInState, fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("changed-google"));
    expect(state.credentials["oauth-refresh-token"]).toBeUndefined();
    expect(tx.bounceMailboxSettings.update).not.toHaveBeenCalled();
  });

  it("says how to remove the access when another first-ever setup made the settings row during the exchange", async () => {
    const { state: signInState } = await started();
    tx.bounceMailboxSettings.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" }),
    );
    await expect(finish({ state: signInState, fetchImpl: grants() })).rejects.toEqual(new BounceMailboxSignInFailure("changed-google"));
    expect(state.credentials["oauth-refresh-token"]).toBeUndefined();
  });

  it("says nothing of Google when a Microsoft sign-in is lost during the exchange", async () => {
    const { state: signInState } = await start({ draft: { provider: "MICROSOFT", clientId: "ms-app", tenant: null, folder: "INBOX" } });
    const fetchImpl = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      delete state.credentials[PENDING];
      return grants()("", {});
    });
    await expect(finish({ state: signInState, fetchImpl })).rejects.toEqual(new BounceMailboxSignInFailure("changed"));
  });
});

/**
 * ALP-1172: a finished sign-in that replaces a Google one asks Google to
 * cancel the earlier access, unless the same account signed in again: Google
 * cancels the account's whole grant, the new access included.
 */
describe("completeBounceMailboxSignIn over a Google mailbox (ALP-1172)", () => {
  const EARLIER = ["1", "/", "/0fake", "-earlier-token"].join("");
  const REVOKE = "https://oauth2.googleapis.com/revoke";
  const MICROSOFT = { provider: "MICROSOFT", clientId: "ms-app", tenant: null, folder: "INBOX" } as const;

  // Only the club's declared live site asks Google (INV-CONFIG-003).
  beforeEach(async () => {
    declareEnvironmentRole("production");
    await expectEnvironmentRolePremise("PRODUCTION");
  });
  afterEach(() => vi.unstubAllEnvs());

  function connectedAs(address: string) {
    state.row = { signIn: "GOOGLE", username: address, folder: "INBOX", oauthClientId: DRAFT.clientId, oauthTenant: null };
    state.credentials["oauth-refresh-token"] = { status: "configured", value: EARLIER, version: "r1" };
  }

  /** The token endpoint granting `address`, and Google's revocation endpoint answering `status`. */
  function provider(address: string, status = 200) {
    const exchange = grants(address);
    const revoked: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url !== REVOKE) return exchange(url, init);
      revoked.push(new URLSearchParams(String(init.body)).get("token") ?? "");
      // By now the new access is the one stored, and the earlier one is nowhere.
      expect(state.credentials["oauth-refresh-token"]?.value).toBe("refresh-1");
      return new Response(null, { status });
    };
    return { revoked, fetchImpl };
  }

  async function reconnect(draft: Parameters<typeof startBounceMailboxSignIn>[0]["draft"], fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
    const { state: signInState } = await start({ draft });
    return finish({ state: signInState, fetchImpl });
  }

  it.each([
    ["another Google account", DRAFT, "new@club.example.org"],
    // The same address at Microsoft is another provider's grant altogether.
    ["Microsoft, for the same address", MICROSOFT, "old@club.example.org"],
  ])("cancels the earlier access, never the new one, after a sign-in to %s", async (_label, draft, address) => {
    connectedAs("old@club.example.org");
    const { revoked, fetchImpl } = provider(address);
    await expect(reconnect(draft, fetchImpl)).resolves.toMatchObject({ address, googleAccess: "cancelled" });
    expect(revoked).toEqual([EARLIER]);
    expect(mocks.createAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "email.bounce_mailbox.google_access_cancel", details: "mailbox old@club.example.org; Google confirmed" }),
    );
    // The connect row commits with the change, and names the account by itself should that last one never be written.
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "email.bounce_mailbox.connect",
        details: expect.stringContaining("earlier Google sign-in to old@club.example.org removed, what became of its access at Google is recorded next"),
      }),
      tx,
    );
  });

  it.each([
    ["the same app", DRAFT],
    // Two apps may be registered under one Google project, which shares the grant.
    ["another app", { ...DRAFT, clientId: "456.apps.googleusercontent.com" }],
  ])("asks Google nothing when the same account signs in again through %s, and says so", async (_label, draft) => {
    connectedAs("bounces@club.example.org");
    const { revoked, fetchImpl } = provider("bounces@club.example.org");
    await expect(reconnect(draft, fetchImpl)).resolves.toMatchObject({ googleAccess: "kept-same-account" });
    expect(revoked).toEqual([]);
    expect(state.credentials["oauth-refresh-token"]?.value).toBe("refresh-1");
    const [row] = mocks.createAuditLog.mock.lastCall!;
    expect(row).toMatchObject({
      action: "email.bounce_mailbox.connect",
      details: expect.stringContaining("earlier Google access not cancelled, as that could cancel this sign-in too"),
    });
  });

  it("stays connected when Google does not confirm", async () => {
    connectedAs("old@club.example.org");
    const { fetchImpl } = provider("new@club.example.org", 503);
    await expect(reconnect(DRAFT, fetchImpl)).resolves.toMatchObject({ googleAccess: "not-confirmed" });
    expect(state.row).toMatchObject({ signIn: "GOOGLE", username: "new@club.example.org" });
    expect(JSON.stringify(mocks.createAuditLog.mock.calls.map(([row]) => row))).not.toContain(EARLIER);
  });

  it("connects on a copy without asking Google, which may be the live site's access too", async () => {
    declareEnvironmentRole("non-production");
    connectedAs("old@club.example.org");
    const { revoked, fetchImpl } = provider("new@club.example.org");
    await expect(reconnect(DRAFT, fetchImpl)).resolves.toMatchObject({ googleAccess: "not-live-site" });
    expect(revoked).toEqual([]);
    expect(state.row).toMatchObject({ signIn: "GOOGLE", username: "new@club.example.org" });
  });

  it("cancels nothing for a finish that lost to another change", async () => {
    connectedAs("old@club.example.org");
    const { state: signInState } = await start({ draft: DRAFT });
    const { revoked, fetchImpl } = provider("new@club.example.org");
    const exchangeThenLose = async (url: string, init: RequestInit) => {
      if (url !== REVOKE) delete state.credentials[PENDING];
      return fetchImpl(url, init);
    };
    await expect(finish({ state: signInState, fetchImpl: exchangeThenLose })).rejects.toEqual(new BounceMailboxSignInFailure("changed-google"));
    expect(revoked).toEqual([]);
    expect(state.credentials["oauth-refresh-token"]?.value).toBe(EARLIER);
  });
});
