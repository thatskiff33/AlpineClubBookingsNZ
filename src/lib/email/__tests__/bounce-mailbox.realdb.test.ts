/**
 * Real-PostgreSQL proof for #5517 (`INV-INT-046`): a bounce read from the
 * club's mailbox, through the real job, adapter, feedback rule, settings and
 * credential store, with only the IMAP connection replaced by a fake mailbox.
 *
 * 1. A Full Admin's save stores the server and the encrypted password together;
 *    the job reads both, applies a permanent bounce to the one email it names,
 *    blocks the address, and saves its read position (UIDs as BIGINT).
 * 2. The same message read again after the position is lost changes nothing.
 * 3. A forged report (an id the app never issued) and a report naming another
 *    address change nothing.
 * 4. A position write from a run that read a mailbox an admin has since
 *    replaced is dropped.
 * 5. Two saves racing, one moving the server with a new password and one
 *    changing only the port, both having read the old server: the move,
 *    queued first, lands and the port-only save is refused, so the old server
 *    never comes back beside the new password.
 *
 * Ordinary Vitest runs skip the file; Sekreton's `kept-change-realdb` check
 * runs it against a disposable loopback PostgreSQL. It cleans its own
 * `race-5517` rows and the bounce mailbox singleton.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "../../__tests__/support/race-db-url";

vi.mock("server-only", () => ({}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5517";
const MEMBER = `${P}-member@example.com`;
const NAMED_ID = `<${P}-named@club.example.org>`;
const OTHER_ID = `<${P}-other@club.example.org>`;
// Which clock: `new Date()` here is the frozen test clock, as in every suite
// (docs/TESTING.md, "The frozen test clock"), and the job's own `now` reads the
// same one. PostgreSQL's clock is real, and its column default would stamp an
// email's `createdAt` with it, which the 30-day matching window then compares
// against the frozen `now`. So each email below is created with
// `createdAt: NOW`, and the window is tested on one clock, wherever the frozen
// instant is moved to.
const NOW = new Date();
const savedAuthSecret = process.env.AUTH_SECRET;

/** The Postfix sample, about `messageId`, to `recipient`. */
function postfixBounce(messageId: string, recipient = MEMBER): Buffer {
  const raw = readFileSync(new URL("./fixtures/bounces/postfix-permanent.txt", import.meta.url), "latin1")
    .replace("<0f6b2a1c-postfix-sample@club.example.org>", messageId)
    .replace(/member@example\.com/g, recipient);
  return Buffer.from(raw, "latin1");
}

/** A mailbox holding these messages under UIDVALIDITY 4000000000 (above Int's range). */
function fakeMailbox(messages: Array<{ uid: bigint; raw: Buffer }>) {
  return vi.fn(async () => ({
    uidValidity: 4_000_000_000n,
    uidsAfter: async (after: bigint, limit: number) => messages.map((m) => m.uid).filter((uid) => uid > after).slice(0, limit),
    deliveryReports: async (uids: readonly bigint[]) => new Set(uids),
    source: async (uid: bigint) => messages.find((m) => m.uid === uid)?.raw ?? null,
    close: async () => undefined,
  }));
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let config: typeof import("../bounce-mailbox-config");
let runBounceMailboxJob: (typeof import("../bounce-mailbox-job"))["runBounceMailboxJob"];
let resetCache: (typeof import("@/lib/integration-credentials"))["resetIntegrationCredentialCacheForTests"];

(RUN ? describe : describe.skip)("bounces read from the club's mailbox - real PostgreSQL (#5517)", { timeout: 120_000 }, () => {
  let adminId: string;

  const cleanUp = async () => {
    await prisma.emailLog.deleteMany({ where: { to: { startsWith: P } } });
    await prisma.emailSuppression.deleteMany({ where: { email: { startsWith: P } } });
    await prisma.bounceMailboxSettings.deleteMany({});
    await prisma.integrationCredential.deleteMany({ where: { provider: "bounce-mailbox" } });
  };
  const sent = (messageId: string, to = MEMBER) =>
    prisma.emailLog.create({
      data: { to, subject: `${P} notice`, templateName: "booking-confirmed", status: "SENT", messageId, sentAt: NOW, createdAt: NOW },
    });
  const statusOf = async (id: string) => (await prisma.emailLog.findUniqueOrThrow({ where: { id } })).status;
  const suppression = () => prisma.emailSuppression.findUnique({ where: { email: MEMBER } });

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "bounce mailbox proof");
    process.env.DATABASE_URL = RACE_DB_URL;
    // The credential store refuses a placeholder auth secret.
    process.env.AUTH_SECRET = "race5517Only_8c1f4e2a9b7d3c6e0f5a2b8d4c1e7f93";
    ({ prisma } = await import("@/lib/prisma"));
    config = await import("../bounce-mailbox-config");
    ({ runBounceMailboxJob } = await import("../bounce-mailbox-job"));
    ({ resetIntegrationCredentialCacheForTests: resetCache } = await import("@/lib/integration-credentials"));
    const admin = await prisma.member.create({
      data: { email: `${P}-admin@example.com`, firstName: "Race", lastName: "Admin", passwordHash: "not-a-real-hash" },
    });
    adminId = admin.id;
  }, 60_000);

  beforeEach(async () => {
    await cleanUp();
    resetCache();
  });

  afterAll(async () => {
    await cleanUp();
    await prisma.auditLog.deleteMany({ where: { memberId: adminId } });
    await prisma.member.deleteMany({ where: { id: adminId } });
    if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = savedAuthSecret;
  });

  async function nameMailbox(host = "mail.club.example.org") {
    await config.saveBounceMailboxSettings({
      draft: { host, port: 993, tls: "IMPLICIT", username: `${P}-bounces@club.example.org`, folder: "INBOX" },
      password: "correct horse",
      actor: { kind: "admin", memberId: adminId },
    });
  }

  it("applies a bounce to the one email it names, blocks the address, and records where it got to", async () => {
    const named = await sent(NAMED_ID);
    const other = await sent(OTHER_ID);
    await nameMailbox();
    const open = fakeMailbox([{ uid: 3_000_000_001n, raw: postfixBounce(NAMED_ID) }]);

    await expect(runBounceMailboxJob({ open })).resolves.toMatchObject({ status: "SUCCESS", bouncesApplied: 1, emailsMarked: 1 });

    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ host: "mail.club.example.org", password: "correct horse" }),
      expect.anything(),
    );
    expect(await statusOf(named.id)).toBe("BOUNCED");
    expect(await statusOf(other.id)).toBe("SENT");
    expect(await suppression()).toMatchObject({ eventCount: 1, lastBounceSubType: "5.1.1" });
    expect((await suppression())?.suppressedAt).not.toBeNull();
    expect(await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({
      uidValidity: 4_000_000_000n,
      lastSeenUid: 3_000_000_001n,
      lastCheckOutcome: "OK",
      lastBouncesApplied: 1,
    });
  });

  it("changes nothing reading the same bounce again", async () => {
    await sent(NAMED_ID);
    await nameMailbox();
    const message = { uid: 7n, raw: postfixBounce(NAMED_ID) };
    await runBounceMailboxJob({ open: fakeMailbox([message]) });
    const before = await suppression();
    // The position is lost, so the job reads the message a second time.
    await prisma.bounceMailboxSettings.update({ where: { id: "default" }, data: { uidValidity: null, lastSeenUid: null } });

    await expect(runBounceMailboxJob({ open: fakeMailbox([message]) })).resolves.toMatchObject({
      bouncesApplied: 0,
      reportsNamingNoEmail: 1,
    });
    expect(await suppression()).toEqual(before);
  });

  it("changes nothing for a forged id or another address", async () => {
    const named = await sent(NAMED_ID);
    await nameMailbox();
    await runBounceMailboxJob({
      open: fakeMailbox([
        { uid: 1n, raw: postfixBounce(`<${P}-never-issued@club.example.org>`) },
        { uid: 2n, raw: postfixBounce(NAMED_ID, `${P}-victim@example.com`) },
      ]),
    });
    expect(await statusOf(named.id)).toBe("SENT");
    expect(await prisma.emailSuppression.count({ where: { email: { startsWith: P } } })).toBe(0);
  });

  /** Hold the settings row's lock until released, so both saves read it and then queue behind it. */
  async function holdSettingsRow() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "BounceMailboxSettings" WHERE id = 'default' FOR UPDATE`;
        locked();
        await held;
      },
      { maxWait: 30_000, timeout: 60_000 },
    );
    await lockTaken;
    return async () => {
      release();
      await holder;
    };
  }

  async function waitForLockWaiters(n: number) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%"BounceMailboxSettings"%'`;
      if ((row?.waiting ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never saw ${n} queued lock waits`);
  }

  it("never puts the old server back beside a new password when two saves race", async () => {
    await nameMailbox();
    const actor = { kind: "admin", memberId: adminId } as const;
    const base = { port: 993, tls: "IMPLICIT", username: `${P}-bounces@club.example.org`, folder: "INBOX" } as const;
    const release = await holdSettingsRow();
    const move = config.saveBounceMailboxSettings({ draft: { ...base, host: "imap.elsewhere.example.net" }, password: "their password", actor });
    await waitForLockWaiters(1);
    const portOnly = config.saveBounceMailboxSettings({ draft: { ...base, host: "mail.club.example.org", port: 143, tls: "STARTTLS" }, password: null, actor });
    await waitForLockWaiters(2);
    await release();
    const [moved, portChanged] = await Promise.allSettled([move, portOnly]);

    const resolved = await config.resolveBounceMailboxConnection();
    if (resolved.state !== "ready") throw new Error("expected a ready mailbox");
    expect(moved.status).toBe("fulfilled");
    expect(portChanged).toMatchObject({ status: "rejected", reason: expect.any(config.BounceMailboxChangedError) });
    expect(resolved.connection).toMatchObject({ host: "imap.elsewhere.example.net", password: "their password", port: 993 });
  });

  it("drops a run's record once an admin has named another mailbox", async () => {
    await nameMailbox();
    const read = await config.resolveBounceMailboxConnection();
    if (read.state !== "ready") throw new Error("expected a ready mailbox");
    await nameMailbox("imap.elsewhere.example.net");

    await expect(
      config.recordBounceMailboxCheck({
        mailbox: read.connection,
        checkedAt: NOW,
        outcome: "OK",
        bouncesApplied: 0,
        position: { uidValidity: 9n, lastSeenUid: 99n },
      }),
    ).resolves.toBe(false);
    expect(await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({
      host: "imap.elsewhere.example.net",
      uidValidity: null,
      lastSeenUid: null,
    });
  });
});
