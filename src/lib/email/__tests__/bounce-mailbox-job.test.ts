import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517 (INV-INT-048): the bounce mailbox job against a fake mailbox. What it
 * reads, which messages it marks as read and which it only counts, where it
 * resumes, and what it records when the mailbox cannot be reached or a message
 * cannot be handled.
 */

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  record: vi.fn(),
  apply: vi.fn(),
  saveRotated: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../bounce-mailbox-config", () => ({
  resolveBounceMailboxConnection: mocks.resolve,
  recordBounceMailboxCheck: mocks.record,
  saveRotatedBounceMailboxRefreshToken: mocks.saveRotated,
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("../mailbox-bounce-feedback", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("../mailbox-bounce-feedback")),
  applyMailboxBounce: mocks.apply,
}));

const { BounceMailboxOpenError } = await import("../bounce-mailbox-reader");
const { BounceMailboxRefreshFailure } = await import("../bounce-mailbox-oauth");
const { BOUNCE_MAILBOX_RUN_LIMITS, BounceMailboxRunError, runBounceMailboxJob } = await import("../bounce-mailbox-job");

const NOW = new Date("2026-07-01T00:00:00.000Z");
const WINDOW_START = new Date("2026-06-01T00:00:00.000Z");
const MAILBOX = { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;

type Message = { uid: bigint; report: boolean; body: string };

/** A mailbox holding `messages`, recording what the job asked of it. */
function fakeMailbox(messages: Message[], uidValidity = 9n) {
  const asked = { sources: [] as bigint[], markedRead: [] as bigint[], closed: false, flagsAllowed: true };
  const session = {
    uidValidity,
    uidsAfter: vi.fn(async (after: bigint, limit: number) =>
      messages.map((m) => m.uid).filter((uid) => uid > after).slice(0, limit),
    ),
    deliveryReports: vi.fn(async (uids: readonly bigint[]) =>
      new Set(messages.filter((m) => m.report && uids.includes(m.uid)).map((m) => m.uid)),
    ),
    source: vi.fn(async (uid: bigint) => {
      asked.sources.push(uid);
      const message = messages.find((m) => m.uid === uid);
      return message ? Buffer.from(message.body) : null;
    }),
    markSeen: vi.fn(async (uid: bigint) => {
      if (asked.flagsAllowed) asked.markedRead.push(uid);
      return asked.flagsAllowed;
    }),
    close: vi.fn(async () => {
      asked.closed = true;
    }),
  };
  return { session, asked, open: vi.fn(async () => session) };
}

function configured(position: { uidValidity: bigint | null; lastSeenUid: bigint | null } = { uidValidity: null, lastSeenUid: null }) {
  mocks.resolve.mockResolvedValue({ state: "ready", connection: { ...MAILBOX, auth: { kind: "password", password: "secret" }, ...position } });
}

const NOT_READ_YET = { uidValidity: null, lastSeenUid: null };

const MESSAGES: Message[] = [
  { uid: 5n, report: false, body: "newsletter" },
  { uid: 6n, report: true, body: "bounce-applied" },
  { uid: 7n, report: true, body: "bounce-unmatched" },
  { uid: 8n, report: false, body: "auto-reply" },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.record.mockResolvedValue(true);
  mocks.saveRotated.mockResolvedValue(true);
  mocks.apply.mockImplementation(async (raw: Buffer) => {
    if (raw.toString() === "bounce-applied") return { outcome: "applied", emailLogsMarked: 1 };
    if (raw.toString() === "delay-warning") return { outcome: "not-a-bounce", emailLogsMarked: 0 };
    return { outcome: "names-no-email", emailLogsMarked: 0 };
  });
});

describe("runBounceMailboxJob", () => {
  it("does nothing, and connects to nothing, with no mailbox configured", async () => {
    mocks.resolve.mockResolvedValue({ state: "not-configured" });
    const mailbox = fakeMailbox(MESSAGES);
    await expect(runBounceMailboxJob({ open: mailbox.open, now: () => NOW })).resolves.toEqual({ status: "SKIPPED", reason: "no-mailbox" });
    expect(mailbox.open).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("reads only the bodies of delivery reports, and saves how far it read", async () => {
    configured();
    const mailbox = fakeMailbox(MESSAGES);

    await expect(runBounceMailboxJob({ open: mailbox.open, now: () => NOW })).resolves.toEqual({
      status: "SUCCESS",
      messagesRead: 4,
      deliveryReports: 2,
      bouncesApplied: 1,
      emailsMarked: 1,
      reportsNamingNoEmail: 1,
      nonBounceMessages: 2,
      reportsNotMarkedRead: 0,
      stoppedEarly: false,
    });
    expect(mailbox.asked.sources).toEqual([6n, 7n]);
    expect(mailbox.open).toHaveBeenCalledWith(expect.objectContaining({ host: MAILBOX.host }), {
      sessionDeadlineMs: BOUNCE_MAILBOX_RUN_LIMITS.sessionDeadlineMs,
    });
    expect(mailbox.session.source).toHaveBeenCalledWith(6n, BOUNCE_MAILBOX_RUN_LIMITS.maxSourceBytes);
    expect(mocks.apply).toHaveBeenCalledWith(Buffer.from("bounce-applied"), NOW);
    expect(mocks.record).toHaveBeenCalledWith({
      mailbox: expect.objectContaining({ host: MAILBOX.host, username: MAILBOX.username, folder: MAILBOX.folder }),
      checkedAt: NOW,
      outcome: "OK",
      bouncesApplied: 1,
      progress: { from: NOT_READ_YET, uidValidity: 9n, lastSeenUid: 8n, nonBounceMessages: 2 },
    });
    expect(mailbox.asked.closed).toBe(true);
  });

  it("marks each bounce report it handled as read, and no other message", async () => {
    configured();
    const mailbox = fakeMailbox([...MESSAGES, { uid: 9n, report: true, body: "delay-warning" }]);

    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });

    // The applied bounce and the one naming no email; not the newsletter, the
    // auto-reply, or the notification that reported no failure.
    expect(mailbox.asked.markedRead).toEqual([6n, 7n]);
    expect(result).toMatchObject({ deliveryReports: 3, nonBounceMessages: 3, reportsNotMarkedRead: 0 });
  });

  it("marks a report as read only after its bounce is saved", async () => {
    configured();
    const mailbox = fakeMailbox(MESSAGES);
    await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    const applied = mocks.apply.mock.invocationCallOrder[0] ?? Infinity;
    const flagged = mailbox.session.markSeen.mock.invocationCallOrder[0] ?? -Infinity;
    expect(flagged).toBeGreaterThan(applied);
  });

  it("still counts the bounce, and says so, when the server will not mark it as read", async () => {
    configured();
    const mailbox = fakeMailbox(MESSAGES);
    mailbox.asked.flagsAllowed = false;

    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });

    expect(result).toMatchObject({ status: "SUCCESS", bouncesApplied: 1, reportsNotMarkedRead: 2 });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "OK", progress: expect.objectContaining({ lastSeenUid: 8n }) }),
    );
  });

  it("counts mail that is not a bounce report from where it resumed, so a message is counted once", async () => {
    configured({ uidValidity: 9n, lastSeenUid: 6n });
    const mailbox = fakeMailbox(MESSAGES);
    await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        progress: { from: { uidValidity: 9n, lastSeenUid: 6n }, uidValidity: 9n, lastSeenUid: 8n, nonBounceMessages: 1 },
      }),
    );
  });

  it("resumes after the last message it read in the same folder generation", async () => {
    configured({ uidValidity: 9n, lastSeenUid: 6n });
    const mailbox = fakeMailbox(MESSAGES);
    await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    expect(mailbox.session.uidsAfter).toHaveBeenCalledWith(6n, BOUNCE_MAILBOX_RUN_LIMITS.maxMessages, WINDOW_START);
    expect(mailbox.asked.sources).toEqual([7n]);
  });

  it("reads the folder again from its start when its UIDVALIDITY changed", async () => {
    configured({ uidValidity: 3n, lastSeenUid: 6n });
    const mailbox = fakeMailbox(MESSAGES, 9n);
    await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    expect(mailbox.session.uidsAfter).toHaveBeenCalledWith(0n, BOUNCE_MAILBOX_RUN_LIMITS.maxMessages, WINDOW_START);
  });

  it.each(["UNREACHABLE", "SIGN_IN_FAILED", "FOLDER_NOT_FOUND"] as const)(
    "records %s, changes nothing and fails the run when the mailbox cannot be opened",
    async (outcome) => {
      configured({ uidValidity: 9n, lastSeenUid: 6n });
      const open = vi.fn(async () => {
        throw new BounceMailboxOpenError(outcome);
      });
      const run = runBounceMailboxJob({ open, now: () => NOW });
      await expect(run).rejects.toBeInstanceOf(BounceMailboxRunError);
      await expect(run).rejects.toMatchObject({ outcome });
      // No position: the next run starts where the last good one stopped.
      expect(mocks.record).toHaveBeenCalledWith({ mailbox: expect.anything(), checkedAt: NOW, outcome, bouncesApplied: null, progress: undefined });
      expect(mocks.apply).not.toHaveBeenCalled();
    },
  );

  it("records an unreadable password as a failed sign-in, without connecting", async () => {
    mocks.resolve.mockResolvedValue({ state: "secret-unreadable", mailbox: MAILBOX });
    const mailbox = fakeMailbox(MESSAGES);
    await expect(runBounceMailboxJob({ open: mailbox.open, now: () => NOW })).rejects.toMatchObject({ outcome: "SIGN_IN_FAILED" });
    expect(mailbox.open).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "SIGN_IN_FAILED" }));
  });

  it("keeps the position of the last message it finished when one fails, and closes the mailbox", async () => {
    configured();
    mocks.apply.mockImplementation(async (raw: Buffer) => {
      if (raw.toString() === "bounce-unmatched") throw new Error("database went away");
      return { outcome: "applied", emailLogsMarked: 1 };
    });
    const mailbox = fakeMailbox(MESSAGES);

    await expect(runBounceMailboxJob({ open: mailbox.open, now: () => NOW })).rejects.toMatchObject({ outcome: "FAILED" });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "FAILED",
        bouncesApplied: 1,
        progress: { from: NOT_READ_YET, uidValidity: 9n, lastSeenUid: 6n, nonBounceMessages: 1 },
      }),
    );
    // The report whose handling failed is not marked: the next run reads it again.
    expect(mailbox.asked.markedRead).toEqual([6n]);
    expect(mailbox.asked.closed).toBe(true);
  });

  it("stops at its time budget and leaves the rest for the next run", async () => {
    configured();
    const mailbox = fakeMailbox(MESSAGES);
    const elapsed = [0, BOUNCE_MAILBOX_RUN_LIMITS.budgetMs + 1];
    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW, elapsedMs: () => elapsed.shift() ?? Infinity });
    expect(result).toMatchObject({ status: "SUCCESS", messagesRead: 1, stoppedEarly: true });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "OK", progress: { from: NOT_READ_YET, uidValidity: 9n, lastSeenUid: 5n, nonBounceMessages: 1 } }),
    );
  });

  it("says it stopped early when a run's message limit was reached", async () => {
    configured();
    const many = Array.from({ length: BOUNCE_MAILBOX_RUN_LIMITS.maxMessages + 10 }, (_, i) => ({ uid: BigInt(i + 1), report: false, body: "" }));
    const mailbox = fakeMailbox(many);
    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    expect(result).toMatchObject({ messagesRead: BOUNCE_MAILBOX_RUN_LIMITS.maxMessages, stoppedEarly: true });
  });

  describe("a Google or Microsoft mailbox (#5518)", () => {
    const GOOGLE = { host: "imap.gmail.com", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;
    const oauth = (provider: "GOOGLE" | "MICROSOFT") => ({
      kind: "oauth",
      provider,
      clientId: "client-id",
      tenant: null,
      clientSecret: "client-secret",
      refreshToken: "refresh-1",
      refreshTokenVersion: "v1",
    });
    function oauthConfigured(provider: "GOOGLE" | "MICROSOFT") {
      mocks.resolve.mockResolvedValue({ state: "ready", connection: { ...GOOGLE, auth: oauth(provider), ...NOT_READ_YET } });
    }

    it("signs in with a fresh access token, never the refresh token or client secret", async () => {
      oauthConfigured("GOOGLE");
      const mailbox = fakeMailbox(MESSAGES);
      const refresh = vi.fn(async () => ({ accessToken: "access-1", rotatedRefreshToken: null }));
      await expect(runBounceMailboxJob({ open: mailbox.open, refresh, now: () => NOW })).resolves.toMatchObject({ status: "SUCCESS" });
      expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ provider: "GOOGLE", refreshToken: "refresh-1", clientSecret: "client-secret" }));
      expect(mailbox.open).toHaveBeenCalledWith(
        { ...GOOGLE, secret: { kind: "access-token", accessToken: "access-1" } },
        { sessionDeadlineMs: BOUNCE_MAILBOX_RUN_LIMITS.sessionDeadlineMs },
      );
      expect(mocks.saveRotated).not.toHaveBeenCalled();
    });

    it("keeps the refresh token Microsoft replaced, claimed on the one it spent, before reading", async () => {
      oauthConfigured("MICROSOFT");
      const mailbox = fakeMailbox([]);
      const refresh = vi.fn(async () => ({ accessToken: "access-1", rotatedRefreshToken: "refresh-2" }));
      await runBounceMailboxJob({ open: mailbox.open, refresh, now: () => NOW });
      expect(mocks.saveRotated).toHaveBeenCalledWith({ refreshToken: "refresh-2", expectVersion: "v1" });
      expect(mocks.saveRotated.mock.invocationCallOrder[0]).toBeLessThan(mailbox.open.mock.invocationCallOrder[0]!);
    });

    it("reads nothing, and records nothing, when an administrator replaced the sign-in while it refreshed", async () => {
      oauthConfigured("MICROSOFT");
      // A new sign-in or a turn-off moved the refresh token first, so the replacement was dropped.
      mocks.saveRotated.mockResolvedValue(false);
      const mailbox = fakeMailbox(MESSAGES);
      const refresh = vi.fn(async () => ({ accessToken: "access-from-the-old-grant", rotatedRefreshToken: "refresh-2" }));
      await expect(runBounceMailboxJob({ open: mailbox.open, refresh, now: () => NOW })).resolves.toEqual({
        status: "SKIPPED",
        reason: "mailbox-changed",
      });
      expect(mailbox.open).not.toHaveBeenCalled();
      expect(mocks.record).not.toHaveBeenCalled();
    });

    it.each([
      ["revoked or expired access", "revoked", "SIGN_IN_FAILED"],
      ["a provider that could not be asked", "unreachable", "UNREACHABLE"],
    ] as const)("records %s, without connecting", async (_label, kind, outcome) => {
      oauthConfigured("GOOGLE");
      const mailbox = fakeMailbox(MESSAGES);
      const refresh = vi.fn(async () => {
        throw new BounceMailboxRefreshFailure(kind);
      });
      await expect(runBounceMailboxJob({ open: mailbox.open, refresh, now: () => NOW })).rejects.toEqual(new BounceMailboxRunError(outcome));
      expect(mailbox.open).not.toHaveBeenCalled();
      expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ outcome, bouncesApplied: null }));
    });
  });
});
