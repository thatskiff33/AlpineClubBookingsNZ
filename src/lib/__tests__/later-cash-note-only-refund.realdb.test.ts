/**
 * Real-PostgreSQL proofs of a late bank transfer on a cancelled booking when an
 * earlier refund is known ONLY from its Xero credit note (ALP-1245, `INV-PAY-192`),
 * through the REAL credit-note sync, the REAL cancel, the REAL inbound settle and
 * the REAL task door.
 *
 * The case: $200 is paid by bank transfer and $120 refunded, which the app knows
 * only from the note. The booking is cancelled unpaid, a first transfer arrives
 * with no amount the app can read ($80 goes back), then Xero lists $200 and $50.
 * The second transfer owes its own $50, so $250 goes back on $250 received; it
 * used to owe $170, and $370 went back.
 *
 * Amounts are cents. The undo of a retirement, and its overlaps with a later
 * transfer, are in `xero-refund-note-undo-retirement.realdb.test.ts`, which has a
 * Xero that can lose a note and find it again. Overlaps here are proven: each
 * side is seen queued behind the other (`pg_blocking_pids`). No provider is
 * called. Ordinary Vitest runs skip the file; it cleans its own `race-1245-` rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const PREFIX = "race-1245";
const PAID = 20_000;
const REFUND = 12_000;
const NOTE_ID = `${PREFIX}-refund-note`;
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, INVOICE_ID, CORRECTION, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, deliverCash, deliverPayments, withNoBedsLeft, closeHandBackTask, cancelledAtPolicy, bothOverlapping } = organisationLateCash(PREFIX, fixture, () => prisma);

type Owner = "member" | "organisation";
const OWNERS = ["member", "organisation"] as const;

/** Xero's report of these transfers, in cents, each its own payment; `null` is one whose amount cannot be read. */
const arrive = (...cents: number[]) => deliverPayments(cents.map((amount, index) => ({ id: `${PREFIX}-transfer-${index}`, cents: amount })));
const arriveUnreadable = () => deliverCash(null);

const tasksNow = () =>
  prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID }, orderBy: [{ occurrenceKey: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }], select: { id: true, status: true, amountCents: true, occurrenceKey: true, reason: true } });
const creditsNow = async () => (await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID }, select: { amountCents: true } })).map((credit) => credit.amountCents);

/** What the club has put on the list or credited for this booking, each amount, smallest first. */
const givenBack = async () => [...(await tasksNow()).map((task) => task.amountCents ?? 0), ...(await creditsNow())].sort((a, b) => a - b);

/** The notices beside a refund only its note records, oldest money first, and any other late-cash notice. */
async function noticesNow() {
  const rows = await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: "ib_late_cash_unproved" } }, select: { amountCents: true, reason: true, snapshot: true } });
  return rows
    .map((row) => ({ asked: row.amountCents, reason: (row.snapshot as { noteRefund?: { reason: string } }).noteRefund?.reason ?? "not-this-one", said: row.reason, at: (row.snapshot as { invoiceCashCents: number }).invoiceCashCents }))
    .sort((a, b) => a.at - b.at)
    .map(({ asked, reason }) => ({ asked, reason }));
}

type NoteOptions = { noteId?: string; handBackTaskId?: string; refundMethod?: string; amount?: number | null; synced?: boolean; afterItems?: boolean };

/**
 * The clock is frozen, so a note's date is given: before every refund item, or after them (`afterItems`), since a note
 * made while an item was open may be that item's.
 */
const notedAt = (afterItems: boolean) => new Date(Date.now() + (afterItems ? 60_000 : -60_000));

/** A refund note on the payment as the app records one it raised, naming no hand-back unless told, then synced from Xero. */
async function refundNote(cents: number, { noteId = NOTE_ID, handBackTaskId, refundMethod = "internet-banking", amount = cents, synced = true, afterItems = false }: NoteOptions = {}): Promise<void> {
  const key = `${PREFIX}:${noteId}`;
  await prisma.xeroSyncOperation.create({ data: {
    direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "SUCCEEDED", queueType: "REFUND_CREDIT_NOTE",
    xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, correlationKey: key, idempotencyKey: key,
    requestPayload: { refundMethod, ...(amount === null ? {} : { refundAmountCents: amount }), ...(handBackTaskId ? { handBackTaskId } : {}) },
  } });
  await prisma.xeroObjectLink.create({ data: {
    localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, role: "REFUND_CREDIT_NOTE", active: true, createdAt: notedAt(afterItems),
    metadata: { ...(amount === null ? {} : { amountCents: amount }), status: "AUTHORISED" },
  } });
  if (synced) await syncNote(cents, "AUTHORISED", noteId);
}

const syncNote = (cents: number, status: "AUTHORISED" | "VOIDED", noteId = NOTE_ID) =>
  syncFakeXeroCreditNote({
    creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status, total: cents / 100, appliedAmount: status === "VOIDED" ? 0 : cents / 100, remainingCredit: 0,
    updatedDateUTC: new Date(status === "VOIDED" ? "2026-06-30T12:00:00.000Z" : "2026-06-30T11:00:00.000Z"),
    allocations: status === "VOIDED" ? [] : [{ invoice: { invoiceID: INVOICE_ID }, amount: cents / 100 }], payments: [],
  });

/** A $200 booking the app has no bank receipt for, invoiced. */
async function booked(): Promise<void> {
  await bookInvoicedAndCutTo(PAID);
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { amountCents: PAID } });
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { amountCents: PAID } });
}

async function cancelled(owner: Owner, percentage = 100): Promise<void> {
  if (owner === "organisation") await ownedByOrganisation("PAYMENT_PENDING");
  await cancelledAtPolicy(percentage);
}

/** The case up to the first late transfer: the refund known from its note, and the booking cancelled as never paid. */
async function refundedThenCancelled(owner: Owner, { percentage = 100, cents = REFUND, note }: { percentage?: number; cents?: number; note?: NoteOptions } = {}): Promise<void> {
  await booked();
  await refundNote(cents, note);
  await cancelled(owner, percentage);
  expect(await givenBack()).toEqual([]);
}

/** Every open task paid, every queued note raised: the cents Xero was asked for, smallest first. */
async function paidAndNoted(): Promise<number[]> {
  for (const task of await tasksNow()) if (task.status === "OPEN") await closeOne(task.id);
  const sent: number[] = [];
  for (;;) {
    const row = await prisma.xeroSyncOperation.findFirst({ where: { localId: PAYMENT_ID, status: "PENDING" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!row) return sent.sort((a, b) => a - b);
    sent.push(...(await raiseQueuedNote(row.id, `${PREFIX}-sent-${row.id}`)));
    expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id }, select: { status: true } })).not.toMatchObject({ status: "PENDING" });
  }
}

async function closeOne(taskId: string, dismissReason?: "raised-in-error" | "club-keeps"): Promise<void> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  await resolveManualRefundTask({
    taskId, note: "race-1245", actingMemberId: MEMBER_ID, recordedNightPrices: null,
    ...(dismissReason ? { resolution: "dismissed" as const, dismissReason } : { resolution: "completed" as const, confirmedAmountCents: null, direction: null }),
  }, CLUB_FORMAT_TEST);
}

(RUN ? describe : describe.skip)("a late bank transfer beside a refund only its Xero note records, against PostgreSQL (ALP-1245)", { timeout: 60_000 }, () => {
  const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
  let alert: ReturnType<typeof vi.spyOn>;
  let notice: ReturnType<typeof vi.spyOn>;
  let cancelledNotice: ReturnType<typeof vi.spyOn>;
  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; errorMessage: string });
  const lastAlert = () => alertsNow().at(-1)!;

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
  }, 60_000);

  beforeEach(async () => {
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(DELIVERED as never);
    notice = vi.spyOn(email, "sendAdminLateCashAfterCancelAlert").mockResolvedValue("sent");
    vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
    cancelledNotice = vi.spyOn(await import("@/lib/lodge-full-cancellation-notices"), "deliverLodgeFullNotices").mockResolvedValue(undefined);
  });

  afterEach(() => {
    alert.mockRestore();
    notice.mockRestore();
    cancelledNotice.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
  });

  describe.each(OWNERS)("the case, for a %s", (owner) => {
    it.each([100, 50, 0])("MUTATION THE CASE at %s percent back: 120, 80 and 50 dollars go back on 250, in the app and in Xero, and the same report again adds nothing", async (percentage) => {
      await refundedThenCancelled(owner, { percentage });
      await arriveUnreadable();
      expect(await givenBack()).toEqual([8_000]);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, 8_000]);
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, 8_000]);
      expect(await noticesNow()).toEqual([]);
      expect((await paymentFigures()).amountCents).toBe(25_000);
      // To the end: the notes Xero is asked for, beside the $120 it holds already.
      expect(await paidAndNoted()).toEqual([5_000, 8_000]);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, 8_000]);
    });

    it("MUTATION FIRST AMOUNT READABLE: $200 beside the $120 owes $80, not $200, the alert says why, and the next $50 owes $50", async () => {
      await refundedThenCancelled(owner);
      await arrive(PAID);
      expect(await givenBack()).toEqual([8_000]);
      expect(lastAlert()).toMatchObject({ amountCents: 8_000 });
      expect(lastAlert().errorMessage).toContain("Xero shows $200.00 received. Less the $120.00 already refunded on this payment, which the app knows only from its Xero credit notes, $80.00 is left to give back.");
      // The refund's own note is not one to void.
      expect(lastAlert().errorMessage).not.toContain("ALREADY issued");
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, 8_000]);
      expect(await noticesNow()).toEqual([]);
      expect(await paidAndNoted()).toEqual([5_000, 8_000]);
    });

    it("TWO LATER TRANSFERS: each owes its own cash, $280 on $280", async () => {
      await refundedThenCancelled(owner);
      await arriveUnreadable();
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000, 3_000);
      expect(await givenBack()).toEqual([3_000, 5_000, 8_000]);
      expect(await noticesNow()).toEqual([]);
    });

    it("MUTATION INVOICE CORRECTION: a price cut's note moved no money, so nothing more is taken off and the later $50 owes $50", async () => {
      await booked();
      await fixture.queueModificationNote(CORRECTION, REFUND, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, REFUND);
      await cancelled(owner);
      const listedNotes = [{ id: CORRECTION.noteId, cents: REFUND }];
      await deliverCash(null, { listedNotes });
      expect(await givenBack()).toEqual([8_000]);
      await deliverCash(8_000 + 5_000, { listedNotes });
      expect(await givenBack()).toEqual([5_000, 8_000]);
      expect(await noticesNow()).toEqual([]);
    });

    it("MUTATION A NAMED REFUND IS NOT COUNTED TWICE: a note that names its hand-back adds nothing beside the task that counts it", async () => {
      await booked();
      await cancelled(owner);
      await arrive(PAID);
      expect(await givenBack()).toEqual([PAID]);
      if (owner === "organisation") await paidAndNoted();
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, PAID]);
      await paidAndNoted();
      await arrive(PAID, 5_000, 3_000);
      expect(await givenBack()).toEqual([3_000, 5_000, PAID]);
      expect(await noticesNow()).toEqual([]);
    });

    it("MUTATION CARD NOTE: a card refund's own note is not this transfer's money", async () => {
      await booked();
      await cancelled(owner);
      await arrive(PAID);
      await refundNote(REFUND, { refundMethod: "card", synced: false });
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, PAID]);
      expect(await noticesNow()).toEqual([]);
    });

    describe("a refund that is not proved: the transfer's own 50 dollars at most, and the officers are told once of the other 120", () => {
      const CAUSES = [
        ["hold-released", () => prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldReleasedAt: new Date("2026-06-29T00:00:00.000Z") } })],
        ["voided", () => syncNote(REFUND, "VOIDED")],
        ["no-amount", async () => {
          await prisma.xeroSyncOperation.updateMany({ where: { xeroObjectId: NOTE_ID }, data: { requestPayload: { refundMethod: "internet-banking" } } });
          await prisma.xeroObjectLink.updateMany({ where: { xeroObjectId: NOTE_ID, role: "REFUND_CREDIT_NOTE" }, data: { metadata: { status: "AUTHORISED" } } });
        }],
        ["may-be-recorded", () => prisma.manualRefundTask.create({ data: {
          bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", completedAt: new Date(), amountCents: 0, raisedAmountCents: 0, reason: "An older hand-back whose note names nothing",
        } })],
      ] as const;
      it.each(CAUSES)("MUTATION %s", async (reason, arrange) => {
        await refundedThenCancelled(owner);
        await arriveUnreadable();
        await arrange();
        await arrive(PAID, 5_000);
        const later = async () => (await tasksNow()).filter((task) => task.occurrenceKey?.startsWith("later-cash"));
        expect(await later()).toMatchObject([{ amountCents: 5_000 }]);
        expect((await later())[0].reason).toContain("this task is for part of it, and an email to finance covers the rest");
        expect(lastAlert().errorMessage).toContain("$120.00 of the money on the invoice is not in that task");
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000, 3_000);
        expect((await later()).map((task) => task.amountCents).sort()).toEqual([3_000, 5_000]);
        expect(await noticesNow()).toEqual([{ asked: REFUND, reason }]);
        expect(notice).toHaveBeenCalledTimes(1);
      });
    });

    it("MUTATION VOIDED AFTER A READ TRANSFER: the receipt holds all $200, so the officers are told of the 120 nothing gave back", async () => {
      await booked();
      await cancelled(owner);
      // Its own sync still to come, so the settle writes the receipt from the cash.
      await refundNote(REFUND, { synced: false });
      await arrive(PAID);
      expect(await givenBack()).toEqual([8_000]);
      await syncNote(REFUND, "VOIDED");
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, 8_000]);
      expect(await noticesNow()).toEqual([{ asked: REFUND, reason: "voided" }]);
    });

    it.each(["read", "not read"] as const)("MUTATION VOIDED AFTER A TRANSFER THAT LEFT NOTHING, first amount %s: the next transfer's 50 dollars are right, and the officers are told the first 200 may be owed", async (first) => {
      await booked();
      await cancelled(owner);
      await refundNote(PAID, { synced: false });
      if (first === "read") await arrive(PAID);
      else await arriveUnreadable();
      expect(await givenBack()).toEqual([]);
      await syncNote(PAID, "VOIDED");
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      if (first === "read") {
        expect(await givenBack()).toEqual([5_000]);
        expect(await noticesNow()).toEqual([]);
        expect(lastAlert()).toMatchObject({ amountCents: 5_000 });
        expect(lastAlert().errorMessage).toContain("the app counts $200.00 of it as dealt with before, but can't prove all of that");
        expect(lastAlert().errorMessage).toContain("a Xero credit note for a refund on this payment has been voided. The app can't tell whether that refund should come off this money, so the amount here may be too high or too low.");
      } else {
        // The receipt is the stored figure, so nothing is proved: no task, and the notice carries the same doubt.
        expect(await givenBack()).toEqual([]);
        expect(await noticesNow()).toEqual([{ asked: 5_000, reason: "not-this-one" }]);
        expect(notice.mock.calls[0]![0]).toMatchObject({ noteRefundDoubt: "voided" });
      }
    });

    it("MUTATION SET ASIDE: a second note the sync switches off is never dropped unsaid", async () => {
      await refundedThenCancelled(owner);
      await arriveUnreadable();
      expect(await givenBack()).toEqual([8_000]);
      await refundNote(7_000, { noteId: `${NOTE_ID}-second`, afterItems: true });
      expect(await prisma.xeroObjectLink.count({ where: { localId: PAYMENT_ID, role: "REFUND_CREDIT_NOTE", active: false } })).toBe(1);
      await arrive(PAID, 10_000);
      expect(await givenBack()).toEqual([8_000, 10_000]);
      expect(lastAlert().errorMessage).toContain("the app has set aside a Xero credit note for a refund on this payment, and Xero may still hold it. The app can't tell whether that refund should come off this money, so the amount here may be too high or too low.");
    });

    describe("a refund above the cash", () => {
      it("MUTATION PROVED: $300 noted. $200 owes nothing and says so; $50 more owes nothing and says so; $100 more owes $50 and says the other $50", async () => {
        await booked();
        await cancelled(owner);
        // Its own sync still to come, so the settle writes the receipt from the cash.
        await refundNote(30_000, { synced: false });
        await arrive(PAID);
        expect(await givenBack()).toEqual([]);
        expect(lastAlert()).toMatchObject({ amountCents: PAID });
        expect(lastAlert().errorMessage).toContain("Xero shows $200.00 received. Less the $300.00 already refunded on this payment, which the app knows only from its Xero credit notes, nothing is left to give back.");
        expect(lastAlert().errorMessage).not.toMatch(/quantif|come to zero/);
        await arrive(PAID);
        await arrive(PAID, 5_000);
        expect(await givenBack()).toEqual([]);
        expect(await noticesNow()).toEqual([{ asked: 5_000, reason: "above-cash" }]);
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000, 10_000);
        expect(await givenBack()).toEqual([5_000]);
        expect(await noticesNow()).toEqual([{ asked: 5_000, reason: "above-cash" }, { asked: 5_000, reason: "above-cash" }]);
        await arrive(PAID, 5_000, 10_000);
        // $350 in, $300 refunded and $50 owed: the next transfer is all owed.
        await arrive(PAID, 5_000, 10_000, 2_000);
        expect(await givenBack()).toEqual([2_000, 5_000]);
        expect(await noticesNow()).toHaveLength(2);
        expect(notice).toHaveBeenCalledTimes(2);
      });

      it.each(["read", "not read"] as const)("NOT PROVED BY THE RECEIPT, first amount %s: nothing is owed, and the officers hear of the 50 dollars and then the 100", async (first) => {
        await refundedThenCancelled(owner, { cents: 30_000 });
        if (first === "read") await arrive(PAID);
        else await arriveUnreadable();
        expect(await givenBack()).toEqual([]);
        expect(alertsNow()).toHaveLength(1);
        expect(lastAlert().errorMessage).toContain("nothing is left to give back");
        expect(lastAlert().errorMessage).not.toMatch(/quantif|come to zero/);
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000, 10_000);
        expect(await givenBack()).toEqual([]);
        expect((await noticesNow()).map((one) => one.asked)).toEqual([5_000, 10_000]);
      });

      it("MUTATION A REFUND NOTED AFTER THE FIRST TRANSFER WAS DEALT WITH takes from the next one, or is doubted while an item is still to be paid", async () => {
        await refundedThenCancelled(owner);
        await arriveUnreadable();
        await refundNote(7_000, { noteId: `${NOTE_ID}-second`, synced: false, afterItems: true });
        await arrive(PAID, 5_000);
        if (owner === "member") {
          // The $80 went back as account credit, so the note is a refund of its own.
          expect(await givenBack()).toEqual([8_000]);
          await arrive(PAID, 5_000, 5_000);
          // $300 in: $190 refunded, $80 and $30 owed.
          expect(await givenBack()).toEqual([3_000, 8_000]);
          expect(await noticesNow()).toEqual([{ asked: 5_000, reason: "above-cash" }, { asked: 2_000, reason: "above-cash" }]);
        } else {
          // The $80 item is still open, so the note may be part of it: the $120 from before the item still counts.
          expect(await givenBack()).toEqual([5_000, 8_000]);
          expect(lastAlert().errorMessage).toContain("doesn't say which refund it is for");
          expect(await noticesNow()).toEqual([]);
        }
      });
    });

    it("MUTATION MIXED INVOICE: $150 of $200 arrives beside the $120: $30 goes back, and the alert never calls the $30 what arrived", async () => {
      await refundedThenCancelled(owner);
      await arrive(15_000);
      expect(await givenBack()).toEqual([3_000]);
      expect(lastAlert()).toMatchObject({ amountCents: 3_000 });
      expect(lastAlert().errorMessage).toContain("Xero shows $150.00 received. Less the $120.00 already refunded on this payment");
      expect(lastAlert().errorMessage).toContain(owner === "member" ? "Internet Banking cash of $150.00 was received for an already-cancelled booking" : "$30.00 of Internet Banking cash is owed back");
      expect(lastAlert().errorMessage).not.toContain("cash of $30.00");
    });

    it.each([100, 50])("MUTATION PAID BEFORE THE CANCEL at %s percent back: the receipt holds the refunded money, so the later 50 dollars are owed in full", async (percentage) => {
      await booked();
      if (owner === "organisation") await ownedByOrganisation("PAYMENT_PENDING");
      await arrive(PAID);
      await refundNote(REFUND);
      expect(await paymentFigures()).toMatchObject({ amountCents: PAID, refundedAmountCents: REFUND });
      await cancelledAtPolicy(percentage);
      const before = await givenBack();
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([...before, 5_000].sort((a, b) => a - b));
      expect(await noticesNow()).toEqual([]);
    });

    it("NO BEDS LEFT: the transfer that finds none owes $80 beside the $120, and with $200 refunded nobody is told of a credit", async () => {
      for (const [cents, left] of [[REFUND, [8_000]], [PAID, []]] as const) {
        await clean();
        cancelledNotice.mockClear();
        await booked();
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
        await refundNote(cents, { synced: false });
        if (owner === "organisation") await ownedByOrganisation("PAYMENT_PENDING");
        else await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAYMENT_PENDING" } });
        await withNoBedsLeft(() => arrive(PAID));
        expect(await givenBack()).toEqual(left);
        expect(lastAlert().errorMessage).toContain(left.length ? "$80.00 is left to give back" : "nothing is left to give back");
        if (owner === "member") {
          expect(lastAlert().errorMessage).toContain(left.length ? "and member account credit was created" : "and no member account credit was created");
          // Never "no refund under the policy": the club cancelled, and the money went back before it arrived.
          expect(cancelledNotice.mock.calls[0]![0]).toMatchObject({ figures: { method: left.length ? "credit" : "club_to_check", refundCents: left[0] ?? 0 } });
        }
      }
    });
  });

  it.each(["paid", "raised-in-error", "club-keeps"] as const)("THE 80 DOLLARS ALREADY CLOSED as %s: the later 50 dollars are still owed", async (how) => {
    await refundedThenCancelled("organisation");
    await arriveUnreadable();
    if (how === "paid") await closeHandBackTask(8_000);
    else await closeOne((await tasksNow())[0].id, how);
    await arrive(PAID, 5_000);
    expect(await givenBack()).toEqual([5_000, 8_000]);
    expect((await noticesNow()).filter((one) => one.reason !== "not-this-one")).toEqual([]);
  });

  it("MUTATION DISMISSED FOR THE REFUND: a $200 item closed because the $120 had gone back is not counted beside it, so the later 50 dollars are owed", async () => {
    await booked();
    await cancelled("organisation");
    await arrive(PAID);
    expect(await givenBack()).toEqual([PAID]);
    await closeOne((await tasksNow())[0].id, "raised-in-error");
    // The refund's note reaches the app only now: found again after a retirement, say.
    await refundNote(REFUND, { synced: false });
    await arrive(PAID, 5_000);
    expect(lastAlert().errorMessage).toContain("a refund task on this booking was closed without being paid here");
    await arrive(PAID, 5_000);
    expect(await givenBack()).toEqual([5_000, PAID]);
    expect(await noticesNow()).toEqual([]);
  });

  it("MUTATION AN OPEN ITEM AND ITS OWN HAND-MADE NOTE: $80 on the list, returned by hand with a note that names no task, is not counted twice", async () => {
    await booked();
    await cancelled("organisation");
    await arrive(8_000);
    expect(await givenBack()).toEqual([8_000]);
    await refundNote(8_000, { synced: false, afterItems: true });
    await arrive(8_000, 5_000);
    await arrive(8_000, 5_000);
    expect(await givenBack()).toEqual([5_000, 8_000]);
    expect(lastAlert().errorMessage).toContain("doesn't say which refund it is for, and it may be one the app has counted already");
    expect(await noticesNow()).toEqual([]);
  });

  it("MUTATION TWO OPEN ITEMS AND A HAND-MADE NOTE BETWEEN THEM: $50 and $30 are open and $50 is returned by hand, so a later $20 is still listed", async () => {
    await booked();
    await cancelled("organisation");
    await arrive(5_000);
    await arrive(5_000, 3_000);
    expect(await givenBack()).toEqual([3_000, 5_000]);
    const [first, second] = await tasksNow();
    await prisma.manualRefundTask.update({ where: { id: first.id }, data: { createdAt: new Date(Date.now() - 120_000) } });
    await prisma.manualRefundTask.update({ where: { id: second.id }, data: { createdAt: new Date(Date.now() + 120_000) } });
    await refundNote(5_000, { synced: false });
    await arrive(5_000, 3_000, 2_000);
    await arrive(5_000, 3_000, 2_000);
    expect(await givenBack()).toEqual([2_000, 3_000, 5_000]);
    expect(lastAlert().errorMessage).toContain("it may be one the app has counted already");
    expect(await noticesNow()).toEqual([]);
  });

  describe("a hand-made note beside an open item that is not the cancellation's own, $200 received (`INV-PAY-117`)", () => {
    const openItem = (occurrenceKey: string, amountCents: number) =>
      prisma.manualRefundTask.create({ data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey, amountCents, raisedAmountCents: amountCents, reason: "Another door's item" } });
    const firstTransfer = async () => {
      await booked();
      await cancelled("organisation");
      await arrive(PAID);
      expect(await givenBack()).toEqual([PAID]);
      return (await tasksNow())[0].id;
    };

    it("MUTATION A REFUND REQUEST'S: it pays the closed $200 item, and its $200 note is that money, so a later $50 is owed", async () => {
      await closeOne(await firstTransfer(), "club-keeps");
      const { refundRequestHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      await openItem(refundRequestHandBackOccurrenceKey(`${PREFIX}-request`), PAID);
      await refundNote(PAID, { synced: false, afterItems: true });
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, PAID, PAID]);
      expect(lastAlert().errorMessage).toContain("it may be one the app has counted already");
      expect(await noticesNow()).toEqual([]);
    });

    it("MUTATION A VOIDED NOTE'S REFUND TO RE-CONFIRM: the paid $200 item still counts, so a new $200 note is not counted beside it, and a later $50 is owed", async () => {
      await firstTransfer();
      expect(await paidAndNoted()).toEqual([PAID]);
      const { bankRefundVoidFollowUpOccurrenceKey } = await import("@/lib/bank-refund-void-follow-up-key");
      await openItem(bankRefundVoidFollowUpOccurrenceKey(PAYMENT_ID, `${PREFIX}-voided`), PAID);
      await refundNote(PAID, { synced: false, afterItems: true });
      await arrive(PAID, 5_000);
      await arrive(PAID, 5_000);
      expect(await givenBack()).toEqual([5_000, PAID, PAID]);
      expect(lastAlert().errorMessage).toContain("it may be one the app has counted already");
    });

    it("MUTATION A BOOKING CHANGE'S: its $50 is in no sum, so its $50 note counts once, and a later $20 is not given back on top of $250", async () => {
      await firstTransfer();
      // Paid, so the booking change's is the only open item the note could be for.
      expect(await paidAndNoted()).toEqual([PAID]);
      const { editRefundHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      await openItem(editRefundHandBackOccurrenceKey(`${PREFIX}-edit`), 5_000);
      await refundNote(5_000, { synced: false, afterItems: true });
      await arrive(PAID, 2_000);
      await arrive(PAID, 2_000);
      expect(await givenBack()).toEqual([5_000, PAID]);
      expect(await noticesNow()).toEqual([{ asked: 2_000, reason: "above-cash" }]);
    });
  });

  describe("a $170 item from before this fix, beside $120 refunded by note and $80 of account credit, on $250", () => {
    const oldItem = async () => {
      await refundedThenCancelled("member");
      await arriveUnreadable();
      expect(await creditsNow()).toEqual([8_000]);
      const { laterCashHandBackOccurrenceKey } = await import("@/lib/late-cash-task-marks");
      await prisma.paymentTransaction.create({ data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", xeroInvoiceId: INVOICE_ID, amountCents: 5_000, status: "SUCCEEDED", reason: "xero_invoice_later_cash" } });
      return prisma.manualRefundTask.create({ data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: laterCashHandBackOccurrenceKey(PAYMENT_ID, 25_000, null), amountCents: 17_000, raisedAmountCents: 17_000, reason: "Raised by the release before", lateCashXeroPaymentIds: [`${PREFIX}-transfer-0`, `${PREFIX}-transfer-1`] } });
    };

    it("CLOSED AS RAISED IN ERROR: later transfers of $30 and $40 are listed for their own money, with a warning about the closed item", async () => {
      const { id } = await oldItem();
      await prisma.manualRefundTask.update({ where: { id }, data: { status: "DISMISSED", completedAt: new Date(), dismissalOutcome: "RAISED_IN_ERROR" } });
      await arrive(PAID, 5_000, 3_000);
      await arrive(PAID, 5_000, 3_000, 4_000);
      expect(await givenBack()).toEqual([3_000, 4_000, 8_000, 17_000]);
      expect(lastAlert().errorMessage).toContain("a refund task on this booking was closed without being paid here");
    });

    it("MUTATION PAID AS IT STOOD: later transfers of $30 and $40 come by email only, and it names the paid item", async () => {
      const { id } = await oldItem();
      await prisma.manualRefundTask.update({ where: { id }, data: { status: "COMPLETED", completedAt: new Date() } });
      await prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "PENDING", queueType: "REFUND_CREDIT_NOTE", correlationKey: `${PREFIX}:paid`, idempotencyKey: `${PREFIX}:paid`, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundMethod: "internet-banking", refundAmountCents: 17_000, handBackTaskId: id } } });
      await arrive(PAID, 5_000, 3_000);
      await arrive(PAID, 5_000, 3_000, 4_000);
      expect(await givenBack()).toEqual([8_000, 17_000]);
      expect(await noticesNow()).toEqual([{ asked: 3_000, reason: "above-cash" }, { asked: 4_000, reason: "above-cash" }]);
      expect(notice.mock.calls.at(-1)![0]).toMatchObject({ noteRefund: { tasks: { openCents: 0, paidCents: 17_000, closedUnpaidCents: 0 } } });
    });
  });

  it("MUTATION RESOLVED BY HAND: a note an officer made in Xero and recorded on its failed row counts like a linked one", async () => {
    await booked();
    await cancelled("organisation");
    await prisma.xeroSyncOperation.create({ data: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "FAILED", queueType: "REFUND_CREDIT_NOTE",
      correlationKey: `${PREFIX}:by-hand`, idempotencyKey: `${PREFIX}:by-hand`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${NOTE_ID}-by-hand`, xeroObjectNumber: "CN-HAND", manuallyResolvedAt: new Date(),
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundMethod: "internet-banking", refundAmountCents: REFUND },
    } });
    await arriveUnreadable();
    expect(await givenBack()).toEqual([8_000]);
    await arrive(PAID, 5_000);
    expect(await givenBack()).toEqual([5_000, 8_000]);
  });

  it("MUTATION A NEW TOTAL ONCE THE HAND-BACKS HAVE NOTES OF THEIR OWN: those are not counted again beside the refund", async () => {
    await refundedThenCancelled("organisation");
    await arriveUnreadable();
    await arrive(PAID, 5_000);
    expect(await paidAndNoted()).toEqual([5_000, 8_000]);
    await arrive(PAID, 5_000, 3_000);
    expect(await givenBack()).toEqual([3_000, 5_000, 8_000]);
    expect(await noticesNow()).toEqual([]);
  });

  describe("the nightly pass, and what runs beside the later transfer", () => {
    it("NIGHTLY TWICE: the retry of owed alerts and the voided-note follow-up add nothing and send nothing again", async () => {
      await refundedThenCancelled("organisation");
      await arriveUnreadable();
      await syncNote(REFUND, "VOIDED");
      await arrive(PAID, 5_000);
      const before = [await givenBack(), await noticesNow()];
      const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
      const { runBankRefundVoidFollowUp } = await import("@/lib/bank-refund-void-follow-up");
      for (let night = 0; night < 2; night += 1) {
        await runBankRefundVoidFollowUp({ paymentNoteWrites: true });
        await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
        await arrive(PAID, 5_000);
      }
      expect([await givenBack(), await noticesNow()]).toEqual(before);
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it.each(OWNERS)("TWO DELIVERIES AT ONCE, for a %s: one task for 50 dollars", async (owner) => {
      await refundedThenCancelled(owner);
      await arriveUnreadable();
      await bothOverlapping(() => arrive(PAID, 5_000), () => arrive(PAID, 5_000));
      expect(await givenBack()).toEqual([5_000, 8_000]);
    });

    it.each(OWNERS)("MUTATION TWO AT ONCE, NOT PROVED, for a %s: one notice", async (owner) => {
      await refundedThenCancelled(owner);
      await arriveUnreadable();
      await syncNote(REFUND, "VOIDED");
      await bothOverlapping(() => arrive(PAID, 5_000), () => arrive(PAID, 5_000));
      expect(await noticesNow()).toEqual([{ asked: REFUND, reason: "voided" }]);
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it("MUTATION AN OLDER REPORT DELIVERED LAST, NOT PROVED: the lower total asks about nothing again", async () => {
      await refundedThenCancelled("organisation");
      await arriveUnreadable();
      await syncNote(REFUND, "VOIDED");
      await bothOverlapping(() => arrive(PAID, 5_000), () => arrive(PAID));
      expect(await givenBack()).toEqual([5_000, 8_000]);
      expect(await noticesNow()).toEqual([{ asked: REFUND, reason: "voided" }]);
    });

    it("FIRST SETTLE THEN THE LATER ONE, and the later one first: $130 goes back either way", async () => {
      for (const order of ["first then later", "later then first"] as const) {
        await clean();
        await refundedThenCancelled("organisation");
        const runs = [() => arrive(PAID), () => arrive(PAID, 5_000)];
        if (order === "later then first") runs.reverse();
        await bothOverlapping(runs[0], runs[1]);
        if (order === "later then first") expect(alertsNow().map((one) => one.errorMessage).join()).toContain("Xero shows $250.00 received on this invoice, and $200.00 of it was counted for this payment.");
        await arrive(PAID, 5_000);
        // The larger total read first is credited up to the payment's own $200, and its $50 is owed by the next report of it.
        expect({ order, given: await givenBack(), told: await noticesNow() }).toEqual({ order, given: [5_000, 8_000], told: [] });
      }
    });

    it("THE CANCEL AND A TRANSFER, in both orders: never more goes back than was received", async () => {
      for (const order of ["cancel first", "transfer first"] as const) {
        await clean();
        await booked();
        await refundNote(REFUND);
        await ownedByOrganisation("PAYMENT_PENDING");
        // The cancel reads the booking before it waits: overtaken by the transfer that pays it, it is refused, and tried again.
        const { cancelBooking } = await import("@/lib/booking-cancel");
        const cancelNow = () => cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        let status = 0;
        const runs: Array<() => Promise<unknown>> = [async () => void ({ status } = await cancelNow()), () => arrive(PAID)];
        if (order === "transfer first") runs.reverse();
        await bothOverlapping(runs[0], runs[1]);
        expect({ order, status }).toEqual({ order, status: order === "cancel first" ? 200 : 409 });
        if (status === 409) expect((await cancelNow()).status).toBe(200);
        expect({ order, given: await givenBack() }).toEqual({ order, given: [8_000] });
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000);
        const total = (await givenBack()).reduce((sum, cents) => sum + cents, 0);
        const told = (await noticesNow()).reduce((sum, one) => sum + (one.asked ?? 0), 0);
        expect({ order, accounted: total + told }).toEqual({ order, accounted: 13_000 });
      }
    });

    it("THE NOTE VOIDED BESIDE THE LATER TRANSFER, in both orders: $50 owed, and the other $120 told of once", async () => {
      for (const order of ["void first", "transfer first"] as const) {
        await clean();
        notice.mockClear();
        await refundedThenCancelled("organisation");
        await arriveUnreadable();
        const runs = [() => syncNote(REFUND, "VOIDED"), () => arrive(PAID, 5_000)];
        if (order === "transfer first") runs.reverse();
        await bothOverlapping(runs[0], runs[1]);
        expect({ order, given: await givenBack() }).toEqual({ order, given: [5_000, 8_000] });
        await arrive(PAID, 5_000);
        await arrive(PAID, 5_000);
        expect({ order, given: await givenBack(), told: await noticesNow() }).toEqual({ order, given: [5_000, 8_000], told: [{ asked: REFUND, reason: "voided" }] });
        expect(notice).toHaveBeenCalledTimes(1);
      }
    });

    it("A TASK PAID BACK BESIDE THE LATER TRANSFER, in both orders: one $80 and one $50", async () => {
      for (const order of ["paid first", "transfer first"] as const) {
        await clean();
        await refundedThenCancelled("organisation");
        await arriveUnreadable();
        const [{ id }] = await tasksNow();
        const runs = [() => closeOne(id), async () => void (await arrive(PAID, 5_000))];
        if (order === "transfer first") runs.reverse();
        await bothOverlapping(runs[0], runs[1]);
        expect({ order, given: await givenBack() }).toEqual({ order, given: [5_000, 8_000] });
        expect(await noticesNow()).toEqual([]);
      }
    });
  });
});
