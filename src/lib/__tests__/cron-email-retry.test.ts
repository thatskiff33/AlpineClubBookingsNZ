import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bookingFindUnique: vi.fn(),
  // #3071: controllable per call, so a test can have an administrator switch the
  // safer override on WHILE a batch is running.
  environmentSafetyFindUnique: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  memberFindMany: vi.fn(),
  memberFindUnique: vi.fn(),
  sendMail: vi.fn(),
  resolveEmailDeliveryConfig: vi.fn(),
  // #3035: the delivery policy reads the DECLARED transport kind through this
  // same canonical parser, so a partial mock of the module has to name it or the
  // whole file dies at import.
  resolveEmailTransportKind: vi.fn(() => "live-provider"),
  sendEmail: vi.fn(),
  getAdminEmails: vi.fn(),
  getActiveEmailSuppression: vi.fn(),
  sweepStrandedQueuedEmails: vi.fn(),
  // #5249: what the replay asks for a cancelled or bumped email's calendar file.
  retryCalendarRemovalAttachments: vi.fn(async () => [] as unknown[]),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    environmentSafetySettings: {
      findUnique: mocks.environmentSafetyFindUnique,
    },
    emailLog: {
      findMany: mocks.findMany,
      update: mocks.update,
      updateMany: mocks.updateMany,
    },
    member: {
      findMany: mocks.memberFindMany,
      findUnique: mocks.memberFindUnique,
    },
    // #2258: the retry cron re-reads the booking's "No emails" switch before
    // every replay.
    booking: {
      findUnique: mocks.bookingFindUnique,
    },
  },
}));

vi.mock("@/lib/email-suppression", () => ({
  getActiveEmailSuppression: mocks.getActiveEmailSuppression,
  normalizeEmailAddress: (value: string) => value.trim().toLowerCase(),
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport: vi.fn(() => ({ sendMail: mocks.sendMail })),
  },
}));

vi.mock("@/lib/email-sender", () => ({
  EMAIL_FROM: "noreply@example.test",
  formatEmailFromAddress: (from: string) => from,
}));

vi.mock("@/lib/email-text", () => ({
  htmlToPlainText: (html: string) => html,
}));

vi.mock("@/lib/email-delivery", () => ({
  resolveEmailDeliveryConfig: mocks.resolveEmailDeliveryConfig,
  resolveEmailTransportKind: mocks.resolveEmailTransportKind,
}));

vi.mock("@/lib/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/email", () => ({
  sendEmail: mocks.sendEmail,
  // #2548: the retry-exhausted alert resolves its audience through the shared
  // access-role-aware helper instead of querying the legacy ADMIN scalar here.
  getAdminEmails: mocks.getAdminEmails,
}));

// #5298: the stranded-QUEUED sweep has its own suites (`handover.test.ts`, and
// on PostgreSQL `stranded-queued-email.realdb.test.ts`); here it only has to run
// before the selection, so its reads never consume this file's row fixtures.
vi.mock("@/lib/email/handover", () => ({
  sweepStrandedQueuedEmails: mocks.sweepStrandedQueuedEmails,
}));

vi.mock("@/lib/booking-calendar-removal", async (importOriginal) => ({
  ...(await importOriginal()) as typeof import("@/lib/booking-calendar-removal"),
  retryCalendarRemovalAttachments: mocks.retryCalendarRemovalAttachments,
}));

import { calendarRemovalNote } from "@/lib/email-message-notes";
import logger from "@/lib/logger";
import { retryFailedEmails } from "@/lib/cron-email-retry";
import { INTERRUPTED_EMAIL_WORDING } from "@/lib/email/interrupted-email-wording";
import { declareEnvironmentRole } from "@/lib/__tests__/helpers/environment-role";

function failedEmail(overrides: Record<string, unknown> = {}) {
  return {
    id: "email_1",
    to: "member@example.test",
    subject: "Booking update",
    htmlBody: "<p>hello</p>",
    templateName: "booking-confirmed",
    // #2258: rows written since the migration carry their booking. The
    // NULL-bookingId cases (pre-migration rows) are exercised explicitly below.
    bookingId: "bk_1",
    bookingRecipientMemberId: "member_1",
    bookingBodyOverrideApplied: false,
    bookingDetailLinkIncluded: false,
    bookingRetryHtmlBody: null,
    attempts: 0,
    ...overrides,
  };
}

/**
 * #5569 (`INV-INT-043`): the row as this run's pre-send claim left it, which
 * every write after the claim is guarded on. `newAttempts` is the fixture's
 * attempts plus one.
 */
function replayClaimHeld(newAttempts: number) {
  return { id: "email_1", status: "QUEUED", handoverState: "STARTED", attempts: newAttempts, lastAttemptAt: expect.any(Date) };
}
/** The claim on `failedEmail({ attempts: 1 })`. */
const REPLAY_CLAIM_HELD = replayClaimHeld(2);

/*
  #3035 (ENV-SAFETY 2): this suite exercises a real SEND, so it has to say which
  installation it is pretending to be. `resolveEnvironmentRole()` answers from the
  APP_ENVIRONMENT_ROLE declaration AND the EnvironmentSafetySettings row, and both
  are absent by default in the unit suite — a missing Prisma delegate is an
  UNREADABLE override, not "no override", so the role resolves UNKNOWN and the
  delivery boundary withholds every message. Declaring production plus a
  no-override delegate is what makes these tests exercise live behaviour.
  See src/lib/__tests__/helpers/environment-role.ts.
*/
beforeEach(() => {
  declareEnvironmentRole("production");
  // No override, the ordinary state of an installation that has never used the
  // safer switch. `vi.clearAllMocks()` in the describes below clears calls, not
  // implementations, so this survives into every test.
  mocks.environmentSafetyFindUnique.mockResolvedValue(null);
});

describe("retryFailedEmails (issue #820)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "smtp-relay",
      modeSource: "explicit-flag",
      modeLabel: "SMTP Relay",
      // #3035: the retry cron now obtains its transport through
      // getEmailTransporter, which builds a cache signature from the auth pair
      // instead of reading transportOptions.host alone.
      transportOptions: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        auth: { user: "relay-user", pass: "relay-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.memberFindMany.mockResolvedValue([]);
    mocks.getAdminEmails.mockResolvedValue([]);
    mocks.getActiveEmailSuppression.mockResolvedValue(null);
    mocks.bookingFindUnique.mockImplementation(
      async (args: { select?: { noEmails?: boolean } }) =>
        args.select?.noEmails
          ? { noEmails: false }
          : { memberId: "member_1", deletedAt: null, guests: [] },
    );
    mocks.memberFindUnique.mockResolvedValue({
      email: "member@example.test",
      inheritEmailFromId: null,
      inheritEmailFrom: null,
      role: "USER",
      financeAccessLevel: "NONE",
      active: true,
      archivedAt: null,
      canLogin: true,
      accessRoles: [],
    });
  });

  it("only queries retryable failures: FAILED, under max attempts, with a retained HTML body", async () => {
    mocks.findMany.mockResolvedValue([]);

    await retryFailedEmails();

    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "FAILED",
          attempts: { lt: 3 },
          OR: [
            { htmlBody: { not: null } },
            { bookingRetryHtmlBody: { not: null } },
          ],
        }),
      }),
    );
  });

  it("settles stranded QUEUED rows before it selects, so a row handed back is replayed in the same run (#5298)", async () => {
    const order: string[] = [];
    mocks.sweepStrandedQueuedEmails.mockImplementationOnce(async () => {
      order.push("sweep");
    });
    mocks.findMany.mockImplementationOnce(async () => {
      order.push("select");
      return [];
    });

    await retryFailedEmails();

    expect(order).toEqual(["sweep", "select"]);
  });

  it("marks a successfully re-sent email as SENT and increments attempts", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.sendMail.mockResolvedValue({ messageId: "msg_1" });

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    // The row is claimed atomically (FAILED -> QUEUED, attempts incremented)
    // before the send so a concurrent/interrupted run cannot double-send (F33).
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "email_1",
        status: "FAILED",
        attempts: 1,
        htmlBody: "<p>hello</p>",
        bookingRetryHtmlBody: null,
      },
      // #5298: and records that this run may reach the mail server, so a
      // crash from here is flagged by the stranded sweep, never re-sent.
      data: expect.objectContaining({ status: "QUEUED", attempts: 2, handoverState: "STARTED" }),
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    // #5569: the SENT write is guarded on the row still being this run's claim.
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: REPLAY_CLAIM_HELD,
      data: expect.objectContaining({ status: "SENT", messageId: "msg_1" }),
    });
    // The guard's time is the claim's own, not any recent time.
    const [[claimArgs], [sentArgs]] = mocks.updateMany.mock.calls;
    expect(sentArgs.where.lastAttemptAt).toBe(claimArgs.data.lastAttemptAt);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("MUTATION: stores the id SES gave a re-sent email, read from its reply (#5469)", async () => {
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "aws-ses",
      modeSource: "explicit-flag",
      modeLabel: "AWS SES",
      transportOptions: {
        host: "email-smtp.ap-southeast-2.amazonaws.com",
        port: 587,
        secure: false,
        auth: { user: "ses-user", pass: "ses-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.sendMail.mockResolvedValue({ messageId: "<msg_1@example.test>", response: "250 Ok 0100018c-ee77-000000" });

    await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: REPLAY_CLAIM_HELD,
      data: expect.objectContaining({ status: "SENT", providerMessageId: "0100018c-ee77-000000" }),
    });
  });

  it("MUTATION: stores no id when the server is not a recognised mail service (#5469)", async () => {
    // The default here is an SMTP relay; its reply happens to look like SES's.
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.sendMail.mockResolvedValue({ messageId: "msg_1", response: "250 Ok 0100018c-ee77-000000" });

    await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: REPLAY_CLAIM_HELD,
      data: expect.objectContaining({ status: "SENT", providerMessageId: null }),
    });
  });

  it("MUTATION: skips a row, unclaimed and unsent, when the suppression read fails (#5469)", async () => {
    // A bounce no longer rewrites the address's pending rows, so this check is
    // all that stops them: a failed read leaves the row for the next run.
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.getActiveEmailSuppression.mockRejectedValue(new Error("database unreachable"));

    const result = await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 1 });
  });

  it("keeps a still-retryable email FAILED and does not alert admins yet", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 0 })]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 421"));

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 0, failed: 1, skipped: 0 });
    // attempts incremented, status restored to FAILED for the next run
    // (the pre-send claim moved it to QUEUED).
    // #5298: guarded on the row as this run claimed it (the claim is the first write).
    const updateArg = mocks.updateMany.mock.calls[1][0];
    expect(updateArg.where).toMatchObject({ id: "email_1", status: "QUEUED", handoverState: "STARTED", attempts: 1 });
    expect(updateArg.data.attempts).toBe(1);
    expect(updateArg.data.status).toBe("FAILED");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  // #5298: a replay that outlasted the stranded threshold may have been flagged
  // UNCONFIRMED at the ceiling; its late failure must not put it back below.
  it("leaves a row the stranded-email sweep flagged meanwhile, and does not alert again", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 2 })]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 421"));
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("re-checks suppression and marks the row BOUNCED without sending (F26, #1885)", async () => {
    // Race: the FAILED row was created before an SNS bounce/complaint
    // suppressed the recipient. The retry must re-check and never re-deliver.
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.getActiveEmailSuppression.mockResolvedValue({
      id: "sup-1",
      reason: "BOUNCE",
    });

    const result = await retryFailedEmails();

    expect(mocks.getActiveEmailSuppression).toHaveBeenCalledWith(
      "member@example.test",
    );
    expect(mocks.sendMail).not.toHaveBeenCalled();
    // Never claimed: a suppressed skip is not a retry attempt. Its one write is
    // guarded on the row as this run read it (#5569), like the claim.
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
    // Mirrors core.ts's suppressed write: BOUNCED, body dropped, same reason string.
    // Plus `deliveryBlockReason: null` (#3035): this row may have been failed by
    // the environment gate before, and that column was cleared NOWHERE — so a
    // stale value would keep a bounced address inside the environment-withheld
    // count for the life of the installation.
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "email_1", status: "FAILED", attempts: 1, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null },
      data: {
        status: "BOUNCED",
        htmlBody: null,
        bookingRetryHtmlBody: null,
        errorMessage: "Email suppressed after a bounce report",
        deliveryBlockReason: null,
      },
    });
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
  });

  it("does not send when the pre-send claim is lost (row already claimed/sent) (F33, #1885)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail()]);
    mocks.updateMany.mockResolvedValue({ count: 0 });

    const result = await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
  });

  it("never restores FAILED when the post-send SENT write fails, so an interrupted retry cannot re-send (F33, #1885)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.sendMail.mockResolvedValue({ messageId: "msg_1" });
    // SES accepted the message but the SENT write dies (crash-equivalent).
    mocks.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("db connection lost"));

    const result = await retryFailedEmails();

    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    // The claim, then the SENT write that died, and nothing after it. The row
    // must stay QUEUED (claimed): writing FAILED back would re-send an email
    // SES already accepted on the next cron run.
    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.updateMany.mock.calls[1][0]).toEqual({ where: REPLAY_CLAIM_HELD, data: expect.objectContaining({ status: "SENT" }) });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
  });

  // #5569: a replay that outlasted the stranded threshold may find the sweep
  // settled its row, and an officer's Try again may have handed it to another
  // replay. The email went out, so the miss is logged and nothing else written.
  it("MUTATION: a late SENT write after the sweep settled the row changes nothing (#5569)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.sendMail.mockResolvedValue({ messageId: "msg_1" });
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    const result = await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: REPLAY_CLAIM_HELD, data: expect.objectContaining({ status: "SENT" }) });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    // The late copy's id is kept in the log, the one place left to trace a bounce about it.
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ emailLogId: "email_1", messageId: "msg_1" }), expect.stringContaining("already settled"));
  });

  it("MUTATION: records a development-mode replay SENT under its claim's guard, without contacting the mail server (#5569)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    try {
      mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);

      const result = await retryFailedEmails();

      expect(mocks.sendMail).not.toHaveBeenCalled();
      expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
      expect(mocks.updateMany).toHaveBeenCalledTimes(2);
      expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: REPLAY_CLAIM_HELD, data: expect.objectContaining({ status: "SENT", deliveryBlockReason: null }) });
      const [[claimArgs], [sentArgs]] = mocks.updateMany.mock.calls;
      expect(sentArgs.where.lastAttemptAt).toBe(claimArgs.data.lastAttemptAt);
    } finally {
      // The next test's `beforeEach` declares its environment role again.
      vi.unstubAllEnvs();
    }
  });

  /*
    #5569, the changelog's case. A replay stalls past the stranded threshold;
    the sweep flags its row; an officer presses Try again; the next run claims
    the row and sends again. The old replay's late SENT must change nothing,
    and the new attempt's own outcome (here a failure, with its officer alert)
    must land. The row starts at attempts 2, so both claims write attempts 3
    and only the claim's stamp tells them apart.

    The row's writes behave as PostgreSQL's would: one lands only when its
    `where` matches the row. A guard that drops the stamp lets the late SENT
    land while the new attempt is still sending, which the first order catches.
  */
  it.each([
    ["while the officer's new attempt is still sending", "in-flight"],
    ["after the officer's new attempt failed", "after"],
  ] as const)("MUTATION: an old replay's late SENT changes nothing %s (#5569)", async (_label, order) => {
    const start = new Date();
    const row: Record<string, unknown> = {
      ...failedEmail({ attempts: 2 }),
      status: "FAILED",
      handoverState: "PENDING",
      lastAttemptAt: new Date(start.getTime() - 31 * 60_000),
    };
    const matches = (where: Record<string, unknown>) =>
      Object.entries(where).every(([key, value]) =>
        value instanceof Date ? row[key] instanceof Date && (row[key] as Date).getTime() === value.getTime() : row[key] === value,
      );
    mocks.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!matches(where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    mocks.findMany.mockImplementation(async () => [{ ...row }]);
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);
    const sends: Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }> = [];
    mocks.sendMail.mockImplementation(() => new Promise((resolve, reject) => sends.push({ resolve, reject })));

    try {
      const firstRun = retryFailedEmails();
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(row).toMatchObject({ status: "QUEUED", handoverState: "STARTED", attempts: 3 });

      // The sweep flags the stalled replay, then an officer presses Try again.
      Object.assign(row, { status: "FAILED", attempts: 3, handoverState: "UNCONFIRMED" });
      Object.assign(row, { attempts: 2, lastAttemptAt: new Date(start.getTime() - 16 * 60_000) });
      vi.setSystemTime(new Date(start.getTime() + 31 * 60_000));
      const secondRun = retryFailedEmails();
      await vi.waitFor(() => expect(sends).toHaveLength(2));
      const newClaim = { ...row };
      expect(newClaim).toMatchObject({ status: "QUEUED", handoverState: "STARTED", attempts: 3 });

      if (order === "in-flight") {
        sends[0]!.resolve({ messageId: "late_copy" });
        await expect(firstRun).resolves.toMatchObject({ succeeded: 1 });
        expect(row).toEqual(newClaim);
        sends[1]!.reject(new Error("smtp 421"));
        await secondRun;
      } else {
        sends[1]!.reject(new Error("smtp 421"));
        await secondRun;
        const failedRow = { ...row };
        sends[0]!.resolve({ messageId: "late_copy" });
        await expect(firstRun).resolves.toMatchObject({ succeeded: 1 });
        expect(row).toEqual(failedRow);
      }

      // The new attempt's FAILED write and its officer alert both landed, and
      // both still say the first copy may have arrived (ALP-1121).
      expect(row).toMatchObject({ status: "FAILED", attempts: 3, handoverState: "UNCONFIRMED", errorMessage: "smtp 421" });
      expect(row.messageId).toBeUndefined();
      expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
      expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "admin@example.test", templateName: "admin-email-interrupted" }));
    } finally {
      vi.setSystemTime(start);
      // `vi.clearAllMocks` keeps implementations: leave no row store or
      // never-settling send behind for the next test.
      mocks.updateMany.mockResolvedValue({ count: 1 });
      mocks.sendMail.mockResolvedValue({ messageId: "msg_1" });
    }
  });

  it("MUTATION: leaves a blocked address's row another run changed since it was read (#5569)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 1 })]);
    mocks.getActiveEmailSuppression.mockResolvedValue({ id: "sup-1", reason: "BOUNCE" });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany.mock.calls[0][0].where).toEqual({ id: "email_1", status: "FAILED", attempts: 1, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    // No "skipped to a suppressed recipient" record for a write that did not land.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), "Skipped email retry to suppressed recipient");
  });

  it("alerts admins when an email exhausts its retries", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 2 })]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 0, failed: 1, skipped: 0 });
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "admin@example.test",
        templateName: "admin-email-failure",
      }),
    );
  });

  /*
    ALP-1121: the first copy of this email may have arrived (the sweep flagged
    it `UNCONFIRMED`), and an officer pressed Try again. The mail server refusing
    the second copy says nothing about the first.
  */
  const REQUEUED_UNCONFIRMED = { attempts: 2, handoverState: "UNCONFIRMED" };

  it("MUTATION: a failed Try again on an unconfirmed email still says the first copy may have arrived (ALP-1121)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail(REQUEUED_UNCONFIRMED)]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await expect(retryFailedEmails()).resolves.toEqual({ retried: 1, succeeded: 0, failed: 1, skipped: 0 });

    // The row is as the sweep left it, with the new attempt's own error.
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: replayClaimHeld(3),
      data: expect.objectContaining({ status: "FAILED", attempts: 3, handoverState: "UNCONFIRMED", errorMessage: "smtp 550" }),
    });
    const { label, outcome, whatToDo } = INTERRUPTED_EMAIL_WORDING.unconfirmed;
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const alert = mocks.sendEmail.mock.calls[0]![0];
    expect(alert).toMatchObject({
      to: "admin@example.test",
      templateName: "admin-email-interrupted",
      subject: label,
      templateData: { interruptedOutcome: outcome, interruptedWhatToDo: whatToDo },
    });
    expect(alert.html).toContain(outcome);
    expect(alert.html).not.toMatch(/failed after \d+ attempts/);
  });

  it.each([
    ["\"No emails\" withholds", "SKIPPED_NO_EMAILS"],
    ["a blocked address stops", "BOUNCED"],
  ])("MUTATION: keeps the mark that the first copy may have arrived when %s the second (ALP-1141)", async (_case, status) => {
    mocks.findMany.mockResolvedValue([failedEmail({ ...REQUEUED_UNCONFIRMED, bookingId: "bk_1" })]);
    if (status === "BOUNCED") mocks.getActiveEmailSuppression.mockResolvedValue({ id: "sup-1", reason: "BOUNCE" });
    else mocks.bookingFindUnique.mockResolvedValue({ noEmails: true });

    await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    const { data } = mocks.updateMany.mock.calls[0]![0];
    expect(data.status).toBe(status);
    expect(data).not.toHaveProperty("handoverState");
  });

  it("still tells officers when the database refuses the failed Try again's write (ALP-1121)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail(REQUEUED_UNCONFIRMED)]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("db down"));
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await retryFailedEmails();

    expect(mocks.sendEmail.mock.calls.map(([email]) => email.templateName)).toEqual(["admin-email-interrupted"]);
  });

  it("sends no alert when a failed Try again finds its row already settled (ALP-1121)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail(REQUEUED_UNCONFIRMED)]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "STARTED", null])("MUTATION: leaves handoverState alone when the email was not unconfirmed: %s (ALP-1121)", async (handoverState) => {
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 2, handoverState })]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await retryFailedEmails();

    expect(mocks.updateMany.mock.calls.at(-1)![0].data).not.toHaveProperty("handoverState");
    expect(mocks.sendEmail.mock.calls.map(([email]) => email.templateName)).toEqual(["admin-email-failure"]);
  });

  it("MUTATION: claims a row only while its handoverState is as this run read it (ALP-1121)", async () => {
    // Another run's replay was flagged UNCONFIRMED and tried again after this
    // run read the row: same attempts and body, but the first copy may have arrived.
    mocks.findMany.mockResolvedValue([failedEmail({ attempts: 2, handoverState: "PENDING" })]);
    mocks.updateMany.mockImplementation(async ({ where }) => ({ count: where.handoverState === "UNCONFIRMED" || !("handoverState" in where) ? 1 : 0 }));

    try {
      await expect(retryFailedEmails()).resolves.toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
      expect(mocks.sendMail).not.toHaveBeenCalled();
    } finally {
      mocks.updateMany.mockResolvedValue({ count: 1 });
    }
  });

  it.each(["admin-email-failure", "admin-email-withheld", "admin-email-interrupted"])("does not re-alert when the failing email is itself an admin failure alert: %s", async (templateName) => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ attempts: 2, templateName }),
    ]);
    mocks.sendMail.mockRejectedValue(new Error("smtp 550"));
    mocks.getAdminEmails.mockResolvedValue(["admin@example.test"]);

    await retryFailedEmails();

    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("throws when email delivery configuration is invalid", async () => {
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: false,
      mode: "invalid",
      modeSource: "unresolved",
      modeLabel: "Not configured",
      transportOptions: null,
      issues: ["missing EMAIL_FROM"],
      warnings: [],
    });

    // #3035: the refusal now comes from getEmailTransporter, the one accessor
    // that builds a transport, rather than from a second copy of the same check
    // in this job.
    await expect(retryFailedEmails()).rejects.toThrow(
      /Email delivery is not configured/,
    );
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});

describe('retryFailedEmails and the per-booking "No emails" switch (#2258)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "smtp-relay",
      modeSource: "explicit-flag",
      modeLabel: "SMTP Relay",
      // #3035: the retry cron now obtains its transport through
      // getEmailTransporter, which builds a cache signature from the auth pair
      // instead of reading transportOptions.host alone.
      transportOptions: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        auth: { user: "relay-user", pass: "relay-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.memberFindMany.mockResolvedValue([]);
    mocks.getAdminEmails.mockResolvedValue([]);
    mocks.getActiveEmailSuppression.mockResolvedValue(null);
    mocks.bookingFindUnique.mockImplementation(
      async (args: { select?: { noEmails?: boolean } }) =>
        args.select?.noEmails
          ? { noEmails: false }
          : { memberId: "member_1", deletedAt: null, guests: [] },
    );
    mocks.memberFindUnique.mockResolvedValue({
      email: "member@example.test",
      inheritEmailFromId: null,
      inheritEmailFrom: null,
      role: "USER",
      financeAccessLevel: "NONE",
      active: true,
      archivedAt: null,
      canLogin: true,
      accessRoles: [],
    });
    mocks.sendMail.mockResolvedValue({ messageId: "msg_1" });
  });

  it("does NOT replay a FAILED email whose booking now has the switch on", async () => {
    // The exact hole the gate exists for: the row was queued and failed BEFORE
    // an admin turned the switch on, so the pre-send check in core.ts passed.
    mocks.findMany.mockResolvedValue([failedEmail({ bookingId: "bk_1" })]);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: true });

    const result = await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    // Not claimed, so it is not counted as a retry attempt. Its one write is
    // guarded on the row as this run read it (#5569), like the claim.
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "email_1", status: "FAILED", attempts: 0, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null },
      data: expect.objectContaining({
        status: "SKIPPED_NO_EMAILS",
        htmlBody: null,
      }),
    });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("MUTATION: leaves a withheld row another run changed since it was read (#5569)", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ bookingId: "bk_1" })]);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: true });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany.mock.calls[0][0].where).toEqual({ id: "email_1", status: "FAILED", attempts: 0, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Skipped email retry for a booking with "No emails" turned on');
  });

  it("fails closed and leaves the row untouched when the switch cannot be read", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ bookingId: "bk_1" })]);
    mocks.bookingFindUnique.mockRejectedValue(new Error("connection reset"));

    const result = await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
  });


  it.each([true, false])("matches rebuilt attachment availability (%s)", async (attached) => {
    const html = `<p>Club wording. ${calendarRemovalNote(!attached)}</p>`;
    mocks.findMany.mockResolvedValue([failedEmail({ templateName: "booking-cancelled", htmlBody: html, subject: "Your booking has been cancelled" })]);
    mocks.retryCalendarRemovalAttachments.mockResolvedValueOnce(attached ? [{ filename: "stay.ics" }] : []);
    await retryFailedEmails();
    expect(mocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      subject: "Your booking has been cancelled",
      html: expect.stringContaining(`<p>Club wording. ${calendarRemovalNote(attached)}</p>`),
      text: expect.stringContaining(`<p>Club wording. ${calendarRemovalNote(attached)}</p>`),
    }));
  });

  // #5249: the calendar cancellation is not stored with the row, so a replay of
  // a cancelled or bumped email must rebuild it; without this the member whose
  // first send failed gets the sentence naming an attachment that is missing.
  it("replays a cancelled email with the calendar file the removal rules rebuild", async () => {
    const row = failedEmail({ templateName: "booking-cancelled" });
    const attachment = {
      filename: "lodge-stay-cancelled-20260801.ics",
      content: Buffer.from("METHOD:CANCEL"),
      contentType: "text/calendar; charset=utf-8; method=CANCEL",
    };
    mocks.findMany.mockResolvedValue([row]);
    mocks.retryCalendarRemovalAttachments.mockResolvedValueOnce([attachment]);

    const result = await retryFailedEmails();

    expect(result.succeeded).toBe(1);
    expect(mocks.retryCalendarRemovalAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ id: "email_1", templateName: "booking-cancelled", bookingId: "bk_1" }),
    );
    expect(mocks.sendMail.mock.calls[0][0].attachments).toEqual([attachment]);
  });

  it("replays normally when the booking's switch is off", async () => {
    mocks.findMany.mockResolvedValue([failedEmail({ bookingId: "bk_1" })]);

    const result = await retryFailedEmails();

    expect(mocks.bookingFindUnique).toHaveBeenCalledWith({
      where: { id: "bk_1" },
      select: { noEmails: true },
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    expect(result.succeeded).toBe(1);
  });

  it("removes a retained booking-detail CTA when the member's authority was revoked", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody:
          '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td><a href="http://localhost:3000/bookings/bk_1">View booking</a></td></tr></table><p>Operational update</p>',
        bookingDetailLinkIncluded: true,
      }),
    ]);
    mocks.bookingFindUnique.mockImplementation(
      async (args: { select?: { noEmails?: boolean } }) =>
        args.select?.noEmails
          ? { noEmails: false }
          : { memberId: "different_owner", deletedAt: null, guests: [] },
    );

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    const retry = mocks.sendMail.mock.calls[0][0];
    expect(retry.html).toContain("Operational update");
    expect(retry.html).not.toContain("/bookings/bk_1");
    expect(retry.html).not.toContain("View booking");
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          htmlBody: retry.html,
          bookingDetailLinkIncluded: false,
        }),
      }),
    );
  });

  it("sanitizes a stored override delivery copy after authority is revoked", async () => {
    const storedOverride =
      '<p>Club-authored body</p><a href="http://localhost:3000/bookings/bk_1">Open booking</a>';
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody: storedOverride,
        bookingBodyOverrideApplied: true,
        bookingDetailLinkIncluded: true,
      }),
    ]);
    mocks.bookingFindUnique.mockImplementation(
      async (args: { select?: { noEmails?: boolean } }) =>
        args.select?.noEmails
          ? { noEmails: false }
          : { memberId: "different_owner", deletedAt: null, guests: [] },
    );

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    expect(mocks.sendMail.mock.calls[0][0].html).toContain("Club-authored body");
    expect(mocks.sendMail.mock.calls[0][0].html).not.toContain(
      "/bookings/bk_1",
    );
    expect(mocks.updateMany.mock.calls[0][0].data).toMatchObject({
      bookingDetailLinkIncluded: false,
    });
  });

  it("removes the detail link when the member no longer owns the retained destination", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({
        to: "old-mailbox@example.test",
        htmlBody:
          '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td><a href="http://localhost:3000/bookings/bk_1">View booking</a></td></tr></table><p>Operational update</p>',
        bookingDetailLinkIncluded: true,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail.mock.calls[0][0].to).toBe(
      "old-mailbox@example.test",
    );
    expect(mocks.sendMail.mock.calls[0][0].html).not.toContain(
      "/bookings/bk_1",
    );
    expect(mocks.updateMany.mock.calls[0][0].data).toMatchObject({
      bookingDetailLinkIncluded: false,
    });
  });

  it("retries new booking rows from rollback-isolated storage", async () => {
    const quarantinedHtml = "<p>rollback-isolated booking update</p>";
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody: null,
        bookingRetryHtmlBody: quarantinedHtml,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail.mock.calls[0][0].html).toContain(quarantinedHtml);
    expect(mocks.sendMail.mock.calls[0][0].html).toContain(
      "/bookings/bk_1",
    );
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          htmlBody: null,
          bookingRetryHtmlBody: quarantinedHtml,
        }),
      }),
    );
  });

  it("retries an authorized stored override byte-for-byte", async () => {
    const storedOverride =
      '<p>Club-authored body</p><a href="http://localhost:3000/bookings/bk_1">Open booking</a>';
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody: storedOverride,
        bookingBodyOverrideApplied: true,
        bookingDetailLinkIncluded: true,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail.mock.calls[0][0].html).toBe(storedOverride);
    expect(mocks.updateMany.mock.calls[0][0].data).not.toHaveProperty(
      "htmlBody",
    );
  });

  it("preserves a public recipient's bearer consent action during retry", async () => {
    const bearerHtml =
      '<p>Please answer</p><a href="http://localhost:3000/bookings/consent/guest_1">Answer for this member</a>';
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody: bearerHtml,
        bookingRecipientMemberId: null,
        bookingDetailLinkIncluded: false,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(mocks.sendMail.mock.calls[0][0].html).toBe(bearerHtml);
  });

  it("fails closed when a known retained detail link cannot be located after URL drift", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({
        htmlBody:
          '<a href="https://old-bookings.example.nz/bookings/bk_1">Open booking</a>',
        bookingDetailLinkIncluded: true,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "email_1", status: "FAILED" }),
      data: expect.objectContaining({
        attempts: 3,
        htmlBody: null,
        errorMessage: expect.stringContaining("current application URL"),
      }),
    });
  });

  it("retires a legacy booking row whose recipient authority context is unknown", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({
        bookingRecipientMemberId: null,
        bookingBodyOverrideApplied: null,
        bookingDetailLinkIncluded: null,
      }),
    ]);

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "email_1", status: "FAILED" }),
      data: expect.objectContaining({
        attempts: 3,
        htmlBody: null,
        errorMessage: expect.stringContaining("recipient authorization context"),
      }),
    });
  });

  it("guards fail-closed retirement against a concurrent row claim", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({
        bookingBodyOverrideApplied: null,
        bookingDetailLinkIncluded: null,
      }),
    ]);
    mocks.updateMany.mockResolvedValue({ count: 0 });

    const result = await retryFailedEmails();

    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "email_1",
        status: "FAILED",
        attempts: 0,
        htmlBody: "<p>hello</p>",
        bookingRetryHtmlBody: null,
      },
      data: expect.objectContaining({ attempts: 3, htmlBody: null }),
    });
  });

  // #2258 review finding: EmailLog.bookingId did not exist before the migration,
  // so EVERY row queued by the previous release is NULL — including booking
  // ones. Replaying those blind in the post-deploy window would send a
  // confirmation for a booking that has since been silenced.
  it("refuses to replay a NULL-bookingId row whose template is always booking-scoped", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1", bookingId: null, templateName: "booking-confirmed" }),
    ]);

    const result = await retryFailedEmails();

    expect(mocks.sendMail).not.toHaveBeenCalled();
    // Not claimed, so not counted as a retry attempt...
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    // ...but RETIRED, not left as found: attempts goes to the max so the row
    // leaves this cron's selection window and enters the >=3 operator review
    // queue, with an errorMessage saying what to do about it. Guarded on the
    // row as this run read it (#5569), and its body is kept for the queue.
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    const [[retire]] = mocks.updateMany.mock.calls;
    expect(retire).toEqual({
      where: { id: "email_1", status: "FAILED", attempts: 0, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null },
      data: expect.objectContaining({
        attempts: 3,
        errorMessage: expect.stringContaining("No emails"),
      }),
    });
    expect(retire.data).not.toHaveProperty("htmlBody");
    expect(retire.data).not.toHaveProperty("bookingRetryHtmlBody");
    expect(mocks.update).not.toHaveBeenCalled();
    // The retirement's log line names the row, never its body (#5569 review).
    const retiredLog = vi.mocked(logger.warn).mock.calls.find(([, message]) => String(message).startsWith("Retired a booking-scoped email"));
    expect(retiredLog?.[0]).toEqual({ emailLogId: "email_1", bookingId: null, templateName: "booking-confirmed", to: "member@example.test", expectedAttempts: 0 });
    expect(JSON.stringify(retiredLog)).not.toContain("<p>hello</p>");
  });

  it("MUTATION: leaves an unattributable row another run changed since it was read (#5569)", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1", bookingId: null, templateName: "booking-confirmed" }),
    ]);
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await retryFailedEmails();

    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany.mock.calls[0][0].where).toEqual({ id: "email_1", status: "FAILED", attempts: 0, htmlBody: "<p>hello</p>", bookingRetryHtmlBody: null });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(result).toEqual({ retried: 0, succeeded: 0, failed: 0, skipped: 0 });
    // No "retired" record for a retirement that did not happen.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Retired a booking-scoped email"));
  });

  // The reason retiring matters, not just tidiness: the query is
  // status=FAILED + attempts<3 + retained body, ordered oldest-first, take 50.
  // Rows left below the threshold stay selectable forever, so a backlog of them
  // refills the same batch every run and retry dies for everything newer.
  it("does not let refused rows starve the queue: they leave the selection window", async () => {
    const stuck = Array.from({ length: 50 }, (_, i) =>
      failedEmail({ id: `stuck_${i}`, bookingId: null, templateName: "booking-confirmed" }),
    );
    mocks.findMany.mockResolvedValue(stuck);

    await retryFailedEmails();

    // Every one of them is retired in this single run, so the next run's batch
    // is free for newer mail rather than re-selecting these.
    expect(mocks.updateMany).toHaveBeenCalledTimes(50);
    for (const call of mocks.updateMany.mock.calls) {
      expect(call[0].data.attempts).toBe(3);
    }
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("still replays NULL-bookingId account, membership and admin rows untouched", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "e1", bookingId: null, templateName: "password-reset" }),
      failedEmail({ id: "e2", bookingId: null, templateName: "membership-approved" }),
      failedEmail({ id: "e3", bookingId: null, templateName: "admin-new-booking" }),
      // Genuinely pre-booking: a public request has no booking to silence.
      failedEmail({ id: "e4", bookingId: null, templateName: "booking-request-verification" }),
    ]);

    const result = await retryFailedEmails();

    expect(mocks.sendMail).toHaveBeenCalledTimes(4);
    expect(result.succeeded).toBe(4);
  });

  it("never consults the switch for a row with no booking, and never for an admin-audience template", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1", bookingId: null, templateName: "password-reset" }),
      failedEmail({
        id: "email_2",
        bookingId: "bk_1",
        templateName: "admin-new-booking",
      }),
    ]);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: true });

    const result = await retryFailedEmails();

    // Neither row reads the switch: the first has no bookingId, and the second
    // is short-circuited by its admin audience before the read. BOTH replay.
    expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);
    expect(result.succeeded).toBe(2);
  });
});

describe("retryFailedEmails and the environment-safety boundary (#3035)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "smtp-relay",
      modeSource: "explicit-flag",
      modeLabel: "SMTP Relay",
      transportOptions: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        auth: { user: "relay-user", pass: "relay-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.getAdminEmails.mockResolvedValue([]);
    mocks.getActiveEmailSuppression.mockResolvedValue(null);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: false });
    mocks.findMany.mockResolvedValue([failedEmail()]);
  });

  it("replays nothing and touches no row on a confirmed copy, and does not treat it as a failure", async () => {
    /*
      A copy declining to replay the club's mail is the job WORKING, so it returns
      cleanly rather than throwing — a staging copy must not fill its cron history
      with red runs every thirty minutes.

      NO ROW IS TOUCHED, which is the part worth being careful about. A copy
      restored from the club's live database holds the live site's genuinely-failed
      rows; rewriting those as "held back by this copy" would lie about their
      history and inflate the withheld count the admin panel reads. It also means
      no attempt is burned, so nothing drifts towards the unretryable ceiling
      while the installation is a copy.
    */
    declareEnvironmentRole("non-production");

    await expect(retryFailedEmails()).resolves.toEqual({
      retried: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    });
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("throws on an unconfirmed environment, because that IS a fault", async () => {
    // Unlike a copy, an installation nobody has declared has stopped sending mail
    // its members may be waiting for. Something has to say so out loud, and the
    // job already throws for an unusable delivery configuration.
    vi.stubEnv("APP_ENVIRONMENT_ROLE", "");

    await expect(retryFailedEmails()).rejects.toThrow(
      /Email retry skipped: Not sent/,
    );
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("never replays a row the boundary already held back terminally", async () => {
    /*
      Structural rather than incidental: the selection query filters
      `status: "FAILED"`, and the guarded claim re-asserts it before any send, so a
      SKIPPED_NON_PRODUCTION row is outside this job by construction. This test
      pins that, because the tempting future edit — widening the filter to a status
      list so "everything unsent" gets retried — would replay exactly the messages
      a copy deliberately withheld.
    */
    declareEnvironmentRole("production");
    await retryFailedEmails();

    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where.status).toBe("FAILED");
    const claim = mocks.updateMany.mock.calls[0][0];
    expect(claim.where.status).toBe("FAILED");
  });

  it("replays normally on the club's live site", async () => {
    declareEnvironmentRole("production");
    mocks.sendMail.mockResolvedValue({ messageId: "msg-1" });

    await expect(retryFailedEmails()).resolves.toEqual({
      retried: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });
});

// --- #3035 review: the block reason has to DRAIN, or the count cries wolf -----
//
// `deliveryBlockReason` was written in one place (the mail gate) and cleared in
// NONE. So: the gate blocks an undeclared send and sets it; an operator declares
// the role; this cron claims the row, the provider rejects it, and the failure
// write left the stale block reason in place. `attempts` reaches 3, the row leaves
// this cron's query, and it stays counted for the life of the installation —
// `readWithheldApplicationEmail` selects exactly `FAILED` + a non-null reason.
// Admin -> Environment then tells a healthy live club it is holding mail back,
// which breaks owner decision 1: that count is the ONLY thing distinguishing a
// live club wrongly declared a copy from a genuine one, so it has to drain after
// the repair. The `SENT` path left it stale too.
//
// The lens that found this predicted that ADDING the fix would break no existing
// test, which is what "entirely unguarded" looks like. These are the tests.
describe("retryFailedEmails clears a stale environment block reason (#3035)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "smtp-relay",
      modeSource: "explicit-flag",
      modeLabel: "SMTP Relay",
      transportOptions: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        auth: { user: "relay-user", pass: "relay-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.getAdminEmails.mockResolvedValue([]);
    mocks.getActiveEmailSuppression.mockResolvedValue(null);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: false });
    // A row the environment gate failed earlier, now being replayed after the
    // operator declared the role.
    mocks.findMany.mockResolvedValue([
      failedEmail({ deliveryBlockReason: "ENVIRONMENT_DECLARATION_MISSING" }),
    ]);
    declareEnvironmentRole("production");
  });

  /** The last write this cron made to the row. */
  // The last row write, by either delegate (#5298: a failed replay's write is a guarded `updateMany`).
  function lastWrite() {
    const writes = [...mocks.update.mock.calls, ...mocks.updateMany.mock.calls]
      .map(([args], index) => ({ args, order: [...mocks.update.mock.invocationCallOrder, ...mocks.updateMany.mock.invocationCallOrder][index]! }))
      .sort((a, b) => a.order - b.order);
    return writes.at(-1)?.args as {
      data: Record<string, unknown>;
    };
  }

  it("clears it when the replay succeeds", async () => {
    mocks.sendMail.mockResolvedValue({ messageId: "msg-1" });

    await retryFailedEmails();

    expect(lastWrite().data.status).toBe("SENT");
    expect(lastWrite().data.deliveryBlockReason).toBeNull();
  });

  it("clears it when the replay hits a GENUINE transport failure", async () => {
    /*
      The important half. This row is now failing for a provider reason and its
      `errorMessage` says so, so keeping the environment block reason would make a
      transport failure indistinguishable from a safety block by anything except a
      message string — exactly what INV-CONFIG-004 and the column's own contract in
      schema.prisma ("NULL for … a genuine transport failure") forbid.
    */
    mocks.sendMail.mockRejectedValue(new Error("SES said no"));

    await retryFailedEmails();

    expect(lastWrite().data.status).toBe("FAILED");
    expect(lastWrite().data.errorMessage).toContain("SES said no");
    expect(lastWrite().data.deliveryBlockReason).toBeNull();
  });

  it("clears it when the recipient turns out to be suppressed", async () => {
    mocks.getActiveEmailSuppression.mockResolvedValue({
      id: "sup_1",
      reason: "BOUNCE",
    });

    await retryFailedEmails();

    expect(lastWrite().data.status).toBe("BOUNCED");
    expect(lastWrite().data.deliveryBlockReason).toBeNull();
  });

  it("clears it when the booking's No emails switch has since been turned on", async () => {
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: true });

    await retryFailedEmails();

    expect(lastWrite().data.status).toBe("SKIPPED_NO_EMAILS");
    // A business withhold must never be counted as an environment-safety one:
    // that is the exact conflation INV-CONFIG-004 forbids.
    expect(lastWrite().data.deliveryBlockReason).toBeNull();
  });
});

// --- #3071 external review: the override has to stop a batch ALREADY RUNNING ---
//
// The run-level check above resolves the policy ONCE, and this job then works
// through `take: 50` rows. So a single check covered up to fifty messages: an
// administrator who switched the safer override on stopped `sendEmail`
// immediately — it asks per message — but every remaining queued retry in this
// job went out anyway. Two docblocks shipped in #3035 described per-message
// protection this job did not have.
//
// Our own verify-fix review saw this and recorded it as "a bounded limit worth
// stating rather than fixing". That was the wrong call, and the reviewer's framing
// is the right one: the override exists so an operator can stop mail NOW — it is
// the click somebody makes the moment they realise a copy is about to email the
// club's real members — so "it takes effect on the next batch" is not a limit, it
// is the feature not working.
describe("retryFailedEmails re-asks the boundary per message (#3071)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEmailDeliveryConfig.mockReturnValue({
      ok: true,
      mode: "smtp-relay",
      modeSource: "explicit-flag",
      modeLabel: "SMTP Relay",
      captureHost: "not-applicable",
      transportOptions: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        auth: { user: "relay-user", pass: "relay-pass" },
      },
      issues: [],
      warnings: [],
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.getAdminEmails.mockResolvedValue([]);
    mocks.getActiveEmailSuppression.mockResolvedValue(null);
    mocks.bookingFindUnique.mockResolvedValue({ noEmails: false });
    mocks.sendMail.mockResolvedValue({ messageId: "msg" });
    declareEnvironmentRole("production");
    mocks.environmentSafetyFindUnique.mockResolvedValue(null);
  });

  /**
   * The override is switched on the instant the FIRST message goes out, which is
   * expressed as a condition on `sendMail` rather than as a call-count sequence
   * on the override read. Counting reads would pin the number of database reads
   * per message as though it were the contract, and this test would then fail the
   * next time that number legitimately changes while the behaviour it exists to
   * guard stayed correct.
   */
  it("stops mid-batch when an administrator switches the safer override on", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1" }),
      failedEmail({ id: "email_2" }),
      failedEmail({ id: "email_3" }),
    ]);
    mocks.environmentSafetyFindUnique.mockImplementation(async () =>
      mocks.sendMail.mock.calls.length > 0
        ? {
            forceNonProduction: true,
            updatedAt: new Date("2026-07-01T00:00:00.000Z"),
            updatedByMemberId: "member_admin",
          }
        : null,
    );

    const result = await retryFailedEmails();

    // Exactly one message left, not three.
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    expect(result.retried).toBe(1);

    /*
      AND THE REMAINING ROWS ARE UNTOUCHED, which matters as much as the stop.
      The run-level check's own rule is "NEITHER TOUCHES A ROW": no attempt is
      burned and no retained body is dropped, so the very next run replays them
      once the installation may send again. A stop that marked the rest would
      destroy that.
    */
    const touched = [
      ...mocks.update.mock.calls.map((call) => call[0]?.where?.id),
      ...mocks.updateMany.mock.calls.map((call) => call[0]?.where?.id),
    ].filter(Boolean);
    expect(touched).not.toContain("email_2");
    expect(touched).not.toContain("email_3");
  });

  it("stops CLEANLY rather than throwing, because a copy is not a fault", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1" }),
      failedEmail({ id: "email_2" }),
    ]);
    mocks.environmentSafetyFindUnique.mockImplementation(async () =>
      mocks.sendMail.mock.calls.length > 0
        ? {
            forceNonProduction: true,
            updatedAt: new Date("2026-07-01T00:00:00.000Z"),
            updatedByMemberId: null,
          }
        : null,
    );

    // The run-level check returns cleanly for a confirmed copy so a staging box
    // does not fill its cron history with red runs. Mid-batch keeps that shape:
    // an operator's deliberate action is not an error to be alerted on.
    await expect(retryFailedEmails()).resolves.toMatchObject({ retried: 1 });
  });

  it("throws mid-batch for a CONFIGURATION fault, matching the run-level shape", async () => {
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1" }),
      failedEmail({ id: "email_2" }),
    ]);
    // The role becomes unreadable once the first message is out: nothing can say
    // whether this is the live site any more, which IS a fault and has to be
    // loud, exactly as it is at the top of the run.
    mocks.environmentSafetyFindUnique.mockImplementation(async () => {
      if (mocks.sendMail.mock.calls.length > 0) {
        throw new Error("database unreachable");
      }
      return null;
    });

    await expect(retryFailedEmails()).rejects.toThrow(
      /Email retry stopped part-way/,
    );
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });

  it("keeps replaying the whole batch while the installation may still send", async () => {
    // The counterpart assertion: the per-message check must not become a
    // per-message BLOCK. A guard that stopped everything would pass the three
    // tests above and break the job.
    mocks.findMany.mockResolvedValue([
      failedEmail({ id: "email_1" }),
      failedEmail({ id: "email_2" }),
      failedEmail({ id: "email_3" }),
    ]);

    const result = await retryFailedEmails();

    expect(mocks.sendMail).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ retried: 3, succeeded: 3, failed: 0 });
  });
});
