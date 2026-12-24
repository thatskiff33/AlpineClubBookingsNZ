/**
 * Real-PostgreSQL proof that a recount of a paid bank transfer's rows keeps the
 * invoice corrections its Xero links count (ALP-1068, `INV-PAY-126`), through
 * the REAL kept settle, the REAL inbound credit-note sync against a fake Xero,
 * the REAL writers that recount (`reconcilePaymentAggregates`: a card ask, a
 * card payment, a bank hand-back, a voided refund note undone) and the REAL
 * cancel.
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
 * Stripe answers through the shared race double and Xero through a fake
 * client, so no provider is called. Ordinary Vitest runs skip the whole file.
 * It reuses the guarded, disposable loopback PostgreSQL
 * `concurrency-lock-races.realdb.test.ts` provisions (#1881), which imports
 * this file so CI reaches it; it cleans its own `race-1068-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const fixture = keptBankSettleFixture("race-1068");
const {
  MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, INVOICE_ID, CORRECTION, OTHER_PAYMENT_ID, clean, bookInvoicedAndCutTo,
  queueModificationNote, syncNote, voidNote, settleKept, cancelCredits, expectCancelCredits, expectHalfPolicyCancelCredits, excessMarkers,
  keptWithCorrection, keptWithSplitCorrection, untilQueuedBehind, holdLocks, parkLaterRepairs, until, paymentFigures,
} = fixture;

const ASK_INTENT = "pi_race_1068_ask";
const REFUND_NOTE_ID = "race-1068-refund-note";

let prisma: PrismaClient;
let payments: typeof import("@/lib/payment-transactions");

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

/** $50 handed back by bank transfer, as its writers record it: the completed task, the allocation on the rows and its ledger line. */
async function handBackFifty(): Promise<string> {
  const { postHandBackLedgerLine } = await import("@/lib/booking-ledger-hand-back");
  const taskId = "race-1068-hand-back";
  await prisma.$transaction(async (tx) => {
    await tx.manualRefundTask.create({
      data: {
        id: taskId, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 5_000, raisedAmountCents: 5_000,
        status: "COMPLETED", completedAt: new Date(), completedByMemberId: MEMBER_ID, reason: "race-1068",
      },
    });
    await payments.applyLocalRefundAllocation({ paymentId: PAYMENT_ID, amountCents: 5_000, store: tx });
    await postHandBackLedgerLine({
      bookingId: BOOKING_ID, lodgeId: LODGE_ID, manualRefundTaskId: taskId, amountCents: 5_000, refundMethod: "internet-banking", paymentSource: "INTERNET_BANKING", officerMemberId: MEMBER_ID, store: tx,
    });
  });
  return taskId;
}

/** The $50's own refund note in Xero: its create row naming the hand-back, and its link to the payment. */
async function noteHandBack(taskId: string): Promise<void> {
  const { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } = await import("@/lib/xero-operation-outbox-payload");
  const key = `payment:${PAYMENT_ID}:refund-credit-note:5000:v1:${REFUND_NOTE_ID}`;
  await prisma.xeroSyncOperation.create({
    data: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "SUCCEEDED",
      xeroObjectType: "CREDIT_NOTE", xeroObjectId: REFUND_NOTE_ID, xeroObjectNumber: `CN-${REFUND_NOTE_ID}`, correlationKey: key, idempotencyKey: key,
      queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE, completedAt: new Date("2026-06-01T00:00:00.000Z"),
      requestPayload: { refundMethod: "internet-banking", refundAmountCents: 5_000, watermarkCents: 5_000, allocation: { invoiceId: INVOICE_ID, amount: 50 }, handBackTaskId: taskId },
    },
  });
  await prisma.xeroObjectLink.create({
    data: {
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: REFUND_NOTE_ID, xeroObjectNumber: `CN-${REFUND_NOTE_ID}`,
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, watermarkCents: 5_000, status: "AUTHORISED", total: 50 },
    },
  });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { xeroRefundCreditNoteId: REFUND_NOTE_ID } });
}

/** The payment as a release before ALP-1068 left it: a recount stored the rows' sum, so the correction is on neither. */
const droppedByAnOldRecount = () => prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 0, status: "SUCCEEDED" } });

/** What the refunded-total audit lists for this payment. */
async function audited() {
  const { auditRefundedTotalShortfalls } = await import("@/lib/refunded-total-shortfall-audit");
  return (await auditRefundedTotalShortfalls({ db: prisma })).findings.filter((finding) => finding.paymentId === PAYMENT_ID);
}

(RUN ? describe : describe.skip)("a recount keeps a paid bank transfer's counted invoice corrections, against PostgreSQL (ALP-1068)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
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
      await handBackFifty();
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 });
      expect(await rowsRefundedCents()).toBe(5_000);
      await voidNote(CORRECTION, 10_000);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 5_000 });
    });

    it("MUTATION OWN REFUND NOTE: the $50's own note in Xero is on the rows already, so the total stays $150, and undoing that note when it is voided leaves the correction's $100", async () => {
      await keptThenRaised();
      await noteHandBack(await handBackFifty());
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
  });

  describe("payments an older release left wrong", () => {
    it("MUTATION AUDIT, LIVE: a dropped correction is listed $100 short for another reason, and the next recount, or the note read again, puts it back and clears it", async () => {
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

    it("MUTATION AUDIT, CANCELLED: a cancel that credited $250 over a dropped correction is listed $50 short, and stays so, for a person to decide", async () => {
      await keptThenRaised();
      await droppedByAnOldRecount();
      await expectCancelCredits(25_000);
      const listed = [{ invoiceCorrectionCents: 10_000, recountedCents: 0, accountCreditCents: 25_000, expectedFloorCents: 30_000, shortfallCents: 5_000, attributableCents: 0, unattributedCents: 5_000 }];
      expect(await audited()).toMatchObject(listed);
      await recount();
      expect(await audited()).toMatchObject(listed);
    });

    it("AUDIT, CANCELLED RIGHT: a cancel that counted the correction once is not listed", async () => {
      await keptThenRaised();
      await askFifty();
      await expectHalfPolicyCancelCredits(10_000);
      expect(await audited()).toEqual([]);
    });
  });
});
