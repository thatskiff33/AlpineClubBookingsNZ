/**
 * Real-PostgreSQL proof that the two late-capture refunds ALP-1051 left unchecked read the cash another door's open card
 * refund row owes on the capture's charge before they send (Sekreton ALP-1052; `INV-PAY-178`, `INV-PAY-150`,
 * `INV-PAY-145`): the change payment's webhook handler (`handleCancelledBookingAdditionalPaymentSucceeded`) and the
 * Xero repair tool's late-capture refund (`applyLateCaptureRefundRepair`).
 *
 * Planned over those cents a slice is the same money asked for twice: whichever send arrives second is refused (the
 * member-money journal's `C1_source_cap`, or Stripe's cap on the charge outside the journal) and, a stored plan never
 * being re-planned, the other row is left owed for good (`INV-PAY-145`).
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own
 * `race-alp1052-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { CARD_BOOKING_PAID_CENTS, doorCardRefundRace } from "./support/door-card-refund-race";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp1052-";
/** The change payment captured after the cancel. */
const CHANGE_CENTS = 5_000;
/** What another door's open card refund row owes on the late capture's charge. */
const OWED_CENTS = 2_000;
let prisma: PrismaClient;
const { cardBooking, refundGates } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1052 appeal");

/** Stripe's refund calls answered at once, each recorded as `<intent>:<cents>`. */
function refundsAsked() {
  refundGates();
  const answer = stripeRaceHooks.refund!;
  const asked: string[] = [];
  stripeRaceHooks.refund = async (args) => {
    asked.push(`${args.paymentIntentId}:${args.amountCents}`);
    return answer(args);
  };
  return asked;
}

/**
 * Another door's card refund row of `cents`, open and unsent, planned on `transactionId`: an edit financial review's,
 * as ALP-1051's proof writes it. An appeal's newest-first plan lands there the same way once the capture is recorded.
 */
async function otherRefundOwedOn(bookingId: string, paymentId: string, transactionId: string, cents: number) {
  const { enqueueEditFinancialReviewRefundRecovery } = await import("@/lib/payment-recovery");
  await enqueueEditFinancialReviewRefundRecovery({ bookingId, paymentId, taskId: `${bookingId}-review`, amountCents: cents, allocationPlan: [{ paymentTransactionId: transactionId, amountCents: cents }] });
  // The row is another door's while its call is out: keep the runner off it.
  await prisma.paymentRecoveryOperation.updateMany({ where: { bookingId, idempotencyKey: { startsWith: "edit_financial_review_refund_recovery_" } }, data: { nextRetryAt: new Date("2026-07-02T00:00:00.000Z") } });
}

const lateTasks = (bookingId: string) => prisma.manualRefundTask.findMany({ where: { bookingId }, select: { kind: true, status: true, amountCents: true } });

(RUN ? describe : describe.skip)("ALP-1052: the change payment's and the Xero repair's late-capture refunds read what other open card refunds owe, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "late-capture held-back doors (ALP-1052)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: PREFIX } }, { targetId: { startsWith: PREFIX } }] } });
    // The change payments' webhook events, or a rerun on the same database replays them as already processed (#5973).
    await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}` } } });
    await cleanHistories(prisma, PREFIX);
  }

  describe("the change payment's webhook handler (handleCancelledBookingAdditionalPaymentSucceeded)", () => {
    /**
     * A card booking cancelled with its money kept (a decision recorded), whose change payment's intent the cancel
     * claimed (marked FAILED, a `CANCEL_PAYMENT_INTENT` row) and Stripe captured anyway.
     */
    async function cancelledWithLateChangeCapture() {
      const bookingId = await cardBooking();
      const paymentId = `${bookingId}-payment`;
      const changeIntent = `pi_${bookingId}_change`;
      const change = await prisma.paymentTransaction.create({
        data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", amountCents: CHANGE_CENTS, status: "FAILED", stripePaymentIntentId: changeIntent },
        select: { id: true },
      });
      await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
      await prisma.bookingEvent.create({ data: { bookingId, type: "CANCELLED", snapshot: { refundMethod: "card", refundPercentage: 0, settledAmountCents: 0 } } });
      await prisma.paymentRecoveryOperation.create({
        data: { type: "CANCEL_PAYMENT_INTENT", status: "SUCCEEDED", bookingId, paymentId, paymentIntentId: changeIntent, amountCents: CHANGE_CENTS, idempotencyKey: `${bookingId}-cancel-claim` },
      });
      const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service");
      const notice = () => processStripeWebhookEvent({
        id: `evt_${bookingId}_change`, object: "event", type: "payment_intent.succeeded", request: null,
        data: { object: { id: changeIntent, object: "payment_intent", amount: CHANGE_CENTS, amount_received: CHANGE_CENTS, currency: "nzd", status: "succeeded", payment_method: null, latest_charge: `ch_${changeIntent}`, metadata: { bookingId, type: "modification_additional" } } },
      } as never);
      return { bookingId, paymentId, changeId: change.id, changeIntent, notice };
    }

    it("with nothing owed on its charge it refunds the capture from that charge, as before", async () => {
      const { bookingId, changeId, changeIntent, notice } = await cancelledWithLateChangeCapture();
      const asked = refundsAsked();

      await notice();

      expect(asked).toEqual([`${changeIntent}:${CHANGE_CENTS}`]);
      expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: changeId }, select: { status: true, refundedAmountCents: true } })).toEqual({ status: "REFUNDED", refundedAmountCents: CHANGE_CENTS });
      expect(await lateTasks(bookingId)).toEqual([{ kind: "AUTOMATIC_LATE_CAPTURE_RECORD", status: "DISMISSED", amountCents: CHANGE_CENTS }]);
    }, 300_000);

    it("a notice after another door's row was planned on the recorded capture is held for a treasurer, and nothing is sent over the owed cents", async () => {
      const { bookingId, paymentId, changeId, changeIntent, notice } = await cancelledWithLateChangeCapture();
      const asked = refundsAsked();

      // An earlier delivery recorded the capture through the handler's own write and failed before its refund reserved
      // anything (a database error: 500, redelivered later). The same window is open inside one delivery, between that
      // write and the refund. A send whose reservation is open is a replay, and finishes under its key (ALP-1051).
      const { markPaymentIntentTransactionSucceeded } = await import("@/lib/payment-transactions");
      const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
      await markPaymentIntentTransactionSucceeded({ journal: await resolveBookingMoneyPostingContext(), capturedAt: new Date("2026-06-30T00:00:00.000Z"), paymentIntentId: changeIntent, amountCents: CHANGE_CENTS, paymentMethodId: null });
      expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: changeId }, select: { status: true, refundedAmountCents: true } })).toEqual({ status: "SUCCEEDED", refundedAmountCents: 0 });

      // Before the notice another door commits a row owing part of that charge.
      await otherRefundOwedOn(bookingId, paymentId, changeId, OWED_CENTS);
      await notice();

      // The notice sends nothing: the slice would take the cents the other row owes (`INV-PAY-178`).
      expect(asked).toEqual([]);
      expect(await prisma.paymentRefund.count({ where: { paymentTransactionId: changeId } })).toBe(0);
      expect(await lateTasks(bookingId)).toEqual([{ kind: "DELETED_BOOKING_LATE_CAPTURE", status: "OPEN", amountCents: CHANGE_CENTS }]);
    }, 300_000);
  });

  describe("the Xero repair tool's late-capture refund (applyLateCaptureRefundRepair)", () => {
    /** A card booking cancelled with no refund decision recorded: its captured $400.00 reads as a late capture. */
    async function cancelledCardCaptureWithoutDecision() {
      const bookingId = await cardBooking();
      const paymentId = `${bookingId}-payment`;
      const charge = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });
      await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
      return { bookingId, paymentId, chargeId: charge.id, intent: `pi_${bookingId}` };
    }

    async function repair(bookingId: string, applyActionKeys?: string[]) {
      const { runBookingXeroRepair } = await import("@/lib/xero-booking-repair");
      const report = await runBookingXeroRepair(CLUB_FORMAT_TEST, { scope: { bookingId }, ...(applyActionKeys ? { apply: true, applyActionKeys } : {}) });
      return report.passes.flatMap((pass) => pass.bookings.flatMap((booking) => booking.actions)).filter((action) => action.type === "AUTO_REFUND_LATE_CAPTURED_PAYMENT");
    }

    it("with nothing owed on the charge an operator's confirmed key refunds the capture, as before", async () => {
      const { bookingId, chargeId, intent } = await cancelledCardCaptureWithoutDecision();
      const [offered] = await repair(bookingId);
      expect(offered?.payload).toMatchObject({ refundAmountCents: CARD_BOOKING_PAID_CENTS, allocation: [{ paymentTransactionId: chargeId, amountCents: CARD_BOOKING_PAID_CENTS }] });
      const asked = refundsAsked();

      const [applied] = await repair(bookingId, [offered!.key]);

      expect(applied?.status).not.toBe("failed");
      expect(asked).toEqual([`${intent}:${CARD_BOOKING_PAID_CENTS}`]);
    }, 300_000);

    it("where another door's open row owes part of the charge, the confirmed refund sends nothing and the action fails naming that refund", async () => {
      const { bookingId, paymentId, chargeId } = await cancelledCardCaptureWithoutDecision();
      const [offered] = await repair(bookingId);
      expect(offered).toBeDefined();
      // The other door's row is committed after the operator's dry run and before the confirmed run.
      await otherRefundOwedOn(bookingId, paymentId, chargeId, OWED_CENTS);
      const asked = refundsAsked();

      const actions = await repair(bookingId, [offered!.key]);

      expect(asked).toEqual([]);
      expect(await prisma.paymentRefund.count({ where: { paymentTransactionId: chargeId } })).toBe(0);
      const applied = actions.find((action) => action.key === offered!.key);
      expect(applied?.status).toBe("failed");
      expect(applied?.resultMessage).toMatch(/another open card refund/i);
    }, 300_000);
  });
});
