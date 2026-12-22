/**
 * Real-PostgreSQL proof of ALP-1035 (`INV-PAY-117`, `INV-PAY-150`): an edit's refundable cash nets the card refunds
 * the payment still owes.
 *
 * An officer approves a $300.00 card refund appeal on a $400.00 card booking, and its Stripe call is held: the
 * approval has written its recovery row (ALP-921), and `refundedAmountCents` has not moved. The member then shortens
 * the stay by $200.00, at the full-refund tier, through the real date-change door (`modifyBookingDates`). Only $100.00
 * of the $400.00 is not already on its way back to the card.
 *
 * Before the fix the edit sized its refund off $400.00 (`refundableCashForModification` netted the superseded
 * hold-back alone). By card it promised $200.00, its plan, frozen past the appeal's owed cash (ALP-1033), came up
 * short, and the row was saved without a plan; by credit it minted $200.00. Either way $500.00 went back on $400.00.
 * Now the quote's read (lock-free, as the modify-quote route reads it) and the door's (under its `lock(1)`) both size
 * $100.00, the edit's card plan holds it whole, and once the appeal's refund is made the money returned is exactly
 * what was taken.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable loopback PostgreSQL of the race harness
 * (`RUN_CONCURRENCY_RACE_TESTS=1`, `CONCURRENCY_RACE_DATABASE_URL`); `scripts/ci/realdb-files.mjs` puts it in a
 * `realdb-all` shard. It owns and cleans its own `race-alp1035-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { noReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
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
const PREFIX = "race-alp1035-";
const NAMES = historyNames(PREFIX);
const PAID_CENTS = CARD_BOOKING_PAID_CENTS;
/** The appeal's card refund, held at Stripe. */
const APPEAL_CENTS = 30_000;
/** The edit's cut: the two-night stay to one night, $100.00 a guest-night. */
const CUT_CENTS = 20_000;
/** What is still free to return: the $400.00 less the $300.00 the appeal's row owes. */
const FREE_CENTS = PAID_CENTS - APPEAL_CENTS;
let prisma: PrismaClient;
const { cardBooking, doorRow, refundGates, fileAppeal, putApproval, payment, refundsOwed } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1035 appeal");

/** The booking's one card charge. */
const cardCharge = (bookingId: string) =>
  prisma.paymentTransaction.findFirstOrThrow({ where: { payment: { bookingId }, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });

/**
 * Runs `step` on a fresh card booking while an approved $300.00 appeal's card refund is held at Stripe, then lets the
 * refund finish. The approval's row is written and owes all $300.00 throughout `step`.
 */
async function whileAppealRefundHeld(step: (bookingId: string) => Promise<void>): Promise<string> {
  const bookingId = await cardBooking();
  const appeal = await fileAppeal(bookingId, "a", APPEAL_CENTS);
  const held = refundGates().hold(appeal);
  const approval = putApproval(appeal, APPEAL_CENTS);
  // An approval answered before it asks Stripe was refused: fail on its answer rather than wait for a call never made.
  await Promise.race([held.reached, approval.then((answer) => { throw new Error(`the appeal did not reach Stripe: ${JSON.stringify(answer)}`); })]);
  try {
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });
    expect(await refundsOwed(bookingId)).toBe(APPEAL_CENTS);
    await step(bookingId);
  } finally {
    held.release();
    expect((await approval).status).toBe(200);
  }
  return bookingId;
}

/** The edit's refundable cash as the modify-quote route reads it: the pooled client, no lock, advice. */
async function quotedCash(bookingId: string): Promise<number> {
  const { refundableCashForModification } = await import("@/lib/booking-modify-settlement-options");
  const paid = await prisma.payment.findUniqueOrThrow({ where: { bookingId } });
  return refundableCashForModification(prisma, paid as never, noReductionAgainstUnpaidAsk(-CUT_CENTS), { advice: true });
}

/** The date-change door shortening the stay to one night, settled `settlementMethod`. */
async function shortenStay(bookingId: string, settlementMethod: "card" | "credit") {
  const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
  return modifyBookingDates({
    bookingId, actor: { id: NAMES.officerId, role: "ADMIN" }, ipAddress: "127.0.0.1",
    input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod },
  });
}

(RUN ? describe : describe.skip)("ALP-1035: an edit's refundable cash nets the card refunds still owed, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "edit refundable card debt (ALP-1035)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    // The edit's capacity check needs a lodge capacity; the full-refund tier makes every cent of the cut returnable.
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

  // MUTATION: net only the superseded hold-back in `refundableCashForModification` and the quote reads $400.00, the
  // edit's row asks $200.00 and is saved without a plan.
  it("by card: the quote and the edit size $100.00, the edit's plan holds it whole, and $400.00 goes back in all", async () => {
    let edited: Awaited<ReturnType<typeof shortenStay>> | undefined;
    const bookingId = await whileAppealRefundHeld(async (id) => {
      expect(await quotedCash(id)).toBe(FREE_CENTS);
      edited = await shortenStay(id, "card");
    });
    expect(edited).toMatchObject({ refundAmountCents: FREE_CENTS, accountCreditAmountCents: 0 });
    const charge = await cardCharge(bookingId);
    expect(await doorRow(bookingId, { startsWith: "payment_recovery_modification_refund_" })).toMatchObject({
      status: "SUCCEEDED", amountCents: FREE_CENTS, allocationPlan: [{ paymentTransactionId: charge.id, amountCents: FREE_CENTS }],
    });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: PAID_CENTS });
    expect(await refundsOwed(bookingId)).toBe(0);
    // With every refund made the basis is the same as while the appeal's was owed: nothing.
    expect(await quotedCash(bookingId)).toBe(0);
  }, 300_000);

  it("by account credit: the edit mints $100.00, not the $200.00 cut, beside the $300.00 the appeal returns", async () => {
    let edited: Awaited<ReturnType<typeof shortenStay>> | undefined;
    const bookingId = await whileAppealRefundHeld(async (id) => {
      edited = await shortenStay(id, "credit");
    });
    expect(edited).toMatchObject({ refundAmountCents: 0, accountCreditAmountCents: FREE_CENTS });
    const minted = await prisma.memberCredit.aggregate({ where: { sourceBookingId: bookingId, amountCents: { gt: 0 } }, _sum: { amountCents: true } });
    expect(minted._sum.amountCents).toBe(FREE_CENTS);
    // The refunded total counts the credit's disposition beside the appeal's card refund: exactly what was taken.
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: PAID_CENTS });
    expect(await refundsOwed(bookingId)).toBe(0);
  }, 300_000);

  it("the quote reads the same $100.00 once the appeal's refund is made: the basis does not move when the row closes", async () => {
    const bookingId = await whileAppealRefundHeld(async (id) => {
      expect(await quotedCash(id)).toBe(FREE_CENTS);
    });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: APPEAL_CENTS });
    expect(await quotedCash(bookingId)).toBe(FREE_CENTS);
  }, 300_000);

  it("the door's own read refuses without lock(1), and under it reads $100.00", async () => {
    await whileAppealRefundHeld(async (id) => {
      const { refundableCashForModification } = await import("@/lib/booking-modify-settlement-options");
      const { GlobalLockNotHeldError } = await import("@/lib/global-lock-held");
      const paid = await prisma.payment.findUniqueOrThrow({ where: { bookingId: id } });
      const reduction = noReductionAgainstUnpaidAsk(-CUT_CENTS);
      await expect(prisma.$transaction((tx) => refundableCashForModification(tx, paid as never, reduction))).rejects.toBeInstanceOf(GlobalLockNotHeldError);
      expect(await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return refundableCashForModification(tx, paid as never, reduction);
      })).toBe(FREE_CENTS);
    });
  }, 300_000);
});
