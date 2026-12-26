/**
 * Real-PostgreSQL proofs of a bank transfer that arrives on a cancelled booking's
 * invoice when an EARLIER one was paid before the cancel (ALP-1131, `INV-PAY-184`): through the
 * REAL inbound settle, the REAL cancel under its policy, and the REAL task door.
 *
 * Case 1 is a booking paid in full and then cancelled. Case 2 is one half paid,
 * which the cancel records as a part payment (#3643) and settles under policy.
 * In both, the money that comes in after the cancel is owed back once, and what
 * the policy kept stays kept. Where the app cannot tell what was held before the
 * cancel, the officers are told once and nothing is owed.
 *
 * Every overlap here is proven: one side is held on a row or an advisory key, and
 * the other is seen queued behind it (`pg_blocking_pids`) before the first goes on.
 *
 * No provider is called: the alerts are spied on, and the cancel's reading of the
 * invoice is given. Ordinary Vitest runs skip the whole file. The race harness
 * (`concurrency-lock-races.realdb.test.ts`) imports it and runs it against a
 * disposable loopback PostgreSQL; it cleans its own `race-1131-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IB_LATE_CASH_UNPROVED_EVENT_KIND, IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";
import { raiseQueuedNote } from "./support/fake-xero-note-worker";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash } from "./support/organisation-late-cash";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1131";
const OFFICER_ID = `${PREFIX}-officer`;
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, INVOICE_ID, OLD_INVOICE_ID, OTHER_BOOKING_ID, OTHER_PAYMENT_ID, RISE_MODIFICATION_ID, CORRECTION, REFUND, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, deliverCash, withNoBedsLeft, closeHandBackTask } = organisationLateCash(PREFIX, fixture, () => prisma);

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: BOOKING_ID },
    orderBy: [{ occurrenceKey: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    select: { id: true, paymentId: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, occurrenceKey: true, reason: true },
  });

const receiptsNow = () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: [{ amountCents: "asc" }, { id: "asc" }], select: { kind: true, source: true, amountCents: true, reason: true } });

const creditsNow = async () =>
  (await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID }, orderBy: { amountCents: "asc" }, select: { amountCents: true } })).map((credit) => credit.amountCents);

/** The booking's charge on the journal: only then do the journal's censuses check it. */
async function chargedOnTheJournal(): Promise<void> {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, journal);
  });
}

/** What the finance screens call Net Collected for the booking's payment. */
async function netCollectedCents(): Promise<number> {
  const { netCollectedPaymentSelect } = await import("@/lib/additional-ledger-gap");
  const { getNetCollectedPaymentParts } = await import("@/lib/payment-net-collected");
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: netCollectedPaymentSelect });
  const parts = getNetCollectedPaymentParts(payment);
  return parts.heldCashCents + parts.keptCreditCents;
}

/**
 * Net Collected, the refunded total and both journal censuses, which have to agree.
 * A cancel that gave account credit leaves the receipt it collected standing against
 * the smaller charge, so the receipt census lists that credit (`OVER_COLLECTED`, as
 * docs/MAINTENANCE.md says it does): `cancelCreditCents` and no other finding, before
 * the late money and after it.
 */
async function expectBooksAgree({ cancelCreditCents, ...figures }: { netCents: number; refundedCents: number; cancelCreditCents: number }): Promise<void> {
  const { readBookingReceiptCensus, readBookingHandBackJournal, classifyHandBacks } = await import("@/lib/member-money");
  expect({ netCents: await netCollectedCents(), refundedCents: (await paymentFigures()).refundedAmountCents }).toEqual(figures);
  expect(await prisma.$transaction((tx) => readBookingReceiptCensus(tx, PAYMENT_ID))).toMatchObject(
    cancelCreditCents > 0 ? [{ kind: "OVER_COLLECTED", cents: cancelCreditCents }] : [],
  );
  const facts = (await readBookingHandBackJournal(prisma, [BOOKING_ID])).get(BOOKING_ID);
  expect(facts).toBeDefined();
  expect(classifyHandBacks(BOOKING_ID, facts!)).toEqual([]);
}

/** The REAL cancel where the club's policy gives `percentage` back, whatever the notice. Answers what it credited. */
async function cancelledAtPolicy(percentage: number): Promise<number> {
  const cancellation = await import("@/lib/cancellation");
  const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: percentage, creditRefundPercentage: percentage }]);
  try {
    return await fixture.cancelCredits();
  } finally {
    policy.mockRestore();
  }
}

/** What Xero tells the cancel of the invoice: this much of the $300 paid so far. */
async function withInvoicePartPaid<Result>(paidCents: number, run: () => Promise<Result>): Promise<Result> {
  const evidence = await import("@/lib/internet-banking-hold-payment-evidence");
  const read = vi.spyOn(evidence, "readHoldPaymentEvidence").mockResolvedValue({
    kind: "paid", readStartedAt: new Date(), invoices: [], fromRecordedLinkOnly: false, paidCents, cashComplete: true, amountDueCents: 30_000 - paidCents, paidInFull: false,
  } as never);
  try {
    return await run();
  } finally {
    read.mockRestore();
  }
}

/** Case 1: $300 paid, then cancelled. */
async function paidThenCancelled(percentage: number): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await chargedOnTheJournal();
  await deliverCash(30_000);
  expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, status: "SUCCEEDED" });
  expect(await cancelledAtPolicy(percentage)).toBe((30_000 * percentage) / 100);
}

/** Case 2: $150 of the $300 paid when the cancel reads the invoice. */
async function halfPaidThenCancelled(percentage: number): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await chargedOnTheJournal();
  expect(await withInvoicePartPaid(15_000, () => cancelledAtPolicy(percentage))).toBe((15_000 * percentage) / 100);
  expect(await receiptsNow()).toMatchObject([{ amountCents: 15_000, reason: "xero_part_payment_recognised_at_cancel" }]);
}

/** An officer put the late money right by hand before the app knew of it: account credit, which no late-cash words mark. */
const creditedByHand = (cents: number) =>
  prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "race-1131: extra bank transfer credited by hand" } });

/** The notices the officers are owed or were sent for money the app could not place. */
const noticesNow = async () =>
  (await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: "ib_late_cash_unproved" } }, select: { amountCents: true, snapshot: true } }))
    .map((row) => ({ amountCents: row.amountCents, ...(row.snapshot as { invoiceCashCents: number; receiptCents: number; toldOfCents: number | null; justRecordedCents: number; otherInvoice: boolean; alertSentAt: string | null }) }))
    .sort((a, b) => a.invoiceCashCents - b.invoiceCashCents);

const linkInvoice = (localModel: "Payment" | "BookingModification", localId: string, xeroObjectId: string, role: "PRIMARY_INVOICE" | "SUPPLEMENTARY_INVOICE") =>
  prisma.xeroObjectLink.create({ data: { localModel, localId, xeroObjectType: "INVOICE", xeroObjectId, role, active: true } });

/** A price rise billed on an invoice of its own. */
async function riseOnItsOwnInvoice(): Promise<void> {
  await prisma.bookingModification.create({
    data: { id: RISE_MODIFICATION_ID, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 5_000, changeFeeCents: 0 },
  });
  await linkInvoice("BookingModification", RISE_MODIFICATION_ID, `${PREFIX}-rise-invoice`, "SUPPLEMENTARY_INVOICE");
}

/** Another member booking whose bank transfer rides on this booking's invoice. */
const otherBookingOnTheInvoice = (status: "PENDING" | "SUCCEEDED") =>
  prisma.booking.create({
    data: {
      id: OTHER_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2027-10-01T00:00:00.000Z"), checkOut: new Date("2027-10-02T00:00:00.000Z"),
      status: status === "SUCCEEDED" ? "PAID" : "CONFIRMED", totalPriceCents: 10_000, finalPriceCents: 10_000,
      payment: {
        create: {
          id: OTHER_PAYMENT_ID, amountCents: 10_000, source: "INTERNET_BANKING", status, reference: "BOOKING-RACE1131B",
          transactions: { create: { kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 10_000, status, reason: status === "SUCCEEDED" ? "xero_invoice_paid_cash" : "internet_banking_booking_payment" } },
        },
      },
    },
  });

const CASES = [
  { name: "paid 300, then 400 in all", percentage: 50, held: 30_000, before: () => paidThenCancelled(50), cashCents: 40_000, owedCents: 10_000, keptCents: 15_000, refundedCents: 15_000 },
  { name: "paid 300, then 400 in all", percentage: 100, held: 30_000, before: () => paidThenCancelled(100), cashCents: 40_000, owedCents: 10_000, keptCents: 0, refundedCents: 30_000 },
  { name: "paid 300, then 400 in all", percentage: 0, held: 30_000, before: () => paidThenCancelled(0), cashCents: 40_000, owedCents: 10_000, keptCents: 30_000, refundedCents: 0 },
  { name: "half paid, then 300 in all", percentage: 50, held: 15_000, before: () => halfPaidThenCancelled(50), cashCents: 30_000, owedCents: 15_000, keptCents: 7_500, refundedCents: 7_500 },
  { name: "half paid, then 300 in all", percentage: 100, held: 15_000, before: () => halfPaidThenCancelled(100), cashCents: 30_000, owedCents: 15_000, keptCents: 0, refundedCents: 15_000 },
];

(RUN ? describe : describe.skip)("a bank transfer after a cancel, when an earlier one was paid before it, against PostgreSQL (ALP-1131)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  /** The officers' notice, an email of its own (its words are pinned in `email-sender-composed-note-binding.test.ts`). */
  let notice: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; errorMessage: string; paymentIntentId: string; memberName: string });

  const noticesSent = () => (notice.mock.calls as unknown[][]).map((call) => call[0] as Parameters<typeof import("@/lib/email").sendAdminLateCashAfterCancelAlert>[0]);

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
    await prisma.member.upsert({
      where: { id: OFFICER_ID },
      create: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Race", lastName: "Officer", passwordHash: "x" },
      update: {},
    });
  }, 60_000);

  beforeEach(async () => {
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(DELIVERED as never);
    notice = vi.spyOn(email, "sendAdminLateCashAfterCancelAlert").mockResolvedValue("sent");
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    alert.mockRestore();
    notice.mockRestore();
    cancelledEmail.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  describe("the money that came in after the cancel is owed back once", () => {
    it.each(CASES)("MUTATION LATER TRANSFER, $name at $percentage% back: one task, one receipt and one email, and the same report again adds nothing", async ({ before, held, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      const credits = await creditsNow();
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });

      await deliverCash(cashCents);
      expect(await tasksNow()).toMatchObject([
        { paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: owedCents, raisedAmountCents: owedCents, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:${cashCents}` },
      ]);
      expect((await receiptsNow()).map((row) => row.amountCents)).toEqual([held, owedCents].sort((a, b) => a - b));
      expect((await paymentFigures()).amountCents).toBe(cashCents);
      expect(alertsNow()).toMatchObject([{ amountCents: owedCents }]);
      // What the policy kept stays kept, and the refunded total waits for the task.
      expect(await creditsNow()).toEqual(credits);
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });

      const settled = [await tasksNow(), await receiptsNow(), await paymentFigures()];
      await deliverCash(cashCents);
      await deliverCash(cashCents);
      expect([await tasksNow(), await receiptsNow(), await paymentFigures()]).toEqual(settled);
      expect(alertsNow()).toHaveLength(1);
    });

    it.each(CASES)("HAND-CREDITED TWIN, $name at $percentage% back: at most one task, which says to check first and how to close it", async ({ before, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      await creditedByHand(owedCents);
      await deliverCash(cashCents);
      await deliverCash(cashCents);
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: owedCents }]);
      expect(tasks[0].reason).toContain("Check the invoice in Xero and the bank statement first.");
      expect(tasks[0].reason).toContain('if it was already added as account credit by hand, as "Raised in error"');
      expect(alertsNow()).toHaveLength(1);
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });
    });

    it.each(CASES)("PAID BACK, $name at $percentage% back: marking the task paid moves the refunded total by the task alone", async ({ before, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      await deliverCash(cashCents);
      await closeHandBackTask(owedCents);
      await expectBooksAgree({ netCents: keptCents, refundedCents: refundedCents + owedCents, cancelCreditCents: refundedCents });
      await deliverCash(cashCents);
      expect(await tasksNow()).toHaveLength(1);
    });
  });

  describe("the figure owed when the booking's money moved before the cancel", () => {
    it("MUTATION THIRD TRANSFER: each transfer owes only what the one before it did not, whether the first task was paid or dismissed", async () => {
      await paidThenCancelled(50);
      await deliverCash(40_000);
      await deliverCash(45_000);
      expect((await tasksNow()).map((task) => task.amountCents)).toEqual([10_000, 5_000]);
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      const [first, second] = await tasksNow();
      await resolveManualRefundTask({ taskId: first.id, resolution: "dismissed", note: "Credited by hand", actingMemberId: OFFICER_ID, recordedNightPrices: null, dismissReason: "raised-in-error" }, CLUB_FORMAT_TEST);
      expect(second.amountCents).toBe(5_000);
      await closeHandBackTask(5_000);
      await deliverCash(47_000);
      expect((await tasksNow()).map((task) => task.amountCents)).toEqual([10_000, 5_000, 2_000]);
    });

    it("refunded in part before the cancel: only the late money is owed, never the refund", async () => {
      await bookInvoicedAndCutTo(20_000);
      await deliverCash(30_000);
      await fixture.queueModificationNote(REFUND, 10_000, { noteWording: "refund" });
      await fixture.syncNote(REFUND, 10_000);
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
      const credited = await cancelledAtPolicy(50);
      await deliverCash(30_000);
      expect(await tasksNow()).toEqual([]);
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      expect(await creditsNow()).toEqual([credited]);
      expect(await noticesNow()).toEqual([]);
    });

    it("edited for less before it was paid, its correction on the invoice: the correction is no cash, and the late 100 dollars is owed", async () => {
      await bookInvoicedAndCutTo(20_000);
      await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, 10_000);
      const listedNotes = [{ id: CORRECTION.noteId, cents: 10_000 }];
      await deliverCash(20_000, { listedNotes });
      expect(await receiptsNow()).toMatchObject([{ amountCents: 20_000, reason: "xero_invoice_paid_cash" }]);
      expect(await cancelledAtPolicy(50)).toBe(10_000);
      await deliverCash(20_000, { listedNotes });
      expect(await tasksNow()).toEqual([]);
      await deliverCash(30_000, { listedNotes });
      await deliverCash(30_000, { listedNotes });
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      expect(await noticesNow()).toEqual([]);
    });

    // The app refuses to give an organisation a policy refund as credit, so what is kept is all of it.
    it("an organisation's booking: the late money is one hand-back task, and nobody is credited", async () => {
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      await ownedByOrganisation("PAYMENT_PENDING");
      await deliverCash(30_000);
      expect(await cancelledAtPolicy(0)).toBe(0);
      await deliverCash(30_000);
      expect(await tasksNow()).toEqual([]);
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 10_000 }]);
      expect(await prisma.memberCredit.count({ where: { sourceBookingId: BOOKING_ID } })).toBe(0);
    });

    it("cancelled again after the cancel: the second cancel changes nothing, and the late money is owed once", async () => {
      await paidThenCancelled(50);
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect((await cancelBooking(BOOKING_ID, MEMBER_ID, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).not.toBe(200);
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      expect(await creditsNow()).toEqual([15_000]);
    });

    it("a report Xero gives only in part owes and says nothing until the full one", async () => {
      await paidThenCancelled(50);
      await deliverCash(null);
      await deliverCash({ cents: 40_000, besideUnreadable: true });
      expect(await tasksNow()).toEqual([]);
      expect(alertsNow()).toEqual([]);
      expect(noticesSent()).toEqual([]);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
    });
  });

  it.each(CASES)("MUTATION NOTE SENT, $name at $percentage% back: paying the task back asks Xero for one refund note of the late money, and nothing is left uncovered", async ({ before, cashCents, owedCents, refundedCents }) => {
    await before();
    if (refundedCents > 0) await fixture.accountCreditNoteLands(refundedCents);
    await deliverCash(cashCents);
    const taskId = await closeHandBackTask(owedCents);
    const queued = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE", requestPayload: { path: ["handBackTaskId"], equals: taskId } }, select: { id: true } });
    expect(queued).toHaveLength(1);
    const noteId = `${PREFIX}-note`;
    expect(await raiseQueuedNote(queued[0].id, noteId)).toEqual([owedCents]);
    const total = owedCents / 100;
    await syncFakeXeroCreditNote({ creditNoteID: noteId, creditNoteNumber: "CN-RACE1131", status: "AUTHORISED", total, appliedAmount: 0, remainingCredit: total, updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"), allocations: [], payments: [] });
    const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true } });
    expect(payment.refundedAmountCents).toBe(refundedCents + owedCents);
    expect((await readRefundCreditNoteGap(payment)).uncoveredCents).toBe(0);
  });

  describe("where the app cannot tell what was held before the cancel, it owes nothing and says so once", () => {
    /** Each leaves a cancelled booking whose receipts do not prove what its invoice held. */
    const UNPROVED = [
      { name: "a receipt kept at the stored figure", receiptCents: 30_000, before: async () => { await bookInvoicedAndCutTo(30_000); await fixture.settleKept([]); await cancelledAtPolicy(50); } },
      { name: "a receipt an officer corrected", receiptCents: 28_000, before: async () => { await paidThenCancelled(50); await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { amountCents: 28_000, reason: "corrected_by_officer" } }); } },
      { name: "a part payment recognised across two invoices", receiptCents: 15_000, before: async () => { await halfPaidThenCancelled(50); await riseOnItsOwnInvoice(); } },
      { name: "a payment on another invoice as well", receiptCents: 30_000, otherInvoice: true, before: async () => { await paidThenCancelled(50); await linkInvoice("Payment", PAYMENT_ID, OLD_INVOICE_ID, "PRIMARY_INVOICE"); } },
      { name: "a settled payment whose receipt this delivery is the first to record", receiptCents: 0, justRecordedCents: 40_000, before: async () => { await paidThenCancelled(50); await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { status: "PENDING", reason: "internet_banking_booking_payment" } }); } },
    ];

    it.each(UNPROVED)("MUTATION UNPROVED, $name: no task, no credit, one email with both figures, and the same report again says nothing", async ({ before, receiptCents, justRecordedCents = 0, otherInvoice = false }) => {
      await before();
      const credits = await creditsNow();
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toEqual([]);
      expect(await creditsNow()).toEqual(credits);
      expect(await noticesNow()).toMatchObject([{ invoiceCashCents: 40_000, alertSentAt: expect.any(String) }]);
      expect(noticesSent()).toEqual([{
        memberName: "Queued Cancel", checkIn: expect.any(Date), checkOut: expect.any(Date), bookingId: BOOKING_ID,
        invoiceCashCents: 40_000, receiptCents, justRecordedCents, toldOfCents: null, newMoneyCents: 40_000 - receiptCents, otherInvoice, sharedInvoice: false,
        xeroInvoiceNumber: expect.any(String), xeroInvoiceUrl: expect.stringContaining(INVOICE_ID),
      }]);
      // Never the "Payment Failed" email, which a club can switch off.
      expect(alertsNow()).toEqual([]);
      // More money again is told once more, for the new amount, and still never becomes a task. An older, lower reading says nothing.
      await deliverCash(45_000);
      await deliverCash(40_000);
      await deliverCash(42_000);
      expect(await tasksNow()).toEqual([]);
      expect((await noticesNow()).map((notice) => notice.invoiceCashCents)).toEqual([40_000, 45_000]);
      expect(noticesSent()).toHaveLength(2);
      expect(noticesSent()[1]).toMatchObject({ toldOfCents: 40_000, newMoneyCents: 5_000, justRecordedCents: 0 });
    });

    it("MUTATION NEVER DEALT WITH: an organisation's transfer that v0.15.0 cancelled for want of beds, and owed nobody, is not taken for money dealt with", async () => {
      await bookInvoicedAndCutTo(30_000);
      await ownedByOrganisation("PAYMENT_PENDING");
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
      await withNoBedsLeft(() => deliverCash(30_000));
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).toEqual({ status: "CANCELLED" });
      // v0.15.0 raised no task here (ALP-1111): the receipt and the cancellation are all it left.
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      notice.mockClear();
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toEqual([]);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 40_000, receiptCents: 30_000, newMoneyCents: 10_000 }]);
    });

    it("MUTATION STICKY: once the officers were told, a payment whose receipts later look proved still raises no task", async () => {
      await UNPROVED[3].before();
      await deliverCash(40_000);
      // The link gone altogether: a retired one would still leave the receipts unproved.
      await prisma.xeroObjectLink.deleteMany({ where: { localId: PAYMENT_ID, xeroObjectId: OLD_INVOICE_ID } });
      await deliverCash(40_000);
      await deliverCash(45_000);
      expect(await tasksNow()).toEqual([]);
      expect(await noticesNow()).toHaveLength(2);
    });

    it("MUTATION TOLD BEFORE: the second notice asks only for what came since the first, not again for what the first named", async () => {
      await paidThenCancelled(50);
      await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { amountCents: 10_000, reason: "corrected_by_officer" } });
      await deliverCash(15_000);
      await deliverCash(17_000);
      expect(await noticesNow()).toMatchObject([
        { invoiceCashCents: 15_000, receiptCents: 10_000, toldOfCents: null, amountCents: 5_000 },
        { invoiceCashCents: 17_000, receiptCents: 10_000, toldOfCents: 15_000, amountCents: 2_000 },
      ]);
      expect(await tasksNow()).toEqual([]);
    });

    it("MUTATION RETIRED LINK: $300 received on invoice A, then the payment moved to invoice B: B's money is told, never a task short by what A held", async () => {
      await paidThenCancelled(50);
      // Paid on A (the old invoice); a repair retires its link and names B, the invoice Xero now reports.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: OLD_INVOICE_ID } });
      await linkInvoice("Payment", PAYMENT_ID, OLD_INVOICE_ID, "PRIMARY_INVOICE");
      await prisma.xeroObjectLink.updateMany({ where: { localId: PAYMENT_ID, xeroObjectId: OLD_INVOICE_ID }, data: { active: false } });
      // Within what the receipts hold, so nothing is said; from then on the payment is stamped with B.
      await deliverCash(20_000);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroInvoiceId: true } })).toEqual({ xeroInvoiceId: INVOICE_ID });
      expect(await noticesNow()).toEqual([]);
      await deliverCash(35_000);
      expect(await tasksNow()).toEqual([]);
      expect(await noticesNow()).toMatchObject([{ invoiceCashCents: 35_000, receiptCents: 30_000, otherInvoice: true }]);
      expect(noticesSent()).toMatchObject([{ otherInvoice: true }]);
    });

    it("MUTATION RESERVED ROW: a row the repair tool only reserved for another invoice moved no money, so the late 100 dollars is still owed", async () => {
      await paidThenCancelled(50);
      // As `xero-booking-repair-passes.ts` reserves it: an allocation's role, switched off.
      await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: OLD_INVOICE_ID, role: "ALLOCATION", active: false } });
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      expect(await noticesNow()).toEqual([]);
    });

    it("MUTATION OLD MONEY: a stored receipt says nothing while the cash is no more than it holds, its correction taken off", async () => {
      await fixture.keptWithCorrection(20_000);
      await cancelledAtPolicy(50);
      const listedNotes = [{ id: CORRECTION.noteId, cents: 10_000 }];
      await deliverCash(20_000, { listedNotes });
      expect(await noticesNow()).toEqual([]);
      expect(noticesSent()).toEqual([]);
      await deliverCash(25_000, { listedNotes });
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 25_000, receiptCents: 20_000, newMoneyCents: 5_000 }]);
      expect(await tasksNow()).toEqual([]);
    });

    it("MUTATION SHARED INVOICE: another booking's money on the invoice is counted, so only what neither booking's receipts hold is told", async () => {
      await paidThenCancelled(50);
      await otherBookingOnTheInvoice("SUCCEEDED");
      // This payment holds the invoice, so its turn is first; the settle then refuses to stamp the invoice on the other one (ALP-1153).
      const together = { alsoFor: [OTHER_PAYMENT_ID] };
      await expect(deliverCash(40_000, together)).rejects.toMatchObject({ code: "P2002" });
      expect(await noticesNow()).toEqual([]);
      await expect(deliverCash(45_000, together)).rejects.toMatchObject({ code: "P2002" });
      expect(await noticesNow()).toMatchObject([{ invoiceCashCents: 45_000, receiptCents: 40_000, amountCents: 5_000 }]);
      expect(await tasksNow()).toEqual([]);
    });

    it("MUTATION SHARED, STILL TO SETTLE: another booking's transfer waiting on the invoice is not this booking's late money", async () => {
      await paidThenCancelled(50);
      await otherBookingOnTheInvoice("PENDING");
      await expect(deliverCash(40_000, { alsoFor: [OTHER_PAYMENT_ID] })).rejects.toMatchObject({ code: "P2002" });
      expect(await noticesNow()).toEqual([]);
      expect(await tasksNow()).toEqual([]);
    });

    it("a card payment beside the transfer: nothing is owed by task or credit, and the officers are told once", async () => {
      await paidThenCancelled(50);
      await prisma.paymentTransaction.create({ data: { paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", amountCents: 5_000, status: "SUCCEEDED", reason: "additional", stripePaymentIntentId: `${PREFIX}-card` } });
      const credits = await creditsNow();
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toEqual([]);
      expect(await creditsNow()).toEqual(credits);
      expect(await noticesNow()).toHaveLength(1);
      expect(noticesSent()).toHaveLength(1);
      expect(alertsNow()).toEqual([]);
    });
  });

  describe("deliveries and a cancel that overlap", () => {
    const holdPaymentRow = () => fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${PAYMENT_ID} FOR UPDATE`);

    /** `first` stopped at the Payment row with `lock(1)` taken, and `second` seen queued behind it; then both let go. */
    async function overlapping(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
      const row = await holdPaymentRow();
      const runs: Array<Promise<unknown>> = [];
      const start = (run: () => Promise<unknown>) => {
        const started = run();
        started.catch(() => undefined);
        runs.push(started);
      };
      let overlapFailure: unknown = null;
      try {
        start(first);
        const [firstPid] = await fixture.untilQueuedBehind(row.pid);
        start(second);
        await fixture.untilQueuedBehind(firstPid);
      } catch (error) {
        overlapFailure = error;
      } finally {
        row.release();
        await Promise.allSettled([row.done, ...runs]);
      }
      await Promise.all(runs);
      if (overlapFailure) throw overlapFailure;
    }

    it.each(CASES)("MUTATION TWO AT ONCE, $name at $percentage% back: the second delivery waits for the first, then owes nothing more", async ({ before, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      await overlapping(() => deliverCash(cashCents), () => deliverCash(cashCents));
      expect(await tasksNow()).toMatchObject([{ amountCents: owedCents }]);
      expect(await receiptsNow()).toHaveLength(2);
      expect(alertsNow()).toHaveLength(1);
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });
    });

    it("MUTATION TWO AT ONCE, UNPROVED: two deliveries of one report write one notice and send one email", async () => {
      await bookInvoicedAndCutTo(30_000);
      await fixture.settleKept([]);
      await cancelledAtPolicy(50);
      await overlapping(() => deliverCash(40_000), () => deliverCash(40_000));
      expect(await noticesNow()).toMatchObject([{ invoiceCashCents: 40_000, alertSentAt: expect.any(String) }]);
      expect(noticesSent()).toHaveLength(1);
    });

    it("the cancel first, paid in full: the delivery waits for it, then owes the extra 100 dollars once", async () => {
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      await deliverCash(30_000);
      await overlapping(() => cancelledAtPolicy(50), () => deliverCash(40_000));
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
      await expectBooksAgree({ netCents: 15_000, refundedCents: 15_000, cancelCreditCents: 15_000 });
    });

    it("the delivery first, paid in full: the cancel settles the 300 dollars on record, and the next delivery owes the extra 100 dollars once", async () => {
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      await deliverCash(30_000);
      await overlapping(() => deliverCash(40_000), () => cancelledAtPolicy(50));
      expect(await creditsNow()).toEqual([15_000]);
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 10_000 }]);
    });

    it("the cancel first, half paid: the delivery waits for it, then owes the other half once", async () => {
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      await withInvoicePartPaid(15_000, () => overlapping(() => cancelledAtPolicy(50), () => deliverCash(30_000)));
      expect(await tasksNow()).toMatchObject([{ amountCents: 15_000 }]);
      await deliverCash(30_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 15_000 }]);
      expect(await creditsNow()).toEqual([7_500]);
      await expectBooksAgree({ netCents: 7_500, refundedCents: 7_500, cancelCreditCents: 7_500 });
    });

    it("the delivery first, half paid: the cancel is refused, and trying again settles all 300 dollars with nothing more owed", async () => {
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      const { cancelBooking } = await import("@/lib/booking-cancel");
      let refused: Awaited<ReturnType<typeof cancelBooking>> | null = null;
      const cancel = async () => (refused = await cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card"));
      await withInvoicePartPaid(15_000, () => overlapping(() => deliverCash(30_000), cancel));
      expect(refused).toMatchObject({ status: 409 });
      expect(await cancelledAtPolicy(50)).toBe(15_000);
      await deliverCash(30_000);
      expect(await tasksNow()).toEqual([]);
      expect(await creditsNow()).toEqual([15_000]);
      expect(await noticesNow()).toEqual([]);
    });
  });

  describe("an email lost after the commit", () => {
    /** A failed send keeps its claim, so its next try waits for that to age out. */
    async function ageTheClaim(): Promise<void> {
      const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
      const longAgo = new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS).toISOString();
      for (const marker of await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } } })) {
        const snapshot = marker.snapshot as { alertClaimedAt: string | null };
        if (snapshot.alertClaimedAt) await prisma.bookingEvent.update({ where: { id: marker.id }, data: { snapshot: { ...snapshot, alertClaimedAt: longAgo } } });
      }
    }

    async function noticedWithItsEmailLost(lost: "the send failed" | "it reached nobody" | "the process stopped before it"): Promise<void> {
      await bookInvoicedAndCutTo(30_000);
      await fixture.settleKept([]);
      await cancelledAtPolicy(50);
      if (lost !== "the process stopped before it") {
        if (lost === "the send failed") notice.mockRejectedValueOnce(new Error("mail is down") as never);
        else notice.mockResolvedValueOnce("undelivered");
        await deliverCash(40_000);
        expect(noticesSent()).toHaveLength(1);
        notice.mockClear();
      } else {
        const recount = await import("@/lib/xero-inbound/kept-settle-correction-recount");
        const stopped = vi.spyOn(recount, "afterKeptSettleCommits").mockResolvedValue([]);
        try {
          await deliverCash(40_000);
        } finally {
          stopped.mockRestore();
        }
        expect(noticesSent()).toEqual([]);
      }
      expect(await noticesNow()).toMatchObject([{ invoiceCashCents: 40_000, alertSentAt: null }]);
    }

    it.each(["the send failed", "it reached nobody", "the process stopped before it"] as const)("MUTATION LOST EMAIL, %s: the retry job sends it once", async (lost) => {
      const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
      const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
      await noticedWithItsEmailLost(lost);
      // Too soon: a recent notice belongs to its own delivery.
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      expect(noticesSent()).toEqual([]);
      await prisma.bookingEvent.updateMany({ where: { bookingId: BOOKING_ID }, data: { createdAt: new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS) } });
      await ageTheClaim();
      await Promise.all([retryCashSettlementAlerts(CLUB_FORMAT_TEST), retryCashSettlementAlerts(CLUB_FORMAT_TEST)]);
      // Before another delivery, which would send it too.
      expect(noticesSent()).toHaveLength(1);
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      await deliverCash(40_000);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 40_000, receiptCents: 30_000, newMoneyCents: 10_000 }]);
      expect(await noticesNow()).toMatchObject([{ alertSentAt: expect.any(String) }]);
    });

    it("or the same report, delivered again, sends it once", async () => {
      await noticedWithItsEmailLost("the process stopped before it");
      await deliverCash(40_000);
      await deliverCash(40_000);
      expect(noticesSent()).toHaveLength(1);
      expect(await noticesNow()).toHaveLength(1);
    });

    it("MUTATION MAIL DOWN FOR A MOMENT: a burst of deliveries uses one try, and the notice goes out once mail is back", async () => {
      await noticedWithItsEmailLost("the send failed");
      notice.mockRejectedValue(new Error("mail is down") as never);
      await Promise.all([deliverCash(40_000), deliverCash(40_000)]);
      await deliverCash(40_000);
      expect(noticesSent()).toEqual([]);
      expect(await noticesNow()).toMatchObject([{ alertSentAt: null, alertUndeliveredCount: 1 }]);
      notice.mockReset().mockResolvedValue("sent");
      await ageTheClaim();
      await deliverCash(40_000);
      expect(noticesSent()).toHaveLength(1);
      expect(await noticesNow()).toMatchObject([{ alertSentAt: expect.any(String) }]);
    });

    it("MUTATION EVERY ADDRESS REFUSED: it is tried three times, then no more, and Stuck states counts the booking", async () => {
      const { countExhaustedCashSettlementAlerts, listExhaustedCashSettlementAlerts, retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
      const before = await countExhaustedCashSettlementAlerts();
      notice.mockResolvedValue("undelivered");
      await noticedWithItsEmailLost("it reached nobody");
      await prisma.bookingEvent.updateMany({ where: { bookingId: BOOKING_ID }, data: { createdAt: new Date("2026-06-01T00:00:00.000Z") } });
      await ageTheClaim();
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      expect(await countExhaustedCashSettlementAlerts()).toBe(before);
      for (let run = 0; run < 3; run += 1) {
        await ageTheClaim();
        await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      }
      await ageTheClaim();
      await deliverCash(40_000);
      expect(noticesSent()).toHaveLength(2);
      expect(await countExhaustedCashSettlementAlerts()).toBe(before + 1);
      expect((await listExhaustedCashSettlementAlerts(50)).map((row) => row.booking.id)).toContain(BOOKING_ID);
      // An ask the recheck closed (#5561) is owed no email, so it is not listed however its sends went.
      await prisma.bookingEvent.updateMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } }, data: { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON } });
      expect(await countExhaustedCashSettlementAlerts()).toBe(before);
      expect((await listExhaustedCashSettlementAlerts(50)).map((row) => row.booking.id)).not.toContain(BOOKING_ID);
    });
  });
});
