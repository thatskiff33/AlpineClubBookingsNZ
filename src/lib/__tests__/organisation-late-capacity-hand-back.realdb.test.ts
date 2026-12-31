/**
 * Real-PostgreSQL proof that an organisation's bank transfer which arrives once
 * the lodge has no beds left is owed back like one that arrives after its
 * booking was cancelled (ALP-1111, `INV-PAY-117`, `INV-PAY-126`): one hand-back
 * task with its refund debt, no account credit, no account-credit note, and an
 * event, an officers' alert and an email that say so. Through the REAL inbound
 * settle and the REAL closer.
 *
 * Before it, that arm logged a warning and raised nothing, while it recorded a
 * credit that was never made, told the organisation it had one, and queued the
 * Xero note for it - which, once in Xero, made the payment read as refunded.
 *
 * The already-cancelled arm is run beside it wherever the rule is one rule:
 * both raise the task through `handBackOrganisationLateCash` (`INV-SSOT`).
 *
 * No provider is called: the alert and the cancellation notices' delivery are spied on, and the Xero notes are read
 * as the outbox rows that would send them. Ordinary Vitest runs skip the whole
 * file. It reuses the guarded, disposable loopback PostgreSQL the shard
 * provisions (#1881); it cleans its own `race-1111-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwedLodgeFullNotices } from "@/lib/lodge-full-cancellation-notices";
import { formatCents } from "@/lib/utils";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash, type ReportedCash } from "./support/organisation-late-cash";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1111";
/** The email's refund line when no figure is settled: it names none and promises nothing. */
const CLUB_TO_CHECK = "The club will check your bank transfer for this booking and will be in touch about any refund.";
/** The end of the caution a figure Xero did not give in full carries, so nothing of it was cut off. */
const DISMISS_ADVICE = 'dismiss this as "The money never arrived". If another amount did, dismiss it as "Raised in error", return that and raise its Xero credit note by hand.';
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, OTHER_BOOKING_ID, OTHER_PAYMENT_ID, CHECK_IN, CHECK_OUT, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, organisationUnpaid, deliverCash, lateCash, withNoBedsLeft, closeHandBackTask } = organisationLateCash(PREFIX, fixture, () => prisma);

/** The two settles that owe an organisation its cash back. */
type Arm = "NO BEDS LEFT" | "ALREADY CANCELLED";
const ARMS: Arm[] = ["NO BEDS LEFT", "ALREADY CANCELLED"];

/** The organisation's $300 booking, its invoice at the price and no correction. */
async function organisationBooked(arm: Arm): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await ownedByOrganisation(arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED");
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
}

/** The same booking cut to $200, the $100 correction in Xero, settled at the stored $300. */
async function correctedCashArrives(arm: Arm, cash: ReportedCash): Promise<void> {
  await organisationUnpaid({ status: arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED" });
  await arrives(arm, () => lateCash(cash, { refundedAmountCents: 2_500, internetBankingHoldSlots: false }));
}

const arrives = (arm: Arm, deliver: () => Promise<unknown>) => (arm === "NO BEDS LEFT" ? withNoBedsLeft(deliver) : deliver().then(() => undefined));

/** `deliver` run with `paymentId` first in every read of several payments, as PostgreSQL may return them; the orders read. */
async function settleReadsFirst(paymentId: string, deliver: () => Promise<unknown>): Promise<string[][]> {
  const readOrders: string[][] = [];
  const findMany = prisma.payment.findMany.bind(prisma.payment) as (args?: unknown) => Promise<Array<{ id: string }>>;
  const read = vi.spyOn(prisma.payment, "findMany").mockImplementation((async (args?: unknown) => {
    const rows = await findMany(args);
    if (rows.length < 2) return rows;
    const ordered = [...rows.filter((row) => row.id === paymentId), ...rows.filter((row) => row.id !== paymentId)];
    readOrders.push(ordered.map((row) => row.id));
    return ordered;
  }) as never);
  try {
    await deliver();
  } finally {
    read.mockRestore();
  }
  return readOrders;
}

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: { in: [BOOKING_ID, OTHER_BOOKING_ID] } },
    orderBy: { amountCents: "desc" },
    select: { id: true, bookingId: true, paymentId: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, reason: true },
  });

/** The notes the outbox would create in Xero for this payment: what kind, and for how much. */
async function queuedNotes() {
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE" },
    select: { queueType: true, requestPayload: true },
  });
  return rows.map((row) => ({ queueType: row.queueType, cents: (row.requestPayload as { refundAmountCents?: number }).refundAmountCents }));
}

const eventTypes = async () =>
  (await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { createdAt: "asc" }, select: { type: true } })).map((event) => event.type);

const creditRows = () => prisma.memberCredit.count({ where: { sourceBookingId: BOOKING_ID } });

async function refundDebts(taskId: string) {
  const { memberMoneyEventKeys } = await import("@/lib/member-money");
  return prisma.memberMoneyObligation.findMany({
    where: { obligationKey: { startsWith: memberMoneyEventKeys.refundObligation("hand-back", taskId) } },
    select: { faceCents: true, debtorKind: true, organisationId: true },
  });
}

/** Every hand-back debt on the journal, whichever task it names. */
const handBackDebtCount = () => prisma.memberMoneyObligation.count({ where: { kind: "REFUND", organisationId: ORGANISATION_ID } });

/** The booking's charge on the journal, as a mark-paid since reversed leaves it: only then does a refund debt post. */
async function chargedOnTheJournal(): Promise<void> {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, journal);
  });
}

(RUN ? describe : describe.skip)("an organisation's bank transfer that arrives with no beds left, against PostgreSQL (ALP-1111)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  let cancelledNotice: ReturnType<typeof vi.spyOn>;

  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; memberName: string; errorMessage: string });
  /** The cancellation email's own refund line, as the organisation reads it, from the notice handed to the delivery (ALP-1376). */
  async function emailedRefundLines(): Promise<string[]> {
    const { lodgeFullRefundMessage } = await import("@/lib/lodge-full-cancellation-figures");
    return (cancelledNotice.mock.calls as unknown[][]).map((call) => lodgeFullRefundMessage((call[0] as OwedLodgeFullNotices).figures, (cents) => formatCents(cents, CLUB_FORMAT_TEST)));
  }

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
  }, 60_000);

  beforeEach(async () => {
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(undefined as never);
    cancelledNotice = vi.spyOn(await import("@/lib/lodge-full-cancellation-notices"), "deliverLodgeFullNotices").mockResolvedValue(undefined);
  });

  afterEach(() => {
    alert.mockRestore();
    cancelledNotice.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
  });

  it("MUTATION NO BEDS LEFT: $300 raises one $300 task and its refund debt, and nothing says or queues a credit", async () => {
    await organisationBooked("NO BEDS LEFT");
    await chargedOnTheJournal();
    await arrives("NO BEDS LEFT", async () => expect(await deliverCash(30_000)).toMatchObject({ creditedInternetBankingBookings: 0 }));

    expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).toEqual({ status: "CANCELLED" });
    const tasks = await tasksNow();
    expect(tasks).toMatchObject([{ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: 30_000, raisedAmountCents: 30_000 }]);
    expect(tasks[0].reason).toContain("no beds left");
    expect(await refundDebts(tasks[0].id)).toEqual([{ faceCents: 30_000, debtorKind: "ORGANISATION", organisationId: ORGANISATION_ID }]);
    expect(await creditRows()).toBe(0);
    expect(await queuedNotes()).toEqual([]);
    expect(await eventTypes()).toEqual(["CANCELLED"]);

    expect(alertsNow()).toMatchObject([{ amountCents: 30_000, memberName: `${PREFIX} School` }]);
    expect(alertsNow()[0].errorMessage).toContain("manual refund task has been raised");
    expect(alertsNow()[0].errorMessage).toContain("no longer had capacity");
    expect(alertsNow()[0].errorMessage).not.toContain("credit was created");
    expect(await emailedRefundLines()).toEqual([
      "You paid for this booking in cash or by bank transfer, so there is no card payment to reverse. The club will arrange your refund of $300.00 directly and will be in touch.",
    ]);
  });

  it("the same transfer after the booking was cancelled raises the same task and the same refund debt", async () => {
    await organisationBooked("ALREADY CANCELLED");
    await chargedOnTheJournal();
    await arrives("ALREADY CANCELLED", () => deliverCash(30_000));
    const tasks = await tasksNow();
    expect(tasks).toMatchObject([{ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: 30_000, raisedAmountCents: 30_000 }]);
    expect(await refundDebts(tasks[0].id)).toEqual([{ faceCents: 30_000, debtorKind: "ORGANISATION", organisationId: ORGANISATION_ID }]);
    expect(await queuedNotes()).toEqual([]);
  });

  it("MUTATION CLOSED: paying the task back leaves one refund note for the $300 in Xero and the payment refunded in full, once", async () => {
    await organisationBooked("NO BEDS LEFT");
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 0, status: "SUCCEEDED" });
    await closeHandBackTask(30_000);
    expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 30_000 }]);
    expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
  });

  it("DELIVERED AGAIN: the same report before and after the task is closed raises, alerts and emails nothing more", async () => {
    await organisationBooked("NO BEDS LEFT");
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    const raised = [await tasksNow(), await paymentFigures(), await eventTypes()];
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    expect([await tasksNow(), await paymentFigures(), await eventTypes()]).toEqual(raised);
    await closeHandBackTask(30_000);
    const closed = [await tasksNow(), await paymentFigures(), await eventTypes(), await queuedNotes()];
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    expect([await tasksNow(), await paymentFigures(), await eventTypes(), await queuedNotes()]).toEqual(closed);
    expect(alertsNow()).toHaveLength(1);
    expect(cancelledNotice).toHaveBeenCalledTimes(1);
  });

  it.each(ARMS)("MUTATION TASK ALREADY CLOSED, %s: a closed hand-back for the payment is not raised again, though the payment never settled", async (arm) => {
    await organisationBooked(arm);
    await prisma.manualRefundTask.create({
      data: {
        id: `${PREFIX}-closed`, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 30_000, raisedAmountCents: 30_000, reason: "race-1111 closed",
        status: "COMPLETED", completedAt: new Date("2026-06-20T00:00:00.000Z"), completedByMemberId: MEMBER_ID,
      },
    });
    await arrives(arm, () => deliverCash(30_000));
    expect(await tasksNow()).toMatchObject([{ id: `${PREFIX}-closed`, status: "COMPLETED" }]);
    expect(alertsNow()).toHaveLength(1);
    expect(alertsNow()[0].errorMessage).toContain("A refund task had already been raised for this payment, so no other was");
    expect(alertsNow()[0].errorMessage).not.toContain("a manual refund task has been raised");
    expect(await emailedRefundLines()).toEqual(arm === "NO BEDS LEFT" ? [CLUB_TO_CHECK] : []);
  });

  it("PART PAYMENT: $120 of the $300 in cash raises a $120 task, and the email names $120", async () => {
    await organisationBooked("NO BEDS LEFT");
    await arrives("NO BEDS LEFT", () => deliverCash(12_000));
    expect(await tasksNow()).toMatchObject([{ amountCents: 12_000, status: "OPEN" }]);
    expect(alertsNow()).toMatchObject([{ amountCents: 12_000 }]);
    expect((await emailedRefundLines())[0]).toContain("your refund of $120.00");
    await closeHandBackTask(12_000);
    expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 12_000 }]);
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: 12_000 });
  });

  /**
   * One invoice is one payment's: `Payment.xeroInvoiceId` is unique, and the settle stamps it on every payment it
   * settles. So the second booking's settle is refused and the event fails for an operator, and the cash is never
   * owed back twice. A change that lets both settle has to count these tasks in the #1505 cap; this then fails.
   *
   * ALP-1153: the payment holding the invoice settles first, whichever row PostgreSQL returns first. Both orders are
   * forced: read in the other order, the other payment was refused first and this booking's cash was owed to nobody.
   * The failed event is retried, so it is delivered twice: the second is refused the same way and owes nothing more.
   */
  it.each(ARMS.flatMap((arm) => [{ arm, readFirst: PAYMENT_ID }, { arm, readFirst: OTHER_PAYMENT_ID }]))("MUTATION SHARED INVOICE, $arm, $readFirst read first: with another booking on the invoice its cash is still owed back once", async ({ arm, readFirst }) => {
    await organisationBooked(arm);
    await prisma.booking.create({
      data: {
        id: OTHER_BOOKING_ID, organisationId: ORGANISATION_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT,
        status: arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED", totalPriceCents: 30_000, finalPriceCents: 30_000,
        payment: {
          create: {
            id: OTHER_PAYMENT_ID, amountCents: 30_000, source: "INTERNET_BANKING", status: "PENDING", reference: "BOOKING-RACE1111B", internetBankingHoldSlots: false,
            transactions: { create: { kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 30_000, status: "PENDING", reason: "internet_banking_booking_payment" } },
          },
        },
      },
    });
    const readOrders = await settleReadsFirst(readFirst, () =>
      arrives(arm, async () => {
        for (const delivery of ["first", "retry"]) {
          await expect(deliverCash(30_000, { alsoFor: [OTHER_PAYMENT_ID] }), delivery).rejects.toMatchObject({ code: "P2002" });
        }
      }),
    );
    const readOrder = readFirst === PAYMENT_ID ? [PAYMENT_ID, OTHER_PAYMENT_ID] : [OTHER_PAYMENT_ID, PAYMENT_ID];
    expect(readOrders).toEqual([readOrder, readOrder]);
    expect(await tasksNow()).toMatchObject([{ bookingId: BOOKING_ID, amountCents: 30_000, status: "OPEN" }]);
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: OTHER_PAYMENT_ID }, select: { status: true } })).toEqual({ status: "PENDING" });
  });

  describe("a counted $100 correction beside the cash", () => {
    it.each(ARMS)("CORRECTED, CASH READ, %s: 300 dollars that arrived is owed back whole, and the payment ends at 300 dollars", async (arm) => {
      await correctedCashArrives(arm, 30_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 30_000 }]);
      await closeHandBackTask(30_000);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
      expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 30_000 }]);
    });

    it.each(ARMS)("MUTATION CORRECTED, CASH UNREADABLE, %s: the task leaves out the 100 dollars, asks for the bank statement, and closing it does not send the 100 dollars back twice", async (arm) => {
      await correctedCashArrives(arm, null);
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: 20_000, raisedAmountCents: 20_000 }]);
      for (const words of [tasks[0].reason, alertsNow()[0].errorMessage]) {
        expect(words).toContain("Xero did not say how much arrived");
        expect(words?.endsWith(DISMISS_ADVICE)).toBe(true);
      }
      await closeHandBackTask(20_000);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
      expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 20_000 }]);
    });

    it("MUTATION CASH UNREADABLE, THE EMAIL: the organisation is told the club will check, and no figure", async () => {
      await correctedCashArrives("NO BEDS LEFT", null);
      expect(await emailedRefundLines()).toEqual([CLUB_TO_CHECK]);
    });

    it.each(ARMS)("MUTATION CASH PARTLY READ, %s: the 120 dollars Xero gives is owed back, and the task and the alert say it is not the whole story", async (arm) => {
      await correctedCashArrives(arm, { cents: 12_000, besideUnreadable: true });
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: 12_000 }]);
      for (const words of [tasks[0].reason, alertsNow()[0].errorMessage]) {
        expect(words).toContain("Xero did not say in full how much arrived");
        expect(words?.endsWith(DISMISS_ADVICE)).toBe(true);
      }
      expect(await emailedRefundLines()).toEqual(arm === "NO BEDS LEFT" ? [CLUB_TO_CHECK] : []);
    });

    /** Xero may list the correction on the invoice before the note's own sync has stored it here, and after. */
    it.each(
      ARMS.flatMap((arm) => [
        { arm, stored: false, title: "listed on the invoice but not stored here yet" },
        { arm, stored: true, title: "listed on the invoice and stored here" },
      ]),
    )("MUTATION CORRECTION LISTED, CASH UNREADABLE, $arm: the 100 dollars $title comes off the task once", async ({ arm, stored }) => {
      await organisationUnpaid({ status: arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED", synced: stored });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
      expect(await fixture.correctionCounts()).toBe(stored);
      await arrives(arm, () => deliverCash(null, { listedNotes: [{ id: fixture.CORRECTION.noteId, cents: 10_000 }] }));
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: 20_000, raisedAmountCents: 20_000 }]);
      expect(tasks[0].reason).toContain("less any corrections the app could match to this payment");
      expect(alertsNow()).toMatchObject([{ amountCents: 20_000 }]);
      await closeHandBackTask(20_000);
      expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 20_000 }]);
    });

    it.each(ARMS)("MUTATION TWO DELIVERIES AT ONCE, %s: the second waits for the first, then raises no task, owes no debt and writes the 100 dollars to the rows no second time", async (arm) => {
      await organisationUnpaid({ status: arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED" });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 2_500, internetBankingHoldSlots: false } });
      await chargedOnTheJournal();
      await arrives(arm, async () => {
        const receipt = await fixture.holdReceiptRow();
        const deliveries: Promise<unknown>[] = [];
        const deliver = () => {
          const delivery = deliverCash(20_000);
          delivery.catch(() => undefined); // Never unhandled while the test polls; thrown below.
          deliveries.push(delivery);
        };
        let overlapFailure: unknown = null;
        try {
          // The first is stopped at its receipt write, its locks held; the second has then started, and waits on it.
          deliver();
          const [firstPid] = await fixture.untilQueuedBehind(receipt.pid);
          deliver();
          await fixture.untilQueuedBehind(firstPid);
          expect(await tasksNow()).toEqual([]);
        } catch (error) {
          overlapFailure = error;
        } finally {
          receipt.release();
          await Promise.allSettled([receipt.done, ...deliveries]);
        }
        // A delivery's own error first: it is why the overlap was never seen.
        await Promise.all(deliveries);
        if (overlapFailure) throw overlapFailure;
      });
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: 20_000, status: "OPEN" }]);
      expect(await refundDebts(tasks[0].id)).toEqual([{ faceCents: 20_000, debtorKind: "ORGANISATION", organisationId: ORGANISATION_ID }]);
      expect(await handBackDebtCount()).toBe(1);
      expect(await prisma.paymentTransaction.aggregate({ where: { paymentId: PAYMENT_ID }, _sum: { refundedAmountCents: true } })).toEqual({ _sum: { refundedAmountCents: 10_000 } });
      expect(alertsNow()).toHaveLength(1);
      expect(cancelledNotice).toHaveBeenCalledTimes(arm === "NO BEDS LEFT" ? 1 : 0);
    });
  });

  it.each(ARMS)("NOTHING LEFT, %s: when credit in Xero covers the whole of an unreadable receipt, no task is raised and the officers are told", async (arm) => {
    await bookInvoicedAndCutTo(0);
    await fixture.queueModificationNote(fixture.CORRECTION, 30_000, { noteWording: "invoice-correction" });
    await fixture.syncNote(fixture.CORRECTION, 30_000);
    await ownedByOrganisation(arm === "NO BEDS LEFT" ? "PAYMENT_PENDING" : "CANCELLED");
    await arrives(arm, () => lateCash(null, { refundedAmountCents: 2_500, internetBankingHoldSlots: false }));
    expect(await tasksNow()).toEqual([]);
    expect(alertsNow()).toHaveLength(1);
    expect(alertsNow()[0].errorMessage).toContain("No refund task was raised");
    expect(await emailedRefundLines()).toEqual(arm === "NO BEDS LEFT" ? [CLUB_TO_CHECK] : []);
    expect(await queuedNotes()).toEqual([]);
    expect(await eventTypes()).not.toContain("CREDITED");
  });

  describe("a part-payment review that names the payment", () => {
    it("MUTATION REVIEW, CORRECTED: the settle that cancels still writes the $100 correction to the rows, once", async () => {
      const rowsRefunded = async () => (await prisma.paymentTransaction.aggregate({ where: { paymentId: PAYMENT_ID }, _sum: { refundedAmountCents: true } }))._sum.refundedAmountCents;
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await prisma.manualRefundTask.create({ data: { id: `${PREFIX}-review`, bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK", partPaymentReviewPaymentId: PAYMENT_ID, reason: "race-1111 review" } });
      await arrives("NO BEDS LEFT", () => lateCash(20_000, { refundedAmountCents: 2_500, internetBankingHoldSlots: false }));
      expect(await tasksNow()).toMatchObject([{ id: `${PREFIX}-review`, status: "OPEN" }]);
      expect(await rowsRefunded()).toBe(10_000);
      await arrives("NO BEDS LEFT", () => deliverCash(20_000));
      expect(await rowsRefunded()).toBe(10_000);
    });

    it.each([
      { arm: "NO BEDS LEFT" as Arm, review: "OPEN" as const },
      { arm: "NO BEDS LEFT" as Arm, review: "DISMISSED" as const },
      { arm: "ALREADY CANCELLED" as Arm, review: "OPEN" as const },
      { arm: "ALREADY CANCELLED" as Arm, review: "DISMISSED" as const },
    ])("MUTATION REVIEW $review, $arm: the cash is written on the review, which is open, and no task is raised", async ({ arm, review }) => {
      await organisationBooked(arm);
      await prisma.manualRefundTask.create({
        data: {
          id: `${PREFIX}-review`, bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK", partPaymentReviewPaymentId: PAYMENT_ID, reason: "race-1111 review", status: review,
          ...(review === "DISMISSED" ? { completedAt: new Date("2026-06-20T00:00:00.000Z"), completedByMemberId: MEMBER_ID, note: "race-1111 settled in Xero" } : {}),
        },
      });
      await arrives(arm, () => deliverCash(30_000));
      expect(await tasksNow()).toMatchObject([{ id: `${PREFIX}-review`, status: "OPEN", amountCents: null }]);
      expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: `${PREFIX}-review` }, select: { partPaymentReviewXeroPaidCents: true } })).toEqual({ partPaymentReviewXeroPaidCents: 30_000 });
      expect(await queuedNotes()).toEqual([]);
      expect(await creditRows()).toBe(0);
      expect(alertsNow()).toHaveLength(1);
      expect(alertsNow()[0].errorMessage).toContain("review");
      expect(await emailedRefundLines()).toEqual(arm === "NO BEDS LEFT" ? [CLUB_TO_CHECK] : []);
    });
  });

  it("MUTATION REPORT: lists a transfer once reported as credited, and neither one handed back since, a member's, nor one whose member was credited", async () => {
    const { auditOrganisationLateCash } = await import("@/lib/organisation-late-cash-audit");
    const listed = async () => (await auditOrganisationLateCash(prisma)).filter((row) => row.bookingId === BOOKING_ID);
    await organisationBooked("NO BEDS LEFT");
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    expect(await listed()).toEqual([]);

    // What the settle before ALP-1111 left: a credit it never made, its note, and no task.
    await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
    const credited = await prisma.bookingEvent.create({ data: { bookingId: BOOKING_ID, type: "CREDITED", amountCents: 30_000, reason: "Paid Internet Banking amount held as account credit." } });
    const row = { paymentId: PAYMENT_ID, bookingId: BOOKING_ID, xeroInvoiceNumber: "INV-4449", paymentAmountCents: 30_000, refundedAmountCents: 0, reportedCreditCents: 30_000, creditNote: { state: "none" }, handBackTask: false };
    expect(await listed()).toEqual([row]);

    // A task for an edit's refund on the same payment says nothing about the late cash; a cancellation's does.
    const { editRefundHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
    const task = { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 5_000, raisedAmountCents: 5_000, reason: "race-1111 task" } as const;
    await prisma.manualRefundTask.create({ data: { ...task, occurrenceKey: editRefundHandBackOccurrenceKey(`${PREFIX}-edit`) } });
    expect(await listed()).toEqual([row]);
    await prisma.manualRefundTask.create({ data: task });
    expect(await listed()).toEqual([{ ...row, handBackTask: true }]);
    await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });

    // Its events are best effort after the commit; the queued note was written with the cancel.
    await prisma.bookingEvent.delete({ where: { id: credited.id } });
    await prisma.$transaction(async (tx) => {
      const { enqueueXeroAccountCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
      await enqueueXeroAccountCreditNoteOperation(PAYMENT_ID, 30_000, { store: tx });
    });
    expect(await listed()).toEqual([{ ...row, reportedCreditCents: null, creditNote: { state: "queued", status: "PENDING" } }]);

    await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${PREFIX}-credit-note`, role: "ACCOUNT_CREDIT_NOTE" } });
    expect(await listed()).toMatchObject([{ creditNote: { state: "inXero", xeroCreditNoteId: `${PREFIX}-credit-note` } }]);

    // The member who had the booking then was credited for its cancellation, and it has moved to an organisation since.
    const credit = await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 30_000, type: "CANCELLATION_REFUND", description: "race-1111 credit", sourceBookingId: BOOKING_ID } });
    expect(await listed()).toEqual([]);
    await prisma.memberCredit.delete({ where: { id: credit.id } });
    expect(await listed()).toHaveLength(1);

    await prisma.booking.update({ where: { id: BOOKING_ID }, data: { memberId: MEMBER_ID, organisationId: null } });
    expect(await listed()).toEqual([]);
  });

  it("A MEMBER'S BOOKING IS STILL CREDITED: the $300 is credited, its note queued, and the email says so", async () => {
    await bookInvoicedAndCutTo(30_000);
    await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAYMENT_PENDING" } });
    await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
    await arrives("NO BEDS LEFT", () => deliverCash(30_000));
    expect(await tasksNow()).toEqual([]);
    expect(await prisma.memberCredit.findMany({ where: { sourceBookingId: BOOKING_ID }, select: { memberId: true, amountCents: true } })).toEqual([{ memberId: MEMBER_ID, amountCents: 30_000 }]);
    expect(await queuedNotes()).toEqual([{ queueType: "ACCOUNT_CREDIT_NOTE", cents: 30_000 }]);
    expect(await eventTypes()).toEqual(["CANCELLED", "CREDITED"]);
    // ALP-1376: nothing is left to check, so the officers get their own notice of the cancellation and no payment alert.
    expect(alertsNow()).toEqual([]);
    expect(await emailedRefundLines()).toEqual(["A credit of $300.00 has been added to your account for future bookings."]);
  });
});
