import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { declareEnvironmentRole, expectEnvironmentRolePremise } from "@/lib/__tests__/helpers/environment-role";

/**
 * #5517 (INV-INT-048): the bounce mailbox's server and password move as one
 * unit. A stored password is only ever paired with the server and user name
 * it was entered for, and a different mailbox is read from its start.
 */

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> | null;

type Credential = { status: string; value?: string; version?: string };

const state = vi.hoisted(() => ({
  row: null as Row,
  /** #5518: this site's configured public address, or null when it has none. */
  origin: "https://bookings.example.org" as string | null,
  password: { status: "not_configured" } as Credential,
  /** #5518: the OAuth keys, by name; the password is `state.password`. */
  credentials: {} as Record<string, Credential>,
}));

const mocks = vi.hoisted(() => ({
  /** Whether a transaction is open, so a call to Google inside one is seen. */
  transactionOpen: false,
  loggerError: vi.fn(),
  setCredential: vi.fn(),
  deleteCredential: vi.fn(),
  createAuditLog: vi.fn(),
  updateMany: vi.fn(),
  /** The administrator's safer override: null is "never used". */
  readOverride: vi.fn(async (): Promise<unknown> => null),
}));

const tx = vi.hoisted(() => ({
  bounceMailboxSettings: {
    findUnique: vi.fn(async () => state.row),
    // The row lock every writer takes first: it makes an empty row when there is none.
    upsert: vi.fn(async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
      state.row = state.row ? { ...state.row, ...update } : { signIn: "PASSWORD", host: null, username: null, folder: null, ...create };
      return state.row;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const row = state.row;
      if (!row || Object.entries(where).some(([key, value]) => row[key] !== value)) return { count: 0 };
      state.row = { ...row, ...data };
      return { count: 1 };
    }),
    deleteMany: vi.fn(async () => {
      state.row = null;
      return { count: 1 };
    }),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    bounceMailboxSettings: { findUnique: tx.bounceMailboxSettings.findUnique, updateMany: mocks.updateMany },
    environmentSafetySettings: { findUnique: mocks.readOverride },
  },
}));
vi.mock("@/lib/integration-credentials", () => ({
  withCredentialTransaction: async (_providers: unknown, work: (client: typeof tx) => Promise<unknown>) => {
    mocks.transactionOpen = true;
    try {
      return await work(tx);
    } finally {
      mocks.transactionOpen = false;
    }
  },
  readIntegrationCredentialRow: async (_db: unknown, _provider: string, key: string) =>
    key === "password" ? state.password : (state.credentials[key] ?? { status: "not_configured" }),
  setIntegrationCredentialInTransaction: mocks.setCredential,
  deleteIntegrationCredentialInTransaction: mocks.deleteCredential,
}));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));
vi.mock("@/config/app-origin", () => ({ configuredAppOrigin: () => state.origin }));

const {
  BounceMailboxChangedError,
  BounceMailboxPasswordRequiredError,
  getBounceMailboxStatus,
  recordBounceMailboxCheck,
  resolveBounceMailboxConnection,
  saveBounceMailboxSettings,
  saveRotatedBounceMailboxRefreshToken,
  turnOffBounceMailbox,
} = await import("../bounce-mailbox-config");
const { StaleCredentialWriteError } = await import("@/lib/integration-credential-actor");

const ACTOR = { kind: "admin", memberId: "admin-1" } as const;
/** #5518: the address a club registers in its Google or Microsoft app, under the site's public address. */
const REDIRECT_URI = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";
const DRAFT = { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;

function storedMailbox(overrides: Record<string, unknown> = {}) {
  state.row = { id: "default", ...DRAFT, signIn: "PASSWORD", uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: "OK", nonBounceMessagesSeen: 12, ...overrides };
  state.password = { status: "configured", value: "old password" };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  mocks.deleteCredential.mockReset();
  state.row = null;
  state.origin = "https://bookings.example.org";
  state.password = { status: "not_configured" };
  state.credentials = {};
});

describe("getBounceMailboxStatus", () => {
  beforeEach(() => declareEnvironmentRole("production"));
  afterEach(() => vi.unstubAllEnvs());

  it("tells the card the mailbox, whether a password is stored, the last check and the count of other mail, never the password", async () => {
    storedMailbox({ lastCheckedAt: new Date("2026-07-01T00:00:00.000Z"), lastBouncesApplied: 2 });
    const status = await getBounceMailboxStatus();
    expect(status).toEqual({
      settings: DRAFT,
      signIn: "PASSWORD",
      password: "set",
      oauth: null,
      lastCheckedAt: "2026-07-01T00:00:00.000Z",
      lastCheckOutcome: "OK",
      lastBouncesApplied: 2,
      nonBounceMessagesSeen: 12,
      oauthRedirectUri: REDIRECT_URI,
      pendingSignIn: false,
      notReadBecause: null,
    });
    expect(JSON.stringify(status)).not.toContain("old password");
  });

  it("reports no mailbox and no other mail before one is saved", async () => {
    await expect(getBounceMailboxStatus()).resolves.toEqual({
      settings: null,
      signIn: "PASSWORD",
      password: "not-set",
      oauth: null,
      lastCheckedAt: null,
      lastCheckOutcome: null,
      lastBouncesApplied: null,
      nonBounceMessagesSeen: 0,
      oauthRedirectUri: REDIRECT_URI,
      pendingSignIn: false,
      notReadBecause: null,
    });
  });
});

/** ALP-1181 (INV-INT-057): the same check the job makes, so the card cannot say "read" where the job does not. */
describe("getBounceMailboxStatus on a site that does not read the mailbox (ALP-1181)", () => {
  afterEach(() => vi.unstubAllEnvs());

  const override = (answer: () => Promise<unknown>) => () => {
    declareEnvironmentRole("production");
    mocks.readOverride.mockImplementationOnce(answer);
  };

  it.each([
    ["a declared copy", () => declareEnvironmentRole("non-production"), "copy"],
    ["a live site whose safer override is on", override(async () => ({ forceNonProduction: true, updatedAt: new Date(0), updatedByMemberId: null })), "copy"],
    ["a site nobody has declared", () => declareEnvironmentRole(""), "declaration_missing"],
    ["a site declared with a value that is not one", () => declareEnvironmentRole("staging"), "declaration_invalid"],
    [
      "a live site that could not read its safer override",
      override(async () => {
        throw new Error("database unavailable");
      }),
      "override_unreadable",
    ],
  ])("tells the card why on %s, and still shows the mailbox", async (_label, arrange, notReadBecause) => {
    storedMailbox();
    arrange();
    await expect(getBounceMailboxStatus()).resolves.toMatchObject({ settings: DRAFT, notReadBecause });
  });
});

describe("getBounceMailboxStatus with an unfinished sign-in (#5518 review)", () => {
  it.each([
    ["readable", { status: "configured", value: '{"state":"s"}' }],
    ["unreadable", { status: "needs_reentry" }],
  ])("says a %s pending sign-in is stored, and nothing else about it", async (_label, pending) => {
    state.credentials["oauth-pending-sign-in"] = pending;
    const status = await getBounceMailboxStatus();
    expect(status).toMatchObject({ settings: null, pendingSignIn: true });
    expect(JSON.stringify(status)).not.toContain('"state":"s"');
  });

  it("says none is stored when there is none", async () => {
    await expect(getBounceMailboxStatus()).resolves.toMatchObject({ pendingSignIn: false });
  });
});

describe("getBounceMailboxStatus without a public address (#5518)", () => {
  it("gives no redirect address rather than one the provider could never reach", async () => {
    state.origin = null;
    await expect(getBounceMailboxStatus()).resolves.toMatchObject({ oauthRedirectUri: null });
  });
});

describe("saveBounceMailboxSettings", () => {
  it("stores a first mailbox with its password, and reads it from the start", async () => {
    await expect(saveBounceMailboxSettings({ draft: DRAFT, password: "new password", actor: ACTOR })).resolves.toMatchObject({
      passwordReplaced: true,
      readPositionReset: true,
    });
    expect(state.row).toMatchObject({ ...DRAFT, uidValidity: null, lastSeenUid: null, updatedByMemberId: "admin-1" });
    // The row is locked, made on a first save, before the password is written.
    expect(tx.bounceMailboxSettings.upsert.mock.invocationCallOrder[0]).toBeLessThan(mocks.setCredential.mock.invocationCallOrder[0]!);
    expect(mocks.setCredential).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "bounce-mailbox", key: "password", value: "new password", actor: ACTOR, tx }),
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.update" }), tx);
  });

  it.each([
    ["a first mailbox", () => undefined, DRAFT],
    ["a new server", () => storedMailbox(), { ...DRAFT, host: "imap.elsewhere.example.net" }],
    ["a new user name", () => storedMailbox(), { ...DRAFT, username: "someone-else@club.example.org" }],
    ["a stored password that can no longer be read", () => {
        storedMailbox();
        state.password = { status: "needs_reentry" };
      }, DRAFT],
  ])("refuses %s without a password, and writes nothing", async (_label, arrange, draft) => {
    arrange();
    const before = structuredClone(state.row);
    await expect(saveBounceMailboxSettings({ draft, password: null, actor: ACTOR })).rejects.toBeInstanceOf(
      BounceMailboxPasswordRequiredError,
    );
    expect(state.row).toEqual(before);
    expect(mocks.setCredential).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("keeps the password and the read position when only the port changes", async () => {
    storedMailbox();
    await expect(saveBounceMailboxSettings({ draft: { ...DRAFT, port: 143, tls: "STARTTLS" }, password: null, actor: ACTOR })).resolves.toEqual({
      changedFields: ["port", "tls"],
      passwordReplaced: false,
      readPositionReset: false,
      googleAccess: null,
    });
    expect(state.row).toMatchObject({ port: 143, uidValidity: 7n, lastSeenUid: 42n, nonBounceMessagesSeen: 12 });
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });

  it("clears the last check's result, but not the read position, when only the password is replaced", async () => {
    storedMailbox({ lastCheckOutcome: "SIGN_IN_FAILED" });
    await expect(saveBounceMailboxSettings({ draft: DRAFT, password: "corrected password", actor: ACTOR })).resolves.toMatchObject({
      passwordReplaced: true,
      readPositionReset: false,
    });
    expect(state.row).toMatchObject({ uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: null, nonBounceMessagesSeen: 12 });
  });

  it("reads another folder from its start, its count of other mail with it, keeping the password", async () => {
    storedMailbox();
    await expect(saveBounceMailboxSettings({ draft: { ...DRAFT, folder: "Bounces" }, password: null, actor: ACTOR })).resolves.toMatchObject({
      readPositionReset: true,
    });
    expect(state.row).toMatchObject({ folder: "Bounces", uidValidity: null, lastSeenUid: null, lastCheckOutcome: null, nonBounceMessagesSeen: 0 });
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });

  it("moves the server and the password together", async () => {
    storedMailbox();
    await saveBounceMailboxSettings({ draft: { ...DRAFT, host: "imap.elsewhere.example.net" }, password: "their password", actor: ACTOR });
    expect(state.row).toMatchObject({ host: "imap.elsewhere.example.net", lastSeenUid: null });
    expect(mocks.setCredential).toHaveBeenCalledWith(expect.objectContaining({ value: "their password", tx }));
  });
});

describe("saveBounceMailboxSettings against a save that moved the server first", () => {
  it("claims its write on the server it read, so it cannot put the old server back beside a new password", async () => {
    storedMailbox();
    // Another save moved the server between this save's read and its write.
    tx.bounceMailboxSettings.findUnique.mockImplementationOnce(async () => {
      const read = state.row;
      state.row = { ...state.row, host: "imap.elsewhere.example.net" };
      return read;
    });
    await expect(
      saveBounceMailboxSettings({ draft: { ...DRAFT, port: 143, tls: "STARTTLS" }, password: null, actor: ACTOR }),
    ).rejects.toBeInstanceOf(BounceMailboxChangedError);
    expect(state.row).toMatchObject({ host: "imap.elsewhere.example.net", port: 993 });
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("claims its write on the sign-in method it read, so a sign-in landing first is not overwritten (#5518)", async () => {
    storedMailbox({ host: "imap.gmail.com", username: "bounces@club.example.org" });
    // A Google sign-in for the same server and account landed between this save's read and its write.
    tx.bounceMailboxSettings.findUnique.mockImplementationOnce(async () => {
      const read = state.row;
      state.row = { ...state.row, signIn: "GOOGLE", oauthClientId: "client-id" };
      return read;
    });
    await expect(
      saveBounceMailboxSettings({
        draft: { ...DRAFT, host: "imap.gmail.com", username: "bounces@club.example.org", port: 143, tls: "STARTTLS" },
        password: null,
        actor: ACTOR,
      }),
    ).rejects.toBeInstanceOf(BounceMailboxChangedError);
    expect(state.row).toMatchObject({ signIn: "GOOGLE", oauthClientId: "client-id", port: 993 });
    expect(mocks.deleteCredential).not.toHaveBeenCalled();
  });

  it("refuses a first save once another first save has named a mailbox", async () => {
    // Both read no row; the other's committed while this one waited on the lock.
    tx.bounceMailboxSettings.upsert.mockImplementationOnce(async () => {
      state.row = { id: "default", ...DRAFT, host: "imap.elsewhere.example.net", signIn: "PASSWORD" };
      return state.row;
    });
    await expect(saveBounceMailboxSettings({ draft: DRAFT, password: "new password", actor: ACTOR })).rejects.toBeInstanceOf(
      BounceMailboxChangedError,
    );
    expect(state.row).toMatchObject({ host: "imap.elsewhere.example.net" });
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });
});

describe("turnOffBounceMailbox", () => {
  it("removes the settings and the password in one transaction", async () => {
    storedMailbox();
    await turnOffBounceMailbox({ actor: ACTOR });
    expect(state.row).toBeNull();
    // The settings row is locked before any credential, the order every writer takes.
    expect(tx.bounceMailboxSettings.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteCredential.mock.invocationCallOrder[0]!,
    );
    // #5518: every key, so a Google or Microsoft sign-in, finished or not, goes too.
    expect(mocks.deleteCredential.mock.calls.map(([params]) => params.key).sort()).toEqual(
      ["oauth-client-secret", "oauth-pending-sign-in", "oauth-refresh-token", "password"],
    );
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ provider: "bounce-mailbox", key: "password", tx }));
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.turn_off" }), tx);
  });
});

describe("turnOffBounceMailbox with no mailbox yet (#5518 review)", () => {
  it("still takes the row lock first, and leaves no row behind", async () => {
    await turnOffBounceMailbox({ actor: ACTOR });
    expect(tx.bounceMailboxSettings.upsert).toHaveBeenCalledTimes(1);
    expect(tx.bounceMailboxSettings.deleteMany).toHaveBeenCalledTimes(1);
    expect(state.row).toBeNull();
  });
});

describe("resolveBounceMailboxConnection", () => {
  it("is not configured with no row, or a row but no password", async () => {
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({ state: "not-configured" });
    storedMailbox();
    state.password = { status: "not_configured" };
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({ state: "not-configured" });
  });

  it("says when the stored password cannot be read", async () => {
    storedMailbox();
    state.password = { status: "needs_reentry" };
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({
      state: "secret-unreadable",
      mailbox: { ...DRAFT, signIn: "PASSWORD" },
    });
  });

  it("hands the job the mailbox, its password and where it got to", async () => {
    storedMailbox();
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({
      state: "ready",
      connection: { ...DRAFT, signIn: "PASSWORD", auth: { kind: "password", password: "old password" }, uidValidity: 7n, lastSeenUid: 42n },
    });
  });
});

describe("a Google or Microsoft mailbox (#5518)", () => {
  const GMAIL = { host: "imap.gmail.com", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;

  function signedIn(overrides: Record<string, unknown> = {}) {
    state.row = {
      id: "default",
      // A server written by anything else is never where the token is sent.
      host: "mail.elsewhere.example.net",
      port: 143,
      tls: "STARTTLS",
      username: GMAIL.username,
      folder: "INBOX",
      signIn: "GOOGLE",
      oauthClientId: "client-id",
      oauthTenant: null,
      uidValidity: 7n,
      lastSeenUid: 42n,
      nonBounceMessagesSeen: 0,
      ...overrides,
    };
    state.credentials = {
      "oauth-client-secret": { status: "configured", value: "client secret", version: "s1" },
      "oauth-refresh-token": { status: "configured", value: "refresh token", version: "r1" },
    };
  }

  it("shows the provider's server, the account and the app, and whether access is stored, never a secret", async () => {
    signedIn();
    const status = await getBounceMailboxStatus();
    expect(status).toMatchObject({
      settings: GMAIL,
      signIn: "GOOGLE",
      password: "not-set",
      oauth: { clientId: "client-id", tenant: null, access: "set" },
    });
    expect(JSON.stringify(status)).not.toMatch(/client secret|refresh token/);
  });

  it("asks for a new sign-in when either stored secret cannot be read", async () => {
    signedIn();
    state.credentials["oauth-refresh-token"] = { status: "needs_reentry" };
    await expect(getBounceMailboxStatus()).resolves.toMatchObject({ oauth: { access: "needs-reentry" } });
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({
      state: "secret-unreadable",
      mailbox: { ...GMAIL, signIn: "GOOGLE" },
    });
  });

  it("says the same on the card and to the job when one secret is missing and the other unreadable", async () => {
    signedIn();
    delete state.credentials["oauth-client-secret"];
    state.credentials["oauth-refresh-token"] = { status: "needs_reentry" };
    // Nothing to sign in with: not finished on the card, and skipped by the job.
    await expect(getBounceMailboxStatus()).resolves.toMatchObject({ oauth: { access: "not-set" } });
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({ state: "not-configured" });
  });

  it("hands the job the provider's server, the app, the refresh token and its version", async () => {
    signedIn();
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({
      state: "ready",
      connection: {
        ...GMAIL,
        signIn: "GOOGLE",
        uidValidity: 7n,
        lastSeenUid: 42n,
        auth: {
          kind: "oauth",
          provider: "GOOGLE",
          clientId: "client-id",
          tenant: null,
          clientSecret: "client secret",
          refreshToken: "refresh token",
          refreshTokenVersion: "r1",
        },
      },
    });
  });

  it("is not configured while the sign-in has not finished", async () => {
    signedIn();
    delete state.credentials["oauth-refresh-token"];
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({ state: "not-configured" });
  });

  it("switches to a password mailbox only with a password, and removes the sign-in in the same transaction", async () => {
    signedIn({ host: GMAIL.host, port: 993, tls: "IMPLICIT" });
    await expect(saveBounceMailboxSettings({ draft: GMAIL, password: null, actor: ACTOR })).rejects.toBeInstanceOf(
      BounceMailboxPasswordRequiredError,
    );
    await saveBounceMailboxSettings({ draft: GMAIL, password: "app password", actor: ACTOR, fetchImpl: async () => new Response(null, { status: 200 }) });
    expect(state.row).toMatchObject({ signIn: "PASSWORD", oauthClientId: null, oauthTenant: null });
    expect(mocks.deleteCredential.mock.calls.map(([params]) => params.key).sort()).toEqual(
      ["oauth-client-secret", "oauth-pending-sign-in", "oauth-refresh-token"],
    );
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ tx, cause: { kind: "oauth-disconnect" } }));
  });
});

/**
 * ALP-1172 (INV-INT-056): a turn-off, or a password saved over a Google
 * sign-in, asks Google to cancel the access once everything stored has gone,
 * and says whether Google confirmed. Google is stubbed throughout. Only the
 * club's declared live site asks, so that is what these tests declare.
 */
describe("cancelling a Google mailbox's access at Google (ALP-1172)", () => {
  beforeEach(async () => {
    declareEnvironmentRole("production");
    await expectEnvironmentRolePremise("PRODUCTION");
  });
  afterEach(() => vi.unstubAllEnvs());

  const TOKEN = ["1", "/", "/0fake", "-stored-token"].join("");
  const ACCESS_CANCEL = "email.bounce_mailbox.google_access_cancel";

  function connected(overrides: Record<string, unknown> = {}) {
    state.row = {
      id: "default", host: "imap.gmail.com", port: 993, tls: "IMPLICIT", username: DRAFT.username, folder: "INBOX",
      signIn: "GOOGLE", oauthClientId: "client-id", oauthTenant: null, ...overrides,
    };
    state.credentials = {
      "oauth-client-secret": { status: "configured", value: "client secret", version: "s1" },
      "oauth-refresh-token": { status: "configured", value: TOKEN, version: "r1" },
    };
    mocks.deleteCredential.mockImplementation(async ({ key }: { key: string }) => {
      const stored = key in state.credentials;
      delete state.credentials[key];
      return stored;
    });
  }

  /** Google's answer, noting what was still stored, and whether a transaction was open, when it was asked. */
  function google(answer: () => Promise<Response>) {
    const asked: Array<{ body: string; url: string; stored: string[]; row: unknown; inTransaction: boolean }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      asked.push({ body: String(init.body), url, stored: Object.keys(state.credentials), row: state.row, inTransaction: mocks.transactionOpen });
      return answer();
    };
    return { asked, fetchImpl };
  }
  const confirms = async () => new Response(null, { status: 200 });

  const turnOff = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) => turnOffBounceMailbox({ actor: ACTOR, fetchImpl });
  const switchToPassword = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) =>
    saveBounceMailboxSettings({ draft: DRAFT, password: "new password", actor: ACTOR, fetchImpl });

  it.each([
    ["a turn-off", turnOff],
    ["a switch to a password", switchToPassword],
  ])("%s asks Google once, after everything stored has gone and outside the transaction", async (_label, change) => {
    connected();
    const { asked, fetchImpl } = google(confirms);
    await expect(change(fetchImpl)).resolves.toMatchObject({ googleAccess: "cancelled" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ url: "https://oauth2.googleapis.com/revoke", stored: [], inTransaction: false });
    expect(new URLSearchParams(asked[0]!.body).get("token")).toBe(TOKEN);
    // Its audit row is its own, after the transaction's: it says Google confirmed, and for which mailbox.
    expect(mocks.createAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: ACCESS_CANCEL, outcome: "success", memberId: "admin-1", details: `mailbox ${DRAFT.username}; Google confirmed` }),
    );
  });

  // The answer's own row may never be written: the change's row has to name the account by itself.
  it.each([
    ["turn_off", "a turn-off", turnOff],
    ["update", "a switch to a password", switchToPassword],
  ])("names the Google account it dropped in the %s row, which commits with %s", async (action, _label, change) => {
    connected({ username: "earlier@club.example.org" });
    await change(google(confirms).fetchImpl);
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: `email.bounce_mailbox.${action}`,
        details: expect.stringContaining("earlier Google sign-in to earlier@club.example.org removed, what became of its access at Google is recorded next"),
      }),
      tx,
    );
  });

  it.each([
    ["refuses", async () => new Response(JSON.stringify({ error: "invalid_token", error_description: TOKEN }), { status: 400 })],
    ["cannot be reached", async () => Promise.reject(new TypeError(`fetch failed for ${TOKEN}`))],
    ["runs out of time", async () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ])("still removes everything when Google %s, and says it was not confirmed", async (_label, answer) => {
    connected();
    await expect(turnOff(google(answer).fetchImpl)).resolves.toEqual({ googleAccess: "not-confirmed" });
    expect(state.row).toBeNull();
    expect(state.credentials).toEqual({});
    expect(mocks.createAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: ACCESS_CANCEL, outcome: "failure", details: `mailbox ${DRAFT.username}; Google did not confirm` }),
    );
    expect(JSON.stringify([mocks.createAuditLog.mock.calls.map(([row]) => row), mocks.loggerError.mock.calls])).not.toContain(TOKEN);
  });

  it("removes a saved access it cannot read, and says Google was not asked", async () => {
    connected();
    state.credentials["oauth-refresh-token"] = { status: "needs_reentry" };
    const { asked, fetchImpl } = google(confirms);
    await expect(turnOff(fetchImpl)).resolves.toEqual({ googleAccess: "not-confirmed" });
    expect(asked).toEqual([]);
    expect(state.credentials).toEqual({});
    expect(mocks.createAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: ACCESS_CANCEL, outcome: "failure", details: expect.stringContaining("not asked") }),
    );
  });

  // A restored copy holds the live site's own access, readable or not (INV-CONFIG-003).
  it.each([
    ["a copy", "non-production", "configured"],
    ["a copy that cannot read the saved access", "non-production", "needs_reentry"],
    ["a site nobody has declared", "", "configured"],
  ])("removes everything on %s without asking Google, and does not say the access must be removed", async (_label, role, status) => {
    declareEnvironmentRole(role);
    connected();
    state.credentials["oauth-refresh-token"] = { status, value: TOKEN };
    const { asked, fetchImpl } = google(confirms);
    await expect(turnOff(fetchImpl)).resolves.toEqual({ googleAccess: "not-live-site" });
    expect(asked).toEqual([]);
    expect(state.row).toBeNull();
    expect(state.credentials).toEqual({});
    expect(mocks.createAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: ACCESS_CANCEL,
        outcome: "blocked",
        details: `mailbox ${DRAFT.username}; not asked: this site is not confirmed as the club's live site`,
      }),
    );
  });

  it.each([
    ["a Microsoft mailbox", () => connected({ signIn: "MICROSOFT" })],
    ["a password mailbox", () => storedMailbox()],
    ["no mailbox", () => undefined],
  ])("asks nobody when %s is turned off", async (_label, arrange) => {
    arrange();
    const { asked, fetchImpl } = google(confirms);
    await expect(turnOff(fetchImpl)).resolves.toEqual({ googleAccess: null });
    expect(asked).toEqual([]);
    expect(mocks.createAuditLog).not.toHaveBeenCalledWith(expect.objectContaining({ action: ACCESS_CANCEL }));
  });

  it("asks nothing when the change itself did not happen", async () => {
    connected();
    mocks.createAuditLog.mockRejectedValueOnce(new Error("the transaction failed"));
    const { asked, fetchImpl } = google(confirms);
    await expect(turnOff(fetchImpl)).rejects.toThrow("the transaction failed");
    expect(asked).toEqual([]);
  });

  it("does not report a finished turn-off as failed when its own audit row cannot be written", async () => {
    connected();
    mocks.createAuditLog.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("database gone"));
    await expect(turnOff(google(confirms).fetchImpl)).resolves.toEqual({ googleAccess: "cancelled" });
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.loggerError.mock.calls)).not.toContain(TOKEN);
  });
});

describe("saveRotatedBounceMailboxRefreshToken (#5518)", () => {
  it("stores the replacement as the job's own write, claimed on the token it spent", async () => {
    await expect(saveRotatedBounceMailboxRefreshToken({ refreshToken: "refresh-2", expectVersion: "r1" })).resolves.toBe(true);
    expect(mocks.setCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "oauth-refresh-token",
        value: "refresh-2",
        actor: { kind: "system", actor: "bounce-mailbox-token-refresh" },
        expect: { expect: "version", version: "r1" },
        cause: { kind: "token-refresh" },
      }),
    );
  });

  it("drops the replacement when a new sign-in or a turn-off got there first", async () => {
    mocks.setCredential.mockRejectedValueOnce(
      new StaleCredentialWriteError({
        provider: "bounce-mailbox",
        key: "oauth-refresh-token",
        expectation: { expect: "version", version: "r1" },
        observedVersion: "r9",
      }),
    );
    await expect(saveRotatedBounceMailboxRefreshToken({ refreshToken: "refresh-2", expectVersion: "r1" })).resolves.toBe(false);
  });
});

describe("recordBounceMailboxCheck", () => {
  const checkedAt = new Date("2026-07-01T00:00:00.000Z");
  const mailbox = { id: "default", signIn: "PASSWORD", host: DRAFT.host, username: DRAFT.username, folder: DRAFT.folder };
  const READ = { ...DRAFT, signIn: "PASSWORD" } as const;
  const check = { lastCheckedAt: checkedAt, lastCheckOutcome: "OK", lastBouncesApplied: 1 };

  it("moves the position and adds to the count in one write, claimed on the mailbox and the position it started from", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      recordBounceMailboxCheck({
        mailbox: READ,
        checkedAt,
        outcome: "OK",
        bouncesApplied: 1,
        progress: { from: { uidValidity: 7n, lastSeenUid: 42n }, uidValidity: 7n, lastSeenUid: 50n, nonBounceMessages: 3 },
      }),
    ).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { ...mailbox, uidValidity: 7n, lastSeenUid: 42n },
      data: { ...check, uidValidity: 7n, lastSeenUid: 50n, nonBounceMessagesSeen: { increment: 3 } },
    });
  });

  it("starts the count again when the folder is read again from its start", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await recordBounceMailboxCheck({
      mailbox: READ,
      checkedAt,
      outcome: "OK",
      bouncesApplied: 1,
      progress: { from: { uidValidity: 3n, lastSeenUid: 42n }, uidValidity: 7n, lastSeenUid: 50n, nonBounceMessages: 3 },
    });
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ uidValidity: 7n, nonBounceMessagesSeen: 3 }) }),
    );
  });

  it("records only that it checked when another run moved the position first, so nothing is counted twice", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    await expect(
      recordBounceMailboxCheck({
        mailbox: READ,
        checkedAt,
        outcome: "OK",
        bouncesApplied: 1,
        progress: { from: { uidValidity: 7n, lastSeenUid: 42n }, uidValidity: 7n, lastSeenUid: 50n, nonBounceMessages: 3 },
      }),
    ).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: mailbox, data: check });
  });

  it("writes nothing while the mailbox it read is no longer the one named", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      recordBounceMailboxCheck({
        mailbox: READ,
        checkedAt,
        outcome: "OK",
        bouncesApplied: 1,
        progress: { from: { uidValidity: 7n, lastSeenUid: 42n }, uidValidity: 7n, lastSeenUid: 50n, nonBounceMessages: 3 },
      }),
    ).resolves.toBe(false);
    for (const [call] of mocks.updateMany.mock.calls) {
      expect(call.where).toMatchObject({ host: DRAFT.host, username: DRAFT.username, folder: DRAFT.folder });
    }
  });

  it("records a check that read nothing without touching the position or the count", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await recordBounceMailboxCheck({ mailbox: READ, checkedAt, outcome: "UNREACHABLE", bouncesApplied: null });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: mailbox,
      data: { lastCheckedAt: checkedAt, lastCheckOutcome: "UNREACHABLE", lastBouncesApplied: null },
    });
  });
});

describe("recordBounceMailboxCheck names the mailbox as the readers do (#5518 review)", () => {
  const checkedAt = new Date("2026-07-01T00:00:00.000Z");
  const GMAIL = { host: "imap.gmail.com", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;
  const progress = { from: { uidValidity: null, lastSeenUid: null }, uidValidity: 7n, lastSeenUid: 200n, nonBounceMessages: 3 };

  beforeEach(() => {
    // The job's write against the row as it is.
    mocks.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const row = state.row;
      if (!row || Object.entries(where).some(([key, value]) => row[key] !== value)) return { count: 0 };
      state.row = { ...row, ...data };
      return { count: 1 };
    });
  });

  it("records a Google run's progress though an older release saved another server onto the row", async () => {
    // During the blue/green drain the old colour's save wrote a server, but left the row GOOGLE.
    state.row = {
      id: "default",
      signIn: "GOOGLE",
      host: "mail.club.example.org",
      port: 143,
      tls: "STARTTLS",
      username: GMAIL.username,
      folder: "INBOX",
      oauthClientId: "client-id",
      uidValidity: null,
      lastSeenUid: null,
      nonBounceMessagesSeen: 0,
    };
    state.credentials = {
      "oauth-client-secret": { status: "configured", value: "client secret", version: "s1" },
      "oauth-refresh-token": { status: "configured", value: "refresh token", version: "r1" },
    };
    const read = await resolveBounceMailboxConnection();
    if (read.state !== "ready") throw new Error("expected a ready mailbox");
    expect(read.connection.host).toBe("imap.gmail.com");

    await expect(
      recordBounceMailboxCheck({ mailbox: read.connection, checkedAt, outcome: "OK", bouncesApplied: 0, progress }),
    ).resolves.toBe(true);
    // The next run starts after what this one read, and the card shows the check.
    expect(state.row).toMatchObject({ uidValidity: 7n, lastSeenUid: 200n, lastCheckOutcome: "OK", lastCheckedAt: checkedAt });
  });

  it("does not stamp a Google run's outcome on a password mailbox saved for the same server, account and folder meanwhile", async () => {
    const googleRun = { ...GMAIL, signIn: "GOOGLE" } as const;
    state.row = { id: "default", ...GMAIL, signIn: "PASSWORD", uidValidity: null, lastSeenUid: null, lastCheckOutcome: null };
    await expect(
      recordBounceMailboxCheck({ mailbox: googleRun, checkedAt, outcome: "SIGN_IN_FAILED", bouncesApplied: null, progress }),
    ).resolves.toBe(false);
    expect(state.row).toMatchObject({ signIn: "PASSWORD", uidValidity: null, lastSeenUid: null, lastCheckOutcome: null });
  });
});
