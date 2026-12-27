/**
 * Real-PostgreSQL proof of the booking-ledger projection census (#3583,
 * `INV-MONEY-037`).
 *
 * The unit suite proves the identities and classes on lines the planners
 * wrote. What it cannot show is the census reading what the REAL writers left
 * in a real database, through its own one-snapshot store: so here bookings are
 * built only through the writers production uses, and the census must find
 * nothing to say about them. Four claims:
 *
 *  1. A card booking confirmed by the real settle (`markBookingPaymentSucceeded`),
 *     re-dated through the real admin date shift and part-refunded through the
 *     real card-refund writer agrees on every identity.
 *  2. A booking paid partly with account credit (`applyCreditToBooking`) and
 *     the rest by card agrees, the credit identity included.
 *  3. A cash booking settled through the real mark-paid, cancelled through the
 *     real `cancelBooking` at a 50% tier, reads as an in-flight hand-back until
 *     the real resolver completes it, and then agrees, its refunded total
 *     named as a hand-back.
 *  4. One rogue line posted through the write door is named: a disagreement
 *     with both figures and the delta, and the line as source drift.
 *  5. #4120: a card booking cancelled to account credit by the real
 *     `cancelBooking`, then a refund appeal part-refunded to the card through
 *     the real refund writer (the rest queued by the real recovery enqueue), is
 *     `REFUND_APPEAL_PAID` on PRICE for the part made, read through the store's
 *     own appeal-outcome read; declined, or approved for a different amount,
 *     it still disagrees. Paid by internet banking instead - settled by the
 *     real inbound Xero settle, so not marked paid by hand, which the approval
 *     route refuses - the appeal's own hand-back (the real raiser and
 *     resolver) is read the same way: nothing while open, `REFUND_APPEAL_PAID`
 *     once paid back. The approval route itself is not driven: the request is
 *     written APPROVED and its hand-back raised by the route's own raiser.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it cleans its own
 * uniquely-namespaced `race-3583-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HAND_BACK_CENSUS_CLASSES } from "@/lib/member-money";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import type { BookingLedgerCensusReport } from "@/lib/booking-ledger-projection-census-report";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { internetBankingLateCashCreditDescription } from "@/lib/internet-banking-late-cash-credit";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";

// #3791's review closures, proved on the same database; imported so CI reaches it.
import "./booking-ledger-projection-census-reviews.realdb.test";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-3583-member";
const OFFICER_ID = "race-3583-officer";
const LODGE_ID = "race-3583-lodge";
const ROOM_ID = "race-3583-room";
const CARD = "race-3583-card";
const CREDIT = "race-3583-credit";
const CASH = "race-3583-cash";
const LEGACY = "race-3583-legacy";
const APPEAL = "race-3583-appeal";
const BANK_APPEAL = "race-3583-bank-appeal";
const UNMARKED_RESTORE = "race-3583-unmarked-restore";
const BOOKINGS = [CARD, CREDIT, CASH, LEGACY, APPEAL, BANK_APPEAL, UNMARKED_RESTORE];
const BANK_APPEAL_INVOICE = "race-3583-bank-appeal-invoice";
// A stay well after today, in the policy's one tier.
const D1 = new Date("2027-08-01T00:00:00.000Z");
const D2 = new Date("2027-08-02T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-03T00:00:00.000Z");

/** Standalone fail-closed copy: importing this file must not register another suite. */
export function assertSafeProjectionCensusRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Projection-census proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run projection-census proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Projection-census proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Projection-census proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: PrismaClient;
let censusStore: typeof import("@/lib/booking-ledger-projection-census-store");

async function clean(): Promise<void> {
  const where = { bookingId: { in: BOOKINGS } };
  const payments = await prisma.payment.findMany({ where, select: { id: true } });
  const modifications = await prisma.bookingModification.findMany({ where, select: { id: true } });
  const tasks = await prisma.manualRefundTask.findMany({ where, select: { id: true } });
  await prisma.xeroSyncOperation.deleteMany({
    where: { localId: { in: [...BOOKINGS, ...payments.map((p) => p.id), ...modifications.map((m) => m.id), ...tasks.map((t) => t.id)] } },
  });
  await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectId: BANK_APPEAL_INVOICE } });
  // #4627: the doors post journal batches bridged to these lines; release them first.
  await releaseBookingJournalForTeardown(prisma, where.bookingId.in);
  await prisma.bookingLedgerLine.deleteMany({ where });
  await prisma.bedAllocation.deleteMany({ where });
  await prisma.bookingModification.deleteMany({ where });
  await prisma.refundRequest.deleteMany({ where });
  await prisma.bookingEvent.deleteMany({ where });
  await prisma.manualRefundTask.deleteMany({ where });
  await prisma.paymentRecoveryOperation.deleteMany({ where });
  await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: payments.map((p) => p.id) } } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: payments.map((p) => p.id) } } });
  await prisma.payment.deleteMany({ where });
  await prisma.bookingGuest.deleteMany({ where });
  await prisma.booking.deleteMany({ where: { id: { in: BOOKINGS } } });
}

async function createBooking(id: string, payment: { amountCents: number; source: "STRIPE" | "INTERNET_BANKING"; intent?: string } | null) {
  await prisma.booking.create({
    // Admitted by an officer over capacity (#1771), so the settle's capacity
    // check passes on a lodge this suite gives no capacity setting.
    data: {
      id,
      memberId: MEMBER_ID,
      lodgeId: LODGE_ID,
      checkIn: D1,
      checkOut: CHECK_OUT,
      status: "PAYMENT_PENDING",
      totalPriceCents: 20_000,
      finalPriceCents: 20_000,
      capacityOverriddenAt: new Date("2026-06-01T00:00:00.000Z"),
      capacityOverriddenByMemberId: OFFICER_ID,
    },
  });
  for (const guest of ["g1", "g2"]) {
    await prisma.bookingGuest.create({
      data: {
        id: `${id}-${guest}`,
        bookingId: id,
        firstName: "Census",
        lastName: guest,
        ageTier: "ADULT",
        isMember: true,
        stayStart: D1,
        stayEnd: CHECK_OUT,
        priceCents: 10_000,
        nights: { create: [{ stayDate: D1, priceCents: 5_000, priceSource: "SOLD" }, { stayDate: D2, priceCents: 5_000, priceSource: "SOLD" }] },
      },
    });
  }
  if (!payment) return;
  await prisma.payment.create({
    data: {
      id: `${id}-payment`,
      bookingId: id,
      amountCents: payment.amountCents,
      source: payment.source,
      status: "PENDING",
      stripePaymentIntentId: payment.intent ?? null,
    },
  });
}

async function census(): Promise<BookingLedgerCensusReport> {
  return censusStore.censusBookingLedgerProjection(prisma);
}

/** Everything the report says about one booking, so another suite's rows cannot colour it. */
function about(report: BookingLedgerCensusReport, bookingId: string) {
  return {
    disagreements: report.disagreements.filter((row) => row.bookingId === bookingId),
    coverage: Object.entries(report.coverage).flatMap(([kind, ids]) => (ids.includes(bookingId) ? [kind] : [])),
    integrity: report.integrity.findings.filter((finding) => finding.bookingId === bookingId).map((finding) => finding.kind),
    classes: Object.entries(report.classes).flatMap(([name, entry]) =>
      entry.instances.filter((instance) => instance.bookingId === bookingId).map((instance) => `${name}:${instance.identity}`),
    ),
  };
}

const NOTHING = { disagreements: [], coverage: [], integrity: [], classes: [] };

(RUN ? describe : describe.skip)("the booking-ledger projection census, against PostgreSQL and the real writers (#3583)", () => {
  beforeAll(async () => {
    assertSafeProjectionCensusRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    censusStore = await import("@/lib/booking-ledger-projection-census-store");

    await clean();
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodgeBed.deleteMany({ where: { roomId: ROOM_ID } });
    await prisma.lodgeRoom.deleteMany({ where: { id: ROOM_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    for (const id of [MEMBER_ID, OFFICER_ID]) {
      await prisma.member.create({
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Census", lastName: "Proof", ageTier: "ADULT" },
      });
    }
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3583 Lodge", slug: "race-3583" } });
    await prisma.lodgeRoom.create({ data: { id: ROOM_ID, lodgeId: LODGE_ID, name: "Race 3583 Room" } });
    await prisma.lodgeBed.createMany({
      data: Array.from({ length: 8 }, (_, index) => ({ id: `race-3583-bed-${index}`, roomId: ROOM_ID, name: `Bed ${index}`, bedType: "SINGLE" as const })),
    });
    // One tier: half back, however far ahead.
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 0 } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodgeBed.deleteMany({ where: { roomId: ROOM_ID } });
    await prisma.lodgeRoom.deleteMany({ where: { id: ROOM_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
  });

  it("a card booking settled, re-dated and part-refunded by the real writers agrees on every identity", async () => {
    await createBooking(CARD, { amountCents: 20_000, source: "STRIPE", intent: "pi_race_3583_card" });
    const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
    const settled = await markBookingPaymentSucceeded({ bookingId: CARD, paymentIntentId: "pi_race_3583_card", amountCents: 20_000, paymentMethodId: null, format: CLUB_FORMAT_TEST });
    expect(settled.outcome).toBe("paid");

    const { adminShiftBookingDates } = await import("@/lib/booking-date-modification-service");
    await adminShiftBookingDates({
      bookingId: CARD,
      actor: { id: OFFICER_ID, role: "ADMIN" },
      input: { checkIn: "2027-08-08", checkOut: "2027-08-10", confirmOverCapacity: true, notifyMember: false },
      ipAddress: "127.0.0.1",
    });

    const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
    const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${CARD}-payment`, kind: "PRIMARY" }, select: { id: true } });
    await recordStripeRefundsAgainstTransaction({
      paymentId: `${CARD}-payment`,
      paymentTransactionId: capture.id,
      refunds: [{ id: "re_race_3583_goodwill", amount: 3_000, currency: "nzd", status: "succeeded", created: null }],
      store: prisma,
    });

    const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: CARD }, select: { kind: true, anchorKind: true } });
    expect(lines.filter((line) => line.anchorKind === "CONFIRMATION")).toHaveLength(4);
    expect(lines.some((line) => line.anchorKind === "MODIFICATION")).toBe(true);
    expect(lines.some((line) => line.kind === "CARD_REFUND")).toBe(true);
    expect(about(await census(), CARD)).toEqual(NOTHING);
  }, 120_000);

  it("account credit applied by the real writer, the rest by card: the credit identity agrees too", async () => {
    // No payment row yet: the settle creates it and writes its credit mirror,
    // as it does for a booking whose member paid the rest by card.
    await createBooking(CREDIT, null);
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 10_000, type: "ADMIN_ADJUSTMENT", description: "race 3583 opening balance" } });
    const credit = await import("@/lib/member-credit");
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 4_000, CREDIT, tx, CLUB_FORMAT_TEST));
    const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
    const settled = await markBookingPaymentSucceeded({ bookingId: CREDIT, paymentIntentId: "pi_race_3583_credit", amountCents: 16_000, paymentMethodId: null, format: CLUB_FORMAT_TEST });
    expect(settled.outcome).toBe("paid");

    const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: CREDIT }, select: { creditAppliedCents: true } });
    expect(payment.creditAppliedCents).toBe(4_000);
    expect(about(await census(), CREDIT)).toEqual(NOTHING);
  }, 120_000);

  it("cash marked paid, cancelled at 50% by the real cancelBooking: an in-flight hand-back until the real resolver completes it", async () => {
    await createBooking(CASH, { amountCents: 20_000, source: "INTERNET_BANKING" });
    const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
    await markBookingPaymentManuallySettled({ bookingId: CASH, actingAdminMemberId: OFFICER_ID, note: "cash at the lodge", expectedAmountCents: 20_000, notifyMember: false, format: CLUB_FORMAT_TEST });

    const { cancelBooking } = await import("@/lib/booking-cancel");
    const cancelled = await cancelBooking(CASH, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    expect(cancelled.status).toBe(200);
    const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: CASH }, select: { id: true, amountCents: true } });
    expect(task.amountCents).toBe(10_000);

    const inFlight = about(await census(), CASH);
    expect(inFlight).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_HAND_BACK:PRICE"] });

    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask(
      { taskId: task.id, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
      CLUB_FORMAT_TEST,
    );
    expect(about(await census(), CASH)).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_HAND_BACK:REFUNDED"] });
  }, 120_000);

  it("names one rogue line posted through the write door: a disagreement with both figures, and source drift", async () => {
    const before = await prisma.payment.findUniqueOrThrow({ where: { bookingId: CARD }, select: { amountCents: true } });
    const { postBookingLedgerLines } = await import("@/lib/booking-ledger-write");
    await prisma.$transaction((tx) =>
      postBookingLedgerLines(tx, [
        {
          bookingId: CARD,
          lodgeId: LODGE_ID,
          side: "SETTLEMENT",
          kind: "CARD_CAPTURE",
          sign: 1,
          quantity: 1,
          unitCents: 1,
          anchorKind: "PAYMENT_TRANSACTION",
          anchorId: "race-3583-rogue",
          settlementMethod: "CARD",
          narration: "Rogue",
          postingKey: "capture:race-3583-rogue",
        },
      ]),
    );
    const rogue = await prisma.bookingLedgerLine.findUniqueOrThrow({ where: { postingKey: "capture:race-3583-rogue" }, select: { id: true } });
    const report = await census();
    // The capture identity names it, and so does the balance owed, a cent less.
    const owed = about(report, CARD).disagreements.find((row) => row.identity === "OWED");
    expect(about(report, CARD).disagreements).toEqual([
      { bookingId: CARD, identity: "CAPTURED", columnCents: before.amountCents, ledgerCents: before.amountCents + 1, deltaCents: -1 },
      { bookingId: CARD, identity: "OWED", columnCents: owed!.columnCents, ledgerCents: owed!.columnCents - 1, deltaCents: 1 },
    ]);
    expect(report.integrity.findings.filter((finding) => finding.bookingId === CARD)).toEqual([
      expect.objectContaining({ lineId: rogue.id, kind: "SOURCE_DRIFT" }),
    ]);
    expect(report.verdict).toBe("GATE_CLOSED");
  }, 120_000);
  it("a legacy card payment backfilled by the real writer, then cancelled to account credit: the refund is counted once", async () => {
    // The pre-transaction shape the legacy backfill exists for: a captured
    // payment with no transaction row, confirmed on the ledger by the settle's
    // own planner. The real cancel's credit branch backfills the transaction
    // (`ensurePaymentTransactionsBackfilled`) and allocates the credit onto it.
    await createBooking(LEGACY, { amountCents: 20_000, source: "STRIPE", intent: "pi_race_3583_legacy" });
    await prisma.booking.update({ where: { id: LEGACY }, data: { status: "PAID" } });
    await prisma.payment.update({ where: { bookingId: LEGACY }, data: { status: "SUCCEEDED" } });
    const { planConfirmationChargeLines } = await import("@/lib/booking-ledger-confirmation-posting");
    const { postBookingLedgerLines } = await import("@/lib/booking-ledger-write");
    await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: LEGACY },
        select: {
          id: true,
          lodgeId: true,
          totalPriceCents: true,
          promoAdjustmentCents: true,
          guests: { select: { id: true, firstName: true, lastName: true, ageTier: true, rateMembershipTypeId: true, nights: { select: { stayDate: true, priceCents: true } } } },
        },
      });
      await postBookingLedgerLines(tx, planConfirmationChargeLines(booking).postings);
    });

    const { cancelBooking } = await import("@/lib/booking-cancel");
    const cancelled = await cancelBooking(LEGACY, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit");
    expect(cancelled.status).toBe(200);
    const transactions = await prisma.paymentTransaction.findMany({ where: { paymentId: `${LEGACY}-payment` }, select: { reason: true, refundedAmountCents: true } });
    expect(transactions).toEqual([{ reason: "legacy_primary_backfill", refundedAmountCents: 10_000 }]);
    // The credit row explains the whole $100; none of it is the legacy seed too.
    expect(about(await census(), LEGACY)).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED"] });

    // A cent more on the refunded column than the credit explains still disagrees.
    await prisma.payment.update({ where: { bookingId: LEGACY }, data: { refundedAmountCents: 10_001 } });
    const corrupted = about(await census(), LEGACY);
    expect(corrupted.disagreements.map((row) => [row.identity, row.deltaCents])).toEqual([["REFUNDED", 10_001]]);
  }, 120_000);

  it("a restore written before 8 Jul 2026 carries no marker, and the census still reads it as the cancellation's restore", async () => {
    // #3792's history as it was persisted: $80 of credit applied by the real
    // writer, a $120 bank transfer that landed after capacity had gone, and the
    // late cancel that minted the cash as credit and never restored the $80.
    // The rows are written as that cancel left them; every line is the real syncs'.
    const { syncBookingLedgerSettlements } = await import("@/lib/booking-ledger-settlement-sync");
    const { syncBookingLedgerCredits } = await import("@/lib/booking-ledger-credit-sync");
    const { applyCreditToBooking } = await import("@/lib/member-credit");
    await createBooking(UNMARKED_RESTORE, { amountCents: 12_000, source: "INTERNET_BANKING" });
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 8_000, type: "ADMIN_ADJUSTMENT", description: "race 3583 opening balance, unmarked restore" } });
    await prisma.$transaction((tx) => applyCreditToBooking(MEMBER_ID, 8_000, UNMARKED_RESTORE, tx, CLUB_FORMAT_TEST));
    const paymentId = `${UNMARKED_RESTORE}-payment`;
    await prisma.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED", creditAppliedCents: 8_000 } });
    await prisma.paymentTransaction.create({ data: { paymentId, kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: 12_000 } });
    await syncBookingLedgerSettlements({ paymentId, store: prisma });
    await prisma.booking.update({ where: { id: UNMARKED_RESTORE }, data: { status: "CANCELLED" } });
    // The suite's frozen today is 1 Jul 2026, before the marker; the column's default is the real clock.
    const minted = { memberId: MEMBER_ID, sourceBookingId: UNMARKED_RESTORE, type: "CANCELLATION_REFUND" as const, createdAt: new Date() };
    await prisma.memberCredit.create({
      data: { ...minted, amountCents: 12_000, description: internetBankingLateCashCreditDescription(UNMARKED_RESTORE, { bookingCancelled: false }) },
    });
    await syncBookingLedgerCredits({ bookingId: UNMARKED_RESTORE, store: prisma });

    // Never restored: the defect, named, and nothing else.
    expect(about(await census(), UNMARKED_RESTORE)).toEqual({ ...NOTHING, classes: ["KNOWN_DEFECT_HISTORY:PRICE"] });

    // The restore as a cancel before 8 Jul 2026 wrote it, its line not yet
    // posted: the $80 is an unposted credit, not the defect's real loss.
    const restore = await prisma.memberCredit.create({ data: { ...minted, amountCents: 8_000, description: `${RESTORED_CREDIT_PREFIX} ${UNMARKED_RESTORE}` } });
    expect(restore.restoredFromBookingId).toBeNull();
    expect(about(await census(), UNMARKED_RESTORE)).toEqual({ ...NOTHING, coverage: ["UNPOSTED_CREDIT"] });

    // Its line, posted by the real sync on the cancellation's anchor, is backed by that row.
    await syncBookingLedgerCredits({ bookingId: UNMARKED_RESTORE, store: prisma });
    const restoreLines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: UNMARKED_RESTORE, anchorKind: "CANCELLATION" }, select: { kind: true, amountCents: true } });
    expect(restoreLines).toEqual([{ kind: "CREDIT_ISSUED", amountCents: -8_000 }]);
    expect(about(await census(), UNMARKED_RESTORE)).toEqual(NOTHING);

    // The marker changes nothing the census says.
    await prisma.memberCredit.update({ where: { id: restore.id }, data: { restoredFromBookingId: UNMARKED_RESTORE } });
    expect(about(await census(), UNMARKED_RESTORE)).toEqual(NOTHING);

    // Credit minted from the booking that is no restore does not back the restore line.
    await prisma.memberCredit.update({ where: { id: restore.id }, data: { restoredFromBookingId: null, description: "Cancellation refund to account" } });
    expect(about(await census(), UNMARKED_RESTORE).integrity).toContain("SOURCE_DRIFT");
  }, 120_000);

  it("#4120: a refund appeal refunded to the card after a credit cancel is REFUND_APPEAL_PAID, read through its outcome", async () => {
    await createBooking(APPEAL, { amountCents: 20_000, source: "STRIPE", intent: "pi_race_3583_appeal" });
    const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
    const settled = await markBookingPaymentSucceeded({ bookingId: APPEAL, paymentIntentId: "pi_race_3583_appeal", amountCents: 20_000, paymentMethodId: null, format: CLUB_FORMAT_TEST });
    expect(settled.outcome).toBe("paid");
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const cancelled = await cancelBooking(APPEAL, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit");
    expect(cancelled.status).toBe(200);
    const creditOnly = { ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED"] };
    expect(about(await census(), APPEAL)).toEqual(creditOnly);

    // The appeal, approved for $50 as the review route leaves it when Stripe made $40 of its card
    // refund inline and refused $10 (#4117): the plan, marked, goes to the real recovery enqueue,
    // and Stripe's $40 refund is recorded by the real writer.
    const request = await prisma.refundRequest.create({
      data: { bookingId: APPEAL, memberId: MEMBER_ID, reason: "race 3583 appeal", requestedAmountCents: 5_000, status: "APPROVED", approvedAmountCents: 5_000, reviewedBy: OFFICER_ID, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
      select: { id: true },
    });
    const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${APPEAL}-payment`, kind: "PRIMARY" }, select: { id: true } });
    const { enqueueRefundRequestRefundRecovery } = await import("@/lib/payment-recovery");
    await enqueueRefundRequestRefundRecovery({
      bookingId: APPEAL,
      paymentId: `${APPEAL}-payment`,
      refundRequestId: request.id,
      amountCents: 5_000,
      allocationPlan: [
        { paymentTransactionId: capture.id, amountCents: 4_000, madeRefundId: "re_race_3583_appeal" },
        { paymentTransactionId: capture.id, amountCents: 1_000, stripeKeySuffix: "refused1" },
      ],
      store: prisma,
    });
    const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
    await recordStripeRefundsAgainstTransaction({
      paymentId: `${APPEAL}-payment`,
      paymentTransactionId: capture.id,
      refunds: [{ id: "re_race_3583_appeal", amount: 4_000, currency: "nzd", status: "succeeded", created: null }],
      store: prisma,
    });
    // $40 refunded, $10 still retrying: the appeal's outcome says $40 went back, and its retry is
    // not the cancel's in-flight refund.
    const paid = await census();
    expect(about(paid, APPEAL)).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED", "REFUND_APPEAL_PAID:PRICE"] });
    expect(paid.classes.REFUND_APPEAL_PAID.instances.filter((instance) => instance.bookingId === APPEAL)).toEqual([
      expect.objectContaining({ identity: "PRICE", cents: -4_000 }),
    ]);

    await prisma.refundRequest.update({ where: { id: request.id }, data: { approvedAmountCents: 5_001 } });
    expect((await census()).classes.REFUND_APPEAL_PAID.instances.filter((instance) => instance.bookingId === APPEAL)).toEqual([
      expect.objectContaining({ identity: "PRICE", cents: -4_000 }),
    ]);

    await prisma.refundRequest.update({ where: { id: request.id }, data: { approvedAmountCents: 4_999 } });
    expect(about(await census(), APPEAL).disagreements.map((row) => [row.identity, row.deltaCents])).toEqual([["PRICE", -4_000]]);

    // Declined: no approved appeal stands behind the refund, so it disagrees too - even with an
    // amount on the row that would match (the store reads APPROVED requests only).
    await prisma.refundRequest.update({ where: { id: request.id }, data: { approvedAmountCents: 4_000, status: "REJECTED" } });
    expect(about(await census(), APPEAL).disagreements.map((row) => [row.identity, row.deltaCents])).toEqual([["PRICE", -4_000]]);
  }, 120_000);

  it("#4120: an internet-banking appeal's own hand-back is nothing while open and REFUND_APPEAL_PAID once paid back", async () => {
    // Paid by a bank transfer Xero reconciled, as the invoice job links it and the inbound settle
    // records it - not marked paid by hand (`manuallyMarkedPaidAt`), which the approval route refuses.
    await createBooking(BANK_APPEAL, { amountCents: 20_000, source: "INTERNET_BANKING" });
    const paymentId = `${BANK_APPEAL}-payment`;
    await prisma.booking.update({ where: { id: BANK_APPEAL }, data: { status: "CONFIRMED" } });
    await prisma.payment.update({ where: { id: paymentId }, data: { xeroInvoiceId: BANK_APPEAL_INVOICE, xeroInvoiceNumber: "INV-3583" } });
    await prisma.paymentTransaction.create({
      data: { paymentId, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 20_000, status: "PENDING", reason: "internet_banking_booking_payment", xeroInvoiceId: BANK_APPEAL_INVOICE, xeroInvoiceNumber: "INV-3583" },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: paymentId, xeroObjectType: "INVOICE", xeroObjectId: BANK_APPEAL_INVOICE, role: "PRIMARY_INVOICE", active: true },
    });
    // The inbound settle posts the bank receipt, not the confirmation's charge lines (the back-post's
    // to post), so they are posted here by the settle's own planner, as the legacy case does.
    const { planConfirmationChargeLines } = await import("@/lib/booking-ledger-confirmation-posting");
    const { postBookingLedgerLines } = await import("@/lib/booking-ledger-write");
    await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: BANK_APPEAL },
        select: {
          id: true,
          lodgeId: true,
          totalPriceCents: true,
          promoAdjustmentCents: true,
          guests: { select: { id: true, firstName: true, lastName: true, ageTier: true, rateMembershipTypeId: true, nights: { select: { stayDate: true, priceCents: true } } } },
        },
      });
      await postBookingLedgerLines(tx, planConfirmationChargeLines(booking).postings);
    });
    const { syncInternetBankingPaymentsForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
    const invoice = { invoiceID: BANK_APPEAL_INVOICE, invoiceNumber: "INV-3583", status: "PAID", amountPaid: 200, payments: [{ paymentID: "race-3583-xpay", amount: 200, status: "AUTHORISED" }] };
    await syncInternetBankingPaymentsForPaidInvoice(invoice as unknown as Parameters<typeof syncInternetBankingPaymentsForPaidInvoice>[0], [paymentId], CLUB_FORMAT_TEST);
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { status: true, manuallyMarkedPaidAt: true } })).toEqual({ status: "SUCCEEDED", manuallyMarkedPaidAt: null });
    const { cancelBooking } = await import("@/lib/booking-cancel");
    // Cancelled to account credit: a hand-back is raised only for money marked paid by hand.
    expect((await cancelBooking(BANK_APPEAL, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: BANK_APPEAL } })).toBe(0);
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    const complete = (taskId: string) =>
      resolveManualRefundTask(
        { taskId, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
        CLUB_FORMAT_TEST,
      );
    const cancelOnly = { ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED"] };
    expect(about(await census(), BANK_APPEAL)).toEqual(cancelOnly);

    // A $40 appeal approved, its hand-back raised by the approval's own writer: open, it moved
    // nothing, and it is not the cancel's in-flight hand-back.
    const request = await prisma.refundRequest.create({
      data: { bookingId: BANK_APPEAL, memberId: MEMBER_ID, reason: "race 3583 bank appeal", requestedAmountCents: 4_000, status: "APPROVED", approvedAmountCents: 4_000, reviewedBy: OFFICER_ID, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
      select: { id: true },
    });
    const { raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
    expect(await prisma.$transaction((tx) => raiseRefundRequestHandBack(tx, { bookingId: BANK_APPEAL, paymentId: `${BANK_APPEAL}-payment`, refundRequestId: request.id, amountCents: 4_000, booking: { organiserSettled: false, parentBookingId: null, payment: null } }))).toBe(1);
    expect(about(await census(), BANK_APPEAL)).toEqual(cancelOnly);
    // PRICE agrees at a zero delta whatever the outcome says, so the outcome is read too: owed, not refunded.
    const { readApprovedAppealOutcomes } = await import("@/lib/refund-appeal-outcome");
    const open = await readApprovedAppealOutcomes(prisma, [{ id: request.id, status: "APPROVED", booking: { payment: { id: `${BANK_APPEAL}-payment` } } }]);
    expect(open.get(request.id)).toMatchObject({ handBackOwedCents: 4_000, handBackDismissedCents: 0 });

    // Paid back by the real resolver: the outcome reads $40 refunded, and PRICE names it.
    const appealTask = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BANK_APPEAL, status: "OPEN" }, select: { id: true } });
    await complete(appealTask.id);
    const paid = await census();
    // The paid hand-back raised the refunded total too, which its own mirror class explains.
    expect(about(paid, BANK_APPEAL)).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_HAND_BACK:REFUNDED", "REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED", "REFUND_APPEAL_PAID:PRICE"] });
    expect(paid.classes.REFUND_APPEAL_PAID.instances.filter((instance) => instance.bookingId === BANK_APPEAL)).toEqual([
      expect.objectContaining({ identity: "PRICE", cents: -4_000 }),
    ]);
  }, 120_000);

  it("#5185: report v3 agrees on the real writers' bookings, and a raise that skipped its R05 holds the gate as a hand-back class", async () => {
    // CASH's R01 is in the journal (the real settle), and its hand-back was raised and paid by the real writers.
    const report = await census();
    expect(report.identities.JOURNAL_REFUND_PAYABLE.applicable).toBeGreaterThan(0);
    expect(report.disagreements.filter((row) => row.bookingId.startsWith("race-3583-") && row.identity === "JOURNAL_REFUND_PAYABLE")).toEqual([]);
    expect(report.integrity.findings.filter((finding) => finding.bookingId.startsWith("race-3583-") && (HAND_BACK_CENSUS_CLASSES as readonly string[]).includes(finding.kind))).toEqual([]);

    // A hand-back task written as a door that skipped its R05 would leave it: in the hand-back era, with no debt.
    const task = await prisma.manualRefundTask.create({
      data: { bookingId: CASH, paymentId: `${CASH}-payment`, amountCents: 1_000, raisedAmountCents: 1_000, kind: "CANCELLED_BOOKING_HAND_BACK", reason: "race 3583: a raise with no journal debt" },
      select: { id: true },
    });
    try {
      const held = await census();
      expect(about(held, CASH)).toEqual({ ...NOTHING, integrity: ["HAND_BACK_WITHOUT_EVENT"], classes: ["REFUND_MIRROR_HAND_BACK:REFUNDED"] });
      expect(held.integrity.findings.find((finding) => finding.bookingId === CASH)).toMatchObject({ lineId: task.id });
      expect(held.integrity.counts.HAND_BACK_WITHOUT_EVENT).toBeGreaterThanOrEqual(1);
      expect(held.verdict).toBe("GATE_CLOSED");
    } finally {
      await prisma.manualRefundTask.delete({ where: { id: task.id } });
    }
  }, 120_000);
});
