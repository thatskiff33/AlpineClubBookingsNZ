/**
 * Real-PostgreSQL proof that a late-capture refund already in flight holds its charge back from every other door's
 * card plan (Sekreton ALP-1054; `INV-PAY-178`, `INV-PAY-145`, `INV-PAY-118`).
 *
 * The webhooks' automatic late-capture refund (`refundLateCaptureFromOwnCharge`) and the Xero repair's create no
 * recovery row: their free-cash check commits, then the send reserves its slice in the member-money journal and asks
 * Stripe. A door planning a card refund in that window (a refund appeal's approval, newest charge first) reads the
 * charge's free cash through the one hold-back (`readCardPlanHeldBack`). Before ALP-1054 that read saw no row owing
 * there and froze a slice on the late capture's charge: the journal refused it (`C1_source_cap`) once the late-capture
 * refund took the capture, and a stored plan never being re-planned, the appeal's row was left owed for a person.
 *
 * Here the late-capture send is held at the Stripe hook after its reservation, an officer approves an appeal on the
 * same booking through the real admin route, and the send is released: the appeal's plan must land past the
 * reserved cents, and every refund go back once with nothing left owed. #5997 review F2: a #2700 hand-back of the
 * same capture, marked paid back in that window, is refused rather than landing on the kept primary charge.
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own `race-alp1054-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { doorCardRefundRace } from "./support/door-card-refund-race";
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
const PREFIX = "race-alp1054-";
/** The change payment captured after the cancel: the late capture, the booking's newest charge. */
const CHANGE_CENTS = 5_000;
/** The appeal an officer approves while the late capture's refund is out. */
const APPEAL_CENTS = 2_000;
let prisma: PrismaClient;
const { cardBooking, refundGates, fileAppeal, putApproval, refundsOwed } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1054 appeal");

(RUN ? describe : describe.skip)("ALP-1054: a late-capture refund in flight holds its charge back from another door's card plan, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "late-capture in-flight hold-back (ALP-1054)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    // The officer approving the appeal through the admin route.
    await prisma.member.update({ where: { id: historyNames(PREFIX).officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    // The change payment's webhook event, or a rerun on the same database replays it as already processed.
    await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}` } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: PREFIX } }, { targetId: { startsWith: PREFIX } }] } });
    await cleanHistories(prisma, PREFIX);
  }

  /**
   * A card booking settled for $400.00 and cancelled with its money kept (a decision recorded), whose change
   * payment's intent the cancel claimed (marked FAILED, a `CANCEL_PAYMENT_INTENT` row) and Stripe captured anyway:
   * the change payment's handler records it and refunds it from its own charge (`refundLateCaptureFromOwnCharge`).
   */
  async function cancelledWithLateChangeCapture() {
    const bookingId = await cardBooking();
    const paymentId = `${bookingId}-payment`;
    const changeIntent = `pi_${bookingId}_change`;
    const change = await prisma.paymentTransaction.create({
      data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", amountCents: CHANGE_CENTS, status: "FAILED", stripePaymentIntentId: changeIntent },
      select: { id: true },
    });
    const primary = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });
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
    return { bookingId, paymentId, changeId: change.id, primaryId: primary.id, changeIntent, notice };
  }

  /** Stripe's refund calls gated per key (`refundGates`), each key asked for kept as `<intent>:<cents>` in order. */
  function gatedStripe() {
    const gates = refundGates();
    const answer = stripeRaceHooks.refund!;
    const asked: string[] = [];
    stripeRaceHooks.refund = async (args) => {
      asked.push(`${args.paymentIntentId}:${args.amountCents}`);
      return answer(args);
    };
    return { gates, asked };
  }

  const openReservationsOn = (paymentTransactionId: string) =>
    prisma.memberMoneyRefundReservation.findMany({ where: { paymentTransactionId, release: { is: null } }, select: { amountCents: true } });

  // MUTATION (ALP-1054): drop the unreleased reservations from `readCardPlanHeldBack` and this fails - the appeal
  // plans its slice on the late capture's charge, the journal refuses it once the late-capture refund has the
  // capture, and the appeal's row is left owed for a person.
  it("an appeal approved while the late capture's refund is out plans past its reserved cents, and nothing is left owed", async () => {
    const { bookingId, changeId, primaryId, changeIntent, notice } = await cancelledWithLateChangeCapture();
    const { gates, asked } = gatedStripe();

    // The late capture's refund passes its free-cash check, reserves its slice and is held at Stripe.
    const lateSend = gates.hold("late_cancel_refund_");
    const noticed = notice();
    await Promise.race([
      lateSend.reached,
      noticed.then(() => {
        throw new Error("the late capture's refund never reached Stripe");
      }),
    ]);
    try {
      expect(await openReservationsOn(changeId)).toEqual([{ amountCents: CHANGE_CENTS }]);
      expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: changeId }, select: { status: true, refundedAmountCents: true } })).toEqual({ status: "SUCCEEDED", refundedAmountCents: 0 });

      // An officer approves an appeal on the same booking meanwhile. Newest charge first is the late capture's, all
      // of whose cents the refund in flight has reserved.
      const appeal = await fileAppeal(bookingId, "a", APPEAL_CENTS);
      expect((await putApproval(appeal, APPEAL_CENTS)).status).toBe(200);
    } finally {
      lateSend.release();
    }
    await noticed;

    // Nothing is left owed: the appeal's row finished, its plan landed on the booking's first charge, past the
    // reserved cents, and each refund went back once from the charge its own plan named.
    expect(await refundsOwed(bookingId)).toBe(0);
    expect(await prisma.paymentRecoveryOperation.findMany({ where: { bookingId, type: "REFUND_BOOKING_MODIFICATION" }, select: { status: true, amountCents: true, allocationPlan: true } })).toEqual([
      { status: "SUCCEEDED", amountCents: APPEAL_CENTS, allocationPlan: [expect.objectContaining({ paymentTransactionId: primaryId, amountCents: APPEAL_CENTS })] },
    ]);
    expect(asked.sort()).toEqual([`${changeIntent}:${CHANGE_CENTS}`, `pi_${bookingId}:${APPEAL_CENTS}`].sort());
    expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: changeId }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: CHANGE_CENTS });
    expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: primaryId }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: APPEAL_CENTS });
    expect(await openReservationsOn(changeId)).toEqual([]);
  }, 300_000);

  // #5997 review F2 (`INV-PAY-150`): a #2700 hand-back of the same capture, marked paid back while the webhook's
  // refund of it is out. Under lock(1) its allocation holds the reserved cents back, so before the fix it landed on
  // the kept primary charge and completed; the webhook then recorded its refund too, one capture counted back twice.
  // MUTATION: drop the in-flight read from `assertLateCaptureHandBackStillOwed` and the hand-back completes on the
  // primary charge, which then shows $50.00 refunded beside the late charge's.
  it("#5997: a late capture's hand-back marked paid back while its own refund is out is refused, and the refund closes the task", async () => {
    const { bookingId, paymentId, changeId, primaryId, changeIntent, notice } = await cancelledWithLateChangeCapture();
    const { cancelledBookingModificationRefundReason } = await import("@/lib/deleted-booking-modification-payment");
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    const { LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE } = await import("@/lib/late-capture-refund-approval");
    const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
    const task = await prisma.manualRefundTask.create({
      data: { bookingId, paymentId, kind: "DELETED_BOOKING_LATE_CAPTURE", status: "OPEN", amountCents: CHANGE_CENTS, raisedAmountCents: CHANGE_CENTS, reason: cancelledBookingModificationRefundReason(changeIntent) },
      select: { id: true },
    });
    const { gates } = gatedStripe();

    const lateSend = gates.hold("late_cancel_refund_");
    const noticed = notice();
    await Promise.race([
      lateSend.reached,
      noticed.then(() => {
        throw new Error("the late capture's refund never reached Stripe");
      }),
    ]);
    try {
      expect(await openReservationsOn(changeId)).toEqual([{ amountCents: CHANGE_CENTS }]);
      await expect(resolveManualRefundTask({
        taskId: task.id, resolution: "completed", note: "paid back by bank transfer (#5997 F2 proof)", actingMemberId: historyNames(PREFIX).officerId,
        confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE });
      expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: task.id }, select: { status: true } })).toEqual({ status: "OPEN" });
    } finally {
      lateSend.release();
    }
    await noticed;

    // The refund went back once, from the late charge; the kept fee is untouched and the webhook answered the task.
    expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: changeId }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: CHANGE_CENTS });
    expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: primaryId }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: 0 });
    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: task.id }, select: { status: true } })).toEqual({ status: "DISMISSED" });
  }, 300_000);
});
