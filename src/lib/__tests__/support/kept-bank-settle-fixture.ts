/**
 * A $300 bank transfer the settle KEPT at the stored figure, with an invoice
 * correction the REAL inbound credit-note sync counted on it, and the REAL
 * cancel after it: the rows, writers and waits that
 * `kept-settle-queued-cancel.realdb.test.ts` (#4449, #5251, #5561),
 * `recounted-refunded-total.realdb.test.ts` (ALP-1068) and
 * `xero-shared-note-cancel.realdb.test.ts` (#5685) all drive against
 * PostgreSQL. Every id starts with the caller's `prefix`, so they never
 * touch each other's rows. Nothing is mocked but what `parkLaterRepairs` parks
 * and the 50% policy.
 */
import type { PrismaClient } from "@prisma/client";
import type { Invoice } from "xero-node";
import { expect, vi } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { releaseBookingJournalForTeardown } from "./booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./club-format-fixture";
import { syncFakeXeroCreditNote } from "./fake-xero-credit-note-sync";

export type NoteIds = { noteId: string; modificationId: string };

/** Standalone fail-closed copy: importing this file must not register another suite. */
export function assertSafeKeptSettleRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Kept-settle proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run kept-settle proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Kept-settle proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Kept-settle proof DB name must contain 'concurrency_race_1881'.");
  }
}

/**
 * The rows, writers and waits, every id under `prefix`. #5685: the other
 * booking's payment id sorts before this one's, or after it when
 * `otherPaymentSorts` says so, for the writers that take both rows ids sorted.
 */
export function keptBankSettleFixture(prefix: string, { otherPaymentSorts = "before" }: { otherPaymentSorts?: "before" | "after" } = {}) {
  const MEMBER_ID = `${prefix}-member`;
  const LODGE_ID = `${prefix}-lodge`;
  const BOOKING_ID = `${prefix}-booking`;
  const PAYMENT_ID = `${prefix}-payment`;
  const PRIMARY_ID = `${prefix}-primary`;
  const GUEST_ID = `${prefix}-guest`;
  const INVOICE_ID = `${prefix}-invoice`;
  // #5289 C: an older invoice the payment is still linked to, besides its own.
  const OLD_INVOICE_ID = `${prefix}-old-invoice`;
  // The edit's invoice correction, and an older edit's note worded as a refund.
  const CORRECTION = { noteId: `${prefix}-correction`, modificationId: `${prefix}-modification` };
  const REFUND = { noteId: `${prefix}-refund`, modificationId: `${prefix}-modification-refund` };
  // #5289 C: a correction allocated to the older invoice.
  const OLD_CORRECTION = { noteId: `${prefix}-old-correction`, modificationId: `${prefix}-modification-old` };
  // The Xero note of the account credit a cancel gives back.
  const ACCOUNT_NOTE_ID = `${prefix}-account-note`;
  const HAND_BACK_NOTE_ID = `${prefix}-hand-back-note`;
  // #5561: a later price rise, billed on its own supplementary invoice.
  const RISE_MODIFICATION_ID = `${prefix}-modification-rise`;
  // #5561: another booking, on whose invoice part of a split correction sits.
  const OTHER_BOOKING_ID = `${prefix}-other-booking`;
  const OTHER_PAYMENT_ID = otherPaymentSorts === "before" ? `${prefix}-other-payment` : `${prefix}-payment-other`;
  const OTHER_INVOICE_ID = `${prefix}-other-invoice`;
  const CHECK_IN = new Date("2027-09-01T00:00:00.000Z");
  const CHECK_OUT = new Date("2027-09-02T00:00:00.000Z");

  let prisma: PrismaClient;
  let paidEffects: typeof import("@/lib/xero-inbound/invoice-paid-effects");
  let bookingCancel: typeof import("@/lib/booking-cancel");
  let amounts: typeof import("@/lib/xero-inbound/amounts");

  /** Load the writers, and add the member, the lodge and its policy: everything back, no fee, so a cancel's credit IS the payment's net. */
  async function open() {
    ({ prisma } = await import("@/lib/prisma"));
    paidEffects = await import("@/lib/xero-inbound/invoice-paid-effects");
    bookingCancel = await import("@/lib/booking-cancel");
    amounts = await import("@/lib/xero-inbound/amounts");
    await removeAll();
    await prisma.member.create({
      data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Queued", lastName: "Cancel", ageTier: "ADULT" },
    });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: `${prefix} lodge`, slug: prefix } });
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
    return { prisma, bookingCancel };
  }

  /** Every row this fixture wrote, the member and lodge included. A no-op when `open` never ran. */
  async function removeAll(): Promise<void> {
    if (!prisma) return;
    await clean();
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
  }

  async function clean(): Promise<void> {
    const modificationIds = [CORRECTION.modificationId, REFUND.modificationId, OLD_CORRECTION.modificationId, RISE_MODIFICATION_ID];
    const bookingIds = [BOOKING_ID, OTHER_BOOKING_ID];
    const paymentIds = [PAYMENT_ID, OTHER_PAYMENT_ID];
    await releaseBookingJournalForTeardown(prisma, bookingIds);
    await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.owedNotice.deleteMany({ where: { subjectId: { in: bookingIds } } });
    await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.xeroObjectLink.deleteMany({
      where: {
        OR: [
          { localId: { in: [...paymentIds, ...bookingIds, ...modificationIds] } },
          { xeroObjectId: { in: [INVOICE_ID, OLD_INVOICE_ID, CORRECTION.noteId, REFUND.noteId, OLD_CORRECTION.noteId, ACCOUNT_NOTE_ID, HAND_BACK_NOTE_ID] } },
        ],
      },
    });
    await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...paymentIds, ...bookingIds, ...modificationIds] } } });
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { entityId: { in: [...bookingIds, ...paymentIds] } },
          { targetId: { in: bookingIds } },
          ...[CORRECTION.noteId, REFUND.noteId, OLD_CORRECTION.noteId, ACCOUNT_NOTE_ID, HAND_BACK_NOTE_ID].map((noteId) => ({ metadata: { path: ["creditNoteId"], equals: noteId } })),
        ],
      },
    });
    await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
    await prisma.manualRefundTask.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.bedAllocation.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.bookingModification.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: paymentIds } } });
    await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: paymentIds } } });
    await prisma.payment.deleteMany({ where: { id: { in: paymentIds } } });
    await prisma.bookingGuest.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
  }

  /**
   * A held Internet Banking booking at $300 as `booking-create.ts` writes it, its
   * invoice linked as the invoice job links it, and its price then cut to `priceCents`.
   * #5289 C: `stamped: false` leaves the invoice id unstamped on the payment and its
   * receipt, so only the link names the payment, as the settle can still find it.
   */
  async function bookInvoicedAndCutTo(priceCents: number, options: { stamped?: boolean } = {}): Promise<void> {
    const invoice = options.stamped === false ? { xeroInvoiceId: null, xeroInvoiceNumber: null } : { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-4449" };
    await prisma.booking.create({
      data: {
        id: BOOKING_ID,
        memberId: MEMBER_ID,
        lodgeId: LODGE_ID,
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        status: "CONFIRMED",
        totalPriceCents: priceCents,
        finalPriceCents: priceCents,
      },
    });
    await prisma.bookingGuest.create({
      data: {
        id: GUEST_ID,
        bookingId: BOOKING_ID,
        firstName: "Queued",
        lastName: "Cancel",
        ageTier: "ADULT",
        isMember: true,
        stayStart: CHECK_IN,
        stayEnd: CHECK_OUT,
        priceCents,
        nights: { create: [{ stayDate: CHECK_IN, priceCents, priceSource: "SOLD" }] },
      },
    });
    await prisma.payment.create({
      data: {
        id: PAYMENT_ID,
        bookingId: BOOKING_ID,
        amountCents: 30_000,
        source: "INTERNET_BANKING",
        status: "PENDING",
        reference: "BOOKING-RACE4449",
        internetBankingHoldSlots: true,
        ...invoice,
        transactions: {
          create: {
            id: PRIMARY_ID,
            kind: "PRIMARY",
            source: "INTERNET_BANKING",
            amountCents: 30_000,
            status: "PENDING",
            reference: "BOOKING-RACE4449",
            reason: "internet_banking_booking_payment",
            ...invoice,
          },
        },
      },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
    });
  }

  /** An edit's modification note, in the rows its builder leaves: the outbound operation and the note's link to the edit. */
  async function queueModificationNote(ids: NoteIds, noteCents: number, wording: Record<string, unknown>, invoiceId = INVOICE_ID): Promise<void> {
    await prisma.bookingModification.create({
      data: {
        id: ids.modificationId,
        bookingId: BOOKING_ID,
        memberId: MEMBER_ID,
        modificationType: "BATCH_MODIFY",
        previousData: {},
        newData: {},
        priceDiffCents: -noteCents,
        changeFeeCents: 0,
      },
    });
    await prisma.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: ids.modificationId,
        idempotencyKey: `${prefix}-mod-credit-note-${ids.noteId}`,
        correlationKey: `${prefix}-mod-credit-note-${ids.noteId}`,
        status: "SUCCEEDED",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: ids.noteId,
        requestPayload: { invoiceId, refundAmountCents: noteCents, ...wording },
      },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "BookingModification", localId: ids.modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: ids.noteId, role: "MODIFICATION_CREDIT_NOTE", active: true },
    });
  }

  /** The allocation link the sync writes for the note on the edit (`buildSyntheticAllocationLinkId`). */
  function allocationLink(ids: NoteIds, noteCents: number) {
    return {
      localModel: "BookingModification",
      localId: ids.modificationId,
      xeroObjectType: "ALLOCATION",
      xeroObjectId: amounts.buildSyntheticAllocationLinkId(ids.noteId, INVOICE_ID, noteCents),
      role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
      metadata: { creditNoteId: ids.noteId, invoiceId: INVOICE_ID, amountCents: noteCents },
    };
  }

  /**
   * The REAL inbound credit-note sync (`reconcileXeroCreditNote`, #5289 G) of the
   * AUTHORISED note, fully allocated to `invoiceId`, against a fake Xero (no
   * provider call): the note's own link, its allocation through the allocation
   * write, then the current note's contribution and the refunded-total recount.
   */
  async function syncNote(ids: NoteIds, noteCents: number, invoiceId = INVOICE_ID, updatedDateUTC = new Date("2026-06-30T11:00:00.000Z")): Promise<void> {
    await syncFakeXeroCreditNote({
      creditNoteID: ids.noteId,
      creditNoteNumber: `CN-${ids.noteId}`,
      status: "AUTHORISED",
      total: noteCents / 100,
      appliedAmount: noteCents / 100,
      remainingCredit: 0,
      updatedDateUTC,
      allocations: [{ invoice: { invoiceID: invoiceId }, amount: noteCents / 100 }],
      payments: [],
    });
  }

  /**
   * The REAL inbound credit-note sync (#5289 G) of a newer reading of the
   * AUTHORISED note that no longer lists the invoice: its removal
   * (`retireUnlistedCreditNoteAllocations`) turns the allocation off under the
   * payment's Payment row (#4449 verify).
   */
  async function removeAllocation(ids: NoteIds, noteCents: number): Promise<void> {
    await syncFakeXeroCreditNote({
      creditNoteID: ids.noteId,
      creditNoteNumber: `CN-${ids.noteId}`,
      status: "AUTHORISED",
      total: noteCents / 100,
      appliedAmount: 0,
      remainingCredit: noteCents / 100,
      updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"),
      allocations: [],
      payments: [],
    });
  }

  /**
   * #5251: the REAL inbound credit-note sync of a newer reading that voids the
   * note in Xero. It writes the note's own status first, then removes the
   * allocation (#5289 A).
   */
  async function voidNote(ids: NoteIds, noteCents: number): Promise<void> {
    await syncFakeXeroCreditNote({
      creditNoteID: ids.noteId,
      creditNoteNumber: `CN-${ids.noteId}`,
      status: "VOIDED",
      total: noteCents / 100,
      appliedAmount: 0,
      remainingCredit: 0,
      updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"),
      allocations: [],
      payments: [],
    });
  }

  /** The note's own `MODIFICATION_CREDIT_NOTE` link on its edit, as committed. */
  function noteLinkWhere(ids: NoteIds) {
    return { localModel: "BookingModification", localId: ids.modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: ids.noteId, role: "MODIFICATION_CREDIT_NOTE" };
  }

  /**
   * Xero reports the invoice PAID with an unquantifiable amount paid, so the cash
   * is incomplete and the settle keeps the stored $300, captured at that figure.
   */
  function settleKept(appliedNotes: Array<{ id: string; cents: number }>) {
    const invoice = {
      invoiceID: INVOICE_ID,
      invoiceNumber: "INV-4449",
      status: "PAID",
      amountPaid: "degraded",
      total: 300,
      payments: [{ paymentID: `${prefix}-xpay`, amount: 0, status: "AUTHORISED" }],
      creditNotes: appliedNotes.map((note) => ({ creditNoteID: note.id, appliedAmount: note.cents / 100 })),
    } as unknown as Invoice;
    return paidEffects.syncInternetBankingPaymentsForPaidInvoice(invoice, [PAYMENT_ID], CLUB_FORMAT_TEST);
  }

  /** As `readQueuedOnCancelLocks`, with whether the correction counts as committed when the total was read. */
  function readCorrectionQueuedOnCancelLocks(): Promise<{ correctionCounts: boolean; refundedAmountCents: number }> {
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const [{ refundedAmountCents }] = await tx.$queryRaw<Array<{ refundedAmountCents: number }>>`
          SELECT "refundedAmountCents" FROM "Payment" WHERE id = ${PAYMENT_ID} FOR NO KEY UPDATE
        `;
        return { correctionCounts: await correctionCounts(tx), refundedAmountCents };
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  }

  /** Whether the committed links count the $100 correction as refunded: its allocation is on, and its note is not voided. */
  async function correctionCounts(db: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0] = prisma): Promise<boolean> {
    const allocation = allocationLink(CORRECTION, 10_000);
    const allocated = await db.xeroObjectLink.count({
      where: { localId: allocation.localId, xeroObjectType: allocation.xeroObjectType, xeroObjectId: allocation.xeroObjectId, role: allocation.role, active: true },
    });
    const note = await db.xeroObjectLink.findFirst({ where: { ...noteLinkWhere(CORRECTION), active: true }, select: { metadata: true } });
    return allocated === 1 && note !== null && (note.metadata as Record<string, unknown> | null)?.status !== "VOIDED";
  }

  /** The REAL cancel once every writer has finished: everything back, so its credit is the payment's net. */
  async function expectCancelCredits(cents: number): Promise<void> {
    expect(await cancelCredits()).toBe(cents);
  }

  /** The real cancel where the club's policy gives half back, whatever the notice. */
  async function expectHalfPolicyCancelCredits(cents: number): Promise<void> {
    const cancellation = await import("@/lib/cancellation");
    const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50 }]);
    try {
      await expectCancelCredits(cents);
    } finally {
      policy.mockRestore();
    }
  }

  async function cancelCredits(): Promise<number> {
    const result = await bookingCancel.cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    expect(result.status).toBe(200);
    const credits = await prisma.memberCredit.findMany({
      where: { memberId: MEMBER_ID, sourceBookingId: BOOKING_ID, type: "CANCELLATION_REFUND" },
      select: { amountCents: true },
    });
    return credits.reduce((sum, credit) => sum + credit.amountCents, 0);
  }

  /** The markers a voided or removed note's uncounted excess left (#5561), oldest first; the settle's own are not among them. */
  async function excessMarkers() {
    return prisma.bookingEvent.findMany({
      where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON },
      orderBy: { createdAt: "asc" },
      select: { amountCents: true, snapshot: true },
    });
  }

  /** $300 recorded on a kept settle, a $100 correction on the invoice counted refunded, and the price now `priceCents`. */
  async function keptWithCorrection(priceCents: number): Promise<void> {
    await bookInvoicedAndCutTo(priceCents);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
  }

  /** The REAL inbound credit-note sync of the AUTHORISED correction as Xero lists it: what it takes off each invoice. */
  async function syncSplitNote(allocations: Array<{ invoiceId: string; cents: number }>, updatedDateUTC: Date): Promise<void> {
    const appliedCents = allocations.reduce((sum, { cents }) => sum + cents, 0);
    await syncFakeXeroCreditNote({
      creditNoteID: CORRECTION.noteId,
      creditNoteNumber: `CN-${CORRECTION.noteId}`,
      status: "AUTHORISED",
      total: 150,
      appliedAmount: appliedCents / 100,
      remainingCredit: (15_000 - appliedCents) / 100,
      updatedDateUTC,
      allocations: allocations.map(({ invoiceId, cents }) => ({ invoice: { invoiceID: invoiceId }, amount: cents / 100 })),
      payments: [],
    });
  }

  /** $300 recorded on a kept settle at a $150 price, its $150 correction split: $100 on this booking's invoice, $50 on another booking's. All $150 counts refunded here (#5466). */
  async function keptWithSplitCorrection(): Promise<void> {
    await prisma.booking.create({
      data: {
        id: OTHER_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2027-10-01T00:00:00.000Z"), checkOut: new Date("2027-10-02T00:00:00.000Z"),
        status: "CONFIRMED", totalPriceCents: 10_000, finalPriceCents: 10_000,
        payment: { create: { id: OTHER_PAYMENT_ID, amountCents: 10_000, source: "INTERNET_BANKING", status: "PENDING", reference: "BOOKING-RACE4449B", xeroInvoiceId: OTHER_INVOICE_ID } },
      },
    });
    await bookInvoicedAndCutTo(15_000);
    await queueModificationNote(CORRECTION, 15_000, { noteWording: "invoice-correction" });
    await syncSplitNote([{ invoiceId: INVOICE_ID, cents: 10_000 }, { invoiceId: OTHER_INVOICE_ID, cents: 5_000 }], new Date("2026-06-30T11:00:00.000Z"));
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 15_000 });
    expect(await excessMarkers()).toEqual([]);
  }

  /** Wait until `done` holds, polled on the real clock. */
  async function until(done: () => boolean): Promise<void> {
    const startedAt = process.hrtime.bigint();
    while (!done()) {
      if (realElapsedMs(startedAt) >= 20_000) throw new Error("Waited 20 seconds for a step that never came");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** The backend ids queued behind `blockerPid` (`pg_blocking_pids`), polled on the real clock. */
  async function untilQueuedBehind(
    blockerPid: number,
    options: { count?: number; unless?: () => boolean } = {},
  ): Promise<number[]> {
    const count = options.count ?? 1;
    const startedAt = process.hrtime.bigint();
    while (realElapsedMs(startedAt) < 20_000) {
      if (options.unless?.()) return [];
      const rows = await prisma.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      `;
      if (rows.length >= count) return rows.map((row) => row.pid);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Fewer than ${count} backends queued behind ${blockerPid}`);
  }

  /**
   * A transaction that runs `hold` and then keeps its locks until released.
   * `rollback` undoes what `hold` wrote, so a reserved row disappears again.
   */
  async function holdLocks(hold: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>, options: { rollback?: boolean } = {}) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pid = 0;
    const holder = prisma
      .$transaction(
        async (tx) => {
          pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
          await hold(tx);
          await released;
          if (options.rollback) throw new Error(`${prefix} holder rolled back`);
        },
        { maxWait: 10_000, timeout: 60_000 },
      )
      .catch((error: unknown) => {
        if (!(options.rollback && error instanceof Error && error.message === `${prefix} holder rolled back`)) throw error;
      });
    const startedAt = process.hrtime.bigint();
    while (pid === 0 && realElapsedMs(startedAt) < 10_000) await new Promise((resolve) => setTimeout(resolve, 10));
    return { pid, release, done: holder };
  }

  /** Hold the receipt row, so the settle stops at its receipt write with its locks and the Payment row taken. */
  function holdReceiptRow() {
    return holdLocks((tx) => tx.$queryRaw`SELECT id FROM "PaymentTransaction" WHERE id = ${PRIMARY_ID} FOR UPDATE`);
  }

  /**
   * Park what decides the refunded total again after a change's own commit, and
   * would hide a change that did not decide it: the settle's recount after its
   * commit, and the rest of the note's sync after its `change`. `reached` says
   * both commits are in. The app's own completion has no such rest.
   */
  async function parkLaterRepairs(change: "status write" | "allocation write" | "removal" | "completion") {
    const recount = await import("@/lib/xero-inbound/kept-settle-correction-recount");
    const retire = await import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations");
    const repairs = await import("@/lib/xero-inbound/credit-note-repairs");
    const { afterKeptSettleCommits } = recount;
    const { writeCurrentCreditNoteAllocations, retireUnlistedCreditNoteAllocations } = retire;
    const { repairRefundedPaymentBusinessState } = repairs;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = { settle: false, change: false };
    const park =
      <Args extends unknown[], Result>(who: keyof typeof parked, run: (...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => {
        parked[who] = true;
        await released;
        return run(...args);
      };
    const spies: Array<{ mockRestore: () => unknown }> = [vi.spyOn(recount, "afterKeptSettleCommits").mockImplementation(park("settle", afterKeptSettleCommits))];
    if (change === "status write") spies.push(vi.spyOn(retire, "writeCurrentCreditNoteAllocations").mockImplementation(park("change", writeCurrentCreditNoteAllocations)));
    if (change === "allocation write") spies.push(vi.spyOn(retire, "retireUnlistedCreditNoteAllocations").mockImplementation(park("change", retireUnlistedCreditNoteAllocations)));
    if (change === "removal") spies.push(vi.spyOn(repairs, "repairRefundedPaymentBusinessState").mockImplementation(park("change", repairRefundedPaymentBusinessState)));
    return {
      changeCommitted: () => parked.change,
      settleCommitted: () => parked.settle,
      release,
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }

  /**
   * The settle holds `lock(1)` and the Payment row while the correction's
   * `write` queues on the row and a cancel's locks queue on `lock(1)`; then all
   * run. The settle's commit frees both at once, and PostgreSQL does not promise
   * which goes next, so neither does this: whichever does, the reader finds the
   * total and the links that decide it in agreement, because the write commits
   * its links and the total together under the row. Reverted, the write takes no
   * row: its links commit while the settle runs, and the reader finds a total
   * that disagrees with them.
   *
   * - The write first: the reader has the total it decided.
   * - The reader first: it has the settle's total, and links that agree with it.
   *   The cancel is then one made before the correction changed, and the CANCEL
   *   FIRST cases show what it credits and what tells an officer.
   */
  async function changeQueuedBehindSettle(
    change: Parameters<typeof parkLaterRepairs>[0],
    write: () => Promise<unknown>,
    { countsAfter }: { countsAfter: boolean },
  ): Promise<void> {
    const repairs = await parkLaterRepairs(change);
    const receipt = await holdReceiptRow();
    const settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    let writing: Promise<unknown> | null = null;
    let reading: ReturnType<typeof readCorrectionQueuedOnCancelLocks> | null = null;
    try {
      // The settle has read the links, and holds its locks until the receipt row is free.
      const [settlePid] = await untilQueuedBehind(receipt.pid);
      let finished = false;
      writing = write().finally(() => {
        finished = true;
      });
      const committed = () => finished || repairs.changeCommitted();
      await untilQueuedBehind(settlePid, { unless: committed });
      // Soft, so a reverted fix also shows the reader's money below.
      expect.soft(await correctionCounts(), "the correction's change waits for the settle").toBe(!countsAfter);
      reading = readCorrectionQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid, { count: committed() ? 1 : 2 });
      receipt.release();
      const read = await reading;
      expect.soft(read.refundedAmountCents, `read with the correction ${read.correctionCounts ? "counting" : "not counting"}`).toBe(read.correctionCounts ? 10_000 : 0);
      // Both commits in, neither repair run: the write itself decided the total.
      await until(() => committed() && repairs.settleCommitted());
      expect(await correctionCounts()).toBe(countsAfter);
      expect(await paymentFigures()).toMatchObject(countsAfter ? { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } : { refundedAmountCents: 0, status: "SUCCEEDED" });
    } finally {
      repairs.release();
      receipt.release();
      await receipt.done;
      await settling;
      await writing?.catch(() => undefined);
      await reading?.catch(() => undefined);
      repairs.restore();
    }
  }

  /** A payment's queued Xero note: created and recorded by the app, then read back by the inbound sync. */
  async function queuedNoteLands(role: "ACCOUNT_CREDIT_NOTE" | "REFUND_CREDIT_NOTE", noteId: string, cents: number): Promise<void> {
    const operation = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "Payment", localId: PAYMENT_ID, queueType: role } });
    const startedAt = new Date("2026-06-30T13:00:00.000Z");
    await prisma.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "RUNNING", startedAt } });
    const xeroSync = await import("@/lib/xero-sync");
    const note = { xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}` };
    await xeroSync.completeXeroSyncOperation(
      { id: operation.id, startedAt },
      { responsePayload: { creditNote: { creditNoteID: noteId } }, ...note, extraLinks: [{ localModel: "Payment", localId: PAYMENT_ID, ...note, role }] },
    );
    await syncFakeXeroCreditNote({
      creditNoteID: noteId,
      creditNoteNumber: note.xeroObjectNumber,
      status: "AUTHORISED",
      total: cents / 100,
      appliedAmount: 0,
      remainingCredit: cents / 100,
      updatedDateUTC: new Date("2026-06-30T13:00:00.000Z"),
      allocations: [],
      payments: [],
    });
  }

  /** The note of a cancel's account credit. */
  const accountCreditNoteLands = (cents: number) => queuedNoteLands("ACCOUNT_CREDIT_NOTE", ACCOUNT_NOTE_ID, cents);
  /** The note a hand-back's close queues. */
  const handBackNoteLands = (cents: number) => queuedNoteLands("REFUND_CREDIT_NOTE", HAND_BACK_NOTE_ID, cents);

  async function paymentFigures() {
    return prisma.payment.findUniqueOrThrow({
      where: { id: PAYMENT_ID },
      select: { amountCents: true, refundedAmountCents: true, status: true },
    });
  }

  return {
    MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, INVOICE_ID, OLD_INVOICE_ID, CORRECTION, REFUND, OLD_CORRECTION,
    ACCOUNT_NOTE_ID, RISE_MODIFICATION_ID, OTHER_BOOKING_ID, OTHER_PAYMENT_ID, OTHER_INVOICE_ID, CHECK_IN, CHECK_OUT, open, removeAll, clean,
    bookInvoicedAndCutTo, queueModificationNote, allocationLink, syncNote, removeAllocation, voidNote, noteLinkWhere, settleKept,
    readCorrectionQueuedOnCancelLocks, correctionCounts, cancelCredits, expectCancelCredits, expectHalfPolicyCancelCredits, excessMarkers,
    keptWithCorrection, syncSplitNote, keptWithSplitCorrection, until, untilQueuedBehind, holdLocks, holdReceiptRow, parkLaterRepairs,
    changeQueuedBehindSettle, accountCreditNoteLands, handBackNoteLands, paymentFigures,
  };
}
