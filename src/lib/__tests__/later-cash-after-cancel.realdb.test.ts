/**
 * Real-PostgreSQL proofs of the bank transfers that arrive once a booking is
 * cancelled (ALP-1117): a second transfer, a transfer that meets an officer
 * dismissing the part-payment review, and a transfer whose amount cannot be read
 * on an invoice already partly corrected. Through the REAL inbound settle and the
 * REAL task door.
 *
 * Every overlap here is proven: one side is held on a row or an advisory key, and
 * the other is seen queued behind it (`pg_blocking_pids`) before the first goes on.
 *
 * No provider is called: the alerts are spied on, and the Xero notes are read as
 * the outbox rows that would send them. Ordinary Vitest runs skip the whole file.
 * The race harness (`concurrency-lock-races.realdb.test.ts`) imports it and runs it
 * against a disposable loopback PostgreSQL; it cleans its own `race-1117-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { raiseQueuedNote } from "./support/fake-xero-note-worker";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { ORGANISATION_LATE_CASH_REASON_V0_15, organisationLateCash } from "./support/organisation-late-cash";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1117";
const OFFICER_ID = `${PREFIX}-officer`;
const REVIEW_ID = `${PREFIX}-review`;
const fixture = keptBankSettleFixture(PREFIX);
const { BOOKING_ID, PAYMENT_ID, CORRECTION, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, deliverCash, withNoBedsLeft, closeHandBackTask } = organisationLateCash(PREFIX, fixture, () => prisma);

/** Who the cancelled booking belongs to: a member's first transfer is credited, an organisation's is owed by hand. */
type Owner = "MEMBER" | "ORGANISATION";
const OWNERS: Owner[] = ["MEMBER", "ORGANISATION"];

async function ownedBy(owner: Owner, status: "CANCELLED" | "PAYMENT_PENDING" = "CANCELLED"): Promise<void> {
  if (owner === "ORGANISATION") await ownedByOrganisation(status);
  else await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status } });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
}

/** The $300 booking, invoiced in full, never paid and cancelled. */
async function cancelledUnpaid(owner: Owner): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await ownedBy(owner);
}

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: BOOKING_ID },
    orderBy: [{ occurrenceKey: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    select: { id: true, paymentId: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, occurrenceKey: true, reason: true },
  });

const creditsNow = async () =>
  (await prisma.memberCredit.findMany({ where: { sourceBookingId: BOOKING_ID }, orderBy: { createdAt: "asc" }, select: { amountCents: true } })).map((credit) => credit.amountCents);

/** Everything the club has said it owes for the cancelled booking: account credit, and hand-back tasks. */
const owedCents = async () => [...(await creditsNow()), ...(await tasksNow()).map((task) => task.raisedAmountCents ?? 0)].reduce((sum, cents) => sum + cents, 0);

const receiptsNow = () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: { id: "asc" }, select: { kind: true, status: true, amountCents: true, reason: true } });

/**
 * The notes the outbox would create in Xero for this payment: what kind, and for how much. Smallest first, not
 * oldest: under the frozen test clock every row has one `createdAt`, so the order they were queued in cannot be read.
 */
async function queuedNotes() {
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE" },
    select: { queueType: true, requestPayload: true },
  });
  return rows
    .map((row) => ({ queueType: row.queueType, cents: (row.requestPayload as { refundAmountCents?: number }).refundAmountCents }))
    .sort((a, b) => (a.cents ?? 0) - (b.cents ?? 0));
}

async function refundDebts(taskId: string) {
  const { memberMoneyEventKeys } = await import("@/lib/member-money");
  return prisma.memberMoneyObligation.findMany({
    where: { obligationKey: { startsWith: memberMoneyEventKeys.refundObligation("hand-back", taskId) } },
    select: { faceCents: true, debtorKind: true },
  });
}

/** The booking's charge on the journal: only then does a refund debt post. */
async function chargedOnTheJournal(): Promise<void> {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, journal);
  });
}

/** What the booking's money ledger says came in by bank, and what went back. */
async function bankedCents() {
  const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID, kind: { in: ["BANK_RECEIPT", "BANK_REFUND"] } }, select: { kind: true, amountCents: true } });
  const total = (kind: string) => lines.filter((line) => line.kind === kind).reduce((sum, line) => sum + Math.abs(line.amountCents), 0);
  return { receivedCents: total("BANK_RECEIPT"), returnedCents: total("BANK_REFUND") };
}

const holdPaymentRow = () => fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${PAYMENT_ID} FOR UPDATE`);

const reviewNow = () =>
  prisma.manualRefundTask.findUniqueOrThrow({ where: { id: REVIEW_ID }, select: { status: true, partPaymentReviewXeroPaidAt: true, partPaymentReviewXeroPaidCents: true } });

/** The review a cancel raised because part of the invoice was already paid. */
async function reviewRaised(): Promise<void> {
  await prisma.manualRefundTask.create({ data: { id: REVIEW_ID, bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK", partPaymentReviewPaymentId: PAYMENT_ID, reason: "race-1117 review" } });
}

async function dismiss(taskId: string, dismissReason?: "raised-in-error"): Promise<unknown> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  return resolveManualRefundTask(
    { taskId, resolution: "dismissed", note: "Settled in Xero", actingMemberId: OFFICER_ID, recordedNightPrices: null, dismissReason },
    CLUB_FORMAT_TEST,
  );
}

const dismissReview = () => dismiss(REVIEW_ID);

/** A dismissal from a screen that showed this much late cash on the review, or none. */
async function dismissReviewShowing(shownLateCash: { partPaymentReviewXeroPaidAt: Date; partPaymentReviewXeroPaidCents: number } | null): Promise<unknown> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  return resolveManualRefundTask({ taskId: REVIEW_ID, resolution: "dismissed", note: "Settled in Xero", actingMemberId: OFFICER_ID, recordedNightPrices: null, shownLateCash }, CLUB_FORMAT_TEST);
}

(RUN ? describe : describe.skip)("bank transfers that arrive after a cancel, against PostgreSQL (ALP-1117)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; errorMessage: string });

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
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(undefined as never);
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    alert.mockRestore();
    cancelledEmail.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  /**
   * Two deliveries of the same report, truly overlapping: the first is stopped at
   * the Payment row with `lock(1)` taken, and the second is seen queued behind it.
   */
  async function deliveredTwiceOverlapping(cash: number | null): Promise<void> {
    const receipt = await holdPaymentRow();
    const deliveries: Array<Promise<unknown>> = [];
    let overlapFailure: unknown = null;
    const deliver = () => {
      const delivery = deliverCash(cash);
      delivery.catch(() => undefined);
      deliveries.push(delivery);
    };
    try {
      deliver();
      const [firstPid] = await fixture.untilQueuedBehind(receipt.pid);
      deliver();
      await fixture.untilQueuedBehind(firstPid);
    } catch (error) {
      overlapFailure = error;
    } finally {
      receipt.release();
      await Promise.allSettled([receipt.done, ...deliveries]);
    }
    await Promise.all(deliveries);
    if (overlapFailure) throw overlapFailure;
  }

  describe("a second transfer on the invoice", () => {
    it.each(OWNERS)("MUTATION SECOND TRANSFER, %s: 120 dollars and then 300 in all owes the 180 that is new, by one task, and tells the officers", async (owner) => {
      await cancelledUnpaid(owner);
      await chargedOnTheJournal();
      await deliverCash(12_000);
      expect(await owedCents()).toBe(12_000);
      await deliverCash(30_000);
      expect(await owedCents()).toBe(30_000);
      expect(await creditsNow()).toEqual(owner === "MEMBER" ? [12_000] : []);
      const later = (await tasksNow()).at(-1)!;
      expect(later).toMatchObject({ paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: 18_000, raisedAmountCents: 18_000 });
      expect(await refundDebts(later.id)).toEqual([{ faceCents: 18_000, debtorKind: owner }]);
      expect((await receiptsNow()).map((row) => row.amountCents).sort()).toEqual([12_000, 18_000]);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(alertsNow()).toHaveLength(2);
      expect(alertsNow()[1]).toMatchObject({ amountCents: 18_000 });
      expect(alertsNow()[1].errorMessage).toContain("a manual refund task has been raised");
    });

    it.each(OWNERS)("MUTATION DELIVERED AGAIN, %s: the same report twice more raises, records and says nothing", async (owner) => {
      await cancelledUnpaid(owner);
      await deliverCash(12_000);
      await deliverCash(30_000);
      const settled = [await tasksNow(), await creditsNow(), await receiptsNow(), await paymentFigures()];
      await deliverCash(30_000);
      await deliverCash(30_000);
      expect([await tasksNow(), await creditsNow(), await receiptsNow(), await paymentFigures()]).toEqual(settled);
      expect(alertsNow()).toHaveLength(2);
    });

    it.each(OWNERS)("MUTATION TWO AT ONCE, %s: the second delivery waits for the first, then owes nothing more", async (owner) => {
      await cancelledUnpaid(owner);
      await chargedOnTheJournal();
      await deliverCash(12_000);
      await deliveredTwiceOverlapping(30_000);
      expect(await owedCents()).toBe(30_000);
      const later = (await tasksNow()).at(-1)!;
      expect(await refundDebts(later.id)).toEqual([{ faceCents: 18_000, debtorKind: owner }]);
      expect((await receiptsNow()).map((row) => row.amountCents).sort()).toEqual([12_000, 18_000]);
      expect(alertsNow()).toHaveLength(2);
    });

    it.each(OWNERS)("MUTATION ANOTHER TASK, %s: a card payment captured late on the same payment is not counted as cash handed back", async (owner) => {
      await cancelledUnpaid(owner);
      await prisma.manualRefundTask.create({ data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "DELETED_BOOKING_LATE_CAPTURE", amountCents: 4_000, raisedAmountCents: 4_000, reason: "race-1117 late card capture" } });
      await deliverCash(12_000);
      await deliverCash(30_000);
      expect((await tasksNow()).map((task) => task.amountCents)).toContain(18_000);
    });

    it.each(OWNERS)("a third transfer owes only what the second did not, %s", async (owner) => {
      await cancelledUnpaid(owner);
      for (const cents of [12_000, 20_000, 35_000]) await deliverCash(cents);
      expect((await tasksNow()).slice(-2)).toMatchObject([{ amountCents: 8_000 }, { amountCents: 15_000 }]);
      expect(await owedCents()).toBe(35_000);
      expect(await paymentFigures()).toMatchObject({ amountCents: 35_000 });
    });

    it.each(["completed", "dismissed"] as const)("MUTATION FIRST TASK CLOSED, %s: an organisation's second transfer still owes 180 dollars, not 300", async (resolution) => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(12_000);
      if (resolution === "completed") await closeHandBackTask(12_000);
      else {
        const [first] = await tasksNow();
        await dismiss(first.id, "raised-in-error");
      }
      await deliverCash(30_000);
      expect((await tasksNow()).map((task) => task.amountCents)).toEqual([12_000, 18_000]);
      await deliverCash(30_000);
      expect(await tasksNow()).toHaveLength(2);
    });

    it("MUTATION TASK FROM AN OLDER RELEASE: an organisation's first task raised by v0.15.0 still counts, so its second transfer owes 180 dollars", async () => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(12_000);
      await prisma.manualRefundTask.updateMany({ where: { bookingId: BOOKING_ID }, data: { reason: ORGANISATION_LATE_CASH_REASON_V0_15 } });
      await deliverCash(30_000);
      expect((await tasksNow()).map((task) => task.amountCents)).toEqual([12_000, 18_000]);
    });

    it.each(OWNERS)("MUTATION CLOSED, %s: every task closes, and Xero is sent one note for each refund, never more than was paid back", async (owner) => {
      await cancelledUnpaid(owner);
      await chargedOnTheJournal();
      await deliverCash(12_000);
      if (owner === "ORGANISATION") await closeHandBackTask(12_000);
      await deliverCash(30_000);
      await closeHandBackTask(18_000);
      const refunds = owner === "ORGANISATION" ? [12_000, 18_000] : [18_000];
      expect((await queuedNotes()).filter((note) => note.queueType === "REFUND_CREDIT_NOTE").map((note) => note.cents)).toEqual(refunds);
      expect((await queuedNotes()).filter((note) => note.queueType === "ACCOUNT_CREDIT_NOTE").map((note) => note.cents)).toEqual(owner === "MEMBER" ? [12_000] : []);
      const refundedCents = refunds.reduce((sum, cents) => sum + cents, 0);
      expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: refundedCents });
      expect(await bankedCents()).toEqual({ receivedCents: 30_000, returnedCents: refundedCents });
      await deliverCash(30_000);
      expect(await owedCents()).toBe(30_000);
    });

    it("a member's second transfer still owes 180 dollars once the first one's account-credit note is in Xero", async () => {
      await cancelledUnpaid("MEMBER");
      await deliverCash(12_000);
      await fixture.accountCreditNoteLands(12_000);
      await deliverCash(30_000);
      expect(await tasksNow()).toMatchObject([{ amountCents: 18_000 }]);
      await closeHandBackTask(18_000);
      // Until the refund's own note is in Xero the stored total may leave the credit out; then it counts both.
      await fixture.handBackNoteLands(18_000);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
    });

    it.each(OWNERS)("MUTATION KEPT RECEIPT, %s: on a receipt kept at 300 dollars with a 100 dollar correction, 120 and then 200 in cash owes 80 and records no cash twice", async (owner) => {
      await bookInvoicedAndCutTo(20_000);
      await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, 10_000);
      await ownedBy(owner);
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 12_500 } });
      const listedNotes = [{ id: CORRECTION.noteId, cents: 10_000 }];
      await deliverCash(12_000, { listedNotes });
      expect(await owedCents()).toBe(12_000);
      const kept = await receiptsNow();
      expect(kept).toMatchObject([{ amountCents: 30_000, status: "SUCCEEDED" }]);
      await deliverCash(20_000, { listedNotes });
      expect((await tasksNow()).at(-1)).toMatchObject({ amountCents: 8_000 });
      expect(await owedCents()).toBe(20_000);
      expect(await receiptsNow()).toEqual(kept);
    });

    it.each(OWNERS)("a later transfer whose cash cannot be read in full owes nothing until it can, %s", async (owner) => {
      await cancelledUnpaid(owner);
      await deliverCash(12_000);
      await deliverCash(null);
      await deliverCash({ cents: 30_000, besideUnreadable: true });
      expect(await owedCents()).toBe(12_000);
      await deliverCash(30_000);
      expect(await owedCents()).toBe(30_000);
    });

    it.each(OWNERS)("MUTATION PAID BEFORE THE CANCEL, %s: a replay of the cash the cancel itself settled owes nothing", async (owner) => {
      await bookInvoicedAndCutTo(30_000);
      await deliverCash(30_000);
      expect(await paymentFigures()).toMatchObject({ status: "SUCCEEDED" });
      await ownedBy(owner);
      await deliverCash(30_000);
      expect(await tasksNow()).toEqual([]);
      expect(await creditsNow()).toEqual([]);
      expect(alertsNow()).toEqual([]);
    });
  });

  describe("what the outbox worker sends Xero when the hand-backs are marked paid", () => {
    const noteOf = (taskId: string) => `${PREFIX}-note-${taskId}`;

    /** Xero's event for a note, through the real inbound sync: raised, or voided since. */
    const noteRead = (noteId: string, cents: number, status: "AUTHORISED" | "VOIDED" = "AUTHORISED") =>
      syncFakeXeroCreditNote({
        creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status, total: cents / 100, appliedAmount: 0, remainingCredit: status === "VOIDED" ? 0 : cents / 100,
        updatedDateUTC: new Date(status === "VOIDED" ? "2026-06-30T13:00:00.000Z" : "2026-06-30T12:00:00.000Z"), allocations: [], payments: [],
      });

    /** A task marked paid by the REAL closer, and its note raised by the REAL worker and read back: what Xero was asked for. */
    async function paidBack(taskId: string, answer?: { bankRefundVoidAnswer: { answer: "fresh-note" } }): Promise<number[]> {
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask(
        { taskId, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null, ...answer },
        CLUB_FORMAT_TEST,
      );
      const { id } = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE", OR: ["handBackTaskId", "paidAnotherWayTaskId"].map((key) => ({ requestPayload: { path: [key], equals: taskId } })) }, select: { id: true } });
      const sent = await raiseQueuedNote(id, noteOf(taskId));
      for (const cents of sent) await noteRead(noteOf(taskId), cents);
      return sent;
    }

    /** What the app says Xero's refund notes are short of the money paid back. */
    async function xeroShortCents() {
      const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true } });
      return (await readRefundCreditNoteGap(payment)).uncoveredCents;
    }

    const CASES = [
      { deliveries: [12_000, 30_000], owed: [18_000] },
      { deliveries: [20_000, 30_000], owed: [10_000] },
      { deliveries: [12_000, 20_000, 35_000], owed: [8_000, 15_000] },
    ];
    const ORDERS = CASES.flatMap((one) => [false, true].flatMap((creditNoteFirst) => (one.owed.length > 1 ? [false, true] : [false]).map((reversed) => ({ ...one, creditNoteFirst, reversed }))));

    it.each(ORDERS)("MUTATION NOTE SENT, a member: transfers to $deliveries send notes of $owed (credit's note first: $creditNoteFirst, closed in reverse: $reversed)", async ({ deliveries, owed, creditNoteFirst, reversed }) => {
      await cancelledUnpaid("MEMBER");
      await deliverCash(deliveries[0]);
      if (creditNoteFirst) await fixture.accountCreditNoteLands(deliveries[0]);
      for (const cents of deliveries.slice(1)) await deliverCash(cents);
      const tasks = await tasksNow();
      expect(tasks.map((task) => task.amountCents)).toEqual(owed);
      for (const task of reversed ? [...tasks].reverse() : tasks) expect(await paidBack(task.id)).toEqual([task.amountCents]);
      expect(await xeroShortCents()).toBe(0);
      // The same report again owes nothing and queues no further note.
      const notes = await queuedNotes();
      await deliverCash(deliveries.at(-1)!);
      expect(await tasksNow()).toHaveLength(owed.length);
      expect(await queuedNotes()).toHaveLength(notes.length);
    });

    it("an organisation's two hand-backs send notes of 120 and 180 dollars, the first as the payment's own refund note", async () => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(12_000);
      await deliverCash(30_000);
      const [first, second] = await tasksNow();
      expect(await paidBack(first.id)).toEqual([12_000]);
      expect(await paidBack(second.id)).toEqual([18_000]);
      expect(await xeroShortCents()).toBe(0);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroRefundCreditNoteId: true } })).toEqual({ xeroRefundCreditNoteId: noteOf(first.id) });
    });

    it.each([false, true])("MUTATION NOTE VOIDED, a member (credit's note first: %s): the nightly undo asks for the 180 dollars once, leaves the credit alone, and the fresh note is for 180", async (creditNoteFirst) => {
      await cancelledUnpaid("MEMBER");
      await deliverCash(12_000);
      if (creditNoteFirst) await fixture.accountCreditNoteLands(12_000);
      await deliverCash(30_000);
      const [later] = await tasksNow();
      expect(await paidBack(later.id)).toEqual([18_000]);
      await noteRead(noteOf(later.id), 18_000, "VOIDED");
      const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: noteOf(later.id), role: "REFUND_CREDIT_NOTE" }, select: { id: true } });
      const { followUpVoidedBankRefundNote } = await import("@/lib/bank-refund-void-follow-up");
      if (!creditNoteFirst) {
        // Any note still queued on the payment holds the undo back to the next night.
        expect(await followUpVoidedBankRefundNote(link.id)).toMatchObject({ outcome: "deferred" });
        await fixture.accountCreditNoteLands(12_000);
      }
      expect(await followUpVoidedBankRefundNote(link.id)).toMatchObject({ outcome: "undone" });
      const open = async () => (await tasksNow()).filter((task) => task.status === "OPEN");
      const [followUp, ...others] = await open();
      expect(others).toEqual([]);
      expect(followUp).toMatchObject({ amountCents: 18_000 });
      // The undo counts the bank refunds alone; the credit counts again with the next note read (below).
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0 });
      expect(await creditsNow()).toEqual([12_000]);
      // The same report again is no new money: the follow-up already asks for it.
      await deliverCash(30_000);
      expect((await open()).map((task) => task.id)).toEqual([followUp.id]);
      expect(await paidBack(followUp.id, { bankRefundVoidAnswer: { answer: "fresh-note" } })).toEqual([18_000]);
      expect(await xeroShortCents()).toBe(0);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
    });
  });

  describe("an officer dismissing the part-payment review as the cash arrives", () => {
    it.each(OWNERS)("MUTATION DISMISSED FIRST, %s: the settle waits for the dismissal, then puts the review back with the cash noted", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      // The dismissal's claim has the review's row and waits for the officer's own row.
      const officer = await fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Member" WHERE id = ${OFFICER_ID} FOR UPDATE`);
      const dismissing = dismissReview();
      dismissing.catch(() => undefined);
      let settling: Promise<unknown> = Promise.resolve();
      try {
        const [dismissalPid] = await fixture.untilQueuedBehind(officer.pid);
        settling = deliverCash(30_000);
        settling.catch(() => undefined);
        await fixture.untilQueuedBehind(dismissalPid);
      } finally {
        officer.release();
        await Promise.allSettled([officer.done, dismissing, settling]);
      }
      await Promise.all([dismissing, settling]);
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidAt: expect.any(Date), partPaymentReviewXeroPaidCents: 30_000 });
      expect(alertsNow()).toHaveLength(1);
    });

    it.each(OWNERS)("MUTATION CASH FIRST, %s: a dismissal waiting behind the settle is refused, and the review stays open with the cash", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      const payment = await holdPaymentRow();
      const settling = deliverCash(30_000);
      settling.catch(() => undefined);
      let dismissing: Promise<unknown> = Promise.resolve();
      try {
        const [settlePid] = await fixture.untilQueuedBehind(payment.pid);
        dismissing = dismissReview();
        dismissing.catch(() => undefined);
        await fixture.untilQueuedBehind(settlePid);
      } finally {
        payment.release();
        await Promise.allSettled([payment.done, settling, dismissing]);
      }
      await settling;
      await expect(dismissing).rejects.toMatchObject({ status: 409 });
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidCents: 30_000 });
      expect(alertsNow()).toHaveLength(1);
      // Read again, with the cash in front of the officer, it may be dismissed.
      await dismissReview();
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED" });
    });

    it.each(OWNERS)("MUTATION STALE SCREEN, %s: a dismissal from a screen read before the cash was noted is refused, and one that showed it is not", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      await deliverCash(30_000);
      await expect(dismissReviewShowing(null)).rejects.toMatchObject({ status: 409 });
      const { status, partPaymentReviewXeroPaidAt, partPaymentReviewXeroPaidCents } = await reviewNow();
      expect({ status, partPaymentReviewXeroPaidCents }).toEqual({ status: "OPEN", partPaymentReviewXeroPaidCents: 30_000 });
      await dismissReviewShowing({ partPaymentReviewXeroPaidAt: partPaymentReviewXeroPaidAt!, partPaymentReviewXeroPaidCents: partPaymentReviewXeroPaidCents! });
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED" });
    });

    it.each(OWNERS)("MUTATION OLDER SERVER, %s: a dismissal that takes no lock(1) commits under the settle, and the review is still put back with the cash", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      const older = await fixture.holdLocks((tx) =>
        tx.manualRefundTask.updateMany({ where: { id: REVIEW_ID, status: "OPEN" }, data: { status: "DISMISSED", completedAt: new Date("2026-06-30T00:00:00.000Z"), completedByMemberId: OFFICER_ID, note: "Settled in Xero" } }),
      );
      const settling = deliverCash(30_000);
      settling.catch(() => undefined);
      try {
        await fixture.untilQueuedBehind(older.pid);
      } finally {
        older.release();
        await Promise.allSettled([older.done, settling]);
      }
      await settling;
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidCents: 30_000 });
      expect(await owedCents()).toBe(0);
      expect(alertsNow()).toHaveLength(1);
    });

    it.each(OWNERS)("MUTATION MORE CASH, %s: a second transfer goes onto the review and puts it back on the queue, and the same one again does not", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      await deliverCash(12_000);
      await dismissReview();
      await deliverCash(12_000);
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED", partPaymentReviewXeroPaidCents: 12_000 });
      await deliveredTwiceOverlapping(30_000);
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidCents: 30_000 });
      expect(alertsNow()).toHaveLength(2);
      await dismissReview();
      await deliverCash(30_000);
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED" });
      expect(await tasksNow()).toHaveLength(1);
      expect(await creditsNow()).toEqual([]);
      expect(alertsNow()).toHaveLength(2);
    });
  });

  describe("a transfer whose amount cannot be read, on an invoice already corrected by 100 dollars", () => {
    async function correctedUnpaid(status: "CANCELLED" | "PAYMENT_PENDING"): Promise<void> {
      await bookInvoicedAndCutTo(20_000);
      await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, 10_000);
      await ownedBy("MEMBER", status);
    }

    const creditedOnce = async () => {
      expect(await creditsNow()).toEqual([20_000]);
      expect(await queuedNotes()).toEqual([{ queueType: "ACCOUNT_CREDIT_NOTE", cents: 20_000 }]);
      expect(await tasksNow()).toEqual([]);
      expect(alertsNow()).toHaveLength(1);
    };

    it("MUTATION UNREAD, already cancelled: a member is credited the 200 dollars the corrected invoice asked for, once", async () => {
      await correctedUnpaid("CANCELLED");
      await deliverCash(null);
      await creditedOnce();
      await deliverCash(null);
      await deliverCash(20_000);
      await creditedOnce();
    });

    it("MUTATION UNREAD, no beds left: a member is credited the 200 dollars the corrected invoice asked for, once", async () => {
      await correctedUnpaid("PAYMENT_PENDING");
      await withNoBedsLeft(() => deliverCash(null));
      await creditedOnce();
      await deliverCash(null);
      await deliverCash(20_000);
      await creditedOnce();
    });

    it.each(["CANCELLED", "PAYMENT_PENDING"] as const)("two deliveries at once credit it once, from %s", async (status) => {
      await correctedUnpaid(status);
      await withNoBedsLeft(() => deliveredTwiceOverlapping(null));
      await creditedOnce();
    });
  });
});
