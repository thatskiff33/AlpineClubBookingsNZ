import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517 (INV-INT-046): the bounce mailbox's server and password move as one
 * unit. A stored password is only ever paired with the server and user name
 * it was entered for, and a different mailbox is read from its start.
 */

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> | null;

const state = vi.hoisted(() => ({
  row: null as Row,
  password: { status: "not_configured" } as { status: string; value?: string },
}));

const mocks = vi.hoisted(() => ({
  setCredential: vi.fn(),
  deleteCredential: vi.fn(),
  createAuditLog: vi.fn(),
  updateMany: vi.fn(),
}));

const tx = vi.hoisted(() => ({
  bounceMailboxSettings: {
    findUnique: vi.fn(async () => state.row),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      state.row = { ...data };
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
  },
}));
vi.mock("@/lib/integration-credentials", () => ({
  withCredentialTransaction: async (_providers: unknown, work: (client: typeof tx) => Promise<unknown>) => work(tx),
  readIntegrationCredentialRow: async () => state.password,
  setIntegrationCredentialInTransaction: mocks.setCredential,
  deleteIntegrationCredentialInTransaction: mocks.deleteCredential,
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));

const {
  BounceMailboxChangedError,
  BounceMailboxPasswordRequiredError,
  recordBounceMailboxCheck,
  resolveBounceMailboxConnection,
  saveBounceMailboxSettings,
  turnOffBounceMailbox,
} = await import("../bounce-mailbox-config");

const ACTOR = { kind: "admin", memberId: "admin-1" } as const;
const DRAFT = { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;

function storedMailbox(overrides: Record<string, unknown> = {}) {
  state.row = { id: "default", ...DRAFT, uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: "OK", ...overrides };
  state.password = { status: "configured", value: "old password" };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.row = null;
  state.password = { status: "not_configured" };
});

describe("saveBounceMailboxSettings", () => {
  it("stores a first mailbox with its password, and reads it from the start", async () => {
    await expect(saveBounceMailboxSettings({ draft: DRAFT, password: "new password", actor: ACTOR })).resolves.toMatchObject({
      passwordReplaced: true,
      readPositionReset: true,
    });
    expect(state.row).toMatchObject({ ...DRAFT, uidValidity: null, lastSeenUid: null, updatedByMemberId: "admin-1" });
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
    });
    expect(state.row).toMatchObject({ port: 143, uidValidity: 7n, lastSeenUid: 42n });
    expect(mocks.setCredential).not.toHaveBeenCalled();
  });

  it("clears the last check's result, but not the read position, when only the password is replaced", async () => {
    storedMailbox({ lastCheckOutcome: "SIGN_IN_FAILED" });
    await expect(saveBounceMailboxSettings({ draft: DRAFT, password: "corrected password", actor: ACTOR })).resolves.toMatchObject({
      passwordReplaced: true,
      readPositionReset: false,
    });
    expect(state.row).toMatchObject({ uidValidity: 7n, lastSeenUid: 42n, lastCheckOutcome: null });
  });

  it("reads another folder from its start, keeping the password", async () => {
    storedMailbox();
    await expect(saveBounceMailboxSettings({ draft: { ...DRAFT, folder: "Bounces" }, password: null, actor: ACTOR })).resolves.toMatchObject({
      readPositionReset: true,
    });
    expect(state.row).toMatchObject({ folder: "Bounces", uidValidity: null, lastSeenUid: null, lastCheckOutcome: null });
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
});

describe("turnOffBounceMailbox", () => {
  it("removes the settings and the password in one transaction", async () => {
    storedMailbox();
    await turnOffBounceMailbox({ actor: ACTOR });
    expect(state.row).toBeNull();
    expect(mocks.deleteCredential).toHaveBeenCalledWith(expect.objectContaining({ provider: "bounce-mailbox", key: "password", tx }));
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "email.bounce_mailbox.turn_off" }), tx);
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
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({ state: "password-unreadable", mailbox: DRAFT });
  });

  it("hands the job the mailbox, its password and where it got to", async () => {
    storedMailbox();
    await expect(resolveBounceMailboxConnection()).resolves.toEqual({
      state: "ready",
      connection: { ...DRAFT, password: "old password", uidValidity: 7n, lastSeenUid: 42n },
    });
  });
});

describe("recordBounceMailboxCheck", () => {
  it("writes only while the mailbox it read is still the one named", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const checkedAt = new Date("2026-07-01T00:00:00.000Z");
    await expect(
      recordBounceMailboxCheck({ mailbox: DRAFT, checkedAt, outcome: "OK", bouncesApplied: 1, position: { uidValidity: 7n, lastSeenUid: 50n } }),
    ).resolves.toBe(false);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "default", host: DRAFT.host, username: DRAFT.username, folder: DRAFT.folder },
      data: { lastCheckedAt: checkedAt, lastCheckOutcome: "OK", lastBouncesApplied: 1, uidValidity: 7n, lastSeenUid: 50n },
    });
  });
});
