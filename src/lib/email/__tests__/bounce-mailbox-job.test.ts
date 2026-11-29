import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517 (INV-INT-045): the bounce mailbox job against a fake mailbox. What it
 * reads, where it resumes, and what it records when the mailbox cannot be
 * reached or a message cannot be handled.
 */

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  record: vi.fn(),
  apply: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../bounce-mailbox-config", () => ({
  resolveBounceMailboxConnection: mocks.resolve,
  recordBounceMailboxCheck: mocks.record,
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("../mailbox-bounce-feedback", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("../mailbox-bounce-feedback")),
  applyMailboxBounce: mocks.apply,
}));

const { BounceMailboxOpenError } = await import("../bounce-mailbox-reader");
const { BOUNCE_MAILBOX_RUN_LIMITS, BounceMailboxRunError, runBounceMailboxJob } = await import("../bounce-mailbox-job");

const NOW = new Date("2026-07-01T00:00:00.000Z");
const WINDOW_START = new Date("2026-06-01T00:00:00.000Z");
const MAILBOX = { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" } as const;

type Message = { uid: bigint; report: boolean; body: string };

/** A mailbox holding `messages`, recording what the job asked of it. */
function fakeMailbox(messages: Message[], uidValidity = 9n) {
  const asked = { sources: [] as bigint[], closed: false };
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
    close: vi.fn(async () => {
      asked.closed = true;
    }),
  };
  return { session, asked, open: vi.fn(async () => session) };
}

function configured(position: { uidValidity: bigint | null; lastSeenUid: bigint | null } = { uidValidity: null, lastSeenUid: null }) {
  mocks.resolve.mockResolvedValue({ state: "ready", connection: { ...MAILBOX, password: "secret", ...position } });
}

const MESSAGES: Message[] = [
  { uid: 5n, report: false, body: "newsletter" },
  { uid: 6n, report: true, body: "bounce-applied" },
  { uid: 7n, report: true, body: "bounce-unmatched" },
  { uid: 8n, report: false, body: "auto-reply" },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.record.mockResolvedValue(true);
  mocks.apply.mockImplementation(async (raw: Buffer) =>
    raw.toString() === "bounce-applied" ? { outcome: "applied", emailLogsMarked: 1 } : { outcome: "names-no-email", emailLogsMarked: 0 },
  );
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
      position: { uidValidity: 9n, lastSeenUid: 8n },
    });
    expect(mailbox.asked.closed).toBe(true);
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
      expect(mocks.record).toHaveBeenCalledWith({ mailbox: expect.anything(), checkedAt: NOW, outcome, bouncesApplied: null, position: undefined });
      expect(mocks.apply).not.toHaveBeenCalled();
    },
  );

  it("records an unreadable password as a failed sign-in, without connecting", async () => {
    mocks.resolve.mockResolvedValue({ state: "password-unreadable", mailbox: MAILBOX });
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
      expect.objectContaining({ outcome: "FAILED", bouncesApplied: 1, position: { uidValidity: 9n, lastSeenUid: 6n } }),
    );
    expect(mailbox.asked.closed).toBe(true);
  });

  it("stops at its time budget and leaves the rest for the next run", async () => {
    configured();
    const mailbox = fakeMailbox(MESSAGES);
    const elapsed = [0, BOUNCE_MAILBOX_RUN_LIMITS.budgetMs + 1];
    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW, elapsedMs: () => elapsed.shift() ?? Infinity });
    expect(result).toMatchObject({ status: "SUCCESS", messagesRead: 1, stoppedEarly: true });
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "OK", position: { uidValidity: 9n, lastSeenUid: 5n } }));
  });

  it("says it stopped early when a run's message limit was reached", async () => {
    configured();
    const many = Array.from({ length: BOUNCE_MAILBOX_RUN_LIMITS.maxMessages + 10 }, (_, i) => ({ uid: BigInt(i + 1), report: false, body: "" }));
    const mailbox = fakeMailbox(many);
    const result = await runBounceMailboxJob({ open: mailbox.open, now: () => NOW });
    expect(result).toMatchObject({ messagesRead: BOUNCE_MAILBOX_RUN_LIMITS.maxMessages, stoppedEarly: true });
  });
});
