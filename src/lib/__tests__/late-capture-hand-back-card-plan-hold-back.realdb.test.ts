/**
 * Real-PostgreSQL proof of #5997 (`INV-PAY-150`): a late capture's hand-back (#2700), marked paid back, allocates past
 * the cash an open card refund row still owes on its payment (`readCardPlanHeldBack`), as every other hand-back
 * completed under `lock(1)` has since ALP-1061, not past the superseded-capture hold-back alone.
 *
 * The booking was cancelled and kept its $200.00 primary charge as a fee; its $80.00 change payment was captured after
 * the cancel, and an officer is asked to hand that $80.00 back by hand. A fee appeal's card refund row on the same
 * payment is open and still owes $30.00 out of the late capture's own charge (newest charge first, the appeal's plan
 * landed there): its Stripe call has not been answered, so no `refundedAmountCents` has moved. The row is written
 * directly: the open row is the state under test. It is another obligation, not this capture's own refund: that one,
 * in flight, refuses the hand-back instead (#5997 review F2, `assertLateCaptureHandBackStillOwed`).
 *
 * Before the fix the completion took no `lock(1)`, so its allocation could not read what open card refund rows owe
 * (`readCardPlanHeldBack` refuses without that lock) and, newest charge first, took the late charge's whole $80.00. The
 * open row's $30.00 then had no room on its own charge: once Stripe answered, its refund was more than the charge had
 * left, and the row was left owed for a person (`INV-PAY-145`). Now the hand-back lands $50.00 on the late charge and
 * $30.00 on the primary, and the row's refund is recorded on the late charge.
 *
 * Every case runs on a typed `DELETED_BOOKING_LATE_CAPTURE` row and on a legacy row raised before `kind` existed (NULL
 * kind, found by its reason sentence, #4843).
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable loopback PostgreSQL of the race harness
 * (`RUN_CONCURRENCY_RACE_TESTS=1`, `CONCURRENCY_RACE_DATABASE_URL`); `scripts/ci/realdb-files.mjs` puts it in a
 * `realdb-all` shard. It owns and cleans its own `race-5997-` fixtures. No Stripe call is made: a hand-back sends
 * nothing, and the open row's refund is recorded as its `charge.refunded` sync would record it.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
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

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-5997-member";
const OFFICER_ID = "race-5997-officer";
const LODGE_ID = "race-5997-lodge";
const BOOKING_ID = "race-5997-booking";
const PAYMENT_ID = "race-5997-payment";
const PRIMARY_TX_ID = "race-5997-primary";
const LATE_TX_ID = "race-5997-late";
const TASK_ID = "race-5997-task";
const OPEN_ROW_ID = "race-5997-open-refund";
const PRIMARY_INTENT = "pi_race_5997_primary";
const LATE_INTENT = "pi_race_5997_late";
const NIGHT = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");
/** The cancellation's kept fee: captured, never refunded. */
const PRIMARY_CENTS = 20_000;
const LATE_CENTS = 8_000;
/** What the open card refund row still owes out of the late capture's charge. */
const OWED_CENTS = 3_000;

let prisma: PrismaClient;
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];
let resolveManualRefundTask: (typeof import("@/lib/manual-refund-task-resolution"))["resolveManualRefundTask"];
let recordStripeRefundsAgainstTransaction: (typeof import("@/lib/payment-transactions"))["recordStripeRefundsAgainstTransaction"];
let reasons: { cancelled: string; deleted: string };
let buildRefundRequestRefundRecoveryIdempotencyKey: (typeof import("@/lib/payment-recovery-keys"))["buildRefundRequestRefundRecoveryIdempotencyKey"];

/** #4843: the row as raised today, and as a #2700 row raised before `kind` existed. */
const TASK_VARIANTS = [
  { label: "a typed DELETED_BOOKING_LATE_CAPTURE row", kind: "DELETED_BOOKING_LATE_CAPTURE" as const, legacy: false },
  { label: "a legacy row with no kind (#4843)", kind: null, legacy: true },
];

(RUN ? describe : describe.skip)(
  "#5997: a late capture's hand-back marked paid back allocates past the cash an open card refund row owes, against PostgreSQL",
  { timeout: 60_000 },
  () => {
    async function deleteBookingRows() {
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { entityId: TASK_ID }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, BOOKING_ID, TASK_ID, LATE_TX_ID] } } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { OR: [{ bookingId: BOOKING_ID }, { paymentId: PAYMENT_ID }] } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
    }

    async function deleteFixtures() {
      await deleteBookingRows();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    /** The officer's "paid back by hand", through the whole completion door. */
    function handBack() {
      return resolveManualRefundTask(
        {
          taskId: TASK_ID,
          resolution: "completed",
          note: "paid back by bank transfer (#5997 proof)",
          actingMemberId: OFFICER_ID,
          confirmedAmountCents: null,
          direction: "REFUND_TO_MEMBER",
          recordedNightPrices: null,
        },
        CLUB_FORMAT_TEST,
      );
    }

    /** Each charge's refunded cents. */
    async function refundedByCharge() {
      const rows = await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, select: { id: true, refundedAmountCents: true } });
      return Object.fromEntries(rows.map((row) => [row.id, row.refundedAmountCents]));
    }

    /** A fee appeal's card refund row, open and unanswered, that owes `OWED_CENTS` out of the late capture's own charge. */
    async function openCardRefundRowOnLateCharge() {
      await prisma.paymentRecoveryOperation.create({
        data: {
          id: OPEN_ROW_ID,
          type: "REFUND_BOOKING_MODIFICATION",
          status: "PENDING",
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: LATE_INTENT,
          amountCents: OWED_CENTS,
          allocationPlan: [{ paymentTransactionId: LATE_TX_ID, amountCents: OWED_CENTS }],
          // An approved fee appeal's row, by its real key (`buildRefundRequestRefundRecoveryIdempotencyKey`).
          idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey("race-5997-appeal"),
          createdAt: new Date("2026-06-20T00:00:00.000Z"),
        },
      });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "late-capture hand-back card-plan hold-back (#5997)");
      ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
      ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));
      ({ resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution"));
      ({ recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions"));
      ({ buildRefundRequestRefundRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys"));
      // The REAL builders: the frozen reason sentence is the key the hand-back finds its capture by.
      const { cancelledBookingModificationRefundReason, deletedBookingModificationRefundReason } = await import("@/lib/deleted-booking-modification-payment");
      reasons = { cancelled: cancelledBookingModificationRefundReason(LATE_INTENT), deleted: deletedBookingModificationRefundReason(LATE_INTENT) };

      await deleteFixtures();
      for (const id of [MEMBER_ID, OFFICER_ID]) {
        await prisma.member.create({
          data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Hand", lastName: "Back", ageTier: "ADULT" },
        });
      }
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5997 Lodge", slug: "race-5997" } });
    }, 120_000);

    beforeEach(async () => {
      resetStripeRaceHooks();
      // A hand-back sends nothing to Stripe.
      stripeRaceHooks.refund = async () => {
        throw new Error("a #2700 hand-back never asks Stripe for a refund");
      };
      await deleteBookingRows();
      await prisma.booking.create({
        data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "CANCELLED", totalPriceCents: PRIMARY_CENTS, finalPriceCents: PRIMARY_CENTS },
      });
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PRIMARY_CENTS + LATE_CENTS, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: PRIMARY_INTENT },
      });
      await prisma.paymentTransaction.createMany({
        data: [
          { id: PRIMARY_TX_ID, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: PRIMARY_INTENT, amountCents: PRIMARY_CENTS, status: "SUCCEEDED", createdAt: new Date("2026-05-01T00:00:00.000Z") },
          { id: LATE_TX_ID, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: LATE_INTENT, amountCents: LATE_CENTS, status: "SUCCEEDED", createdAt: new Date("2026-06-01T00:00:00.000Z") },
        ],
      });
    });

    afterAll(async () => {
      resetStripeRaceHooks();
      if (prisma) await deleteFixtures();
    }, 120_000);

    describe.each(TASK_VARIANTS)("$label", (variant) => {
      beforeEach(async () => {
        if (variant.legacy) await prisma.booking.update({ where: { id: BOOKING_ID }, data: { deletedAt: new Date("2026-06-15T00:00:00.000Z") } });
        await prisma.manualRefundTask.create({
          data: { id: TASK_ID, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: variant.kind, status: "OPEN", amountCents: LATE_CENTS, raisedAmountCents: LATE_CENTS, reason: variant.legacy ? reasons.deleted : reasons.cancelled },
        });
      });

      it("control: with no open card refund row, the hand-back lands on the late capture's own charge", async () => {
        await handBack();

        expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: TASK_ID } })).toMatchObject({ status: "COMPLETED" });
        expect(await refundedByCharge()).toEqual({ [PRIMARY_TX_ID]: 0, [LATE_TX_ID]: LATE_CENTS });
      });

      // MUTATION: drop `isLateCaptureHandBackTask(head)` from `holdsGlobalLock` in `resolveManualRefundTask`, or pass
      // `false` as `readHandBackAllocationHeldBack`'s last argument there, and the hand-back takes the late charge's
      // whole $80.00: the open row's refund then finds no room on its charge.
      it("leaves the open row's owed cash on the late charge alone, and that refund is then recorded there", async () => {
        await openCardRefundRowOnLateCharge();

        await handBack();

        expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: TASK_ID } })).toMatchObject({ status: "COMPLETED" });
        expect(await refundedByCharge()).toEqual({ [PRIMARY_TX_ID]: OWED_CENTS, [LATE_TX_ID]: LATE_CENTS - OWED_CENTS });

        // Stripe answers the open row: its refund is recorded on the late charge, which still has the room for it.
        // Undated, so it counts as made since the refund ledger started (`predatesRefundLedger`), whatever day the
        // race database was migrated on.
        await recordStripeRefundsAgainstTransaction({
          paymentId: PAYMENT_ID,
          paymentTransactionId: LATE_TX_ID,
          refunds: [{ id: "re_race_5997_open_row", amount: OWED_CENTS, currency: "nzd", status: "succeeded", reason: null, charge: "ch_race_5997_late", payment_intent: LATE_INTENT }] as never,
          fallbackPaymentIntentId: LATE_INTENT,
        });
        expect(await refundedByCharge()).toEqual({ [PRIMARY_TX_ID]: OWED_CENTS, [LATE_TX_ID]: LATE_CENTS });
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true } })).refundedAmountCents).toBe(LATE_CENTS + OWED_CENTS);
      });
    });
  },
);
