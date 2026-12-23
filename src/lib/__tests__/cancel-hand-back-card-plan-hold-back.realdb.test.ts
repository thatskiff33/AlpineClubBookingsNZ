/**
 * Real-PostgreSQL proof of ALP-1061 (`INV-PAY-129`, `INV-PAY-150`): a cancellation's own hand-back, marked paid back,
 * allocates past the cash open card refund rows still owe on each charge (`readCardPlanHeldBack`), as the cancel that
 * sized it did (ALP-1048), not past the superseded-capture hold-back alone.
 *
 * A $400.00 card booking's payment holds an older $400.00 primary charge and a newer $50.00 change payment. An officer
 * approves a $50.00 card refund appeal; its plan (newest charge first) lands wholly on the $50.00 charge, and its
 * Stripe call is held: the row owes all $50.00 and no `refundedAmountCents` has moved. The cancel then hands the refund
 * back by hand (manual disposition) at 100%: it nets the owed $50.00 and raises a $400.00 hand-back. The treasurer
 * marks it paid back while the appeal's refund is still held.
 *
 * Review F4: on a card payment the reachable door to a manual disposition is a disputed capture
 * (`cancelRefundDisposition`'s `disputed`, #4911, `INV-PAY-154`): an OPEN dispute on the primary charge. The fixture
 * reaches the same disposition through the manual-settle arm instead (Internet Banking, marked paid), written directly,
 * so the dispute rules a disputed hand-back's Mark paid back also reads (`journalHandBackDismissal`) stay out of a
 * proof about the allocation alone.
 *
 * Before the fix the allocation (newest charge first) took the $50.00 charge's whole headroom and $350.00 of the
 * primary, leaving the appeal's slice no room on its own charge: once Stripe answered, its refund could not be
 * recorded there and the row stayed owed. Now the hand-back lands wholly on the primary, and the appeal's refund is
 * recorded on the change charge.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable loopback PostgreSQL of the race harness
 * (`RUN_CONCURRENCY_RACE_TESTS=1`, `CONCURRENCY_RACE_DATABASE_URL`); `scripts/ci/realdb-files.mjs` puts it in a
 * `realdb-all` shard. It owns and cleans its own `race-alp1061-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { CARD_BOOKING_PAID_CENTS, doorCardRefundRace } from "./support/door-card-refund-race";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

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
const PREFIX = "race-alp1061-";
const NAMES = historyNames(PREFIX);
/** The newer change payment's charge, all of which the appeal's refund owes. */
const CHANGE_CENTS = 5_000;
let prisma: PrismaClient;
const { cardBooking, refundGates, fileAppeal, putApproval, payment, refundsOwed } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1061 appeal");

/** A $400.00 card booking with a newer $50.00 change payment captured on its own charge. */
async function bookingWithChangeCharge() {
  const bookingId = await cardBooking();
  const paymentId = `${bookingId}-payment`;
  const changeIntent = `pi_${bookingId}_change`;
  const change = await prisma.paymentTransaction.create({
    data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", amountCents: CHANGE_CENTS, status: "PROCESSING", stripePaymentIntentId: changeIntent },
    select: { id: true },
  });
  const { markPaymentIntentTransactionSucceeded } = await import("@/lib/payment-transactions");
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  await markPaymentIntentTransactionSucceeded({ journal: await resolveBookingMoneyPostingContext(), capturedAt: new Date("2026-06-30T00:00:00.000Z"), paymentIntentId: changeIntent, amountCents: CHANGE_CENTS, paymentMethodId: null });
  const primary = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });
  return { bookingId, paymentId, primaryId: primary.id, changeId: change.id };
}

/** Each charge's refunded cents, by id. */
async function refundedByCharge(paymentId: string): Promise<Record<string, number>> {
  const rows = await prisma.paymentTransaction.findMany({ where: { paymentId }, select: { id: true, refundedAmountCents: true } });
  return Object.fromEntries(rows.map((row) => [row.id, row.refundedAmountCents]));
}

(RUN ? describe : describe.skip)("ALP-1061: a cancellation's hand-back marked paid back allocates past the cash open card refunds owe, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "cancel hand-back card-plan hold-back (ALP-1061)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 100, creditRefundPercentage: 100 } });
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: PREFIX } }, { targetId: { startsWith: PREFIX } }] } });
    await prisma.refundRequest.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await cleanHistories(prisma, PREFIX);
  }

  // MUTATION: pass `Boolean(settlementRoute.cardShortfall)` alone as `readHandBackAllocationHeldBack`'s last argument in
  // the completion and $50.00 of the hand-back lands on the change charge: the appeal's refund then has no room there
  // and its row stays owed.
  it("the hand-back lands on the primary, and the appeal's held refund is then recorded on the change charge", async () => {
    const { bookingId, paymentId, primaryId, changeId } = await bookingWithChangeCharge();
    const appeal = await fileAppeal(bookingId, "a", CHANGE_CENTS);
    const held = refundGates().hold(appeal);
    const approval = putApproval(appeal, CHANGE_CENTS);
    // An approval answered before it asks Stripe was refused: fail on its answer rather than wait for a call never made.
    await Promise.race([held.reached, approval.then((answer) => { throw new Error(`the appeal did not reach Stripe: ${JSON.stringify(answer)}`); })]);
    try {
      const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId, type: "REFUND_BOOKING_MODIFICATION" }, select: { allocationPlan: true } });
      expect(row.allocationPlan).toEqual([{ paymentTransactionId: changeId, amountCents: CHANGE_CENTS }]);
      expect(await refundsOwed(bookingId)).toBe(CHANGE_CENTS);

      // A manual disposition (`cancelRefundDisposition`), through the manual-settle arm (Internet Banking, marked paid),
      // written directly. Not a reachable door on a card payment; a disputed capture is (header, review F4). The open
      // row the appeal left is the state under test, whichever door raised it.
      await prisma.payment.update({ where: { id: paymentId }, data: { source: "INTERNET_BANKING", manuallyMarkedPaidAt: new Date("2026-06-30T00:00:00.000Z") } });
      // The cancel nets the owed $50.00 (ALP-1048) and hands the rest back by hand.
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId, idempotencyKey: { startsWith: "booking_cancel_refund_recovery_" } } })).toBe(0);
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN" }, select: { id: true, amountCents: true, occurrenceKey: true } });
      expect(task).toMatchObject({ amountCents: CARD_BOOKING_PAID_CENTS, occurrenceKey: null });

      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: null, actingMemberId: NAMES.officerId, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
      expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: CARD_BOOKING_PAID_CENTS, [changeId]: 0 });
    } finally {
      held.release();
    }
    expect((await approval).status).toBe(200);
    expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: CARD_BOOKING_PAID_CENTS, [changeId]: CHANGE_CENTS });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: CARD_BOOKING_PAID_CENTS + CHANGE_CENTS });
    expect(await refundsOwed(bookingId)).toBe(0);
  }, 300_000);
});
