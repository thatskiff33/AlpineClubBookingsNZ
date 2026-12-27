/**
 * Real-PostgreSQL proof for #5517 (`INV-INT-048`): a bounce read from the
 * club's mailbox, through the real job, adapter, feedback rule, settings and
 * credential store, with only the IMAP connection replaced by a fake mailbox.
 *
 * 1. A Full Admin's save stores the server and the encrypted password together;
 *    the job reads both, applies a permanent bounce to the one email it names,
 *    blocks the address, and saves its read position (UIDs as BIGINT).
 * 2. The same message read again after the position is lost changes nothing.
 * 3. A forged report (an id the app never issued) and a report naming another
 *    address change nothing.
 * 4. Two runs reading one temporary bounce at once, both having found its
 *    email still unmarked: one marks it and writes the suppression, the other
 *    writes nothing, and neither fails on the suppression's unique address.
 *    A run whose email another writer marks while it waits on the row writes
 *    no suppression at all.
 * 5. The bounce report is marked as read and no other message is. Of mail
 *    that is not a bounce report only a count is stored: it moves with the
 *    read position, so a later run adds only what is new and two runs that
 *    read the same message count it once, and it starts again with a new
 *    folder.
 * 6. A position write from a run that read a mailbox an admin has since
 *    replaced is dropped.
 * 7. Two saves racing, one moving the server with a new password and one
 *    changing only the port, both having read the old server: the move,
 *    queued first, lands and the port-only save is refused, so the old server
 *    never comes back beside the new password.
 * 8. (#5518) A Google sign-in finishes once through the real credential
 *    store, a second finish of it asks the provider nothing, and a password
 *    save removes it.
 * 9. (#5518 review) On a first-ever setup, with no settings row to lock, a
 *    sign-in's finish racing a password save, and racing a turn-off: every
 *    writer locks the row first (making it), so none deadlocks, exactly one
 *    of a finish and a save lands with the other refused in words, and a
 *    turn-off that reports success leaves nothing connected.
 * 10. (ALP-1172) Two turn-offs of a Google mailbox at once both succeed, leave
 *    nothing stored and ask Google once, with no row locked while it answers;
 *    a turn-off that lands while the job is replacing the refresh token leaves
 *    nothing stored either.
 *
 * Ordinary Vitest runs skip the file; Sekreton's `kept-change-realdb` check
 * runs it against a disposable loopback PostgreSQL. It cleans its own
 * `race-5517` rows and the bounce mailbox singleton.
 */
import { readFileSync } from "node:fs";
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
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

/** The sendmail sample, a temporary failure (4.4.7) after the retry period ran out, about `messageId`. */
function expiredBounce(messageId: string): Buffer {
  const raw = readFileSync(new URL("./fixtures/bounces/sendmail-expired.txt", import.meta.url), "latin1")
    .replace("<5c2d0e91-sendmail-sample@club.example.org>", messageId)
    .replace(/member@example\.com/g, MEMBER);
  return Buffer.from(raw, "latin1");
}

type FakeMessage = { uid: bigint; raw: Buffer; /** True for mail whose headers say it is no delivery report. */ ordinary?: boolean };

/**
 * A mailbox holding these messages under UIDVALIDITY 4000000000 (above Int's
 * range). `markedRead` lists the messages the job asked it to mark as read.
 */
function fakeMailbox(messages: FakeMessage[]) {
  const markedRead: bigint[] = [];
  const open = vi.fn(async () => ({
    uidValidity: 4_000_000_000n,
    uidsAfter: async (after: bigint, limit: number) => messages.map((m) => m.uid).filter((uid) => uid > after).slice(0, limit),
    deliveryReports: async (uids: readonly bigint[]) =>
      new Set(uids.filter((uid) => !messages.find((m) => m.uid === uid)?.ordinary)),
    source: async (uid: bigint) => messages.find((m) => m.uid === uid)?.raw ?? null,
    markSeen: async (uid: bigint) => {
      markedRead.push(uid);
      return true;
    },
    close: async () => undefined,
  }));
  return Object.assign(open, { markedRead });
}

/** Mail that is not a delivery report: its content never reaches the database. */
const ordinaryMail = (uid: bigint): FakeMessage => ({
  uid,
  raw: Buffer.from(`Subject: ${P} not a report\r\n\r\nHello`),
  ordinary: true,
});

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let config: typeof import("../bounce-mailbox-config");
let runBounceMailboxJob: (typeof import("../bounce-mailbox-job"))["runBounceMailboxJob"];
let resetCache: (typeof import("@/lib/integration-credentials"))["resetIntegrationCredentialCacheForTests"];
let signIn: typeof import("../bounce-mailbox-sign-in");
let oauth: typeof import("../bounce-mailbox-oauth");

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
    signIn = await import("../bounce-mailbox-sign-in");
    oauth = await import("../bounce-mailbox-oauth");
    const admin = await prisma.member.create({
      data: { email: `${P}-admin@example.com`, firstName: "Race", lastName: "Admin", passwordHash: "not-a-real-hash" },
    });
    adminId = admin.id;
  }, 60_000);

  beforeEach(async () => {
    await cleanUp();
    resetCache();
  });

  // Undoes `asLiveSite`, so no other test runs as the club's live site.
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    await cleanUp();
    await prisma.auditLog.deleteMany({ where: { memberId: adminId } });
    await prisma.member.deleteMany({ where: { id: adminId } });
    if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = savedAuthSecret;
  });

  /**
   * Declare the club's live site: only it reads the mailbox (`INV-INT-057`) and
   * asks Google to cancel an access. Per test, so one that asks Google does so
   * on purpose, with Google stubbed.
   */
  const asLiveSite = () => vi.stubEnv(ENVIRONMENT_ROLE_ENV_VAR, "production");
  /** Google's revocation endpoint, stubbed: it confirms. */
  const googleConfirms = () => vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));

  async function nameMailbox(host = "mail.club.example.org", fetchImpl = googleConfirms()) {
    await config.saveBounceMailboxSettings({
      draft: { host, port: 993, tls: "IMPLICIT", username: `${P}-bounces@club.example.org`, folder: "INBOX" },
      password: "correct horse",
      actor: { kind: "admin", memberId: adminId },
      fetchImpl,
    });
  }

  it("applies a bounce to the one email it names, blocks the address, and records where it got to", async () => {
    asLiveSite();
    const named = await sent(NAMED_ID);
    const other = await sent(OTHER_ID);
    await nameMailbox();
    const open = fakeMailbox([{ uid: 3_000_000_001n, raw: postfixBounce(NAMED_ID) }]);

    await expect(runBounceMailboxJob({ open })).resolves.toMatchObject({ status: "SUCCESS", bouncesApplied: 1, emailsMarked: 1 });

    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ host: "mail.club.example.org", secret: { kind: "password", password: "correct horse" } }),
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
    asLiveSite();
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

  it("leaves the mailbox and its saved position alone on a copy of the live site (ALP-1181)", async () => {
    vi.stubEnv(ENVIRONMENT_ROLE_ENV_VAR, "non-production");
    const named = await sent(NAMED_ID);
    await nameMailbox();
    const before = await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } });
    const open = fakeMailbox([{ uid: 8n, raw: postfixBounce(NAMED_ID) }]);

    await expect(runBounceMailboxJob({ open })).resolves.toEqual({ status: "SKIPPED", reason: "not-live-site" });

    expect(open).not.toHaveBeenCalled();
    expect(open.markedRead).toEqual([]);
    expect(await statusOf(named.id)).toBe("SENT");
    expect(await suppression()).toBeNull();
    expect(await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } })).toEqual(before);
  });

  it("changes nothing for a forged id or another address", async () => {
    asLiveSite();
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

  /** Hold a row lock, taken by `lock`, until released, so writers of that row queue behind it. */
  async function holdRowLock(lock: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await lock(tx);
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

  /** Hold the settings row's lock until released, so both saves read it and then queue behind it. */
  const holdSettingsRow = () =>
    holdRowLock((tx) => tx.$queryRaw`SELECT id FROM "BounceMailboxSettings" WHERE id = 'default' FOR UPDATE`);

  async function waitForLockWaiters(n: number, table: "BounceMailboxSettings" | "EmailLog" = "BounceMailboxSettings") {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE ${`%"${table}"%`}`;
      if ((row?.waiting ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never saw ${n} queued lock waits on ${table}`);
  }

  /** What two runs that read one temporary bounce must leave: one mark, one count, the address not yet blocked. */
  async function expectCountedOnce(emailLogId: string, runs: PromiseSettledResult<Awaited<ReturnType<typeof runBounceMailboxJob>>>[]) {
    expect(runs.map((run) => (run.status === "rejected" ? String(run.reason) : run.status))).toEqual(["fulfilled", "fulfilled"]);
    const applied = runs.map((run) => (run.status === "fulfilled" && run.value.status === "SUCCESS" ? run.value.bouncesApplied : 0));
    expect([...applied].sort()).toEqual([0, 1]);
    expect(await statusOf(emailLogId)).toBe("BOUNCED");
    expect(await suppression()).toMatchObject({ eventCount: 1, suppressedAt: null, lastBounceSubType: "4.4.7" });
  }

  it("counts one temporary bounce once when two runs reach its email together", async () => {
    asLiveSite();
    const named = await sent(NAMED_ID);
    await nameMailbox();
    const message = { uid: 11n, raw: expiredBounce(NAMED_ID) };
    // Both runs find the email unmarked, then queue on its row to mark it.
    const release = await holdRowLock((tx) => tx.$queryRaw`SELECT id FROM "EmailLog" WHERE id = ${named.id} FOR UPDATE`);
    const both = Promise.allSettled([
      runBounceMailboxJob({ open: fakeMailbox([message]) }),
      runBounceMailboxJob({ open: fakeMailbox([message]) }),
    ]);
    await waitForLockWaiters(2, "EmailLog");
    await release();

    await expectCountedOnce(named.id, await both);
  });

  it("writes no suppression when another writer marks the email while the run waits to", async () => {
    asLiveSite();
    const named = await sent(NAMED_ID);
    await nameMailbox();
    // The run finds the email unmarked, then queues on its row. The holder
    // marks it (as another report of the same email would) and commits, so the
    // run's guarded mark moves nothing. A permanent bounce is used: were its
    // suppression written anyway, the address would be blocked at once.
    const release = await holdRowLock(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "EmailLog" WHERE id = ${named.id} FOR UPDATE`;
      await tx.emailLog.update({ where: { id: named.id }, data: { status: "BOUNCED" } });
    });
    const run = runBounceMailboxJob({ open: fakeMailbox([{ uid: 12n, raw: postfixBounce(NAMED_ID) }]) });
    await waitForLockWaiters(1, "EmailLog");
    await release();

    await expect(run).resolves.toMatchObject({ status: "SUCCESS", bouncesApplied: 0 });
    expect(await statusOf(named.id)).toBe("BOUNCED");
    expect(await suppression()).toBeNull();
  });

  it("counts one temporary bounce once across runs started together, round after round", async () => {
    asLiveSite();
    for (let round = 0; round < 5; round += 1) {
      await cleanUp();
      resetCache();
      const named = await sent(NAMED_ID);
      await nameMailbox();
      const message = { uid: 11n, raw: expiredBounce(NAMED_ID) };

      const runs = await Promise.allSettled([
        runBounceMailboxJob({ open: fakeMailbox([message]) }),
        runBounceMailboxJob({ open: fakeMailbox([message]) }),
      ]);

      await expectCountedOnce(named.id, runs);
    }
  });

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
    expect(resolved.connection).toMatchObject({
      host: "imap.elsewhere.example.net",
      auth: { kind: "password", password: "their password" },
      port: 993,
    });
  });

  it("marks the bounce report as read, and of other mail keeps only a count that moves with the read position", async () => {
    asLiveSite();
    await sent(NAMED_ID);
    await nameMailbox();
    const first = [ordinaryMail(20n), { uid: 21n, raw: postfixBounce(NAMED_ID) }, ordinaryMail(22n)];
    const open = fakeMailbox(first);

    await expect(runBounceMailboxJob({ open })).resolves.toMatchObject({
      bouncesApplied: 1,
      nonBounceMessages: 2,
      reportsNotMarkedRead: 0,
    });
    expect(open.markedRead).toEqual([21n]);
    expect(await config.getBounceMailboxStatus()).toMatchObject({ lastBouncesApplied: 1, nonBounceMessagesSeen: 2 });

    // A later run reads only what has arrived since, and adds only that.
    const second = [...first, ordinaryMail(23n)];
    const later = fakeMailbox(second);
    await runBounceMailboxJob({ open: later });
    expect(later.markedRead).toEqual([]);
    expect(await config.getBounceMailboxStatus()).toMatchObject({ nonBounceMessagesSeen: 3 });

    // Two runs that both read the same new message count it once.
    const third = [...second, ordinaryMail(24n)];
    await Promise.all([runBounceMailboxJob({ open: fakeMailbox(third) }), runBounceMailboxJob({ open: fakeMailbox(third) })]);
    expect(await config.getBounceMailboxStatus()).toMatchObject({ nonBounceMessagesSeen: 4 });

    // Another folder is another mailbox: its count starts again.
    await config.saveBounceMailboxSettings({
      draft: { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: `${P}-bounces@club.example.org`, folder: "Bounces" },
      password: null,
      actor: { kind: "admin", memberId: adminId },
    });
    expect(await config.getBounceMailboxStatus()).toMatchObject({ nonBounceMessagesSeen: 0 });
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
        progress: { from: { uidValidity: null, lastSeenUid: null }, uidValidity: 9n, lastSeenUid: 99n, nonBounceMessages: 4 },
      }),
    ).resolves.toBe(false);
    expect(await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({
      host: "imap.elsewhere.example.net",
      uidValidity: null,
      lastSeenUid: null,
      nonBounceMessagesSeen: 0,
    });
  });

  it("connects a Google mailbox once through the real credential store, and a password save removes it (#5518)", async () => {
    asLiveSite();
    const actor = { kind: "admin", memberId: adminId } as const;
    await nameMailbox();
    const idToken = `e30.${Buffer.from(JSON.stringify({ email: `${P}-bounces@club.example.org`, email_verified: true })).toString("base64url")}.sig`;
    const provider = vi.fn(async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "refresh-1", id_token: idToken })));
    const started = await signIn.startBounceMailboxSignIn({
      draft: { provider: "GOOGLE", clientId: "123.apps.googleusercontent.com", tenant: null, folder: "INBOX" },
      clientSecret: "client secret",
      redirectUri: "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback",
      actor,
      now: NOW,
      proofEndsAtMs: null,
    });
    // Starting changes nothing the job reads: the password mailbox is still the one read.
    expect(await config.resolveBounceMailboxConnection()).toMatchObject({ connection: { auth: { kind: "password" } } });

    const finish = () =>
      signIn.completeBounceMailboxSignIn({
        state: started.state,
        cookieState: started.state,
        code: "code-1",
        providerError: null,
        redirectUri: "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback",
        actor,
        now: NOW,
        fetchImpl: provider,
      });
    // Two finishes of one sign-in at once (a double-clicked return): one connects, the other changes nothing
    // and asks the provider nothing, so the code is exchanged once.
    const results = await Promise.allSettled([finish(), finish()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(1);
    resetCache();

    const read = await config.resolveBounceMailboxConnection();
    expect(read).toMatchObject({
      state: "ready",
      connection: {
        host: "imap.gmail.com",
        username: `${P}-bounces@club.example.org`,
        auth: { kind: "oauth", provider: "GOOGLE", clientSecret: "client secret", refreshToken: "refresh-1" },
      },
    });
    const keys = async () =>
      (await prisma.integrationCredential.findMany({ where: { provider: "bounce-mailbox" }, select: { key: true } }))
        .map(({ key }) => key)
        .sort();
    expect(await keys()).toEqual(["oauth-client-secret", "oauth-refresh-token"]);

    // A refresh token replaced after a newer sign-in moved it is dropped.
    if (read.state !== "ready" || read.connection.auth.kind !== "oauth") throw new Error("expected a signed-in mailbox");
    await expect(
      config.saveRotatedBounceMailboxRefreshToken({ refreshToken: "refresh-2", expectVersion: read.connection.auth.refreshTokenVersion }),
    ).resolves.toBe(true);
    await expect(
      config.saveRotatedBounceMailboxRefreshToken({ refreshToken: "refresh-3", expectVersion: read.connection.auth.refreshTokenVersion }),
    ).resolves.toBe(false);

    // The save asks Google to cancel the access it removed (ALP-1172): the token the job had replaced.
    const revoke = googleConfirms();
    await nameMailbox(undefined, revoke);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(String(revoke.mock.calls[0]![1].body)).toBe("token=refresh-2");
    expect(await keys()).toEqual(["password"]);
    expect(await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({
      signIn: "PASSWORD",
      oauthClientId: null,
    });
  });

  /**
   * Hold an uncommitted first settings row until released, then roll it back.
   * A writer that would create or lock the row queues on it; once it goes,
   * the setup is still a first-ever one, raced by the writers that queued.
   */
  async function holdUncommittedFirstRow() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedRow = new Promise<void>((resolve) => (inserted = resolve));
    const rollBack = new Error("roll back the held first row");
    const holder = prisma
      .$transaction(
        async (tx) => {
          await tx.bounceMailboxSettings.create({ data: { id: "default" } });
          inserted();
          await held;
          throw rollBack;
        },
        { maxWait: 30_000, timeout: 60_000 },
      )
      .catch((error: unknown) => {
        if (error !== rollBack) throw error;
      });
    await insertedRow;
    return async () => {
      release();
      await holder;
    };
  }

  /** A started Google sign-in and a finish of it, its provider answering at once. */
  async function startedSignIn(actor: { kind: "admin"; memberId: string }) {
    const idToken = `e30.${Buffer.from(JSON.stringify({ email: `${P}-bounces@club.example.org`, email_verified: true })).toString("base64url")}.sig`;
    const provider = vi.fn(async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "refresh-1", id_token: idToken })));
    const redirectUri = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";
    const started = await signIn.startBounceMailboxSignIn({
      draft: { provider: "GOOGLE", clientId: "123.apps.googleusercontent.com", tenant: null, folder: "INBOX" },
      clientSecret: "client secret",
      redirectUri,
      actor,
      now: NOW,
      proofEndsAtMs: null,
    });
    return () =>
      signIn.completeBounceMailboxSignIn({
        state: started.state,
        cookieState: started.state,
        code: "code-1",
        providerError: null,
        redirectUri,
        actor,
        now: NOW,
        fetchImpl: provider,
      });
  }

  const storedKeys = async () =>
    (await prisma.integrationCredential.findMany({ where: { provider: "bounce-mailbox" }, select: { key: true } }))
      .map(({ key }) => key)
      .sort();

  it("lands exactly one of a first-ever sign-in's finish and a password save racing it (#5518 review)", async () => {
    const actor = { kind: "admin", memberId: adminId } as const;
    const finishSignIn = await startedSignIn(actor);
    const release = await holdUncommittedFirstRow();
    const finish = finishSignIn();
    await waitForLockWaiters(1);
    const save = config.saveBounceMailboxSettings({
      draft: { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: `${P}-bounces@club.example.org`, folder: "INBOX" },
      password: "correct horse",
      actor,
    });
    await waitForLockWaiters(2);
    await release();
    const [finished, saved] = await Promise.allSettled([finish, save]);
    resetCache();

    // Neither deadlocks or fails unworded: one lands, the other is the stale-write refusal.
    expect([finished.status, saved.status].sort()).toEqual(["fulfilled", "rejected"]);
    const row = await prisma.bounceMailboxSettings.findUniqueOrThrow({ where: { id: "default" } });
    if (finished.status === "fulfilled") {
      expect(saved).toMatchObject({ status: "rejected", reason: expect.any(config.BounceMailboxChangedError) });
      expect(row).toMatchObject({ signIn: "GOOGLE", host: "imap.gmail.com" });
      expect(await storedKeys()).toEqual(["oauth-client-secret", "oauth-refresh-token"]);
    } else {
      expect(finished).toMatchObject({ status: "rejected", reason: expect.any(oauth.BounceMailboxSignInFailure) });
      expect(finished.reason).toMatchObject({ reason: "changed-google" });
      expect(row).toMatchObject({ signIn: "PASSWORD", host: "mail.club.example.org" });
      expect(await storedKeys()).toEqual(["password"]);
    }
  });

  it("leaves nothing connected when a turn-off races a first-ever sign-in's finish (#5518 review)", async () => {
    const actor = { kind: "admin", memberId: adminId } as const;
    const finishSignIn = await startedSignIn(actor);
    const release = await holdUncommittedFirstRow();
    const finish = finishSignIn();
    await waitForLockWaiters(1);
    const turnOff = config.turnOffBounceMailbox({ actor, fetchImpl: googleConfirms() });
    await waitForLockWaiters(2);
    await release();
    const [finished, turnedOff] = await Promise.allSettled([finish, turnOff]);
    resetCache();

    // The turn-off said it worked, so whichever order they ran in, nothing is left to read.
    expect(turnedOff.status).toBe("fulfilled");
    if (finished.status === "rejected") expect(finished.reason).toMatchObject({ reason: "changed-google" });
    expect(await prisma.bounceMailboxSettings.findUnique({ where: { id: "default" } })).toBeNull();
    expect(await storedKeys()).toEqual([]);
    await expect(config.resolveBounceMailboxConnection()).resolves.toEqual({ state: "not-configured" });
  });

  it("asks Google once when two administrators turn one mailbox off together, holding no lock while it answers (ALP-1172)", async () => {
    asLiveSite();
    const actor = { kind: "admin", memberId: adminId } as const;
    await (await startedSignIn(actor))();
    // Other tests here write the same action for the same administrator, so this one's rows are told apart by id.
    const answers = { memberId: adminId, action: "email.bounce_mailbox.google_access_cancel" };
    const earlier = (await prisma.auditLog.findMany({ where: answers, select: { id: true } })).map(({ id }) => id);
    const release = await holdSettingsRow();
    // Google answers only once a query that needs the settings row has gone through.
    const google = vi.fn(async (_url: string, _init: RequestInit) => {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        await tx.$executeRaw`LOCK TABLE "BounceMailboxSettings", "IntegrationCredential" IN ACCESS EXCLUSIVE MODE`;
      });
      return new Response(null, { status: 200 });
    });
    const both = [config.turnOffBounceMailbox({ actor, fetchImpl: google }), config.turnOffBounceMailbox({ actor, fetchImpl: google })];
    await waitForLockWaiters(2);
    await release();
    const results = await Promise.all(both);
    resetCache();

    expect(results.map(({ googleAccess }) => googleAccess).sort()).toEqual(["cancelled", null]);
    expect(google).toHaveBeenCalledTimes(1);
    expect(await prisma.bounceMailboxSettings.findUnique({ where: { id: "default" } })).toBeNull();
    expect(await storedKeys()).toEqual([]);
    // Exactly one: the turn-off that found nothing to cancel records no answer.
    const written = await prisma.auditLog.findMany({ where: { ...answers, id: { notIn: earlier } } });
    expect(written).toEqual([
      expect.objectContaining({ outcome: "success", details: `mailbox ${P}-bounces@club.example.org; Google confirmed` }),
    ]);
  });

  it("stores nothing when a turn-off lands while the job is refreshing the access (ALP-1172)", async () => {
    asLiveSite();
    const actor = { kind: "admin", memberId: adminId } as const;
    await (await startedSignIn(actor))();
    resetCache();
    const revoke = googleConfirms();
    const open = fakeMailbox([]);
    // The provider replaces the refresh token, and the turn-off commits before the job can store it.
    const result = await runBounceMailboxJob({
      open,
      refresh: async () => {
        await config.turnOffBounceMailbox({ actor, fetchImpl: revoke });
        return { accessToken: "access", rotatedRefreshToken: "refresh-2" };
      },
    });
    resetCache();

    expect(result).toMatchObject({ status: "SKIPPED" });
    expect(open).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await storedKeys()).toEqual([]);
    expect(await prisma.bounceMailboxSettings.findUnique({ where: { id: "default" } })).toBeNull();
  });
});
