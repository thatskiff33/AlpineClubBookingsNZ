import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { APP_VERSION_ENV_VAR, getAppVersion } from "@/lib/app-version";
import { XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE } from "@/lib/xero-cron-jobs";
import {
  BOOKING_MONEY_CENSUS_CRON_SCHEDULE,
  BOOKING_MONEY_CENSUS_JOB_NAME,
} from "@/lib/booking-money-census-job";

const scheduledCronJobs = vi.hoisted(
  (): Array<{
    expression: string;
    callback: () => Promise<void> | void;
    options?: unknown;
  }> => []
);

const mockPrisma = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(),
  $transaction: vi.fn(),
  $executeRawUnsafe: vi.fn(),
  $queryRaw: vi.fn().mockResolvedValue([]),
  // Advisory locks (acquireLodgeCapacityLock) go through $executeRaw.
  $executeRaw: vi.fn().mockResolvedValue(0),
  lodge: { findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }) },
  member: { count: vi.fn() },
  booking: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  bookingChangeRequest: {
    deleteMany: vi.fn(),
  },
  bookingModification: {
    deleteMany: vi.fn(),
  },
  bookingEvent: {
    deleteMany: vi.fn(),
  },
  promoCode: {
    update: vi.fn(),
  },
  promoRedemption: {
    delete: vi.fn(),
  },
  promoRedemptionAllocation: {
    count: vi.fn(),
  },
  webhookLog: {
    create: vi.fn(),
    groupBy: vi.fn(),
    deleteMany: vi.fn(),
    findMany: vi.fn(),
  },
  emailSuppression: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
  emailLog: {
    findMany: vi.fn(),
    count: vi.fn(),
  },
  auditLog: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
  cronJobRun: {
    create: vi.fn(),
    findMany: vi.fn(),
  },
}));

// Mock prisma
vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}));

// #4514 (D1): which expired drafts financial history names; none by default.
const financialHistory = vi.hoisted(() => ({ bookingsWithFinancialHistory: vi.fn() }));
vi.mock("@/lib/booking-financial-history", () => financialHistory);

vi.mock("node-cron", () => ({
  default: {
    schedule: vi.fn(
      (
        expression: string,
        callback: () => Promise<void> | void,
        options?: unknown
      ) => {
        scheduledCronJobs.push({ expression, callback, options });
        return { stop: vi.fn() };
      }
    ),
  },
}));

// #3663: the tasks of the 15-minute payments cycle, doubled so the leader
// test below can prove the cron leader reaches every one of them through the
// shared payments runner (which is NOT doubled).
const paymentsCycleTasks = vi.hoisted(() => ({
  processPaymentRecoveryOperations: vi.fn(),
  releaseExpiredInternetBankingHolds: vi.fn(),
  reapStaleWaitingPaymentXeroOutboxOperations: vi.fn(),
  reannounceHeldLateCaptures: vi.fn(),
  runCreditReleaseAskSweep: vi.fn(),
  drainOwedNewCaptureAlerts: vi.fn(),
  sweepOnceEverAlerts: vi.fn(),
  sweepVoidedCombinedGroupInvoiceCover: vi.fn(),
  syncStripeBalanceEvidence: vi.fn(),
  postStripeProviderFacts: vi.fn(),
  enqueueStripeXeroPostings: vi.fn(),
}));

// #5069: the Stripe balance evidence sweep, doubled like the others.
vi.mock("@/lib/stripe-balance-evidence-sync", () => ({
  syncStripeBalanceEvidence: paymentsCycleTasks.syncStripeBalanceEvidence,
}));

// #4520: the Stripe fee and payout postings, doubled like the others.
vi.mock("@/lib/stripe-provider-postings", () => ({
  postStripeProviderFacts: paymentsCycleTasks.postStripeProviderFacts,
}));

// #4997: the Stripe fees and payouts queued for Xero, doubled like the others.
vi.mock("@/lib/xero-stripe-provider-postings", () => ({
  enqueueStripeXeroPostings: paymentsCycleTasks.enqueueStripeXeroPostings,
}));

// #4525 review: the combined group invoice cover-release sweep, doubled like the others.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  sweepVoidedCombinedGroupInvoiceCover: paymentsCycleTasks.sweepVoidedCombinedGroupInvoiceCover,
}));

vi.mock("@/lib/admin-alert-once-sweep", () => ({
  sweepOnceEverAlerts: paymentsCycleTasks.sweepOnceEverAlerts,
}));

vi.mock("@/lib/credit-release-ask-sweep", () => ({
  runCreditReleaseAskSweep: paymentsCycleTasks.runCreditReleaseAskSweep,
}));

vi.mock("@/lib/payment-recovery", () => ({
  processPaymentRecoveryOperations: paymentsCycleTasks.processPaymentRecoveryOperations,
}));

vi.mock("@/lib/internet-banking-payment-cron", () => ({
  releaseExpiredInternetBankingHolds: paymentsCycleTasks.releaseExpiredInternetBankingHolds,
}));

vi.mock("@/lib/late-capture-refund-hold", () => ({
  reannounceHeldLateCaptures: paymentsCycleTasks.reannounceHeldLateCaptures,
}));
vi.mock("@/lib/duplicate-capture-kept-alert-drain", () => ({
  drainOwedNewCaptureAlerts: paymentsCycleTasks.drainOwedNewCaptureAlerts,
}));
// #4910: the nightly booking money check, doubled so the schedule test reads no database.
const bookingMoneyCensus = vi.hoisted(() => ({ runBookingMoneyCensus: vi.fn() }));
vi.mock("@/lib/cron-booking-money-census", () => bookingMoneyCensus);
vi.mock("@/lib/xero-waiting-invoice-reaper", () => ({
  reapStaleWaitingPaymentXeroOutboxOperations:
    paymentsCycleTasks.reapStaleWaitingPaymentXeroOutboxOperations,
}));

const xeroCron = vi.hoisted(() => ({ runXeroCronTasks: vi.fn() }));
vi.mock("@/lib/xero-cron-runner", () => xeroCron);

vi.mock("@sentry/nextjs", () => ({
  captureCheckIn: vi.fn(() => "check-in-id"),
  captureException: vi.fn(),
  init: vi.fn(),
  getClient: vi.fn(),
  nativeNodeFetchIntegration: vi.fn(() => ({ name: "NodeFetch" })),
}));

// Mock logger
vi.mock("@/lib/logger", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock auth
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);

vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) =>
    mockRequireActiveSessionUser(...args),
}));

vi.mock("@/lib/club-time-zone-settings", () => ({
  getClubTimeZone: vi.fn(async () => "Pacific/Auckland"),
}));

vi.mock("@/lib/health-check", () => ({
  getDetailedHealthReport: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { auth } from "@/lib/auth";
import { getDetailedHealthReport } from "@/lib/health-check";

// ============================================================================
// OBS-08: Webhook logging tests
// ============================================================================

describe("OBS-08: Webhook logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("recordWebhookLog", () => {
    it("creates a webhook log entry", async () => {
      vi.mocked(prisma.webhookLog.create).mockResolvedValue({
        id: "1",
        source: "stripe",
        eventType: "payment_intent.succeeded",
        eventId: "evt_123",
        status: "success",
        durationMs: 42,
        error: null,
        createdAt: new Date(),
      });

      const { recordWebhookLog } = await import("@/lib/webhook-log");
      await recordWebhookLog({
        source: "stripe",
        eventType: "payment_intent.succeeded",
        eventId: "evt_123",
        status: "success",
        durationMs: 42,
      });

      expect(prisma.webhookLog.create).toHaveBeenCalledWith({
        data: {
          source: "stripe",
          eventType: "payment_intent.succeeded",
          eventId: "evt_123",
          status: "success",
          durationMs: 42,
        },
      });
    });

    it("records failure with error message", async () => {
      vi.mocked(prisma.webhookLog.create).mockResolvedValue({
        id: "2",
        source: "xero",
        eventType: "CONTACT.UPDATE",
        eventId: "res_456",
        status: "failure",
        durationMs: 100,
        error: "Processing failed",
        createdAt: new Date(),
      });

      const { recordWebhookLog } = await import("@/lib/webhook-log");
      await recordWebhookLog({
        source: "xero",
        eventType: "CONTACT.UPDATE",
        eventId: "res_456",
        status: "failure",
        durationMs: 100,
        error: "Processing failed",
      });

      expect(prisma.webhookLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: "failure",
          error: "Processing failed",
        }),
      });
    });

    it("redacts sensitive text before persisting webhook errors", async () => {
      vi.mocked(prisma.webhookLog.create).mockResolvedValue({
        id: "3",
        source: "stripe",
        eventType: "payment_intent.failed",
        eventId: "evt_secret",
        status: "failure",
        durationMs: 100,
        error: "client_secret=[REDACTED]",
        createdAt: new Date(),
      });

      const { recordWebhookLog } = await import("@/lib/webhook-log");
      await recordWebhookLog({
        source: "stripe",
        eventType: "payment_intent.failed",
        eventId: "evt_secret",
        status: "failure",
        durationMs: 100,
        error: "Stripe failure for pi_123_secret_liveSecret",
      });

      expect(prisma.webhookLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          error: "Stripe failure for [REDACTED]",
        }),
      });
    });

    it("does not throw when create fails", async () => {
      vi.mocked(prisma.webhookLog.create).mockRejectedValue(new Error("DB down"));

      const { recordWebhookLog } = await import("@/lib/webhook-log");
      // Should not throw
      await recordWebhookLog({
        source: "stripe",
        eventType: "test",
        eventId: "evt_999",
        status: "success",
        durationMs: 10,
      });
    });
  });

  describe("getWebhookStats", () => {
    it("returns aggregated stats by source", async () => {
      vi.mocked(prisma.webhookLog.groupBy).mockResolvedValue([
        { source: "stripe", status: "success", _count: { id: 10 } },
        { source: "stripe", status: "failure", _count: { id: 2 } },
        { source: "xero", status: "success", _count: { id: 5 } },
      ] as any);

      const { getWebhookStats } = await import("@/lib/webhook-log");
      const stats = await getWebhookStats(24);

      expect(stats.stripe).toEqual({ success: 10, failure: 2, total: 12 });
      expect(stats.xero).toEqual({ success: 5, failure: 0, total: 5 });
    });

    it("returns empty object when no logs", async () => {
      vi.mocked(prisma.webhookLog.groupBy).mockResolvedValue([] as any);

      const { getWebhookStats } = await import("@/lib/webhook-log");
      const stats = await getWebhookStats(24);

      expect(stats).toEqual({});
    });
  });

  describe("pruneWebhookLogs", () => {
    it("deletes logs older than 30 days", async () => {
      vi.mocked(prisma.webhookLog.deleteMany).mockResolvedValue({ count: 5 });

      const { pruneWebhookLogs } = await import("@/lib/webhook-log");
      const count = await pruneWebhookLogs();

      expect(count).toBe(5);
      expect(prisma.webhookLog.deleteMany).toHaveBeenCalledWith({
        where: {
          createdAt: { lt: expect.any(Date) },
        },
      });
    });
  });
});

// ============================================================================
// OBS-03: Cron job run recording tests
// ============================================================================

// Each test cold-imports instrumentation.node after vi.resetModules(): 1,829 ms
// isolated on Windows 11, past the 5,000 ms default under a loaded census chunk,
// and a timed-out register() then leaks its jobs into the next test (#3663).
describe("OBS-03: cron job run recording", { timeout: 30_000 }, () => {
  const ENV_KEYS = [
    "NEXT_RUNTIME",
    "CRON_ENABLED",
  ] as const;
  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );

  function resetInstrumentationEnv() {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }

  function mockTransactionWithPrisma() {
    (
      prisma.$transaction as unknown as {
        mockImplementation: (
          implementation: (callback: unknown) => Promise<unknown>
        ) => void;
      }
    ).mockImplementation(async (callback: unknown) => {
      if (typeof callback !== "function") {
        throw new Error("Expected interactive transaction callback");
      }

      return (callback as (tx: typeof prisma) => Promise<unknown>)(prisma);
    });
  }

  async function registerCronJobs() {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.CRON_ENABLED = "true";

    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([{ ok: 1 }] as any);
    const { register } = await import("@/instrumentation.node");
    await register();

    const draftCleanup = scheduledCronJobs.find(
      (job) => job.expression === "0 4 * * *"
    );
    expect(draftCleanup).toBeDefined();
    return draftCleanup!;
  }

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    scheduledCronJobs.length = 0;
    financialHistory.bookingsWithFinancialHistory.mockResolvedValue(new Set());
  });

  afterEach(() => {
    resetInstrumentationEnv();
  });

  // #5359: a failed or slow refresh used to alert as the credit-sync check.
  it("runs the Xero cash-credit refresh in its own 02:50 slot and checks in under its own monitor", async () => {
    await registerCronJobs();
    const sentry = await import("@sentry/nextjs");
    const jobAt = (schedule: string) => scheduledCronJobs.find((job) => job.expression === schedule);
    const checkIns = () =>
      vi.mocked(sentry.captureCheckIn).mock.calls.map(([checkIn]) => [checkIn.monitorSlug, checkIn.status]);
    expect(XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE).toBe("50 2 * * *");

    xeroCron.runXeroCronTasks.mockResolvedValueOnce({ creditSyncCheck: { skipped: true } });
    await jobAt("45 2 * * *")!.callback();
    expect(xeroCron.runXeroCronTasks.mock.calls).toEqual([["credit-sync"]]);
    expect(checkIns()).toEqual([
      ["xero-credit-sync-check", "in_progress"],
      ["xero-credit-sync-check", "ok"],
    ]);

    vi.mocked(sentry.captureCheckIn).mockClear();
    xeroCron.runXeroCronTasks.mockClear();
    xeroCron.runXeroCronTasks.mockRejectedValueOnce(new Error("Xero page 2 failed"));
    await jobAt(XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE)!.callback();
    expect(xeroCron.runXeroCronTasks.mock.calls).toEqual([["cash-credits"]]);
    expect(checkIns()).toEqual([
      ["xero-cash-credit-refresh", "in_progress"],
      ["xero-cash-credit-refresh", "error"],
    ]);
    expect(sentry.captureCheckIn).toHaveBeenCalledWith(
      { monitorSlug: "xero-cash-credit-refresh", status: "in_progress" },
      expect.objectContaining({ schedule: { type: "crontab", value: "50 2 * * *" } }),
    );
  });

  it("records draft cleanup success summaries", async () => {
    const draftCleanup = await registerCronJobs();
    mockTransactionWithPrisma();
    vi.mocked(prisma.booking.findMany).mockResolvedValue([
      {
        id: "booking-1",
        promoRedemptions: [{
          id: "redemption-1",
          promoCodeId: "promo-1",
        }],
      },
    ] as any);
    vi.mocked(prisma.promoRedemptionAllocation.count).mockResolvedValue(1);
    vi.mocked(prisma.promoRedemption.delete).mockResolvedValue({} as any);
    vi.mocked(prisma.promoCode.update).mockResolvedValue({} as any);
    vi.mocked(prisma.bookingChangeRequest.deleteMany).mockResolvedValue({
      count: 0,
    } as any);
    vi.mocked(prisma.bookingModification.deleteMany).mockResolvedValue({
      count: 1,
    } as any);
    vi.mocked(prisma.bookingEvent.deleteMany).mockResolvedValue({
      count: 0,
    } as any);
    vi.mocked(prisma.booking.deleteMany).mockResolvedValue({ count: 1 } as any);

    await draftCleanup.callback();

    expect(prisma.promoRedemption.delete).toHaveBeenCalledWith({
      where: { id: "redemption-1" },
    });
    expect(prisma.promoCode.update).toHaveBeenCalledWith({
      where: { id: "promo-1" },
      data: { currentRedemptions: { decrement: 1 } },
    });
    expect(prisma.booking.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["booking-1"] },
        status: "DRAFT",
        draftExpiresAt: { lt: expect.any(Date) },
      },
    });
    expect(prisma.cronJobRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobName: "draft-cleanup",
        status: "SUCCESS",
        resultSummary: {
          deletedDrafts: 1,
          withheldForFinancialHistory: [],
          promoRedemptions: 1,
          changeRequests: 0,
          modifications: 1,
        },
      }),
    });
  });

  it("runs recovery, hold release, the waiting-invoice reaper and the held late-capture alert every 15 minutes through the shared runner (#3663)", async () => {
    await registerCronJobs();
    // The payments cycle is the first 15-minute job registered (the Xero
    // 15-minute jobs follow, behind their integration flag). Picking the wrong
    // one fails the recovery assertion below rather than passing vacuously.
    const paymentsCycle = scheduledCronJobs.find(
      (job) => job.expression === "*/15 * * * *"
    );
    expect(paymentsCycle).toBeDefined();
    paymentsCycleTasks.processPaymentRecoveryOperations.mockResolvedValue({ found: 0 });
    paymentsCycleTasks.releaseExpiredInternetBankingHolds.mockRejectedValue(
      new Error("hold release unavailable")
    );
    paymentsCycleTasks.reannounceHeldLateCaptures.mockResolvedValue({ checked: 0, announced: 0 });
    paymentsCycleTasks.runCreditReleaseAskSweep.mockResolvedValue({ enqueued: 0, payments: null, closes: null });
    paymentsCycleTasks.sweepOnceEverAlerts.mockResolvedValue({ spooled: 0, released: 0, resent: 0, settled: 0, dropped: 0, failed: 0 });
    paymentsCycleTasks.drainOwedNewCaptureAlerts.mockResolvedValue({ checked: 0, sent: 0 });
    paymentsCycleTasks.sweepVoidedCombinedGroupInvoiceCover.mockResolvedValue({ checked: 0, released: 0, releaseFailures: 0, truncated: false, failed: false });
    paymentsCycleTasks.syncStripeBalanceEvidence.mockResolvedValue({ outcome: "skipped", reason: "stripe-not-configured" });
    paymentsCycleTasks.postStripeProviderFacts.mockResolvedValue({ outcome: "journal-inactive", detail: "test" });
    paymentsCycleTasks.enqueueStripeXeroPostings.mockResolvedValue({ outcome: "disabled" });
    paymentsCycleTasks.reapStaleWaitingPaymentXeroOutboxOperations.mockResolvedValue({
      reaped: 0,
      released: 0,
      queueOperationIds: [],
    });

    await paymentsCycle!.callback();

    expect(paymentsCycleTasks.processPaymentRecoveryOperations).toHaveBeenCalledOnce();
    // #3653: the cron's run - and only the cron's - reads pending organiser
    // child refunds back from Stripe.
    expect(paymentsCycleTasks.processPaymentRecoveryOperations).toHaveBeenCalledWith({
      reconcilePendingChildRefunds: true,
    });
    expect(paymentsCycleTasks.releaseExpiredInternetBankingHolds).toHaveBeenCalledOnce();
    // One task failing does not stop the next.
    expect(paymentsCycleTasks.reapStaleWaitingPaymentXeroOutboxOperations).toHaveBeenCalledOnce();
    const runs = vi
      .mocked(prisma.cronJobRun.create)
      .mock.calls.map(([arg]) => (arg as { data: { jobName: string; status: string } }).data);
    expect(runs).toEqual([
      expect.objectContaining({ jobName: "once-ever-alert-sweep", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "payment-recovery", status: "SUCCESS" }),
      expect.objectContaining({
        jobName: "internet-banking-hold-release",
        status: "FAILURE",
        error: "hold release unavailable",
      }),
      expect.objectContaining({ jobName: "xero-waiting-invoice-reaper", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "late-capture-held-alert", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "credit-release-asks", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "duplicate-capture-kept-alert", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "combined-invoice-cover-release", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "stripe-balance-evidence", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "stripe-provider-postings", status: "SUCCESS" }),
      expect.objectContaining({ jobName: "stripe-xero-postings", status: "SUCCESS" }),
    ]);
  });

  it("runs the booking money check daily at 05:30 club time and records its summary, or its failure (#4910)", async () => {
    await registerCronJobs();
    const moneyCheck = scheduledCronJobs.find(
      (job) => job.expression === BOOKING_MONEY_CENSUS_CRON_SCHEDULE
    );
    expect(BOOKING_MONEY_CENSUS_CRON_SCHEDULE).toBe("30 5 * * *");
    expect(moneyCheck).toBeDefined();
    const summary = { verdict: "GATE_OPEN", findings: 0 };
    bookingMoneyCensus.runBookingMoneyCensus.mockResolvedValueOnce(summary);

    await moneyCheck!.callback();

    expect(bookingMoneyCensus.runBookingMoneyCensus).toHaveBeenCalledOnce();
    expect(prisma.cronJobRun.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        jobName: BOOKING_MONEY_CENSUS_JOB_NAME,
        status: "SUCCESS",
        resultSummary: summary,
      }),
    });

    bookingMoneyCensus.runBookingMoneyCensus.mockRejectedValueOnce(
      new Error("census read failed")
    );

    await moneyCheck!.callback();

    expect(prisma.cronJobRun.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        jobName: BOOKING_MONEY_CENSUS_JOB_NAME,
        status: "FAILURE",
        error: "census read failed",
      }),
    });
  });

  it("keeps and reports an expired draft that financial history names, deleting only the rest (#4514)", async () => {
    const draftCleanup = await registerCronJobs();
    mockTransactionWithPrisma();
    const drafts = [
      { id: "draft-with-money", promoRedemptions: [] },
      { id: "draft-plain", promoRedemptions: [] },
    ];
    vi.mocked(prisma.booking.findMany).mockResolvedValue(drafts as any);
    financialHistory.bookingsWithFinancialHistory.mockResolvedValue(new Set(["draft-with-money"]));
    vi.mocked(prisma.bookingChangeRequest.deleteMany).mockResolvedValue({ count: 0 } as any);
    vi.mocked(prisma.bookingModification.deleteMany).mockResolvedValue({ count: 0 } as any);
    vi.mocked(prisma.bookingEvent.deleteMany).mockResolvedValue({ count: 0 } as any);
    vi.mocked(prisma.booking.deleteMany).mockResolvedValue({ count: 1 } as any);

    await draftCleanup.callback();

    expect(prisma.booking.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["draft-plain"] }, status: "DRAFT", draftExpiresAt: { lt: expect.any(Date) } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { job: "draft-cleanup", bookingIds: ["draft-with-money"] },
      expect.stringContaining("financial history"),
    );
    expect(prisma.cronJobRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobName: "draft-cleanup",
        status: "SUCCESS",
        resultSummary: expect.objectContaining({ deletedDrafts: 1, withheldForFinancialHistory: ["draft-with-money"] }),
      }),
    });
  });

  it("records draft cleanup zero-delete successes and failures", async () => {
    const draftCleanup = await registerCronJobs();
    // Draft cleanup scans once for lock-key selection and re-scans under the
    // per-lodge locks; both scans see zero expired drafts.
    vi.mocked(prisma.booking.findMany)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any);

    await draftCleanup.callback();

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.cronJobRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        jobName: "draft-cleanup",
        status: "SUCCESS",
        resultSummary: {
          deletedDrafts: 0,
          withheldForFinancialHistory: [],
          promoRedemptions: 0,
          changeRequests: 0,
          modifications: 0,
        },
      }),
    });

    vi.mocked(prisma.booking.findMany).mockRejectedValueOnce(
      new Error("database unavailable")
    );

    await draftCleanup.callback();

    expect(prisma.cronJobRun.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        jobName: "draft-cleanup",
        status: "FAILURE",
        error: "database unavailable",
      }),
    });
  });
});

// ============================================================================
// OBS-07: Admin health API tests
// ============================================================================

describe("OBS-07: GET /api/admin/health", () => {
  const ENV_KEYS = [
    "SENTRY_DSN",
    "NEXT_PUBLIC_SENTRY_DSN",
    "SENTRY_ORG",
    "SENTRY_PROJECT",
    "CRON_ENABLED",
    "CRON_LEADER_RUNTIME_STATUS_URL",
    "CRON_SECRET",
    "APP_RUNTIME_ROLE",
    "XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH",
    "BACKUP_CRON_SCHEDULE",
  ] as const;
  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );

  function resetHealthEnv() {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }

  function mockAdminSession() {
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: "1",
        email: "admin@test.com",
        name: "Admin",
        role: "ADMIN",
        accessRoles: [{ role: "ADMIN" }],
        forcePasswordChange: false,
        isEmailVerified: true,
      },
      expires: "",
    } as any);
  }

  function mockAdminHealthDependencies(cronRuns: any[] = []) {
    vi.mocked(prisma.cronJobRun.findMany).mockResolvedValue(cronRuns);
    vi.mocked(prisma.webhookLog.groupBy).mockResolvedValue([] as any);
    vi.mocked(prisma.webhookLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailSuppression.count).mockResolvedValue(0);
    vi.mocked(prisma.emailSuppression.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.findMany).mockResolvedValue([]);
    vi.mocked(getDetailedHealthReport).mockResolvedValue({
      httpStatus: 200,
      report: {
        status: "healthy",
        version: "0.1.0",
        uptime: 1000,
        checks: {
          db: { status: "ok", latencyMs: 5 },
          stripe: { status: "ok", latencyMs: 1 },
          xero: { status: "ok", latencyMs: 1 },
          smtp: { status: "ok", latencyMs: 1 },
          paymentRecovery: { status: "ok", latencyMs: 1 },
        },
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetHealthEnv();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("returns 403 for non-admin users", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: "1",
        email: "user@test.com",
        name: "Test",
        role: "MEMBER",
        accessRoles: [{ role: "USER" }],
        forcePasswordChange: false,
        isEmailVerified: true,
      },
      expires: "",
    } as any);

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));

    expect(response.status).toBe(403);
  });

  it("returns 401 for unauthenticated users", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));

    expect(response.status).toBe(401);
  });

  it("returns health data for admin users", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: "1",
        email: "admin@test.com",
        name: "Admin",
        role: "ADMIN",
        accessRoles: [{ role: "ADMIN" }],
        forcePasswordChange: false,
        isEmailVerified: true,
      },
      expires: "",
    } as any);

    vi.mocked(prisma.cronJobRun.findMany).mockResolvedValue([]);
    vi.mocked(prisma.webhookLog.groupBy).mockResolvedValue([] as any);
    vi.mocked(prisma.webhookLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailSuppression.count).mockResolvedValue(0);
    vi.mocked(prisma.emailSuppression.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.findMany).mockResolvedValue([]);
    vi.mocked(getDetailedHealthReport).mockResolvedValue({
      httpStatus: 200,
      report: {
        status: "healthy",
        version: "0.1.0",
        uptime: 1000,
        checks: {
          db: { status: "ok", latencyMs: 5 },
          stripe: { status: "ok", latencyMs: 1 },
          xero: { status: "ok", latencyMs: 1 },
          smtp: { status: "ok", latencyMs: 1 },
          paymentRecovery: { status: "ok", latencyMs: 1 },
        },
      },
    });

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.health).toBeDefined();
    expect(data.cronJobs).toBeDefined();
    expect(data.webhookStats).toBeDefined();
    expect(data.emailDeliverability).toEqual({
      summary: {
        activeCount: 0,
        bounceCount: 0,
        complaintCount: 0,
        eventsLast24h: 0,
      },
      suppressions: [],
    });
    expect(data.emailFailures).toEqual({
      summary: {
        activeCount: 0,
        reviewedCount: 0,
        scannedCount: 0,
        totalExhaustedCount: 0,
        scanLimit: 200,
        scanCapped: false,
        maxAttempts: 3,
      },
      failures: [],
      recentlyReviewed: [],
    });
    expect(data.adminAlertDelivery).toEqual({
      summary: {
        recentCount: 0,
        lookbackDays: 7,
      },
      escalations: [],
    });
    expect(data.tokenEmailRecovery).toEqual({
      summary: {
        activeCount: 0,
        reissuedCount: 0,
        scannedCount: 0,
      },
      failures: [],
      recentlyReissued: [],
    });
    expect(data.systemInfo).toBeDefined();
    expect(data.systemInfo.nodeVersion).toBeTruthy();
    expect(data.systemInfo.memoryMb).toBeDefined();
    expect(data.systemInfo.sentryDashboardUrl).toBeNull();
    expect(data.systemInfo.sentryConfigWarning).toContain("SENTRY_DSN");
    expect(data.cronHealth.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          jobName: "finance-daily-sync",
          schedule: "15 10 * * *",
          // CT-5 (#2869): the schedule is described in the CLUB's persisted
          // timezone, which the route resolves and passes in — never in the
          // container's `TZ`, and never as a hard-coded New Zealand string.
          timezone: "Pacific/Auckland",
          expectedLocalTime: "10:15 daily in Pacific/Auckland",
        }),
        expect.objectContaining({
          jobName: "xero-membership-refresh",
          status: "disabled",
        }),
      ])
    );
  });

  it("returns a real Sentry dashboard link only when the dashboard config is complete", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://public@example.ingest.sentry.io/123";
    process.env.SENTRY_DSN = "https://public@example.ingest.sentry.io/123";
    process.env.SENTRY_ORG = "example-alpine-club";
    process.env.SENTRY_PROJECT = "456";
    mockAdminSession();
    mockAdminHealthDependencies();

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();

    expect(data.systemInfo.sentryConfigured).toBe(true);
    expect(data.systemInfo.sentryDashboardUrl).toBe(
      "https://sentry.io/organizations/example-alpine-club/issues/?project=456"
    );
    expect(data.systemInfo.sentryConfigWarning).toBeNull();
  });

  it.each([undefined, "", "   "])("warns when browser reporting is off at runtime (%s), even with server Sentry", async browserDsn => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", browserDsn);
    process.env.SENTRY_DSN = "https://public@example.ingest.sentry.io/123";
    process.env.SENTRY_ORG = "example-alpine-club";
    process.env.SENTRY_PROJECT = "456";
    mockAdminSession();
    mockAdminHealthDependencies();
    const { GET } = await import("@/app/api/admin/health/route");
    const data = await (await GET(new Request("http://localhost/api/admin/health"))).json();
    expect(data.systemInfo.sentryConfigured).toBe(true);
    expect(data.systemInfo.sentryConfigWarning).toContain("Browser Sentry is off");
    expect(data.systemInfo.sentryConfigWarning).toContain("runtime");
  });

  it("reports partial Sentry dashboard config as a warning instead of placeholder links", async () => {
    process.env.SENTRY_DSN = "https://public@example.ingest.sentry.io/123";
    process.env.SENTRY_ORG = "example-alpine-club";
    delete process.env.SENTRY_PROJECT;
    mockAdminSession();
    mockAdminHealthDependencies();

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();

    expect(data.systemInfo.sentryConfigured).toBe(true);
    expect(data.systemInfo.sentryDashboardUrl).toBeNull();
    expect(data.systemInfo.sentryConfigWarning).toContain("SENTRY_PROJECT");
    expect(JSON.stringify(data.systemInfo)).not.toContain("your-org");
    expect(JSON.stringify(data.systemInfo)).not.toContain("your-project");
  });

  it("groups cron runs by job name with max 5 per job", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: "1",
        email: "admin@test.com",
        name: "Admin",
        role: "ADMIN",
        accessRoles: [{ role: "ADMIN" }],
        forcePasswordChange: false,
        isEmailVerified: true,
      },
      expires: "",
    } as any);

    const runs = Array.from({ length: 8 }, (_, i) => ({
      id: `run-${i}`,
      jobName: "confirm-pending",
      startedAt: new Date(Date.now() - i * 3600000),
      completedAt: new Date(Date.now() - i * 3600000 + 5000),
      durationMs: 5000,
      status: "SUCCESS",
      resultSummary: null,
      error: null,
      createdAt: new Date(),
    }));

    vi.mocked(prisma.cronJobRun.findMany).mockResolvedValue(runs);
    vi.mocked(prisma.webhookLog.groupBy).mockResolvedValue([] as any);
    vi.mocked(prisma.webhookLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailSuppression.count).mockResolvedValue(0);
    vi.mocked(prisma.emailSuppression.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.findMany).mockResolvedValue([]);
    vi.mocked(prisma.emailLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.count).mockResolvedValue(0);
    vi.mocked(prisma.auditLog.findMany).mockResolvedValue([]);
    vi.mocked(getDetailedHealthReport).mockResolvedValue({
      httpStatus: 200,
      report: {
        status: "healthy",
        version: "0.1.0",
        uptime: 1000,
        checks: {
          db: { status: "ok", latencyMs: 5 },
          stripe: { status: "ok", latencyMs: 1 },
          xero: { status: "ok", latencyMs: 1 },
          smtp: { status: "ok", latencyMs: 1 },
          paymentRecovery: { status: "ok", latencyMs: 1 },
        },
      },
    });

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();

    expect(data.cronJobs["confirm-pending"]).toHaveLength(5);
  });

  it("loads expected daily job history outside the global recent cron window", async () => {
    mockAdminSession();
    mockAdminHealthDependencies();

    const baseTime = Date.now();
    const latestWindow = Array.from({ length: 200 }, (_, i) => ({
      id: `recent-xero-${i}`,
      jobName: i % 2 === 0 ? "xero-operation-replay" : "xero-inbound-reconcile",
      startedAt: new Date(baseTime - i * 60_000),
      completedAt: new Date(baseTime - i * 60_000 + 5_000),
      durationMs: 5000,
      status: "SUCCESS",
      resultSummary: null,
      error: null,
      createdAt: new Date(baseTime - i * 60_000),
    }));
    const financeRun = {
      id: "finance-daily-sync-1",
      jobName: "finance-daily-sync",
      startedAt: new Date(baseTime - 60 * 60_000),
      completedAt: new Date(baseTime - 60 * 60_000 + 7_000),
      durationMs: 7000,
      status: "SUCCESS",
      resultSummary: null,
      error: null,
      createdAt: new Date(baseTime - 60 * 60_000),
    };

    vi.mocked(prisma.cronJobRun.findMany).mockImplementation((
      async (query?: any) => {
        const where = query?.where;
        if (!where) {
          return latestWindow;
        }

        if (where.jobName !== "finance-daily-sync") {
          return [];
        }

        if (where.status === "FAILURE") {
          return [];
        }

        return [financeRun];
      }
    ) as never);

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();
    const financeJob = data.cronHealth.jobs.find(
      (job: { jobName: string }) => job.jobName === "finance-daily-sync"
    );

    expect(response.status).toBe(200);
    expect(financeJob).toMatchObject({
      jobName: "finance-daily-sync",
      status: "current",
      latestRunStatus: "SUCCESS",
      latestSuccessAt: financeRun.completedAt.toISOString(),
    });
    expect(data.cronJobs["finance-daily-sync"]).toEqual([
      expect.objectContaining({ id: "finance-daily-sync-1" }),
    ]);
    expect(prisma.cronJobRun.findMany).toHaveBeenCalledWith({
      orderBy: { startedAt: "desc" },
      take: 200,
    });
    expect(prisma.cronJobRun.findMany).toHaveBeenCalledWith({
      where: { jobName: "finance-daily-sync" },
      orderBy: { startedAt: "desc" },
      take: 5,
    });
    expect(prisma.cronJobRun.findMany).toHaveBeenCalledWith({
      where: { jobName: "finance-daily-sync", status: "SUCCESS" },
      orderBy: { startedAt: "desc" },
      take: 1,
    });
  });

  it("shows the build's version on the System Health page, not a constant (#4985)", async () => {
    // The mocked health report below carries the old "0.1.0" fixture on purpose:
    // `systemInfo.version` is the one the dashboard prints, and it must come from
    // the build stamp, not from that report and not from a hard-coded fallback.
    vi.stubEnv(APP_VERSION_ENV_VAR, "admin-health-build-under-test");
    mockAdminSession();
    mockAdminHealthDependencies();

    const { GET } = await import("@/app/api/admin/health/route");
    const data = await (await GET(new Request("http://localhost/api/admin/health"))).json();

    expect(data.systemInfo.version).toBe(getAppVersion());
    expect(data.systemInfo.version).toBe("admin-health-build-under-test");
  });

  it("uses cron leader runtime status when admin health is served by a web slot", async () => {
    process.env.APP_RUNTIME_ROLE = "web-blue";
    process.env.CRON_ENABLED = "false";
    process.env.CRON_SECRET = "cron-secret";
    process.env.CRON_LEADER_RUNTIME_STATUS_URL =
      "http://cron-leader.test/api/deploy/runtime-status";
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      expect(_url).toBe("http://cron-leader.test/api/deploy/runtime-status");
      expect((init as RequestInit).headers).toMatchObject({
        "x-cron-secret": "cron-secret",
      });

      return {
        ok: true,
        json: async () => ({
          cronEnabled: true,
          role: "cron-leader",
        }),
      } as Response;
    }));
    mockAdminSession();
    mockAdminHealthDependencies();

    const { GET } = await import("@/app/api/admin/health/route");
    const response = await GET(new Request("http://localhost/api/admin/health"));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.cronHealth.cronEnabled).toBe(true);
    expect(data.cronHealth.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          jobName: "xero-link-backfill",
          disabledReason: null,
          status: "missing",
        }),
      ])
    );
  });
});

// ============================================================================
// OBS-01/02: Sentry configuration file existence tests
// ============================================================================

describe("OBS-01/02: Sentry config files", () => {
  it("sentry.server.config.ts exists", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const rootPath = path.resolve(process.cwd(), "sentry.server.config.ts");
    expect(fs.existsSync(rootPath)).toBe(true);
  });

  it("instrumentation-client.ts exists (client-side Sentry + Session Replay)", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const rootPath = path.resolve(process.cwd(), "src", "instrumentation-client.ts");
    expect(fs.existsSync(rootPath)).toBe(true);
  });

  it("sentry.edge.config.ts exists", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const rootPath = path.resolve(process.cwd(), "sentry.edge.config.ts");
    expect(fs.existsSync(rootPath)).toBe(true);
  });
});
