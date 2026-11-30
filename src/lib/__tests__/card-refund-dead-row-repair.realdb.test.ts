/**
 * Real-PostgreSQL proof of #5268 (`INV-PAY-166`): the developer's repair of a
 * dead card refund no Stuck States button can settle
 * (`card-refund-dead-row-repair.ts`), through the real locks, the real owed
 * figure and the real "Paid another way" close.
 *
 * - Procedure A lowers a superseded payment's refund to what its charge still
 *   holds; the close that was refused then records exactly that, in the
 *   booking ledger and in Xero, and card refunds plus the bank payment never
 *   add up to more than the charge took.
 * - A refuses a gap Stripe and the app do not both explain.
 * - Procedure B closes a row that owes nothing, and refuses while anything is
 *   owed, a Stripe refund is matched, Stripe and the app disagree, or the Xero
 *   dry run has a finding.
 * - Procedure C, and every dry run and refusal, writes nothing.
 * - A second apply writes nothing.
 * No procedure asks Stripe for a refund, posts to the ledger or queues Xero.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it owns and cleans its own
 * `race-5268-` fixtures. Stripe is the harness's one shared double.
 */
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-5268-member";
const LODGE_ID = "race-5268-lodge";
const BOOKING_ID = "race-5268-booking";
const PAYMENT_ID = "race-5268-payment";
const PRIMARY_TXN = "race-5268-txn-primary";
const SUPERSEDED_TXN = "race-5268-txn-superseded";
const PRIMARY_INTENT = "pi_race_5268_primary";
const SUPERSEDED_INTENT = "pi_race_5268_superseded";
const OTHER_DOOR_REFUND = "re_race_5268_other_door";
const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-03T00:00:00.000Z");
const PRIMARY_CENTS = 13_000;
const SUPERSEDED_CENTS = 6_500;
const OTHER_DOOR_CENTS = 2_000;
const HELD_CENTS = SUPERSEDED_CENTS - OTHER_DOOR_CENTS;
const NOTE = "Checked in the Stripe dashboard with the treasurer";

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
const LOWERED = "booking-payment.card-refund.developer-repair-owed-lowered";
const CLOSED = "booking-payment.card-refund.developer-repair-closed";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let repairDeadCardRefund: (typeof import("@/lib/card-refund-dead-row-repair"))["repairDeadCardRefund"];
let givenUpCardRefundsOfBooking: (typeof import("@/lib/card-refund-dead-row-repair"))["givenUpCardRefundsOfBooking"];
let copy: typeof import("@/lib/card-refund-repair-copy");
let recordStripeRefundsAgainstTransaction: (typeof import("@/lib/payment-transactions"))["recordStripeRefundsAgainstTransaction"];
let listDeadCardRefunds: (typeof import("@/lib/card-refund-paid-another-way"))["listDeadCardRefunds"];
let closeCardRefundPaidAnotherWay: (typeof import("@/lib/card-refund-paid-another-way"))["closeCardRefundPaidAnotherWay"];
let keys: typeof import("@/lib/payment-recovery-keys");
let MAX_PAYMENT_RECOVERY_ATTEMPTS: number;
let harnessRole: { restore: () => void } | undefined;
/** Whole seconds after the refund ledger and the failed-later cutoff arrived on this database: when the row was raised. */
let raisedSeconds = 0;

(RUN ? describe : describe.skip)(
  "the developer's repair of a dead card refund no button can settle - real PostgreSQL (#5268)",
  { timeout: 60_000 },
  () => {
    /** Every Stripe refund anything asked for. The repair must ask for none. */
    let asked: number[] = [];
    /** What Stripe lists on the superseded charge. */
    let onStripe: Stripe.Refund[] = [];
    let operationId = "";

    async function deleteBookingRows() {
      await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });
      const operations = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
      await prisma.auditLog.deleteMany({
        where: {
          OR: [
            { targetId: { in: [BOOKING_ID, PAYMENT_ID] } },
            { entityId: { in: [BOOKING_ID, PAYMENT_ID, ...operations.map((row) => row.id)] } },
          ],
        },
      });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } });
      await releaseBookingFinancialHistoryForTeardown(prisma, [BOOKING_ID]);
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.updateMany({ where: { id: PAYMENT_ID }, data: { settledByTransactionId: null } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
    }

    async function deleteFixtures() {
      await deleteBookingRows();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    /** A paid, invoiced booking whose superseded ask was captured anyway; its refund, with no stored plan, given up on. */
    async function seedDeadSupersededRefund(): Promise<string> {
      await prisma.booking.create({
        data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "PAID", totalPriceCents: PRIMARY_CENTS, finalPriceCents: PRIMARY_CENTS },
      });
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, source: "STRIPE", status: "SUCCEEDED", xeroInvoiceId: "inv_race_5268" },
      });
      await prisma.paymentTransaction.create({
        data: { id: PRIMARY_TXN, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: PRIMARY_INTENT, amountCents: PRIMARY_CENTS, status: "SUCCEEDED" },
      });
      await prisma.paymentTransaction.create({
        data: { id: SUPERSEDED_TXN, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: SUPERSEDED_INTENT, amountCents: SUPERSEDED_CENTS, status: "SUCCEEDED" },
      });
      const row = await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_SUPERSEDED_PAYMENT",
          status: "FAILED",
          attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentTransactionId: SUPERSEDED_TXN,
          paymentIntentId: SUPERSEDED_INTENT,
          amountCents: SUPERSEDED_CENTS,
          idempotencyKey: keys.buildSupersededPaymentRefundRecoveryIdempotencyKey(SUPERSEDED_TXN, SUPERSEDED_INTENT),
          nextRetryAt: null,
          lastError: "Your card does not support this type of refund.",
          createdAt: new Date(raisedSeconds * 1000),
        },
      });
      return row.id;
    }

    /** A card refund another door made on the superseded charge. */
    const stripeRefund = (id: string, cents: number, status: string, createdSeconds: number) =>
      ({
        id,
        object: "refund",
        amount: cents,
        currency: "nzd",
        status,
        reason: "requested_by_customer",
        created: createdSeconds,
        charge: "ch_race_5268_superseded",
        payment_intent: SUPERSEDED_INTENT,
        metadata: keys.buildBookingModificationRefundMetadata(BOOKING_ID, "date_change_price_decrease"),
      }) as unknown as Stripe.Refund;

    /** Recorded by the ledger writer `charge.refunded` and the doors share, and listed by Stripe. */
    async function recordOnCharge(refund: Stripe.Refund) {
      await recordStripeRefundsAgainstTransaction({
        paymentId: PAYMENT_ID,
        paymentTransactionId: SUPERSEDED_TXN,
        refunds: [refund] as never,
        fallbackPaymentIntentId: SUPERSEDED_INTENT,
      });
      onStripe = [...onStripe.filter((each) => each.id !== refund.id), refund];
    }

    /** The issue's state: part of the superseded charge went back by another door before its refund was raised. */
    const seedGap = (cents = OTHER_DOOR_CENTS) => recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, cents, "succeeded", raisedSeconds - 60));

    const rowNow = (id = operationId) => prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id } });
    const repairAudits = () =>
      prisma.auditLog.findMany({ where: { entityId: operationId, action: { in: [LOWERED, CLOSED] } }, orderBy: { createdAt: "asc" }, select: { action: true, details: true, category: true, severity: true } });
    const repair = (procedure: "A" | "B" | "C", apply = false, xero: string[] = []) =>
      repairDeadCardRefund({ operationId, procedure, apply, note: apply ? NOTE : null, dependencies: { readXeroFindings: async () => xero } });
    const bankClose = (cents: number) =>
      closeCardRefundPaidAnotherWay({ operationId, amountCents: cents, expectedOwedCents: cents, paidBack: "full", note: "Bank transfer", actingMemberId: MEMBER_ID });

    /** Nothing a settlement or a refund writes: no bank record, no ledger line, no Xero row, no Stripe request. */
    async function expectNoMoneyMoved(refundedCents: number) {
      expect(asked).toEqual([]);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
      expect(await prisma.bookingLedgerLine.count({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } })).toBe(0);
      expect(await prisma.xeroSyncOperation.count({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } })).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(refundedCents);
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: SUPERSEDED_TXN } })).refundedAmountCents).toBe(refundedCents);
    }

    /** Refused or reported: the row exactly as it was, and no repair audit row. */
    async function expectUnwritten(before: Awaited<ReturnType<typeof rowNow>>) {
      expect(await rowNow()).toEqual(before);
      expect(await repairAudits()).toEqual([]);
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#5268 dead card refund repair");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      harnessRole = declareEnvironmentRoleForSuite("non-production");
      ({ repairDeadCardRefund, givenUpCardRefundsOfBooking } = await import("@/lib/card-refund-dead-row-repair"));
      copy = await import("@/lib/card-refund-repair-copy");
      ({ recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions"));
      ({ listDeadCardRefunds, closeCardRefundPaidAnotherWay } = await import("@/lib/card-refund-paid-another-way"));
      keys = await import("@/lib/payment-recovery-keys");
      ({ MAX_PAYMENT_RECOVERY_ATTEMPTS } = await import("@/lib/payment-recovery-constants"));

      // Refunds made on this install since the refund ledger and the failed-later cutoff arrived. Read, never rewritten.
      const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
        SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
      if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
        throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
      }
      raisedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 7_200;

      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Ada", lastName: "Proof", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5268 Lodge", slug: "race-5268" } });
    }, 60_000);

    beforeEach(async () => {
      await deleteBookingRows();
      resetStripeRaceHooks();
      asked = [];
      onStripe = [];
      stripeRaceHooks.refund = async (args) => {
        asked.push(args.amountCents);
        throw new Error("The repair must never ask Stripe for a refund.");
      };
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);
      operationId = await seedDeadSupersededRefund();
    });

    afterEach(() => {
      resetStripeRaceHooks();
    });

    afterAll(async () => {
      try {
        resetStripeRaceHooks();
        if (typeof prisma !== "undefined") await deleteFixtures();
      } finally {
        harnessRole?.restore();
      }
    });

    it("procedure A lowers the refund to what its charge holds, Paid another way then closes it with matching ledger and Xero amounts, and the member is never paid more than the charge took", async () => {
      await seedGap();
      // The state: the close is refused, and its refusal names procedure A.
      const stuck = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(stuck).toMatchObject({ owedCents: SUPERSEDED_CENTS, paidAnotherWayRefusal: null });
      // The screen names the booking; the developer finds the refund's id from it.
      expect(await givenUpCardRefundsOfBooking(stuck?.bookingId ?? "")).toEqual([
        expect.objectContaining({ operationId, type: "REFUND_SUPERSEDED_PAYMENT", amountCents: SUPERSEDED_CENTS }),
      ]);
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409, message: copy.SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL });
      const before = await rowNow();

      // Dry run first: it says what it would write, and writes nothing.
      const dryRun = await repair("A");
      expect(dryRun).toMatchObject({
        mode: "dry-run",
        outcome: "would-write",
        change: { kind: "owed-lowered", fromAmountCents: SUPERSEDED_CENTS, toAmountCents: HELD_CENTS, gapCents: OTHER_DOOR_CENTS, explainedByStripeRefundIds: [OTHER_DOOR_REFUND] },
        owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: SUPERSEDED_CENTS },
      });
      await expectUnwritten(before);

      const applied = await repair("A", true);
      expect(applied).toMatchObject({ mode: "apply", outcome: "written", change: { kind: "owed-lowered", toAmountCents: HELD_CENTS } });
      expect(applied.next).toContain("Paid another way");
      // What A cannot decide is said, not left out: the money already back may have been another debt's.
      expect(applied.next).toContain("the member is still owed that much");
      // Only the amount moved: the row is still given up on, on the same plan and error.
      expect(await rowNow()).toEqual({ ...before, amountCents: HELD_CENTS, updatedAt: expect.any(Date) });
      expect(await repairAudits()).toEqual([{ action: LOWERED, details: NOTE, category: "payment", severity: "critical" }]);
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);

      // A second apply finds nothing to write.
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do", change: null });
      expect((await rowNow()).amountCents).toBe(HELD_CENTS);
      expect(await repairAudits()).toHaveLength(1);

      // The button that was refused now closes it, for exactly what the charge held.
      const listed = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(listed).toMatchObject({ owedCents: HELD_CENTS, paidAnotherWayRefusal: null });
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409 });
      const closed = await bankClose(HELD_CENTS);
      expect(closed).toMatchObject({ amountCents: HELD_CENTS, owedCents: HELD_CENTS });
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", amountCents: HELD_CENTS });
      const records = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID } });
      expect(records.map((record) => record.amountCents)).toEqual([HELD_CENTS]);
      const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } });
      expect(lines.map((line) => line.amountCents)).toEqual([-HELD_CENTS]);
      // Xero is told the bank amount, never the row's first amount.
      const xero = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      const xeroAmounts = xero.flatMap((row) => {
        const cents = (row.requestPayload as { refundAmountCents?: number } | null)?.refundAmountCents;
        return cents === undefined ? [] : [cents];
      });
      expect(closed.xeroQueued).not.toBe("none");
      expect(xeroAmounts).toEqual([HELD_CENTS]);
      expect(xero.map((row) => (row.requestPayload as { refundMethod?: string } | null)?.refundMethod)).toEqual(["internet-banking"]);

      // Paid twice? Card refunds on the charge plus the bank payment are exactly what the charge took.
      const cardCents = (await prisma.paymentRefund.findMany({ where: { paymentTransactionId: SUPERSEDED_TXN } })).reduce((sum, refund) => sum + refund.amountCents, 0);
      expect(cardCents + records.reduce((sum, record) => sum + (record.amountCents ?? 0), 0)).toBe(SUPERSEDED_CENTS);
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: SUPERSEDED_TXN } })).refundedAmountCents).toBe(SUPERSEDED_CENTS);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(SUPERSEDED_CENTS);
      expect(asked).toEqual([]);
      // Nothing is left to repair or close.
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repair("B", true)).toMatchObject({ outcome: "nothing-to-do" });
    });

    it("procedure A refuses a gap Stripe and the app do not both explain, and writes nothing", async () => {
      await seedGap();
      const before = await rowNow();

      // Stripe holds a refund on the charge the app has not recorded.
      const recorded = onStripe;
      onStripe = [...recorded, stripeRefund("re_race_5268_unrecorded", 1_000, "succeeded", raisedSeconds - 30)];
      const unrecorded = await repair("A", true);
      expect(unrecorded.outcome).toBe("refused");
      expect(unrecorded.messages.join(" ")).toContain("re_race_5268_unrecorded");
      expect(unrecorded.messages.join(" ")).toContain("the app has not recorded it");
      await expectUnwritten(before);

      // Stripe says the refund the app counts did not go back.
      onStripe = [stripeRefund(OTHER_DOOR_REFUND, OTHER_DOOR_CENTS, "failed", raisedSeconds - 60)];
      const notHeld = await repair("A", true);
      expect(notHeld.outcome).toBe("refused");
      expect(notHeld.messages.join(" ")).toContain("Stripe does not hold it as a refund that went back");
      await expectUnwritten(before);

      // Stripe cannot be read.
      stripeRaceHooks.listRefunds = async () => {
        throw new Error("Stripe is down");
      };
      const unreadable = await repair("A", true);
      expect(unreadable.outcome).toBe("refused");
      expect(unreadable.messages.join(" ")).toContain("could not be read");
      await expectUnwritten(before);
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);
      onStripe = recorded;

      // Part of the charge went back another way than the card: the refunded total is more than its card refunds.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: OTHER_DOOR_CENTS + 500 } });
      const byHand = await repair("A", true);
      expect(byHand.outcome).toBe("refused");
      expect(byHand.messages.join(" ")).toContain("went back another way than the card");
      await expectUnwritten(before);
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: OTHER_DOOR_CENTS } });

      // A stored plan is never edited: its Stripe keys are built from its amounts.
      await prisma.paymentRecoveryOperation.update({
        where: { id: operationId },
        data: { allocationPlan: [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: SUPERSEDED_CENTS }] },
      });
      const planned = await rowNow();
      const stored = await repair("A", true);
      expect(stored.outcome).toBe("refused");
      expect(stored.messages.join(" ")).toContain("stored plan");
      await expectUnwritten(planned);
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure A refuses a row it was not written for: another kind of refund, another card payment, more than the charge took, a short payment, or a refund that failed later", async () => {
      await seedGap();
      const before = await rowNow();
      const refusal = async (expected: string, unchanged = before) => {
        const report = await repair("A", true);
        expect(report.outcome).toBe("refused");
        expect(report.messages.join(" ")).toContain(expected);
        expect(report.change).toBeNull();
        expect(await rowNow()).toEqual(unchanged);
        expect(await repairAudits()).toEqual([]);
      };
      const restore = () => prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { type: before.type, amountCents: before.amountCents, updatedAt: before.updatedAt } });

      // The row asks for more than its charge ever took.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { amountCents: SUPERSEDED_CENTS + 500 } });
      await refusal("more than the 65.00 its charge took", await rowNow());
      await restore();

      // Not a superseded payment's refund.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { type: "REFUND_BOOKING_MODIFICATION" } });
      await refusal("only for a superseded payment's refund", await rowNow());
      await restore();

      // The charge on the row's payment is not the card payment the row names.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { stripePaymentIntentId: "pi_race_5268_renamed" } });
      await refusal("is not the card payment the refund names");
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { stripePaymentIntentId: SUPERSEDED_INTENT } });

      // The payment as a whole holds less than the charge does: lowering the row would still not let the close through.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + SUPERSEDED_CENTS - HELD_CENTS + 1_000 } });
      await refusal("would not leave it owing exactly what its charge holds");
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: OTHER_DOOR_CENTS } });

      // Another refund on the charge failed later and has still to go back to the card.
      const failedLaterKey = keys.buildCardRefundFailedLaterRecoveryKey("re_race_5268_failed_later");
      await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_BOOKING_MODIFICATION",
          status: "PENDING",
          attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: SUPERSEDED_INTENT,
          amountCents: 500,
          idempotencyKey: failedLaterKey,
          stripeKeyPrefix: failedLaterKey,
          allocationPlan: [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: 500 }],
          nextRetryAt: new Date(raisedSeconds * 1000),
          createdAt: new Date((raisedSeconds + 10) * 1000),
        },
      });
      await refusal("failed later and has not gone back to the card yet");
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure A leaves a row alone whose charge is not what stops the close: the payment is short, not the charge", async () => {
      // Nothing went back on the superseded charge; the payment's refunded total says most of it is gone.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + 2_000 } });
      const before = await rowNow();
      const report = await repair("A", true);
      expect(report.outcome).toBe("refused");
      expect(report.messages.join(" ")).toContain("the charge is not what stops Paid another way");
      expect(report.messages.join(" ")).toContain("45.00 reads as owed");
      await expectUnwritten(before);
    });

    it("a charge that holds nothing: procedure A lowers the refund to nothing, then procedure B closes it; a second apply of either writes nothing", async () => {
      await seedGap(SUPERSEDED_CENTS);
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409 });

      // B first is refused: the row still reads as owed.
      const tooSoon = await repair("B", true);
      expect(tooSoon.outcome).toBe("refused");
      expect(tooSoon.messages.join(" ")).toContain("still owed");

      const lowered = await repair("A", true);
      expect(lowered).toMatchObject({ outcome: "written", change: { kind: "owed-lowered", fromAmountCents: SUPERSEDED_CENTS, toAmountCents: 0, gapCents: SUPERSEDED_CENTS } });
      expect(lowered.next).toContain(copy.deadCardRefundRepairPointer("B"));
      // Nothing is owed and no Stripe refund is matched to it: Stuck States no longer lists it, and no button closes it.
      expect((await listDeadCardRefunds()).find((row) => row.operationId === operationId)).toBeUndefined();
      const open = await rowNow();
      expect(open).toMatchObject({ status: "FAILED", amountCents: 0 });

      expect(await repair("B")).toMatchObject({ mode: "dry-run", outcome: "would-write", change: { kind: "closed" } });
      expect(await rowNow()).toEqual(open);

      expect(await repair("B", true)).toMatchObject({ outcome: "written", change: { kind: "closed" } });
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", lastError: copy.DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, nextRetryAt: null, amountCents: 0 });
      expect((await rowNow()).succeededAt).not.toBeNull();
      expect((await repairAudits()).map((row) => row.action)).toEqual([LOWERED, CLOSED]);

      expect(await repair("B", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repairAudits()).toHaveLength(2);
      // The member has the charge back once, by card; nothing else was recorded.
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("procedure B refuses while Stripe and the app disagree, the Xero dry run has a finding, or a Stripe refund is matched to the row", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written" });
      const before = await rowNow();
      const audits = await repairAudits();
      const expectStillOpen = async () => {
        expect(await rowNow()).toEqual(before);
        expect(await repairAudits()).toEqual(audits);
      };

      const xero = await repair("B", true, ["CANCELLED_BOOKING_OPEN_INVOICE (critical): a refund credit note is missing."]);
      expect(xero.outcome).toBe("refused");
      expect(xero.messages.join(" ")).toContain("Xero dry run: CANCELLED_BOOKING_OPEN_INVOICE");
      await expectStillOpen();

      // A refund on the booking's other charge that the app has not recorded.
      stripeRaceHooks.listRefunds = async (intentId) =>
        intentId === SUPERSEDED_INTENT ? onStripe : [{ ...stripeRefund("re_race_5268_primary_unrecorded", 700, "succeeded", raisedSeconds + 5), payment_intent: PRIMARY_INTENT } as Stripe.Refund];
      const stripe = await repair("B", true);
      expect(stripe.outcome).toBe("refused");
      expect(stripe.messages.join(" ")).toContain("re_race_5268_primary_unrecorded");
      await expectStillOpen();

      stripeRaceHooks.listRefunds = async () => {
        throw new Error("Stripe is down");
      };
      const unreadable = await repair("B", true);
      expect(unreadable.outcome).toBe("refused");
      expect(unreadable.messages.join(" ")).toContain("could not be read");
      await expectStillOpen();
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);

      // The Xero dry run itself fails: not read is not agreed.
      const unread = await repairDeadCardRefund({
        operationId,
        procedure: "B",
        apply: true,
        note: NOTE,
        dependencies: { readXeroFindings: async () => Promise.reject(new Error("Xero is not connected")) },
      });
      expect(unread.outcome).toBe("refused");
      expect(unread.messages.join(" ")).toContain("The Xero dry run could not be read (Xero is not connected)");
      await expectStillOpen();

      // The charge's refunded total is behind the card refunds recorded on it.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: SUPERSEDED_CENTS - 500 } });
      const behind = await repair("B", true);
      expect(behind.outcome).toBe("refused");
      expect(behind.messages.join(" ")).toContain("reads 60.00 refunded, less than the 65.00 of card refunds recorded on it");
      await expectStillOpen();
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: SUPERSEDED_CENTS } });

      // A card refund recorded on the payment against no charge cannot be checked with Stripe.
      await prisma.paymentRefund.create({
        data: { paymentId: PAYMENT_ID, paymentTransactionId: null, stripeRefundId: "re_race_5268_unplaced", amountCents: 100, currency: "nzd", status: "succeeded" },
      });
      const unplaced = await repair("B", true);
      expect(unplaced.outcome).toBe("refused");
      expect(unplaced.messages.join(" ")).toContain("re_race_5268_unplaced is recorded on this payment against no charge");
      await expectStillOpen();
      await prisma.paymentRefund.deleteMany({ where: { stripeRefundId: "re_race_5268_unplaced" } });

      // With every disagreement gone, the same row closes: the refusals above were the checks, not the fixture.
      expect(await repair("B", true)).toMatchObject({ outcome: "written", change: { kind: "closed" } });
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("procedure B refuses a row that reads as nothing owed only because money owed back by hand is counted first", async () => {
      // An open hand-back for everything the payment holds: the card refund's own 65.00 is still unsent.
      await prisma.manualRefundTask.create({
        data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, reason: "Owed back by hand (race proof)" },
      });
      const before = await rowNow();
      const report = await repair("B", true);
      expect(report).toMatchObject({ outcome: "refused", owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: 0 } });
      expect(report.messages.join(" ")).toContain("only because money owed back by hand on the booking is counted first");
      await expectUnwritten(before);
    });

    it("procedure B refuses a row with its own amount unsent whose payment reads as holding nothing while a charge still holds money", async () => {
      // The payment's refunded total has drifted above its charges': the payment reads $0 held, the superseded charge still holds 65.00.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + SUPERSEDED_CENTS } });
      const before = await rowNow();
      const report = await repair("B", true);
      expect(report).toMatchObject({ outcome: "refused", owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: 0 } });
      expect(report.messages.join(" ")).toContain(`charge ${SUPERSEDED_TXN} holds 65.00`);
      await expectUnwritten(before);
    });

    it("a row a Stripe refund is matched to is the button's, not the repair's: A has nothing to lower and B refuses", async () => {
      // The whole charge went back by another door AFTER the refund was raised: the owed figure gives it to this row.
      await recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, SUPERSEDED_CENTS, "succeeded", raisedSeconds + 60));
      const before = await rowNow();
      const listed = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(listed).toMatchObject({ owedCents: 0, laterStripeRefunds: [expect.objectContaining({ stripeRefundId: OTHER_DOOR_REFUND })] });

      const lower = await repair("A", true);
      expect(lower).toMatchObject({ outcome: "nothing-to-do" });
      expect(lower.next).toContain("Nothing left owed");
      const close = await repair("B", true);
      expect(close.outcome).toBe("refused");
      expect(close.messages.join(" ")).toContain("Nothing left owed");
      await expectUnwritten(before);
    });

    it("procedure C only reports: it never writes, whatever the row, and takes no --apply", async () => {
      await seedGap();
      const before = await rowNow();
      const report = await repair("C");
      expect(report).toMatchObject({
        outcome: "report-only",
        change: null,
        row: { kind: "charge-backed", givenUp: true, amountCents: SUPERSEDED_CENTS, hasStoredPlan: false },
        owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: SUPERSEDED_CENTS },
      });
      expect(report.charges.find((charge) => charge.paymentTransactionId === SUPERSEDED_TXN)).toMatchObject({
        heldCents: HELD_CENTS,
        appRefunds: [{ stripeRefundId: OTHER_DOOR_REFUND, amountCents: OTHER_DOOR_CENTS }],
        stripeRefunds: [{ stripeRefundId: OTHER_DOOR_REFUND, amountCents: OTHER_DOOR_CENTS }],
        differences: [],
      });
      expect(report.messages.join(" ")).toContain("Procedure A would: Lower this refund from 65.00 to 45.00");
      expect(report.messages.join(" ")).toContain("Procedure B (before its Xero dry run) would refuse");
      await expectUnwritten(before);
      await expect(repairDeadCardRefund({ operationId, procedure: "C", apply: true, note: NOTE })).rejects.toThrow(/only reports/);
      // An apply with no reason given is not run.
      await expect(repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: "  " })).rejects.toThrow(/--note is required/);
      await expectUnwritten(before);

      // A row that is not given up on is reported and not written by A or B.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: "PENDING", attempts: 0, nextRetryAt: new Date(0) } });
      const retrying = await rowNow();
      expect((await repair("C")).messages.join(" ")).toContain("has not been given up on");
      expect(await repair("A", true)).toMatchObject({ outcome: "refused" });
      expect(await repair("B", true)).toMatchObject({ outcome: "refused" });
      await expectUnwritten(retrying);
      expect(await repairDeadCardRefund({ operationId: "race-5268-no-such-row", procedure: "C" })).toMatchObject({ outcome: "refused", messages: ["Card refund not found."] });
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure B reads the booking's real Xero dry run where none is handed in, and a finding there keeps the row open", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written" });
      const before = await rowNow();
      // The fixture's payment names a Xero invoice the app holds no link for: the dry run's own finding, not a handed-in one.
      const real = await repairDeadCardRefund({ operationId, procedure: "B", apply: true, note: NOTE });
      expect(real).toMatchObject({ mode: "apply", outcome: "refused", change: null });
      expect(real.messages.join(" ")).not.toContain("could not be read");
      expect(real.messages.join(" ")).toContain("Xero dry run: XERO_LINK_MISMATCH (warning)");
      expect(await rowNow()).toEqual(before);
      expect((await repairAudits()).map((row) => row.action)).toEqual([LOWERED]);
      // The dry run itself wrote nothing to the Xero queue.
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });
  },
);
