/**
 * ALP-1200 (`INV-PAY-118`): what a refund appeal says was refunded once its card refund is CLOSED, on real PostgreSQL
 * through the app's own doors, and what the ledger census makes of it.
 *
 * A closed row says there is nothing more to send, not that it was paid. Each sequence is driven with its twin that
 * really was paid, in exact cents:
 *
 * - "Paid another way" in full for the $10.00 the payment still held, on a $50.00 appeal: $10.00 refunded, $40.00 with
 *   no refund on record. Twin: the payment held it all, and all $50.00 was paid.
 * - A developer's repair B, on a payment that had nothing left to give. Twin: the $50.00 a dashboard refund did pay,
 *   which that repair refuses and "Nothing left owed" closes.
 * - "Nothing left owed" on a failed-later row, closed on a dashboard refund that then fails. Twin: it stands.
 * - A part close on a July to October 2026 row holding the whole plan, part of it made at the approval. Twin: none was.
 *
 * The booking is settled and cancelled by the real writers, so the census reads its real ledger: `REFUND_APPEAL_PAID`
 * is this figure, and one that is not what the ledger shows is a disagreement that closes the cut-over gate.
 *
 * Ordinary Vitest runs skip the whole file. It owns and cleans its own `race-1200-` fixtures. Stripe is the harness's
 * one shared double: nothing leaves the process.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-1200-member";
const OFFICER_ID = "race-1200-officer";
const LODGE_ID = "race-1200-lodge";
const ROOM_ID = "race-1200-room";
const BOOKING_ID = "race-1200-booking";
const PAYMENT_ID = "race-1200-payment";
const INTENT = "pi_race_1200";
const CHARGE = "ch_race_1200";
const NIGHT = new Date("2027-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-02T00:00:00.000Z");
const APPROVED_AT = new Date("2026-06-20T00:00:00.000Z");
/** Asked of Stripe at the approval, then the row: the order the review route wrote them in from July to October 2026. */
const ROW_WRITTEN_AT = new Date("2026-06-20T00:00:06.000Z");
const PAID_CENTS = 10_000;

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
const refundId = (name: string) => ["re", "race", "1200", name].join("_");

let prisma: PrismaClient;
/** When a refund was made: after the migrations its writers read finished on this database. */
let madeAtSeconds = 0;

async function clean(): Promise<void> {
  const where = { bookingId: BOOKING_ID };
  const operations = await prisma.paymentRecoveryOperation.findMany({ where, select: { id: true } });
  const transactions = await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, select: { id: true } });
  const tasks = await prisma.manualRefundTask.findMany({ where, select: { id: true } });
  for (const { id } of transactions) await prisma.alertCooldown.deleteMany({ where: { key: { startsWith: `card-refund-cap-overflow:${id}:` } } });
  const requests = await prisma.refundRequest.findMany({ where, select: { id: true } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: [BOOKING_ID, ...requests.map(({ id }) => id)] } }, { entityId: { in: operations.map(({ id }) => id) } }] } });
  await prisma.bookingEvent.deleteMany({ where });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID, ...tasks.map(({ id }) => id)] } } });
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where });
  await prisma.bedAllocation.deleteMany({ where });
  await prisma.refundRequest.deleteMany({ where });
  await prisma.manualRefundTask.deleteMany({ where });
  await prisma.paymentRecoveryOperation.deleteMany({ where });
  await prisma.cardRefundDashboardAnswer.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.payment.deleteMany({ where });
  await prisma.bookingGuest.deleteMany({ where });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
}

async function cleanClub(): Promise<void> {
  await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
  await prisma.lodgeBed.deleteMany({ where: { roomId: ROOM_ID } });
  await prisma.lodgeRoom.deleteMany({ where: { id: ROOM_ID } });
  await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
  await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
}

(RUN ? describe : describe.skip)("a refund appeal's figure once its card refund is closed, through the real doors (ALP-1200)", () => {
  let transactionId = "";

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1200 closed appeal refund");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
    if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    madeAtSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await clean();
    await cleanClub();
    for (const id of [MEMBER_ID, OFFICER_ID]) {
      await prisma.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Appeal", lastName: "Proof", ageTier: "ADULT" } });
    }
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 1200 Lodge", slug: "race-1200" } });
    await prisma.lodgeRoom.create({ data: { id: ROOM_ID, lodgeId: LODGE_ID, name: "Race 1200 Room" } });
    await prisma.lodgeBed.createMany({ data: ["a", "b"].map((bed) => ({ id: `race-1200-bed-${bed}`, roomId: ROOM_ID, name: bed, bedType: "SINGLE" as const })) });
    // Nothing back on a cancel, so the payment still holds the whole $100.00 an appeal can ask for.
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 0, fixedFeeCents: 0 } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await cleanClub();
  });

  beforeEach(async () => {
    await clean();
    stripeRaceHooks.listRefunds = async () => [];
  });

  /** A card booking paid and then cancelled with nothing back, by the real writers. */
  async function paidAndCancelled(paidCents = PAID_CENTS) {
    await prisma.booking.create({
      data: {
        id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "PAYMENT_PENDING",
        totalPriceCents: paidCents, finalPriceCents: paidCents,
        capacityOverriddenAt: new Date("2026-06-01T00:00:00.000Z"), capacityOverriddenByMemberId: OFFICER_ID,
      },
    });
    await prisma.bookingGuest.create({
      data: {
        id: `${BOOKING_ID}-guest`, bookingId: BOOKING_ID, firstName: "Appeal", lastName: "Guest", ageTier: "ADULT", isMember: true,
        stayStart: NIGHT, stayEnd: CHECK_OUT, priceCents: paidCents,
        nights: { create: [{ stayDate: NIGHT, priceCents: paidCents, priceSource: "SOLD" }] },
      },
    });
    await prisma.payment.create({ data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: paidCents, source: "STRIPE", status: "PENDING", stripePaymentIntentId: INTENT } });
    const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
    expect((await markBookingPaymentSucceeded({ bookingId: BOOKING_ID, paymentIntentId: INTENT, amountCents: paidCents, paymentMethodId: null, format: CLUB_FORMAT_TEST })).outcome).toBe("paid");
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect((await cancelBooking(BOOKING_ID, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
    transactionId = (await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: PAYMENT_ID, kind: "PRIMARY" }, select: { id: true } })).id;
  }

  afterEach(() => resetStripeRaceHooks());

  // ---------------------------------------------------------------- helpers

  const stripeRefund = (id: string, amountCents: number, status: string, created = madeAtSeconds) => ({
    id, object: "refund", amount: amountCents, currency: "nzd", status, reason: null, created,
    charge: CHARGE, payment_intent: INTENT, metadata: {},
  });

  /** What Stripe's webhook records of a refund, through the real writer. */
  async function record(id: string, amountCents: number, status: string, created = madeAtSeconds) {
    const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
    await recordStripeRefundsAgainstTransaction({
      paymentId: PAYMENT_ID, paymentTransactionId: transactionId, refunds: [stripeRefund(id, amountCents, status, created)] as never, fallbackPaymentIntentId: INTENT,
    });
  }

  /** The appeal approved, its card refund queued by the real writer. */
  async function approve(amountCents: number, sliceCents: readonly number[] = [amountCents]) {
    const request = await prisma.refundRequest.create({
      data: { bookingId: BOOKING_ID, memberId: MEMBER_ID, reason: "race 1200", requestedAmountCents: amountCents, status: "APPROVED", approvedAmountCents: amountCents, reviewedBy: OFFICER_ID, reviewedAt: APPROVED_AT },
      select: { id: true },
    });
    const { enqueueRefundRequestRefundRecovery } = await import("@/lib/payment-recovery");
    await enqueueRefundRequestRefundRecovery({
      bookingId: BOOKING_ID, paymentId: PAYMENT_ID, refundRequestId: request.id, amountCents,
      allocationPlan: sliceCents.map((cents) => ({ paymentTransactionId: transactionId, amountCents: cents })), store: prisma,
    });
    const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: BOOKING_ID }, select: { id: true } });
    await prisma.paymentRecoveryOperation.update({ where: { id: row.id }, data: { createdAt: ROW_WRITTEN_AT } });
    return row.id;
  }

  /** Its attempts spent, as the runner leaves a refund Stripe keeps refusing. */
  const giveUp = (id: string) =>
    prisma.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe: card_declined" } });

  async function closePaidAnotherWay(operationId: string, amountCents: number, part?: { ofCents: number; rest: "club-keeps" | "still-owed" }) {
    const { closeCardRefundPaidAnotherWay } = await import("@/lib/card-refund-paid-another-way");
    await closeCardRefundPaidAnotherWay({ operationId, amountCents, ...(part ? { paidBack: "partial" as const, rest: part.rest } : { paidBack: "full" as const }), expectedOwedCents: part?.ofCents ?? amountCents, note: "Bank transfer, ref RACE 1200", actingMemberId: OFFICER_ID });
  }

  async function closeNothingLeftOwed(operationId: string, ids: string[]) {
    const { closeCardRefundNothingLeftOwed } = await import("@/lib/card-refund-dead-row-actions");
    await closeCardRefundNothingLeftOwed({ operationId, expectedStripeRefundIds: ids, actingMemberId: OFFICER_ID });
  }

  async function repairB(operationId: string) {
    const { repairDeadCardRefund } = await import("@/lib/card-refund-dead-row-repair");
    const listed = (await prisma.paymentRefund.findMany({ where: { paymentId: PAYMENT_ID } })).map((refund) => stripeRefund(refund.stripeRefundId, refund.amountCents, refund.status));
    return repairDeadCardRefund({
      operationId, procedure: "B", apply: true, note: "race 1200", actorMemberId: OFFICER_ID,
      dependencies: { readXeroFindings: async () => [], listStripeRefunds: async () => listed as never },
    });
  }

  /** The appeal as an officer's screen, a member's page and the AI app read it: refunded, no refund recorded, still owed, closed unpaid. */
  async function appealReads() {
    const { readApprovedAppealOutcomes } = await import("@/lib/refund-appeal-outcome");
    const { approvedAppealRefundedCents } = await import("@/lib/refund-request-card-refund-copy");
    const request = await prisma.refundRequest.findFirstOrThrow({ where: { bookingId: BOOKING_ID }, select: { id: true, approvedAmountCents: true } });
    const outcome = (await readApprovedAppealOutcomes(prisma, [{ id: request.id, status: "APPROVED", booking: { payment: { id: PAYMENT_ID } } }])).get(request.id);
    if (!outcome) throw new Error("The appeal has no outcome.");
    return {
      refunded: approvedAppealRefundedCents(request.approvedAmountCents ?? 0, outcome),
      unverified: outcome.unverifiedAmountCents,
      owed: outcome.cardRefundOwedCents,
      closedUnpaid: outcome.cardRefundClosedUnpaidCents,
    };
  }

  /** What the census says of this booking's price: `REFUND_APPEAL_PAID` in cents, and any disagreement left. */
  async function censusReads() {
    const { censusBookingLedgerProjection } = await import("@/lib/booking-ledger-projection-census-store");
    const report = await censusBookingLedgerProjection(prisma);
    return {
      appealPaid: report.classes.REFUND_APPEAL_PAID.instances.filter((each) => each.bookingId === BOOKING_ID).map((each) => each.cents),
      disagrees: report.disagreements.filter((each) => each.bookingId === BOOKING_ID).map((each) => [each.identity, each.deltaCents]),
    };
  }

  const statusOf = async (id: string) => (await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  // ---------------------------------------------- 1: a debt the payment's cap cut short

  describe("closed for what the payment had left to give", () => {
    it("MUTATION: \"Paid another way\" in full for the $10.00 left of a $50.00 appeal reads $10.00 refunded, $40.00 not recorded", async () => {
      await paidAndCancelled();
      const row = await approve(5_000);
      await giveUp(row);
      await record(refundId("byhand"), 9_000, "succeeded");
      expect(await appealReads()).toEqual({ refunded: 0, unverified: 4_000, owed: 1_000, closedUnpaid: 0 });

      await closePaidAnotherWay(row, 1_000);
      expect(await statusOf(row)).toBe("SUCCEEDED");
      expect(await appealReads()).toEqual({ refunded: 1_000, unverified: 4_000, owed: 0, closedUnpaid: 0 });
      // The $90.00 an officer refunded in Stripe is not the appeal's, so nothing explains the $100.00 that went back.
      expect(await censusReads()).toEqual({ appealPaid: [], disagrees: [["PRICE", -10_000]] });
    });

    it("MUTATION: the same on an appeal for all $100.00: the census no longer takes the other $90.00 for the appeal's, and holds the gate", async () => {
      await paidAndCancelled();
      const row = await approve(PAID_CENTS);
      await giveUp(row);
      await record(refundId("byhand"), 9_000, "succeeded");
      await closePaidAnotherWay(row, 1_000);
      expect(await appealReads()).toEqual({ refunded: 1_000, unverified: 9_000, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [], disagrees: [["PRICE", -10_000]] });
    });

    it("its twin, with all $50.00 still held, reads $50.00 refunded", async () => {
      await paidAndCancelled();
      const row = await approve(5_000);
      await giveUp(row);
      await closePaidAnotherWay(row, 5_000);
      expect(await appealReads()).toEqual({ refunded: 5_000, unverified: 0, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [-5_000], disagrees: [] });
    });

    it("MUTATION: a developer's repair B, with nothing left to give, reads nothing refunded", async () => {
      await paidAndCancelled();
      const row = await approve(5_000);
      await giveUp(row);
      await record(refundId("whole"), PAID_CENTS, "succeeded");
      expect(await repairB(row)).toMatchObject({ outcome: "written" });
      expect(await statusOf(row)).toBe("SUCCEEDED");
      expect(await appealReads()).toEqual({ refunded: 0, unverified: 5_000, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [], disagrees: [["PRICE", -10_000]] });
    });

    it("its twin, a dashboard refund that did pay the $50.00: repair B refuses, \"Nothing left owed\" closes it, $50.00 refunded", async () => {
      await paidAndCancelled();
      const row = await approve(5_000);
      await giveUp(row);
      await record(refundId("dashboard"), 5_000, "succeeded");
      expect(await repairB(row)).toMatchObject({ outcome: "refused" });
      await closeNothingLeftOwed(row, [refundId("dashboard")]);
      expect(await appealReads()).toEqual({ refunded: 5_000, unverified: 0, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [-5_000], disagrees: [] });
    });
  });

  // ---------------------------------------------- 2: closed on a dashboard refund that then fails

  describe("a failed-later debt closed as \"Nothing left owed\" on a dashboard refund", () => {
    /** The appeal's own refund, sent by the real runner, fails later; its new row dies; a pending dashboard refund covers it, and the row is closed. */
    async function closedOnAPendingDashboardRefund() {
      const { runPaymentRecoveryOperationNow } = await import("@/lib/payment-recovery");
      await paidAndCancelled();
      const row = await approve(PAID_CENTS);
      stripeRaceHooks.refund = async (args) => ({ ...stripeRefund(refundId("own"), args.amountCents, "succeeded"), metadata: args.metadata ?? {} });
      expect(await runPaymentRecoveryOperationNow(row, CLUB_FORMAT_TEST)).toBe("succeeded");
      expect(await appealReads()).toEqual({ refunded: PAID_CENTS, unverified: 0, owed: 0, closedUnpaid: 0 });

      await record(refundId("own"), PAID_CENTS, "failed");
      const owedAgain = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: BOOKING_ID, id: { not: row } } });
      expect(owedAgain).toMatchObject({ idempotencyKey: `card_refund_failed_later_${refundId("own")}`, amountCents: PAID_CENTS });
      expect(await appealReads()).toEqual({ refunded: 0, unverified: 0, owed: PAID_CENTS, closedUnpaid: 0 });
      await giveUp(owedAgain.id);

      await record(refundId("dashboard"), PAID_CENTS, "pending", madeAtSeconds + 60);
      await closeNothingLeftOwed(owedAgain.id, [refundId("dashboard")]);
      expect(await statusOf(owedAgain.id)).toBe("SUCCEEDED");
      expect(await appealReads()).toEqual({ refunded: PAID_CENTS, unverified: 0, owed: 0, closedUnpaid: 0 });
    }

    it("MUTATION: that refund fails too: nothing refunded, $100.00 not recorded", async () => {
      await closedOnAPendingDashboardRefund();
      await record(refundId("dashboard"), PAID_CENTS, "failed", madeAtSeconds + 60);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(0);
      expect(await appealReads()).toEqual({ refunded: 0, unverified: PAID_CENTS, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [], disagrees: [] });
    });

    it("its twin, that refund going through, reads $100.00 refunded", async () => {
      await closedOnAPendingDashboardRefund();
      await record(refundId("dashboard"), PAID_CENTS, "succeeded", madeAtSeconds + 60);
      expect(await appealReads()).toEqual({ refunded: PAID_CENTS, unverified: 0, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [-PAID_CENTS], disagrees: [] });
    });
  });

  // ---------------------------------------------- 3: a part close on a row holding the whole plan

  describe("a part close on an older row that holds the whole plan, $60.00 of its $100.00 made at the approval", () => {
    async function deadWithSixtyMade() {
      await paidAndCancelled(30_000);
      const row = await approve(PAID_CENTS, [6_000, 4_000]);
      await giveUp(row);
      const request = await prisma.refundRequest.findFirstOrThrow({ where: { bookingId: BOOKING_ID }, select: { id: true } });
      await prisma.auditLog.create({ data: { action: "refund-request.approve", memberId: OFFICER_ID, targetId: request.id, createdAt: new Date("2026-06-20T00:00:10.000Z") } });
      await record(refundId("now"), 6_000, "succeeded", APPROVED_AT.getTime() / 1000 + 3);
      expect(await appealReads()).toEqual({ refunded: 6_000, unverified: 0, owed: 4_000, closedUnpaid: 0 });
      return row;
    }

    it.each(["club-keeps", "still-owed"] as const)("MUTATION: the missing $40.00 paid, the rest %s: all $100.00 went back, and the census agrees", async (rest) => {
      const row = await deadWithSixtyMade();
      await closePaidAnotherWay(row, 4_000, { ofCents: PAID_CENTS, rest });
      expect(await appealReads()).toEqual({ refunded: PAID_CENTS, unverified: 0, owed: 0, closedUnpaid: 0 });
      expect(await censusReads()).toEqual({ appealPaid: [-PAID_CENTS], disagrees: [] });
    });

    it("its twin, that $60.00 never made: $40.00 refunded and $60.00 closed unpaid", async () => {
      await paidAndCancelled(30_000);
      const row = await approve(PAID_CENTS, [6_000, 4_000]);
      await giveUp(row);
      await closePaidAnotherWay(row, 4_000, { ofCents: PAID_CENTS, rest: "club-keeps" });
      expect(await appealReads()).toEqual({ refunded: 4_000, unverified: 0, owed: 0, closedUnpaid: 6_000 });
      expect(await censusReads()).toEqual({ appealPaid: [-4_000], disagrees: [] });
    });
  });
});
