/**
 * Real-PostgreSQL proof that a recount of a paid bank transfer's rows keeps the
 * invoice corrections its Xero links count (ALP-1068, `INV-PAY-126`), through
 * the REAL kept settle, the REAL inbound credit-note sync against a fake Xero,
 * the REAL writers that recount (`reconcilePaymentAggregates`: a card ask, a
 * card payment, a bank hand-back, a voided refund note undone) and the REAL
 * cancel, of a transfer still paid and of one already refunded in full.
 *
 * A correction counted on a transfer kept at the stored figure is on
 * `Payment.refundedAmountCents` and on no row, and the recount used to store
 * the rows' sum alone. So $300 paid less a $100 correction read as $300 paid
 * the moment an edit asked for $50 more, and a cancel credited the $100 again.
 * Now the total comes from the rows and the links together, whichever writer
 * runs last.
 *
 * Most cases stand on `keptThenRaised`: $300 recorded, a $100 correction
 * counted, then the price raised from $200 to $250, so $200 of the transfer is
 * the member's and $50 more is asked on a card.
 *
 * Stripe answers through the shared race double and Xero through a fake client,
 * so no provider is called. Ordinary Vitest runs skip the whole file. It reuses
 * the guarded, disposable loopback PostgreSQL the shard provisions (#1881); it
 * cleans its own `race-1068-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash } from "./support/organisation-late-cash";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const fixture = keptBankSettleFixture("race-1068");
const {
  MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, INVOICE_ID, CORRECTION, OTHER_PAYMENT_ID, clean, bookInvoicedAndCutTo,
  queueModificationNote, syncNote, voidNote, settleKept, cancelCredits, expectCancelCredits, expectHalfPolicyCancelCredits, excessMarkers,
  keptWithCorrection, keptWithSplitCorrection, untilQueuedBehind, holdLocks, parkLaterRepairs, until, accountCreditNoteLands, paymentFigures,
} = fixture;

const ASK_INTENT = "pi_race_1068_ask";
const REFUND_NOTE_ID = "race-1068-refund-note";

let prisma: PrismaClient;
let payments: typeof import("@/lib/payment-transactions");
let bookingCancel: typeof import("@/lib/booking-cancel");

const { ORGANISATION_ID, organisationUnpaid, deliverCash, lateCash, withNoBedsLeft, closeHandBackTask } = organisationLateCash("race-1068", fixture, () => prisma);

/** An edit's price as the booking holds it once saved. */
const priceNow = (cents: number) => prisma.booking.update({ where: { id: BOOKING_ID }, data: { finalPriceCents: cents, totalPriceCents: cents } });

/** $300 recorded, the $100 correction counted, then an edit raises the price from $200 to $250. */
async function keptThenRaised(): Promise<void> {
  await keptWithCorrection(20_000);
  await priceNow(25_000);
  expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
}

/** The edit's $50 card ask, as its mint records it. */
const askFifty = (store?: Parameters<(typeof payments)["upsertPaymentIntentTransaction"]>[0]["store"]) =>
  payments.upsertPaymentIntentTransaction({
    paymentId: PAYMENT_ID, kind: "ADDITIONAL", paymentIntentId: ASK_INTENT, amountCents: 5_000, carriedAskCents: 0, status: "PENDING", reason: "race_1068_ask", ...(store ? { store } : {}),
  });

/** A later writer that changes no refund: the recount alone. */
const recount = () => payments.reconcilePaymentAggregates({ paymentId: PAYMENT_ID });

/** The correction read from Xero again, unchanged but newer. */
const resync = (cents = 10_000) => syncNote(CORRECTION, cents, INVOICE_ID, new Date("2026-06-30T11:30:00.000Z"));

const rowsRefundedCents = async () =>
  (await prisma.paymentTransaction.aggregate({ where: { paymentId: PAYMENT_ID }, _sum: { refundedAmountCents: true } }))._sum.refundedAmountCents;

/** `cents` handed back by bank transfer, as its writers record it: the completed task, the allocation on the rows and its ledger line. */
async function handBack(cents: number): Promise<string> {
  const { postHandBackLedgerLine } = await import("@/lib/booking-ledger-hand-back");
  const taskId = "race-1068-hand-back";
  await prisma.$transaction(async (tx) => {
    await tx.manualRefundTask.create({
      data: {
        id: taskId, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: cents, raisedAmountCents: cents,
        status: "COMPLETED", completedAt: new Date(), completedByMemberId: MEMBER_ID, reason: "race-1068",
      },
    });
    await payments.applyLocalRefundAllocation({ paymentId: PAYMENT_ID, amountCents: cents, store: tx });
    await postHandBackLedgerLine({
      bookingId: BOOKING_ID, lodgeId: LODGE_ID, manualRefundTaskId: taskId, amountCents: cents, refundMethod: "internet-banking", paymentSource: "INTERNET_BANKING", officerMemberId: MEMBER_ID, store: tx,
    });
  });
  return taskId;
}

/** That hand-back's own refund note in Xero: its create row naming the hand-back, and its link to the payment. */
async function noteHandBack(taskId: string, cents: number): Promise<void> {
  const { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } = await import("@/lib/xero-operation-outbox-payload");
  const key = `payment:${PAYMENT_ID}:refund-credit-note:${cents}:v1:${REFUND_NOTE_ID}`;
  await prisma.xeroSyncOperation.create({
    data: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "SUCCEEDED",
      xeroObjectType: "CREDIT_NOTE", xeroObjectId: REFUND_NOTE_ID, xeroObjectNumber: `CN-${REFUND_NOTE_ID}`, correlationKey: key, idempotencyKey: key,
      queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE, completedAt: new Date("2026-06-01T00:00:00.000Z"),
      requestPayload: { refundMethod: "internet-banking", refundAmountCents: cents, watermarkCents: cents, allocation: { invoiceId: INVOICE_ID, amount: cents / 100 }, handBackTaskId: taskId },
    },
  });
  await prisma.xeroObjectLink.create({
    data: {
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: REFUND_NOTE_ID, xeroObjectNumber: `CN-${REFUND_NOTE_ID}`,
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: cents, watermarkCents: cents, status: "AUTHORISED", total: cents / 100 },
    },
  });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { xeroRefundCreditNoteId: REFUND_NOTE_ID } });
}

/** The payment as a release before ALP-1068 left it: a recount stored the rows' sum, so the correction is on neither. */
const droppedByAnOldRecount = () => prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 0, status: "SUCCEEDED" } });

/** What the refunded-total audit lists for this payment. */
async function audited(list: "findings" | "aboveRecount" = "findings") {
  const { auditRefundedTotalShortfalls } = await import("@/lib/refunded-total-shortfall-audit");
  const lines: Array<{ paymentId: string }> = (await auditRefundedTotalShortfalls({ db: prisma }))[list];
  return lines.filter((line) => line.paymentId === PAYMENT_ID);
}

/** $300 recorded, the $100 correction counted and the other $200 handed back: refunded in full, with $200 of it on the rows. Its price is $200. */
async function keptThenAllHandedBack(): Promise<void> {
  await keptWithCorrection(20_000);
  await handBack(20_000);
  expect(await rowsRefundedCents()).toBe(20_000);
  expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
}

const REFUNDED_WHOLE = { amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" };

/** What a refund appeal could still ask back. */
async function appealCeilingCents(): Promise<number> {
  const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
  return (await refundAppealApprovalCeiling(prisma, { id: PAYMENT_ID, bookingId: BOOKING_ID })).ceilingCents;
}

/** The payment's columns and its receipt's refunds, written as a case needs them. */
async function paymentAs(payment: Parameters<PrismaClient["payment"]["update"]>[0]["data"], receipt: Parameters<PrismaClient["paymentTransaction"]["update"]>[0]["data"]): Promise<void> {
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: receipt });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: payment });
}

const cancelNow = () => bookingCancel.cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");

/** That booking cancelled: no cancel is left to fold what a late settle counts. */
const organisationCancelledUnpaid = () => organisationUnpaid({ status: "CANCELLED" });

const rowsNow = async () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: { id: "asc" }, select: { id: true, amountCents: true, refundedAmountCents: true, status: true } });

/** An older $50 card charge whose refund an open recovery row still has to send. */
async function cardChargeOwedBack() {
  const paymentIntentId = "pi_race_1068_owed";
  const charge = await prisma.paymentTransaction.create({
    data: { paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: paymentIntentId, amountCents: 5_000, status: "SUCCEEDED", reason: "race_1068_owed", createdAt: new Date("2026-06-01T00:00:00.000Z") },
  });
  await prisma.paymentRecoveryOperation.create({
    data: {
      type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentIntentId, amountCents: 5_000,
      allocationPlan: [{ paymentTransactionId: charge.id, amountCents: 5_000 }], idempotencyKey: `${paymentIntentId}_refund`,
    },
  });
  return { charge };
}

const chargeRefundedCents = async (id: string) => (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id }, select: { refundedAmountCents: true } })).refundedAmountCents;

(RUN ? describe : describe.skip)("a recount keeps a paid bank transfer's counted invoice corrections, against PostgreSQL (ALP-1068)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma, bookingCancel } = await fixture.open());
    payments = await import("@/lib/payment-transactions");
  }, 60_000);

  beforeEach(async () => {
    await clean();
    // Stripe retires the ask when a cancel asks it to; no case refunds a card.
    stripeRaceHooks.cancel = async (id) => ({ status: "canceled", paymentIntent: { id, status: "canceled" } });
  });

  afterAll(async () => {
    resetStripeRaceHooks();
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
  });

  describe("a card ask after the correction", () => {
    it("MUTATION ASK: $100 stays refunded through the ask, another recount, and the note read again on either side of one", async () => {
      await keptThenRaised();
      await askFifty();
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
      // The correction is on no row, so the rows alone would say nothing came back.
      expect(await rowsRefundedCents()).toBe(0);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
      await resync();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    });

    it("MUTATION CANCEL: the cancel credits the $200 the member has left in the transfer, not $250, and a recount after it adds nothing", async () => {
      await keptThenRaised();
      await askFifty();
      await expectCancelCredits(20_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000 });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000 });
    });

    it("MUTATION CANCEL UNDER A POLICY: at 50% the cancel credits $100, not $125, and the total is the correction and that credit once each, before and after a recount", async () => {
      await keptThenRaised();
      await askFifty();
      await expectHalfPolicyCancelCredits(10_000);
      // The cancel put the correction on the rows, so a recount that added it again would say $300.
      expect(await rowsRefundedCents()).toBe(20_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 20_000 });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 20_000 });
    });

    it("MUTATION VOID: the correction voided after the ask comes off, one alert asks about its $100, and the cancel credits $250", async () => {
      await keptThenRaised();
      await askFifty();
      await voidNote(CORRECTION, 10_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000, snapshot: { uncountedNote: { creditNoteId: CORRECTION.noteId } } }]);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0 });
      await expectCancelCredits(25_000);
    });

    it("VOID, CANCELLED UNDER A POLICY: at 50% the cancel after the void credits $125", async () => {
      await keptThenRaised();
      await askFifty();
      await voidNote(CORRECTION, 10_000);
      await expectHalfPolicyCancelCredits(12_500);
    });

    it("MUTATION APPLIED CREDIT: $50 of account credit applied to the booking comes back beside the $200, never beside $250", async () => {
      await keptThenRaised();
      await prisma.memberCredit.createMany({
        data: [
          { memberId: MEMBER_ID, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "race-1068 grant" },
          { memberId: MEMBER_ID, amountCents: -5_000, type: "BOOKING_APPLIED", description: "race-1068 applied", appliedToBookingId: BOOKING_ID },
        ],
      });
      // The cancel gives back what the payment says was applied.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { creditAppliedCents: 5_000 } });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
      expect(await cancelCredits()).toBe(25_000);
      const credits = await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID, sourceBookingId: BOOKING_ID }, select: { amountCents: true, restoredFromBookingId: true } });
      expect(credits.map((credit) => [credit.restoredFromBookingId !== null, credit.amountCents]).sort()).toEqual([[false, 20_000], [true, 5_000]]);
    });

    it("MUTATION ASK PAID: $350 is recorded with $100 refunded, and the cancel gives back $250", async () => {
      await keptThenRaised();
      await askFifty();
      const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/internal/door-context");
      await payments.markPaymentIntentTransactionSucceeded({ journal: await resolveBookingMoneyPostingContext(), paymentIntentId: ASK_INTENT, amountCents: 5_000 });
      expect(await paymentFigures()).toEqual({ amountCents: 35_000, refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
      await expectCancelCredits(25_000);
    });
  });

  describe("a correction beside other refunds", () => {
    it("MUTATION CARD FIRST: a $300 card payment refunded whole before the transfer keeps its $300 beside the $100, and the cancel credits $200", async () => {
      await bookInvoicedAndCutTo(20_000);
      const earlier = new Date("2026-06-01T00:00:00.000Z");
      await prisma.paymentTransaction.create({
        data: {
          id: "race-1068-card", paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: "pi_race_1068_card", amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED", createdAt: earlier,
          refunds: { create: { paymentId: PAYMENT_ID, stripeRefundId: "re_race_1068_card", stripePaymentIntentId: "pi_race_1068_card", amountCents: 30_000, currency: "nzd", status: "succeeded", createdAt: earlier } },
        },
      });
      await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await syncNote(CORRECTION, 10_000);
      await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
      await recount();
      expect(await paymentFigures()).toMatchObject({ amountCents: 60_000, refundedAmountCents: 40_000 });
      await expectCancelCredits(20_000);
    });

    it("MUTATION HAND-BACK: $50 handed back by bank adds to the correction, $150 in all, and only the $50 is left once the note is voided", async () => {
      await keptThenRaised();
      await handBack(5_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
      expect(await rowsRefundedCents()).toBe(5_000);
      await voidNote(CORRECTION, 10_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 5_000 });
    });

    it("MUTATION QUIET: a hand-back whose note is not in Xero is held at the floor by a recount and by the audit without a log line, and by a credit note sync with one", async () => {
      await keptThenRaised();
      await handBack(5_000);
      const { default: logger } = await import("@/lib/logger");
      const warned = vi.spyOn(logger, "warn");
      const floorWarnings = () => warned.mock.calls.filter(([, message]) => typeof message === "string" && message.includes("floor"));
      try {
        await recount();
        await audited();
        expect(floorWarnings()).toEqual([]);
        await resync();
        expect(floorWarnings()).not.toEqual([]);
      } finally {
        warned.mockRestore();
      }
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
    });

    it("MUTATION OWN REFUND NOTE: the $50's own note in Xero is on the rows already, so the total stays $150, and undoing that note when it is voided leaves the correction's $100", async () => {
      await keptThenRaised();
      await noteHandBack(await handBack(5_000), 5_000);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });

      const { syncFakeXeroCreditNote } = await import("./support/fake-xero-credit-note-sync");
      await syncFakeXeroCreditNote({
        creditNoteID: REFUND_NOTE_ID, creditNoteNumber: `CN-${REFUND_NOTE_ID}`, status: "VOIDED", total: 50, appliedAmount: 0, remainingCredit: 0,
        updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"), allocations: [], payments: [],
      });
      const { followUpVoidedBankRefundNote } = await import("@/lib/bank-refund-void-follow-up");
      const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: REFUND_NOTE_ID }, select: { id: true } });
      expect(await followUpVoidedBankRefundNote(link.id)).toMatchObject({ outcome: "undone" });
      expect(await rowsRefundedCents()).toBe(0);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    });
  });

  describe("a correction that changes", () => {
    it("MUTATION CUT: the note cut to $60 in Xero counts $60, at its own sync and at the recount after it", async () => {
      await keptThenRaised();
      await askFifty();
      await syncNote(CORRECTION, 6_000, INVOICE_ID, new Date("2026-06-30T12:00:00.000Z"));
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 6_000 });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 6_000 });
    });

    it("MUTATION SPLIT: a $150 note split $100 and $50 over two bookings' invoices still counts all $150 on its own edit's payment, and the other payment is not touched", async () => {
      await keptWithSplitCorrection();
      await recount();
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 15_000 });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: OTHER_PAYMENT_ID }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: 0 });
    });

    it("MUTATION ASK FIRST, THEN THE VOID: the void waits for the ask's Payment row, takes the $100 off after it and asks about it once", async () => {
      await keptThenRaised();
      const ask = await holdLocks((tx) => askFifty(tx));
      const voiding = voidNote(CORRECTION, 10_000);
      try {
        await untilQueuedBehind(ask.pid);
        // Nothing of the void is in: the ask's total and the links it read still agree.
        expect(await fixture.correctionCounts()).toBe(true);
      } finally {
        ask.release();
        await ask.done;
        await voiding;
      }
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000 }]);
    });

    it("VOID FIRST, THEN THE ASK: an ask that lands between the void's own commits does not count the voided note again, and one alert asks about the $50 then above the price", async () => {
      await keptThenRaised();
      const repairs = await parkLaterRepairs("status write");
      const voiding = voidNote(CORRECTION, 10_000);
      try {
        await until(repairs.changeCommitted);
        await askFifty();
        expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      } finally {
        repairs.release();
        await voiding;
        repairs.restore();
      }
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      // Recorded when the void committed: $300 kept over a $250 booking, with nothing asked for yet.
      expect(await excessMarkers()).toMatchObject([{ amountCents: 5_000 }]);
    });

    // One case each: a second waiter on the row would queue behind the first, not behind the void.
    it.each([
      { name: "THE ASK: an ask", write: () => askFifty() },
      { name: "A RECOUNT: a recount alone", write: () => recount() },
    ])("MUTATION VOID HELD OPEN, THEN $name that queues on the Payment row while the void's status write is uncommitted reads the link it leaves, and stores nothing refunded", async ({ write }) => {
      await keptThenRaised();
      const retire = await import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations");
      const { decideBankTransferRefundedTotal } = retire;
      let voidPid = 0;
      let commit!: () => void;
      const mayCommit = new Promise<void>((resolve) => {
        commit = resolve;
      });
      // The status write's last step, in its own transaction: the link and the total are written, nothing is committed.
      const held = vi.spyOn(retire, "decideBankTransferRefundedTotal").mockImplementationOnce(async (tx, ...rest) => {
        const decided = await decideBankTransferRefundedTotal(tx, ...rest);
        voidPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        await mayCommit;
        return decided;
      });
      const repairs = await parkLaterRepairs("status write");
      const voiding = voidNote(CORRECTION, 10_000);
      let writing: Promise<unknown> | null = null;
      try {
        await until(() => voidPid > 0);
        writing = write();
        await untilQueuedBehind(voidPid);
        // Queued before the void is in: the committed links still count the correction.
        expect(await fixture.correctionCounts()).toBe(true);
        expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
        commit();
        await writing;
        expect(await fixture.correctionCounts()).toBe(false);
        expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      } finally {
        commit();
        repairs.release();
        await writing?.catch(() => undefined);
        await voiding;
        repairs.restore();
        held.mockRestore();
      }
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
    });
  });

  describe("a transfer refunded in full, cancelled after (the paid cancel refuses it)", () => {
    it("MUTATION FULL: the cancel credits nothing and puts the correction on the rows, so a late failed ask and a recount leave $300 and nothing to appeal for", async () => {
      await keptThenAllHandedBack();
      await askFifty();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      await expectCancelCredits(0);
      expect(await rowsRefundedCents()).toBe(30_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      await payments.markPaymentIntentTransactionFailed({ paymentIntentId: ASK_INTENT });
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      await recount();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      expect(await appealCeilingCents()).toBe(0);
    });

    it("MUTATION FULL, ASK MINTED LATE: an ask committed after the cancel's first read is retired with the correction already on the rows", async () => {
      await keptThenAllHandedBack();
      const minting = await holdLocks(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      });
      // Queued behind lock(1), so its first read saw no ask.
      let cancelling: Promise<unknown> | null = null;
      try {
        cancelling = cancelNow();
        await untilQueuedBehind(minting.pid);
        await askFifty();
      } finally {
        minting.release();
        await minting.done;
      }
      expect(await cancelling).toMatchObject({ status: 200 });
      expect(await prisma.paymentTransaction.findFirstOrThrow({ where: { stripePaymentIntentId: ASK_INTENT }, select: { status: true } })).toEqual({ status: "FAILED" });
      expect(await rowsRefundedCents()).toBe(30_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });

    it("MUTATION FULL, CLAIM LOST: a cancel that loses its claim leaves the rows at $200 on the live booking, and a recount says $300 as before", async () => {
      await keptThenAllHandedBack();
      const row = await holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${PAYMENT_ID} FOR UPDATE`);
      let cancelling: Promise<unknown> | null = null;
      try {
        cancelling = cancelNow();
        await untilQueuedBehind(row.pid);
        // Past the cancel's own read of the booking: its status-guarded claim now matches nothing.
        await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "COMPLETED" } });
      } finally {
        row.release();
        await row.done;
      }
      expect(await cancelling).toMatchObject({ status: 409 });
      expect(await rowsRefundedCents()).toBe(20_000);
      await recount();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });

    it("MUTATION FULL, CARD: a card payment refunded in full with $200 on its rows is not folded", async () => {
      await bookInvoicedAndCutTo(20_000);
      await paymentAs(
        { source: "STRIPE", status: "REFUNDED", refundedAmountCents: 30_000, stripePaymentIntentId: "pi_race_1068_card" },
        { source: "STRIPE", status: "PARTIALLY_REFUNDED", refundedAmountCents: 20_000, stripePaymentIntentId: "pi_race_1068_card" },
      );
      await expectCancelCredits(0);
      expect(await rowsRefundedCents()).toBe(20_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });

    it("MUTATION FULL, SUPERSEDED CHARGE: a card charge waiting for its own automatic refund takes none of the correction", async () => {
      await bookInvoicedAndCutTo(20_000);
      // $300 by transfer with $280 on its row, and a $50 superseded charge: only $20 of what no row shows has room on the transfer.
      await paymentAs({ status: "REFUNDED", amountCents: 35_000, refundedAmountCents: 35_000 }, { status: "PARTIALLY_REFUNDED", refundedAmountCents: 28_000 });
      const charge = await prisma.paymentTransaction.create({
        data: { paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: "pi_race_1068_superseded", amountCents: 5_000, status: "SUCCEEDED", reason: "race_1068_superseded" },
      });
      await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_SUPERSEDED_PAYMENT", status: "PENDING", bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentTransactionId: charge.id,
          paymentIntentId: "pi_race_1068_superseded", amountCents: 5_000, idempotencyKey: "refund-superseded-payment:race-1068",
        },
      });
      await expectCancelCredits(0);
      expect(await rowsRefundedCents()).toBe(30_000);
      expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: charge.id }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: 0 });
    });

    it("FULL, NEVER CAPTURED: a transfer that never arrived, its clearing note folded onto the payment, keeps empty rows and is marked failed", async () => {
      await bookInvoicedAndCutTo(20_000);
      await paymentAs({ status: "REFUNDED", refundedAmountCents: 30_000 }, {});
      await expectCancelCredits(0);
      expect(await rowsRefundedCents()).toBe(0);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "FAILED" });
    });

    it("MUTATION FULL, GROUP CHILD: a payment its organiser settled is not folded", async () => {
      await bookInvoicedAndCutTo(20_000);
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { organiserSettled: true } });
      await paymentAs({ status: "REFUNDED", refundedAmountCents: 30_000 }, { status: "PARTIALLY_REFUNDED", refundedAmountCents: 20_000 });
      await expectCancelCredits(0);
      expect(await rowsRefundedCents()).toBe(20_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });

    it("FULL, OWN NOTE LIVE: with the $200's own refund note in Xero the links count $300 too, and the total is $300, never more", async () => {
      await keptThenAllHandedBack();
      await noteHandBack("race-1068-hand-back", 20_000);
      await askFifty();
      await expectCancelCredits(0);
      await payments.markPaymentIntentTransactionFailed({ paymentIntentId: ASK_INTENT });
      await recount();
      expect(await rowsRefundedCents()).toBe(30_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });
  });

  describe("cash that arrives for an organisation's booking already cancelled", () => {
    it.each([
      { cash: 5_000, folded: 10_000, total: 15_000, name: "$50, $150 in all" },
      { cash: 20_000, folded: 10_000, total: 30_000, name: "$200, $300 in all" },
      { cash: 30_000, folded: 0, total: 30_000, name: "the whole $300, which leaves the correction no room" },
    ])("MUTATION LATE CASH: handing back $name, before and after a recount", async ({ cash, folded, total }) => {
      await organisationCancelledUnpaid();
      await lateCash(cash);
      expect(await rowsRefundedCents()).toBe(folded);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
      await closeHandBackTask(cash);
      expect(await rowsRefundedCents()).toBe(total);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: total });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: total });
    });

    it("MUTATION LATE CASH, STORED ALREADY: $100 on an unpaid transfer already marked failed, then $50: $150 in all once handed back, and after a recount", async () => {
      await organisationCancelledUnpaid();
      await lateCash(5_000, { refundedAmountCents: 10_000, status: "FAILED" });
      expect(await rowsRefundedCents()).toBe(10_000);
      await closeHandBackTask(5_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
    });

    // Receipts of $100 and $200: no one of them holds the last two hand-backs.
    it.each(
      [20_000, 25_000, 30_000].flatMap((cash) => (["older", "newer"] as const).map((small) => ({ cash, small }))),
    )("MUTATION LATE CASH, TWO RECEIPTS: $cash cents over two receipts, the smaller one the $small, is handed back in full", async ({ cash, small }) => {
      await organisationCancelledUnpaid();
      await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { amountCents: 20_000, createdAt: new Date("2026-06-15T00:00:00.000Z") } });
      await prisma.paymentTransaction.create({
        data: {
          id: "race-1068-second-receipt", paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 10_000, status: "PENDING", reference: "BOOKING-RACE4449",
          reason: "internet_banking_booking_payment", xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-4449", createdAt: new Date(small === "older" ? "2026-06-01T00:00:00.000Z" : "2026-06-20T00:00:00.000Z"),
        },
      });
      await lateCash(cash);
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
      expect(await rowsRefundedCents()).toBe(Math.min(10_000, 30_000 - cash));
      await closeHandBackTask(cash);
      expect(await rowsRefundedCents()).toBe(30_000);
      await recount();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
    });

    it("LATE CASH, DELIVERED AGAIN: the same report before and after the task is closed changes nothing", async () => {
      await organisationCancelledUnpaid();
      await lateCash(5_000);
      const settled = [await paymentFigures(), await rowsNow()];
      await deliverCash(5_000);
      expect([await paymentFigures(), await rowsNow()]).toEqual(settled);
      await closeHandBackTask(5_000);
      const closed = [await paymentFigures(), await rowsNow()];
      await deliverCash(5_000);
      expect([await paymentFigures(), await rowsNow()]).toEqual(closed);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(1);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
    });

    it("MUTATION LATE CASH, CARD REFUND OWED: a card charge whose own refund is still to be sent takes none of the correction, and the cash is handed back", async () => {
      await organisationCancelledUnpaid();
      const { charge } = await cardChargeOwedBack();
      await lateCash(20_000);
      expect(await rowsRefundedCents()).toBe(10_000);
      expect(await chargeRefundedCents(charge.id)).toBe(0);
      await closeHandBackTask(20_000);
      expect(await chargeRefundedCents(charge.id)).toBe(0);
      expect(await rowsRefundedCents()).toBe(30_000);
    });

    it("MUTATION NO BEDS LEFT: the settle cancels the organisation's booking and folds the correction, so $200 handed back leaves nothing to appeal for", async () => {
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await withNoBedsLeft(() => lateCash(20_000, { refundedAmountCents: 2_500, internetBankingHoldSlots: false }));
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).toEqual({ status: "CANCELLED" });
      expect(await rowsRefundedCents()).toBe(10_000);
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
      const settled = await rowsNow();
      await deliverCash(20_000);
      expect(await rowsNow()).toEqual(settled);
      await closeHandBackTask(20_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      await recount();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      expect(await appealCeilingCents()).toBe(0);
    });

    it("MUTATION NO BEDS LEFT, CASH UNREADABLE: the task leaves the counted correction out, so it is folded beside $200 and handing that back leaves nothing to appeal for", async () => {
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await withNoBedsLeft(() => lateCash(null, { refundedAmountCents: 2_500, internetBankingHoldSlots: false }));
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).toEqual({ status: "CANCELLED" });
      expect(await rowsRefundedCents()).toBe(10_000);
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
      await closeHandBackTask(20_000);
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      await recount();
      expect(await paymentFigures()).toEqual(REFUNDED_WHOLE);
      expect(await appealCeilingCents()).toBe(0);
    });
  });

  describe("payments an older release left wrong", () => {
    it("MUTATION AUDIT, LIVE: a dropped correction is listed short by the correction for another reason, and the next recount, or the note read again, puts it back and clears it", async () => {
      await keptThenRaised();
      expect(await audited()).toEqual([]);
      await droppedByAnOldRecount();
      expect(await audited()).toMatchObject([
        { invoiceCorrectionCents: 10_000, recountedCents: 10_000, expectedFloorCents: 10_000, shortfallCents: 10_000, attributableCents: 0, unattributedCents: 10_000 },
      ]);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
      expect(await audited()).toEqual([]);
      // So does reading the note from Xero again, which is what an officer can ask for.
      await droppedByAnOldRecount();
      await resync();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
      expect(await audited()).toEqual([]);
    });

    // ALP-1230 (`INV-PAY-196`): $300 paid less the $100 correction leaves $200, whatever the price. Before, the cancel
    // credited the whole price here ($250, $280 and $300, or $125 at 50%): $50, $80, $100 and $25 too much.
    it.each([
      { policy: "100%", price: 25_000, credited: 20_000, cancel: expectCancelCredits },
      { policy: "100%", price: 28_000, credited: 20_000, cancel: expectCancelCredits },
      { policy: "100%", price: 30_000, credited: 20_000, cancel: expectCancelCredits },
      { policy: "50%", price: 25_000, credited: 10_000, cancel: expectHalfPolicyCancelCredits },
    ])("MUTATION CANCEL, DROPPED: a $policy cancel of a $price cent booking counts a correction an older recount dropped: $credited cents credited, and the total whole at once", async ({ price, credited, cancel }) => {
      await keptThenRaised();
      await priceNow(price);
      await droppedByAnOldRecount();
      await cancel(credited);
      const whole = 10_000 + credited;
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: whole });
      expect(await rowsRefundedCents()).toBe(whole);
      expect(await appealCeilingCents()).toBe(30_000 - whole);
      expect(await audited()).toEqual([]);
      await accountCreditNoteLands(credited);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: whole });
      expect(await audited()).toEqual([]);
      expect(await audited("aboveRecount")).toEqual([]);
    });

    it("MUTATION (ALP-1230): an invoice correction counts on the total but gave no money back, so an officer never sees it as a refund", async () => {
      await keptThenRaised();
      const { readRefundsOnRecord } = await import("@/lib/xero-inbound/refunds-on-record");
      const listed = () => readRefundsOnRecord(prisma, { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, aboutNoteIds: [] });
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
      expect(await listed()).toEqual([]);
      // What the payment counts beyond it still shows.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 15_000 } });
      expect(await listed()).toEqual([{ how: "unknown", cents: 5_000, at: null, creditNoteNumber: null }]);
    });

    it("MUTATION CANCEL, DROPPED BESIDE A REFUND: the cancel puts the correction beside the $50 the rows hold, so nothing is left to appeal for", async () => {
      await keptThenRaised();
      await droppedByAnOldRecount();
      await prisma.$transaction((tx) => payments.applyLocalRefundAllocation({ paymentId: PAYMENT_ID, amountCents: 5_000, store: tx }));
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 5_000 } });
      // $300 paid, less the $100 correction and the $50 refund.
      await expectCancelCredits(15_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000, status: "REFUNDED" });
      expect(await rowsRefundedCents()).toBe(30_000);
      expect(await appealCeilingCents()).toBe(0);
    });

    /** A cancel as a release before ALP-1230 left it: the price credited though the correction had been dropped, and only that on the rows. */
    async function cancelledByAnOldRelease(credited: number): Promise<void> {
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
      await prisma.$transaction((tx) => payments.applyLocalRefundAllocation({ paymentId: PAYMENT_ID, amountCents: credited, store: tx }));
      await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: credited, type: "CANCELLATION_REFUND", description: "race-1068 cancelled", sourceBookingId: BOOKING_ID } });
      const { enqueueXeroAccountCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
      await enqueueXeroAccountCreditNoteOperation(PAYMENT_ID, credited);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: credited });
    }

    it.each([
      { price: 25_000, credited: 25_000 },
      { price: 28_000, credited: 28_000 },
      { price: 30_000, credited: 30_000 },
      { price: 25_000, credited: 12_500 },
    ])("MUTATION AUDIT, CANCELLED: an older release's cancel over a dropped correction, crediting $credited cents of a $price cent price, is listed short by the correction, still after a recount and once the credit's own note is in Xero", async ({ price, credited }) => {
      await keptThenRaised();
      await priceNow(price);
      await droppedByAnOldRecount();
      await cancelledByAnOldRelease(credited);
      const listed = [{
        invoiceCorrectionCents: 10_000, recountedCents: 0, cancelledRowsCents: credited, accountCreditCents: credited, expectedFloorCents: credited + 10_000,
        shortfallCents: 10_000, attributableCents: 0, unattributedCents: 10_000,
      }];
      expect(await audited()).toMatchObject(listed);
      await recount();
      expect(await audited()).toMatchObject(listed);
      // The ordinary outcome: the links now count the credit beside the correction, and the stored total reads whole.
      await accountCreditNoteLands(credited);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: Math.min(30_000, credited + 10_000) });
      expect(await audited()).toMatchObject(listed);
      expect(await audited("aboveRecount")).toEqual([]);
    });

    it("MUTATION AUDIT, REFUNDED IN FULL: one an older release cancelled without the fold is listed as above what a recount would store, until a recount lowers it", async () => {
      await keptThenAllHandedBack();
      expect(await audited("aboveRecount")).toEqual([]);
      // As that release left it: CANCELLED, with the correction on the total alone.
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
      expect(await audited("aboveRecount")).toEqual([
        { paymentId: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: 30_000, refundedAmountCents: 30_000, wouldStoreCents: 20_000, invoiceCorrectionCents: 10_000 },
      ]);
      await recount();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 20_000 });
      // Now it looks like any other cancelled payment: nothing can tell it apart.
      expect(await audited("aboveRecount")).toEqual([]);
    });

    it("MUTATION AUDIT REACH: the audit's one read of the live links answers as the recount's own read does, whichever link is the live one", async () => {
      const { hasLiveNoteLink, loadLiveNoteLinkReach } = await import("@/lib/xero-inbound/live-note-link");
      await keptThenRaised();
      const mine = { localId: { in: [PAYMENT_ID, BOOKING_ID, CORRECTION.modificationId] } };
      const allocation = await prisma.xeroObjectLink.findFirstOrThrow({ where: { ...mine, xeroObjectType: "ALLOCATION", active: true } });
      const payment = { id: PAYMENT_ID, bookingId: BOOKING_ID, xeroInvoiceId: INVOICE_ID as string | null };
      const unstamped = { ...payment, xeroInvoiceId: null };
      const both = async (asked: typeof payment) => [await hasLiveNoteLink(prisma, asked), (await loadLiveNoteLinkReach(prisma))(asked)];
      const onlyLive = async (where: Parameters<PrismaClient["xeroObjectLink"]["updateMany"]>[0]["where"]) => {
        await prisma.xeroObjectLink.updateMany({ where: mine, data: { active: false } });
        await prisma.xeroObjectLink.updateMany({ where: { AND: [mine, where ?? {}] }, data: { active: true } });
      };
      // The note on its edit, then on the booking itself.
      await onlyLive({ xeroObjectType: "CREDIT_NOTE" });
      expect(await both(unstamped)).toEqual([true, true]);
      await prisma.xeroObjectLink.updateMany({ where: { ...mine, xeroObjectType: "CREDIT_NOTE" }, data: { localModel: "Booking", localId: BOOKING_ID } });
      expect(await both(unstamped)).toEqual([true, true]);
      // The allocation: on the payment's stamped invoice, then only on one it is linked to, then on no invoice of its own.
      await onlyLive({ id: allocation.id });
      expect(await both(payment)).toEqual([true, true]);
      expect(await both(unstamped)).toEqual([false, false]);
      await onlyLive({ OR: [{ id: allocation.id }, { xeroObjectType: "INVOICE" }] });
      expect(await both(unstamped)).toEqual([true, true]);
      // The allocation on the payment itself, naming no invoice.
      await onlyLive({ id: allocation.id });
      await prisma.xeroObjectLink.update({ where: { id: allocation.id }, data: { localModel: "Payment", localId: PAYMENT_ID, metadata: {} } });
      expect(await both(unstamped)).toEqual([true, true]);
      await onlyLive({ xeroObjectType: "INVOICE" });
      expect(await both(payment)).toEqual([false, false]);
    });

    it.each([
      { policy: "100%", credited: 20_000, cancel: expectCancelCredits },
      { policy: "50%", credited: 10_000, cancel: expectHalfPolicyCancelCredits },
    ])("AUDIT, CANCELLED RIGHT: a $policy cancel that counted the correction once is not listed", async ({ credited, cancel }) => {
      await keptThenRaised();
      await askFifty();
      await cancel(credited);
      expect(await audited()).toEqual([]);
      expect(await audited("aboveRecount")).toEqual([]);
      await accountCreditNoteLands(credited);
      expect(await audited()).toEqual([]);
      expect(await audited("aboveRecount")).toEqual([]);
    });
  });
});
