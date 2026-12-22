/**
 * Real-PostgreSQL proof of ALP-1056 (`INV-PAY-117`, `INV-PAY-145`, `INV-PAY-150`): an edit taken as account credit
 * allocates its credit past the cash open card refund rows still owe on each charge (`readCardPlanHeldBack`), not past
 * the superseded-capture hold-back alone.
 *
 * A $400.00 card booking's payment holds an older $400.00 primary charge and a newer $100.00 change payment. An
 * officer approves a $100.00 card refund appeal; its plan (newest charge first) lands wholly on the $100.00 charge, and
 * its Stripe call is held: the row is written and owes all $100.00, and no `refundedAmountCents` has moved. A
 * reduction taken as account credit then allocates $200.00 against the payment (`createBookingModificationCredit`,
 * newest charge first). ALP-1035 sizes it right; the allocation is what this proves.
 *
 * Before the fix the allocation took the $100.00 charge's whole headroom and $100.00 of the primary, leaving the
 * appeal's slice no room on its own charge: once Stripe answered, its refund could not be recorded there and the row
 * stayed owed. Now the credit lands wholly on the primary, and the appeal's refund is recorded on the change charge.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable loopback PostgreSQL of the race harness
 * (`RUN_CONCURRENCY_RACE_TESTS=1`, `CONCURRENCY_RACE_DATABASE_URL`); `scripts/ci/realdb-files.mjs` puts it in a
 * `realdb-all` shard. It owns and cleans its own `race-alp1056-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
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
const PREFIX = "race-alp1056-";
const NAMES = historyNames(PREFIX);
/** The newer change payment's charge. */
const CHANGE_CENTS = 10_000;
/** The appeal's card refund, planned on the change charge and held at Stripe. */
const APPEAL_CENTS = 10_000;
/** The reduction taken as account credit. */
const CREDIT_CENTS = 20_000;
let prisma: PrismaClient;
const { cardBooking, refundGates, fileAppeal, putApproval, payment, refundsOwed } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1056 appeal");

/** A $400.00 card booking with a newer $100.00 change payment captured and recorded on its own charge. */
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

/** The reduction's credit as an edit door writes it: under `lock(1)` (the door's), then the owner's credit key. */
async function creditTheReduction(bookingId: string, paymentId: string, modificationId: string, { globalLock = true } = {}) {
  const { createBookingModificationCredit } = await import("@/lib/member-credit");
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.bookingModification.create({ data: { id: modificationId, bookingId, memberId: NAMES.officerId, modificationType: "DATE_CHANGE", previousData: {}, newData: {}, priceDiffCents: -CREDIT_CENTS } });
  return prisma.$transaction(async (tx) => {
    if (globalLock) await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await createBookingModificationCredit(NAMES.memberId, CREDIT_CENTS, bookingId, modificationId, undefined, tx, paymentId, journal);
  });
}

(RUN ? describe : describe.skip)("ALP-1056: an edit's account credit allocates past the cash open card refunds owe, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "edit credit card-plan hold-back (ALP-1056)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    // The door's capacity check needs a lodge capacity; the full-refund tier makes every cent of the cut returnable.
    await prisma.lodgeSettings.create({ data: { id: NAMES.lodgeId, lodgeId: NAMES.lodgeId, capacity: 20 } });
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
    await prisma.lodgeSettings.deleteMany({ where: { id: NAMES.lodgeId } });
    await cleanHistories(prisma, PREFIX);
  }

  /**
   * Runs `step` on a booking with a change charge while an approved $100.00 appeal's card refund, planned on that
   * charge, is held at Stripe; then lets the refund finish.
   */
  async function whileAppealRefundHeld(step: (booking: Awaited<ReturnType<typeof bookingWithChangeCharge>>) => Promise<void>) {
    const booking = await bookingWithChangeCharge();
    const appeal = await fileAppeal(booking.bookingId, "a", APPEAL_CENTS);
    const held = refundGates().hold(appeal);
    const approval = putApproval(appeal, APPEAL_CENTS);
    // An approval answered before it asks Stripe was refused: fail on its answer rather than wait for a call never made.
    await Promise.race([held.reached, approval.then((answer) => { throw new Error(`the appeal did not reach Stripe: ${JSON.stringify(answer)}`); })]);
    try {
      const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: booking.bookingId, type: "REFUND_BOOKING_MODIFICATION" }, select: { allocationPlan: true } });
      expect(row.allocationPlan).toEqual([{ paymentTransactionId: booking.changeId, amountCents: APPEAL_CENTS }]);
      expect(await refundsOwed(booking.bookingId)).toBe(APPEAL_CENTS);
      await step(booking);
    } finally {
      held.release();
    }
    expect((await approval).status).toBe(200);
    return booking;
  }

  /** After the appeal's refund: the credit on the primary, the appeal's refund on the change charge, nothing owed. */
  async function expectBothRecorded({ bookingId, paymentId, primaryId, changeId }: Awaited<ReturnType<typeof bookingWithChangeCharge>>) {
    expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: CREDIT_CENTS, [changeId]: APPEAL_CENTS });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: CREDIT_CENTS + APPEAL_CENTS });
    expect(await refundsOwed(bookingId)).toBe(0);
  }

  // MUTATION: hand the allocation the superseded hold-back alone (`readSupersededCaptureHeldBack`) and $100.00 of the
  // credit lands on the change charge: the appeal's refund then has no room there and the row stays owed.
  it("the credit writer: the credit lands on the primary, and the appeal's held refund is then recorded on the change charge", async () => {
    const booking = await whileAppealRefundHeld(async ({ bookingId, paymentId, primaryId, changeId }) => {
      await creditTheReduction(bookingId, paymentId, `${bookingId}-mod`);
      expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: CREDIT_CENTS, [changeId]: 0 });
    });
    await expectBothRecorded(booking);
  }, 300_000);

  it("the date-change door: a stay cut by $200.00 taken as account credit mints and allocates it on the primary alone", async () => {
    let edited: { accountCreditAmountCents?: number } | undefined;
    const booking = await whileAppealRefundHeld(async ({ bookingId, paymentId, primaryId, changeId }) => {
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
      edited = await modifyBookingDates({
        bookingId, actor: { id: NAMES.officerId, role: "ADMIN" }, ipAddress: "127.0.0.1",
        input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: "credit" },
      });
      expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: CREDIT_CENTS, [changeId]: 0 });
    });
    expect(edited).toMatchObject({ accountCreditAmountCents: CREDIT_CENTS });
    await expectBothRecorded(booking);
  }, 300_000);

  // ALP-1056 review (F1): an edit review's account credit past the free cash is refused in the completion's own
  // transaction, and the refusal, read there under the same locks (`accountCreditWriteRefusal`), names the open card
  // refund row that owes the cash, not "more than was ever captured". $450.00 asked; $400.00 is free.
  // MUTATION: hand `settlementWriteRefusal` no owed figure and the officer reads "more than was ever captured".
  it("a review's account credit past the free cash is refused naming the open card refund, and nothing is written", async () => {
    const { accountCreditWriteRefusal, REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE } = await import("@/lib/manual-refund-task-settlement-refusal");
    const { createBookingModificationCredit } = await import("@/lib/member-credit");
    const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
    const journal = await resolveBookingMoneyPostingContext();
    const booking = await whileAppealRefundHeld(async ({ bookingId, paymentId, primaryId, changeId }) => {
      const modificationId = `${bookingId}-review-mod`;
      await prisma.bookingModification.create({ data: { id: modificationId, bookingId, memberId: NAMES.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {} } });
      const refusal = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        try {
          await createBookingModificationCredit(NAMES.memberId, 45_000, bookingId, modificationId, undefined, tx, paymentId, journal);
        } catch (error) {
          throw await accountCreditWriteRefusal(tx, error, paymentId);
        }
      }).then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ status: 409, message: REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE });
      expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: 0, [changeId]: 0 });
      expect(await prisma.memberCredit.count({ where: { sourceBookingId: bookingId } })).toBe(0);
    });
    expect(await refundedByCharge(booking.paymentId)).toEqual({ [booking.primaryId]: 0, [booking.changeId]: APPEAL_CENTS });
    expect(await refundsOwed(booking.bookingId)).toBe(0);
  }, 300_000);

  it("the credit's allocation refuses without lock(1), and nothing is written", async () => {
    const { bookingId, paymentId, primaryId, changeId } = await bookingWithChangeCharge();
    const { GlobalLockNotHeldError } = await import("@/lib/global-lock-held");
    await expect(creditTheReduction(bookingId, paymentId, `${bookingId}-mod`, { globalLock: false })).rejects.toBeInstanceOf(GlobalLockNotHeldError);
    expect(await refundedByCharge(paymentId)).toEqual({ [primaryId]: 0, [changeId]: 0 });
    expect(await prisma.memberCredit.count({ where: { sourceBookingId: bookingId } })).toBe(0);
    expect(CARD_BOOKING_PAID_CENTS + CHANGE_CENTS).toBe(50_000);
  }, 300_000);
});
