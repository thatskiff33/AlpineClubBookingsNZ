/**
 * Real-PostgreSQL proof that the payment of the booking an edit's note was
 * raised for (A) changes in the same transaction as the note's links, when the
 * note sits on another booking's invoice (B) (#5685, `INV-PAY-126`,
 * `INV-LOCK-002`), raced against the REAL paid cancellation of A.
 *
 * An edit's note counts on A wherever Xero allocates it (#5466). Before #5685
 * the sync decided B under B's row, committed, and recounted A moments later
 * with no lock, so a cancellation of A could read A's figure from before a
 * change whose links were already committed.
 *
 * - SYNC FIRST: the sync is stopped with its Payment rows taken and no total
 *   written. The cancellation queues behind the SYNC'S backend
 *   (`pg_blocking_pids`), and the first read it makes under its locks is the
 *   total the sync committed, with every later recount parked. That read is
 *   what is asserted, because the cancellation also counts a note its stored
 *   total misses (`countNotesBeforeCancel`, ALP-1230) and so would often refund
 *   the right amount from a stale figure.
 * - CANCEL FIRST: the cancellation is stopped holding A's row. The sync queues
 *   behind it with none of its links written, then starts from what the
 *   cancellation committed, and nothing is given back twice.
 *
 * Each runs with B's payment id sorting before A's and after it. MUTATION: make
 * `readNoteAnchorPaymentIds` name nobody and ALLOCATED, REMOVED and VOIDED fail
 * in both orders; give the allocation write no `reading` and MOVED fails, A
 * reading $100 between the link that goes on and the one that goes off.
 *
 * Ordinary Vitest runs skip the whole file. It uses the disposable loopback
 * PostgreSQL the shard provisions (#1881), and cleans its own `race-5685-` rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const NOTE_CENTS = 5_000;
const PAID_CENTS = 30_000;
type Change = {
  name: "ALLOCATED" | "REMOVED" | "VOIDED" | "MOVED";
  /** The step after the change's own commit, parked so that only the change's transaction can have moved A. */
  step: "allocation write" | "removal" | "status write";
  /** What the note counts on A before the change and after it. */
  before: number;
  after: number;
};
const CHANGES: Change[] = [
  { name: "ALLOCATED", step: "allocation write", before: 0, after: NOTE_CENTS },
  { name: "REMOVED", step: "removal", before: NOTE_CENTS, after: 0 },
  { name: "VOIDED", step: "status write", before: NOTE_CENTS, after: 0 },
  // From B's invoice to A's own: on in one place and off in the other, never both on A at once.
  { name: "MOVED", step: "allocation write", before: NOTE_CENTS, after: NOTE_CENTS },
];

describe.each([{ otherPaymentSorts: "before" as const }, { otherPaymentSorts: "after" as const }])("B's payment id sorts $otherPaymentSorts A's", ({ otherPaymentSorts }) => {
  const fixture = keptBankSettleFixture(`race-5685-${otherPaymentSorts}`, { otherPaymentSorts });
  const {
    MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, INVOICE_ID, OTHER_BOOKING_ID, OTHER_PAYMENT_ID, OTHER_INVOICE_ID, CORRECTION,
    clean, bookInvoicedAndCutTo, queueModificationNote, syncNote, removeAllocation, voidNote, noteLinkWhere, settleKept,
    cancelCredits, until, untilQueuedBehind, holdLocks, holdReceiptRow, parkLaterRepairs, paymentFigures,
  } = fixture;
  let prisma: PrismaClient;

  async function allocationWhere(invoiceId: string) {
    const { buildSyntheticAllocationLinkId } = await import("@/lib/xero-inbound/amounts");
    return {
      localModel: "BookingModification", localId: CORRECTION.modificationId, xeroObjectType: "ALLOCATION",
      xeroObjectId: buildSyntheticAllocationLinkId(CORRECTION.noteId, invoiceId, NOTE_CENTS), role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
    };
  }

  /** What the committed links count on A: the note's active allocations, while the note is not voided. */
  async function linkedCents(): Promise<number> {
    const note = await prisma.xeroObjectLink.findFirst({ where: { ...noteLinkWhere(CORRECTION), active: true }, select: { metadata: true } });
    if (!note || (note.metadata as Record<string, unknown> | null)?.status === "VOIDED") return 0;
    return NOTE_CENTS * (await prisma.xeroObjectLink.count({ where: { localId: CORRECTION.modificationId, xeroObjectType: "ALLOCATION", active: true } }));
  }

  const otherRefundedCents = async () => (await prisma.payment.findUniqueOrThrow({ where: { id: OTHER_PAYMENT_ID }, select: { refundedAmountCents: true } })).refundedAmountCents;

  /**
   * A paid $300 by bank transfer and its booking still costs $300, so only the
   * note can hold its refund down. Its edit's $50 note is on B's invoice, unless
   * the change is the allocation itself.
   */
  async function given({ before }: Change): Promise<void> {
    await prisma.booking.create({
      data: {
        id: OTHER_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2027-10-01T00:00:00.000Z"), checkOut: new Date("2027-10-02T00:00:00.000Z"),
        status: "CONFIRMED", totalPriceCents: 10_000, finalPriceCents: 10_000,
        payment: { create: { id: OTHER_PAYMENT_ID, amountCents: 10_000, source: "INTERNET_BANKING", status: "PENDING", reference: "BOOKING-RACE5685B", xeroInvoiceId: OTHER_INVOICE_ID } },
      },
    });
    await bookInvoicedAndCutTo(PAID_CENTS);
    await queueModificationNote(CORRECTION, NOTE_CENTS, { noteWording: "invoice-correction" });
    await settleKept([]);
    if (before > 0) await syncNote(CORRECTION, NOTE_CENTS, OTHER_INVOICE_ID);
    expect(await paymentFigures()).toMatchObject({ amountCents: PAID_CENTS, refundedAmountCents: before });
    expect(await linkedCents()).toBe(before);
  }

  const run = ({ name }: Change): Promise<void> => {
    if (name === "ALLOCATED") return syncNote(CORRECTION, NOTE_CENTS, OTHER_INVOICE_ID);
    if (name === "REMOVED") return removeAllocation(CORRECTION, NOTE_CENTS);
    if (name === "VOIDED") return voidNote(CORRECTION, NOTE_CENTS);
    return syncNote(CORRECTION, NOTE_CENTS, INVOICE_ID, new Date("2026-06-30T12:00:00.000Z"));
  };

  /** Hold the first link row the change writes, so the sync stops there with its Payment rows taken: a row it adds is reserved uncommitted and rolled back. */
  async function holdLinkRow({ name }: Change) {
    if (name === "ALLOCATED" || name === "MOVED") {
      const data = { ...(await allocationWhere(name === "MOVED" ? INVOICE_ID : OTHER_INVOICE_ID)), active: false };
      return holdLocks((tx) => tx.xeroObjectLink.create({ data }), { rollback: true });
    }
    const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: name === "VOIDED" ? noteLinkWhere(CORRECTION) : await allocationWhere(OTHER_INVOICE_ID), select: { id: true } });
    return holdLocks((tx) => tx.$queryRaw`SELECT id FROM "XeroObjectLink" WHERE id = ${link.id} FOR UPDATE`);
  }

  /** A's refunded total as the cancellation first reads it under its locks, before it counts any note itself. */
  async function spyOnCancelRead() {
    const counted = await import("@/lib/xero-inbound/uncounted-note-cancel");
    const { countNotesBeforeCancel } = counted;
    const reads: number[] = [];
    const spy = vi.spyOn(counted, "countNotesBeforeCancel").mockImplementation((tx, payment) => {
      reads.push(payment.refundedAmountCents);
      return countNotesBeforeCancel(tx, payment);
    });
    return { reads, restore: () => spy.mockRestore() };
  }

  /** After every writer: one credit, A's whole receipt given back, nothing on B, and a second delivery of the change moves nothing. */
  async function expectGivenBackOnce(change: Change, creditCents: number): Promise<void> {
    const figures = async () => ({
      a: await paymentFigures(),
      b: await otherRefundedCents(),
      booking: (await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).status,
      credits: (await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID }, select: { amountCents: true } })).map((credit) => credit.amountCents),
      refunds: await prisma.paymentRefund.count({ where: { paymentId: { in: [PAYMENT_ID, OTHER_PAYMENT_ID] } } }),
    });
    const once = { a: { amountCents: PAID_CENTS, refundedAmountCents: PAID_CENTS, status: "REFUNDED" }, b: 0, booking: "CANCELLED", credits: [creditCents], refunds: 0 };
    expect(await figures()).toEqual(once);
    expect(await linkedCents()).toBe(change.after);
    await run(change);
    expect(await figures()).toEqual(once);
  }

  (RUN ? describe : describe.skip)("a cancellation of the booking a shared note was raised for, against PostgreSQL (#5685)", () => {
    beforeAll(async () => {
      assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await fixture.open());
    }, 60_000);
    beforeEach(clean);
    afterAll(fixture.removeAll);

    it.each(CHANGES)("MUTATION SYNC FIRST, $name: the cancellation waits for the sync that holds A's row, then first reads A with the change counted, and gives back the rest", async (change) => {
      await given(change);
      const held = await holdLinkRow(change);
      const repairs = await parkLaterRepairs(change.step);
      const cancelRead = await spyOnCancelRead();
      const syncing = run(change);
      let cancelling: Promise<number> | null = null;
      try {
        const [syncPid] = await untilQueuedBehind(held.pid);
        let cancelled = false;
        cancelling = cancelCredits().finally(() => {
          cancelled = true;
        });
        // Soft, so a sync that never took A's row also shows what the cancellation then read.
        expect.soft(await untilQueuedBehind(syncPid, { unless: () => cancelled }), "the cancellation is blocked by the sync's own backend").toHaveLength(1);
        held.release();
        await until(() => repairs.changeCommitted());
        expect(await cancelling).toBe(PAID_CENTS - change.after);
        expect(cancelRead.reads).toEqual([change.after]);
        // No recount has run: both totals are the change's own transaction's, and the cancellation's.
        expect(await otherRefundedCents()).toBe(0);
      } finally {
        held.release();
        repairs.release();
        await held.done;
        await syncing;
        await cancelling?.catch(() => undefined);
        repairs.restore();
        cancelRead.restore();
      }
      await expectGivenBackOnce(change, PAID_CENTS - change.after);
    }, 60_000);

    it.each(CHANGES)("CANCEL FIRST, $name: the sync waits for A's row with none of its links written, then starts from the cancelled booking, and nothing is given back twice", async (change) => {
      await given(change);
      const receipt = await holdReceiptRow();
      const cancelRead = await spyOnCancelRead();
      const cancelling = cancelCredits();
      let syncing: Promise<void> | null = null;
      try {
        const [cancelPid] = await untilQueuedBehind(receipt.pid);
        let synced = false;
        syncing = run(change).finally(() => {
          synced = true;
        });
        expect(await untilQueuedBehind(cancelPid, { unless: () => synced }), "the sync is blocked by the cancellation's own backend").toHaveLength(1);
        expect(await linkedCents()).toBe(change.before);
        receipt.release();
        expect(await cancelling).toBe(PAID_CENTS - change.before);
        expect(cancelRead.reads).toEqual([change.before]);
      } finally {
        receipt.release();
        await receipt.done;
        await cancelling.catch(() => undefined);
        await syncing;
        cancelRead.restore();
      }
      await expectGivenBackOnce(change, PAID_CENTS - change.before);
    }, 60_000);
  });
});
