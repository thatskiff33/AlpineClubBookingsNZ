/**
 * Real-PostgreSQL proof for #5568 (`INV-INT-044`): the email retry job never
 * replays an officers' complaint alert whose address block was lifted, and
 * never loses one whose block stands.
 *
 * Each case takes both ways a copy reaches the retry job: its first send
 * failed, or the process stopped before the hand-over and the stranded-email
 * sweep (#5298) gave the row back. Everything is real from the mail service's
 * report (`applyDeliveryFeedback`) through the block, the once-ever claim, the
 * alert's `EmailLog` row, an officer's lift (`clearEmailSuppression`), the alert
 * sweep and the retry job; only the delivery policy and the mail transport are
 * replaced, as `admin-alert-db-outage.realdb.test.ts` replaces them, and the
 * render is wrapped to let one case lift the block part-way through a send.
 *
 * Ordinary Vitest runs skip the file. The clock starts in 2000, so this file's
 * rows are the oldest the retry job finds. It cleans its own `race-5568` rows.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/email/__tests__/complaint-alert-replay.realdb.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const transport = vi.hoisted(() => ({
  sendMail: vi.fn(),
  /** When set, the next `getEmailTransporter` never returns: the process "stops" there. */
  crashNext: false,
  crashed: false,
  /** When set, run once while the alert is rendered: after its block was read, before its row is written. */
  whileRendering: null as null | (() => Promise<unknown>),
}));

vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email-theme", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/email-theme");
  return {
    ...actual,
    renderEmailHtml: async (render: Parameters<typeof actual.renderEmailHtml>[0]) => {
      const hook = transport.whileRendering;
      transport.whileRendering = null;
      await hook?.();
      return actual.renderEmailHtml(render);
    },
  };
});
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(() => {
    if (transport.crashNext) {
      transport.crashNext = false;
      transport.crashed = true;
      return new Promise<never>(() => {});
    }
    return Promise.resolve({ transporter: { sendMail: transport.sendMail }, modeLabel: "race-5568 fake transport" });
  }),
}));

const P = "race-5568";
const OFFICER_ID = `${P}-officer`;
const OFFICER_EMAIL = `officer@${P}.test`;
const COMPLAINER = `member@${P}.test`;
const START = new Date(Date.UTC(2000, 0, 1));
const MINUTE = 60_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let applyDeliveryFeedback: (typeof import("@/lib/email/delivery-feedback"))["applyDeliveryFeedback"];
let clearEmailSuppression: (typeof import("@/lib/email-suppression"))["clearEmailSuppression"];
let sweepOnceEverAlerts: (typeof import("@/lib/admin-alert-once-sweep"))["sweepOnceEverAlerts"];
let retryFailedEmails: (typeof import("@/lib/cron-email-retry"))["retryFailedEmails"];

(RUN ? describe : describe.skip)("a complaint alert the retry job replays - real PostgreSQL (#5568)", { timeout: 120_000 }, () => {
  const moveClock = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
  /** Mails to this file's officer that the transport accepted. */
  const delivered = () =>
    transport.sendMail.mock.settledResults.filter(
      (result, index) => result.type === "fulfilled" && (transport.sendMail.mock.calls[index]![0] as { to: string }).to === OFFICER_EMAIL,
    ).length;
  const copies = () => prisma.emailLog.findMany({ where: { to: OFFICER_EMAIL }, orderBy: { createdAt: "asc" } });

  /** Each report arrives a minute after what came before it, so no two copies share a `createdAt` and `copies` has one order. */
  const report = (n: number, providerMessageId: string | null = `${P}-message-${n}`) => {
    moveClock(MINUTE);
    return applyDeliveryFeedback({
      service: "aws-ses",
      kind: "complaint",
      complaintType: "abuse",
      recipients: [COMPLAINER],
      providerMessageId,
      sentMessageIds: [],
      reportId: `${P}-report-${n}`,
      providerDetail: { bounceType: null, bounceSubType: null, complaintFeedbackType: "abuse" },
    });
  };

  /** The first send fails, so the row is `FAILED` and kept for the retry job. */
  async function firstSendFails(n = 1, providerMessageId?: string | null) {
    transport.sendMail.mockRejectedValueOnce(new Error(`${P}: transport down`));
    await report(n, providerMessageId);
    const [row] = (await copies()).slice(-1);
    expect(row).toMatchObject({ status: "FAILED", attempts: 1 });
  }

  /** The process stops before the hand-over, so the row is `QUEUED` until the stranded-email sweep gives it back. */
  async function handoverLost(n = 1, providerMessageId?: string | null) {
    transport.crashNext = true;
    transport.crashed = false;
    void report(n, providerMessageId); // never settles
    await vi.waitFor(() => expect(transport.crashed).toBe(true), { timeout: 30_000 });
    const [row] = (await copies()).slice(-1);
    expect(row).toMatchObject({ status: "QUEUED", handoverState: "PENDING", attempts: 1 });
  }

  async function liftBlock() {
    moveClock(MINUTE);
    const { id } = await prisma.emailSuppression.findUniqueOrThrow({ where: { email: COMPLAINER } });
    await clearEmailSuppression({ id, clearedById: OFFICER_ID });
    moveClock(MINUTE);
  }

  /** Two runs of both jobs, each late enough for the stranded sweep and the retry backoff. */
  async function runTheJobs() {
    for (let run = 0; run < 2; run++) {
      moveClock(31 * MINUTE);
      await retryFailedEmails();
      await sweepOnceEverAlerts();
    }
  }

  async function clean() {
    await prisma.alertCooldown.deleteMany({ where: { key: { contains: P } } });
    await prisma.emailLog.deleteMany({ where: { to: OFFICER_EMAIL } });
    await prisma.emailSuppression.deleteMany({ where: { email: COMPLAINER } });
  }

  async function deleteOfficer() {
    await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
    await prisma.member.deleteMany({ where: { id: OFFICER_ID } });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "complaint alert replay proof");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    ({ applyDeliveryFeedback } = await import("@/lib/email/delivery-feedback"));
    ({ clearEmailSuppression } = await import("@/lib/email-suppression"));
    ({ sweepOnceEverAlerts } = await import("@/lib/admin-alert-once-sweep"));
    ({ retryFailedEmails } = await import("@/lib/cron-email-retry"));
    await clean();
    await deleteOfficer();
    await prisma.member.create({
      data: {
        id: OFFICER_ID, email: OFFICER_EMAIL, passwordHash: "not-a-real-password", firstName: "Complaint", lastName: "Officer",
        ageTier: "ADULT", role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } },
      },
    });
  }, 60_000);

  beforeEach(async () => {
    await clean();
    vi.setSystemTime(START);
    transport.sendMail.mockReset();
    transport.sendMail.mockResolvedValue({ messageId: `${P}-message` });
    transport.crashNext = false;
    transport.whileRendering = null;
  });

  afterAll(async () => {
    if (typeof prisma === "undefined") return;
    try {
      await clean();
      await deleteOfficer();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  });

  describe.each([
    ["whose first send failed", firstSendFails],
    ["the stranded-email sweep gave back", handoverLost],
  ])("a copy %s", (_label, reachTheRetryJob) => {
    it("is retired, not sent, once the block was lifted", async () => {
      await reachTheRetryJob();
      await liftBlock();
      await runTheJobs();

      expect(delivered()).toBe(0);
      const rows = await copies();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: "FAILED",
        attempts: 3,
        htmlBody: null,
        errorMessage: "Not retried: no longer wanted (the block it reports was lifted).",
      });
    });

    it("is sent, once, while the block stands", async () => {
      await reachTheRetryJob();
      await runTheJobs();

      expect(delivered()).toBe(1);
      const rows = await copies();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "SENT", attempts: 2 });
    });

    it("is retired when the address was blocked again after the lift, and the new block's own alert is sent", async () => {
      await reachTheRetryJob(1);
      await liftBlock();
      await reachTheRetryJob(2);
      await runTheJobs();

      expect(delivered()).toBe(1);
      const rows = await copies();
      expect(rows.map((row) => [row.status, row.attempts])).toEqual([["FAILED", 3], ["SENT", 2]]);
      expect(rows[0]!.reportedSuppressionId).toBe(rows[1]!.reportedSuppressionId);
      expect(rows.map((row) => row.reportedBlockLiftCount)).toEqual([0, 1]);
    });

    it("is retired when the lift fell between its sender's read of the block and its row, and the address was blocked again", async () => {
      transport.whileRendering = liftBlock;
      await reachTheRetryJob(1);
      expect(transport.whileRendering).toBeNull();
      await reachTheRetryJob(2);
      await runTheJobs();

      expect(delivered()).toBe(1);
      expect((await copies()).map((row) => [row.status, row.attempts])).toEqual([["FAILED", 3], ["SENT", 2]]);
    });

    it("is retired when its own report, delivered again, blocked the address again after the lift, and the new block's alert is sent", async () => {
      await reachTheRetryJob(1, null);
      await liftBlock();
      await report(1, null); // naming no message, it is counted as new
      await runTheJobs();

      expect(delivered()).toBe(1);
      expect((await copies()).map((row) => [row.status, row.reportedBlockLiftCount])).toEqual([["FAILED", 0], ["SENT", 1]]);
    });
  });

  it.each([
    ["is still owed", async () => {}],
    ["was withdrawn by the sweep", () => runTheJobs()],
  ])("one report that blocks the address twice still alerts officers to the second block when the first block's alert %s", async (_label, betweenLiftAndRedelivery) => {
    let stopped = false;
    transport.whileRendering = () => ((stopped = true), new Promise(() => {}));
    void report(1, null); // never settles: the alert is stored and claimed, with no row yet
    await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 30_000 });
    await expect(copies()).resolves.toHaveLength(0);
    await liftBlock();
    await betweenLiftAndRedelivery();
    expect(delivered()).toBe(0);
    await report(1, null); // the mail service delivers it again
    await runTheJobs();

    await expect(prisma.emailSuppression.findUnique({ where: { email: COMPLAINER } })).resolves.toMatchObject({ clearedAt: null, liftCount: 1 });
    expect(delivered()).toBe(1);
    expect((await copies()).map((row) => [row.status, row.reportedBlockLiftCount])).toEqual([["SENT", 1]]);
    await expect(prisma.alertCooldown.count({ where: { key: { startsWith: "once-ever-owed:", contains: P } } })).resolves.toBe(0);
  });
});
