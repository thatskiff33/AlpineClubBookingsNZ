/**
 * Real-PostgreSQL proof that a dashboard refund's exact answer (INV-PAY-176)
 * never marks a debt another worker's claim already holds, so the card is not
 * refunded twice (#5535).
 *
 * - THE WEBHOOK SETTLES WHILE A CLAIM HOLDS THE DEBT. The row is PROCESSING
 *   under a runner's claim. The webhook's settle reads the listing and records
 *   the refund as an open question: the plan is not marked and the row is not
 *   closed, so the hold stops the runner's send.
 * - AN ANSWER LANDED BEFORE THE CLAIM. The webhook marked the slice while the
 *   row was claimable; the runner then sends from a plan read without that
 *   mark. The real preflight holds on the stored answer and sends nothing.
 * - THE ANSWERED REFUND FAILS AFTER ITS DEBT CLOSED. The answer is undone and
 *   the debt stays closed, so the failure is owed on a row of its own, made
 *   by that debt (INV-PAY-142), not dropped as a refund made elsewhere.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it owns and cleans its own
 * `race-5535-` fixtures.
 */
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteDashboardAnswers } from "./support/booking-ledger-history";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-5535-member";
const LODGE_ID = "race-5535-lodge";
const BOOKING_ID = "race-5535-booking";
const PAYMENT_ID = "race-5535-payment";
const TRANSACTION_ID = "race-5535-txn";
const OPERATION_ID = "race-5535-op";
const INTENT = "pi_race_5535";
const DASHBOARD_REFUND = "re_race_5535_dashboard";
const NIGHT = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");
const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
const CLAIMED_AT = new Date("2026-06-30T00:00:00.000Z");

const PAID_CENTS = 20_000;
const REFUND_CENTS = 5_000;
const PLAN = [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS }];

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let answerDashboardRefund: (typeof import("@/lib/card-refund-dashboard-answer-officer"))["answerDashboardRefund"];
let holderClient: import("@prisma/client").PrismaClient;
let observerClient: import("@prisma/client").PrismaClient;
let settleListedDashboardRefunds: (typeof import("@/lib/card-refund-dashboard-answer-store"))["settleListedDashboardRefunds"];
let preflightCardRefundResend: (typeof import("@/lib/card-refund-resend-preflight"))["preflightCardRefundResend"];
let UnattributedCardRefundBeforeResendError: (typeof import("@/lib/card-refund-resend-preflight"))["UnattributedCardRefundBeforeResendError"];
let recordStripeRefundsAgainstTransaction: (typeof import("@/lib/payment-transactions"))["recordStripeRefundsAgainstTransaction"];
let recordRefusedCardRefund: (typeof import("@/lib/card-refund-status-sync"))["recordRefusedCardRefund"];
/** After the migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "a dashboard refund's answer against a claimed debt — real PostgreSQL (#5535)",
  { timeout: 30_000 },
  () => {
    async function deletePaymentRows() {
      await prisma.auditLog.deleteMany({ where: { targetId: BOOKING_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, BOOKING_ID] } } });
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await deleteDashboardAnswers(prisma, [PAYMENT_ID]);
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
    }

    async function deleteFixtures() {
      await deletePaymentRows();
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#5535 dashboard refund answers");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      ({ settleListedDashboardRefunds } = await import("@/lib/card-refund-dashboard-answer-store"));
      ({ preflightCardRefundResend, UnattributedCardRefundBeforeResendError } = await import("@/lib/card-refund-resend-preflight"));
      ({ answerDashboardRefund } = await import("@/lib/card-refund-dashboard-answer-officer"));
      ({ recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions"));
      ({ recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync"));
      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
      const separate = (name: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", name);
        return releaseOnDisconnect(new SeparatePrismaClient<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      holderClient = separate("race-5535-holder");
      observerClient = separate("race-5535-observer");
      await Promise.all([holderClient.$connect(), observerClient.$connect()]);
      const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
        SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
      if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
        throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
      }
      refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Refund", lastName: "Proof", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5535 Lodge", slug: "race-5535" } });
      await prisma.booking.create({
        data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "CANCELLED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS },
      });
    });

    beforeEach(async () => {
      await deletePaymentRows();
      // A Payment with no Xero invoice, so no refund note touches Xero.
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PAID_CENTS, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: INTENT },
      });
      await prisma.paymentTransaction.create({
        data: { id: TRANSACTION_ID, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: INTENT, amountCents: PAID_CENTS, status: "SUCCEEDED" },
      });
    });

    afterEach(() => resetStripeRaceHooks());

    afterAll(async () => {
      await Promise.all([holderClient, observerClient].map((client) => (client ? client.$disconnect().catch(() => {}) : Promise.resolve())));
      if (!prisma) return;
      await deleteFixtures();
    });

    function dashboardRefund(): Stripe.Refund {
      return {
        id: DASHBOARD_REFUND,
        object: "refund",
        amount: REFUND_CENTS,
        currency: "nzd",
        status: "succeeded",
        payment_intent: INTENT,
        created: refundCreatedSeconds,
        metadata: {},
      } as unknown as Stripe.Refund;
    }

    async function createOperation(over: { status: "PROCESSING" | "PENDING"; attempts: number; processingStartedAt: Date | null }) {
      await prisma.paymentRecoveryOperation.create({
        data: {
          id: OPERATION_ID,
          type: "REFUND_BOOKING_MODIFICATION",
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: INTENT,
          amountCents: REFUND_CENTS,
          allocationPlan: PLAN,
          idempotencyKey: `booking_cancel_refund_recovery_${BOOKING_ID}`,
          nextRetryAt: null,
          createdAt: RAISED_AT,
          ...over,
        },
      });
    }

    it("refuses a question that names a debt, and a payment delete while an answer names it", async () => {
      await createOperation({ status: "PENDING", attempts: 1, processingStartedAt: null });
      await expect(
        prisma.cardRefundDashboardAnswer.create({
          data: { paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, stripeRefundId: DASHBOARD_REFUND, amountCents: REFUND_CENTS, answered: false, source: "automatic", paymentRecoveryOperationId: OPERATION_ID },
        }),
      ).rejects.toThrow();
      await prisma.cardRefundDashboardAnswer.create({
        data: { paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, stripeRefundId: DASHBOARD_REFUND, amountCents: REFUND_CENTS, answered: false, source: "automatic" },
      });
      // One live row per Stripe refund: the partial unique index refuses a second.
      await expect(
        prisma.cardRefundDashboardAnswer.create({
          data: { paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, stripeRefundId: DASHBOARD_REFUND, amountCents: REFUND_CENTS, answered: false, source: "automatic" },
        }),
      ).rejects.toThrow();
      await expect(prisma.paymentTransaction.delete({ where: { id: TRANSACTION_ID } })).rejects.toThrow();
      await expect(prisma.payment.delete({ where: { id: PAYMENT_ID } })).rejects.toThrow();
    });

    it("an officer's answer waits behind lock(1), as Paid another way on the same debt does, then marks the slice", async () => {
      await prisma.paymentRecoveryOperation.create({
        data: {
          id: OPERATION_ID,
          type: "REFUND_BOOKING_MODIFICATION",
          status: "FAILED",
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: INTENT,
          amountCents: REFUND_CENTS,
          allocationPlan: PLAN,
          idempotencyKey: `booking_cancel_refund_recovery_${BOOKING_ID}`,
          attempts: 5,
          nextRetryAt: null,
          createdAt: RAISED_AT,
        },
      });
      await prisma.paymentRefund.create({
        data: { paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, stripeRefundId: DASHBOARD_REFUND, amountCents: REFUND_CENTS, currency: "nzd", stripeCreatedAt: new Date(refundCreatedSeconds * 1000) },
      });
      await prisma.cardRefundDashboardAnswer.create({
        data: { paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, stripeRefundId: DASHBOARD_REFUND, amountCents: REFUND_CENTS, answered: false, source: "automatic" },
      });
      // The figure the dead-refund list shows the officer, read the way the answer re-reads it.
      const { DEAD_CARD_REFUND_PAYMENT_SELECT, deadCardRefundStillOwed } = await import("@/lib/card-refund-dead-row");
      const shown = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
      const expectedOwedCents = deadCardRefundStillOwed(shown, OPERATION_ID).owedCents;

      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let ready!: (pid: number) => void;
      const started = new Promise<number>((resolve) => (ready = resolve));
      const holder = holderClient.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          ready(pid);
          await released;
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
      const holderPid = await started;
      const answering = answerDashboardRefund({ operationId: OPERATION_ID, stripeRefundId: DASHBOARD_REFUND, actingMemberId: MEMBER_ID, expectedOwedCents, paysNone: false });
      let waited = false;
      for (let tries = 0; tries < 300 && !waited; tries += 1) {
        const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
          SELECT COUNT(*)::int AS "count" FROM pg_stat_activity WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
        waited = (rows[0]?.count ?? 0) >= 1;
        if (!waited) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waited).toBe(true);
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } })).allocationPlan).toEqual(PLAN);
      release();
      await holder;
      await answering;
      const row = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(row.status).toBe("FAILED");
      expect(row.allocationPlan).toEqual([{ ...PLAN[0], madeRefundId: DASHBOARD_REFUND }]);
    });

    it("leaves a claimed debt unmarked and records the refund as a question when the webhook settles", async () => {
      await createOperation({ status: "PROCESSING", attempts: 2, processingStartedAt: CLAIMED_AT });

      const settled = await settleListedDashboardRefunds({
        paymentId: PAYMENT_ID,
        paymentTransactionId: TRANSACTION_ID,
        refunds: [dashboardRefund()],
      });

      expect(settled?.adoptedByOperation.size).toBe(0);
      expect(settled?.holdingByOperation.get(OPERATION_ID)).toEqual([DASHBOARD_REFUND]);
      const row = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(row.status).toBe("PROCESSING");
      expect(row.processingStartedAt).toEqual(CLAIMED_AT);
      expect(row.allocationPlan).toEqual(PLAN);
      const answers = await prisma.cardRefundDashboardAnswer.findMany({ where: { paymentId: PAYMENT_ID } });
      expect(answers).toMatchObject([{ stripeRefundId: DASHBOARD_REFUND, answered: false, paymentRecoveryOperationId: null, undoneAt: null }]);
    });

    it("holds the runner whose plan was read before an answer marked its slice, and sends nothing", async () => {
      await createOperation({ status: "PENDING", attempts: 1, processingStartedAt: null });
      const marked = await settleListedDashboardRefunds({
        paymentId: PAYMENT_ID,
        paymentTransactionId: TRANSACTION_ID,
        refunds: [dashboardRefund()],
      });
      expect(marked?.adoptedByOperation.get(OPERATION_ID)).toEqual([{ refundId: DASHBOARD_REFUND, sliceIndex: 0 }]);

      // The runner's claim, from a plan it read before that mark.
      await prisma.paymentRecoveryOperation.update({
        where: { id: OPERATION_ID },
        data: { status: "PROCESSING", attempts: 2, processingStartedAt: CLAIMED_AT },
      });
      const claimed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      stripeRaceHooks.listRefunds = async () => [dashboardRefund()];

      await expect(
        preflightCardRefundResend({
          operation: claimed,
          plan: PLAN,
          transactions: [{ id: TRANSACTION_ID, stripePaymentIntentId: INTENT, source: "STRIPE", status: "SUCCEEDED" }],
          stripeKeyPrefix: "refund_race_5535",
          holdRow: async () => false,
        }),
      ).rejects.toBeInstanceOf(UnattributedCardRefundBeforeResendError);
    });

    it("owes a failed answered refund on a row of its own once its debt has closed, never as a refund made elsewhere", async () => {
      await createOperation({ status: "PENDING", attempts: 1, processingStartedAt: null });
      // The webhook records the dashboard refund, then adopts it onto the debt's only slice.
      await recordStripeRefundsAgainstTransaction({ paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, refunds: [dashboardRefund()] });
      const marked = await settleListedDashboardRefunds({ paymentId: PAYMENT_ID, paymentTransactionId: TRANSACTION_ID, refunds: [dashboardRefund()] });
      expect(marked?.adoptedByOperation.get(OPERATION_ID)).toEqual([{ refundId: DASHBOARD_REFUND, sliceIndex: 0 }]);
      // The runner finds nothing left to send and closes the debt.
      await prisma.paymentRecoveryOperation.update({ where: { id: OPERATION_ID }, data: { status: "SUCCEEDED", succeededAt: CLAIMED_AT, nextRetryAt: null } });

      await recordRefusedCardRefund({ ...dashboardRefund(), status: "failed" } as Stripe.Refund);

      const answers = await prisma.cardRefundDashboardAnswer.findMany({ where: { paymentId: PAYMENT_ID } });
      expect(answers).toHaveLength(1);
      expect(answers[0]?.undoneAt).not.toBeNull();
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } })).status).toBe("SUCCEEDED");
      const owed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${DASHBOARD_REFUND}` } });
      expect(owed).toMatchObject({ status: "PENDING", amountCents: REFUND_CENTS, attempts: 0 });
      expect(owed.allocationPlan).toEqual([{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, madeByOperationId: OPERATION_ID }]);
      expect(await prisma.auditLog.count({ where: { targetId: BOOKING_ID, action: "booking-payment.card-refund.failed-later-not-resent" } })).toBe(0);
    });
  },
);
