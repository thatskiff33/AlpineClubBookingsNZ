/**
 * Real-PostgreSQL proof of #3911 (`INV-PAY-126`; owner decisions 15 Oct and
 * 11 Nov 2026): an edit's credit note voided in Xero never marks a
 * bank-transfer payment paid without proof that its money arrived.
 *
 * Two payments carry no such proof of their own: a group joiner the organiser
 * paid for (its mirror was written SUCCEEDED with no receipt), and a payment
 * with no payment records. When the void takes the last refund off one, the
 * recount decides it under `lock(1)` then its Payment row
 * (`decideUnprovenUnrefund`): a joiner is SUCCEEDED only when its organiser's
 * combined settlement, read under those locks, is paid; otherwise, and for a
 * payment with no record showing capture, the refunded figure follows Xero, the status is
 * left as it is, and one alert goes to an officer.
 *
 * Each case runs the REAL sync (`reconcileXeroCreditNote`) against a fake Xero
 * (`syncFakeXeroCreditNote`: no provider call), over a $500 bank transfer
 * showing an edit's $100 correction as refunded, seeded as their writers leave
 * them. The alert's send is replaced by a recorder. The races hold `lock(1)`
 * in a second transaction, as a group settle, hand-back or cancel does, until
 * the restore is seen waiting behind it, write, and commit.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions,
 * which imports this file so CI reaches it; it cleans its own `race-3911-`
 * fixtures.
 */
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-3911";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const ORGANISER_BOOKING_ID = `${P}-organiser`;
const GROUP_ID = `${P}-group`;
const SETTLEMENT_ID = `${P}-settlement`;
const INVOICE_ID = `${P}-invoice`;
const NOTE_ID = `${P}-note`;
const MODIFICATION_ID = `${P}-modification`;
/** A later edit's note on the same payment, for a second episode. */
const LATER_NOTE_ID = `${P}-note-later`;
const LATER_MODIFICATION_ID = `${P}-modification-later`;
const MODIFICATIONS = [MODIFICATION_ID, LATER_MODIFICATION_ID];
const BOOKINGS = [BOOKING_ID, ORGANISER_BOOKING_ID];
const PAYMENT_CENTS = 50_000;
const NOTE_CENTS = 10_000;
const CHECK_IN = new Date("2027-12-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-12-02T00:00:00.000Z");
const UNCONFIRMED = "bank-transfer-paid-status-unconfirmed";

type SettlementStatus = "PENDING" | "SUCCEEDED" | "PARTIALLY_REFUNDED" | "REFUNDED";
/** A group joiner under a combined settlement in that status, or a payment with no payment records. */
type Fixture = { joinerUnder: SettlementStatus } | "no-records";

let prisma: (typeof import("@/lib/prisma"))["prisma"];

(RUN ? describe : describe.skip)(
  "a voided edit credit note never marks a bank transfer paid without proof - real PostgreSQL (#3911, INV-PAY-126)",
  { timeout: 60_000 },
  () => {
    let alerts: Array<{ errorType: string; operation: string; errorMessage: string }> = [];
    const unconfirmedAlerts = () => alerts.filter((alert) => alert.errorType === UNCONFIRMED);

    async function clean() {
      await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...BOOKINGS, PAYMENT_ID] } }, { targetId: { in: BOOKINGS } }, { metadata: { path: ["creditNoteId"], equals: NOTE_ID } }, { metadata: { path: ["creditNoteId"], equals: LATER_NOTE_ID } }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: [PAYMENT_ID, ...BOOKINGS, ...MODIFICATIONS] } }, { xeroObjectId: { in: [INVOICE_ID, NOTE_ID, LATER_NOTE_ID] } }] } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, ...BOOKINGS, ...MODIFICATIONS] } } });
      // The ledger lines, journal rows and the group's settlement, which a booking's delete no longer takes with it.
      await releaseBookingFinancialHistoryForTeardown(prisma, BOOKINGS);
      await prisma.bookingModification.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.booking.deleteMany({ where: { id: ORGANISER_BOOKING_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#3911 voided note with no proof of capture");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await clean();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Voided", lastName: "Edit", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3911 Lodge", slug: P } });
    }, 60_000);

    beforeEach(async () => {
      await clean();
      vi.restoreAllMocks();
      alerts = [];
      const alertModule = await import("@/lib/xero-error-alert");
      vi.spyOn(alertModule, "notifyXeroSyncError").mockImplementation(async (alert) => {
        alerts.push(alert);
      });
    });

    afterAll(async () => {
      if (!prisma) return;
      vi.restoreAllMocks();
      await clean();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    });

    /**
     * A $500 bank transfer with NO payment records, showing an edit's $100
     * invoice correction (synced AUTHORISED and allocated to its invoice) as
     * refunded. A joiner's booking is an organiser-settled child of an
     * organiser-pays group, whose combined settlement is in `joinerUnder`.
     * `onCombinedInvoice`: the joiner's payment names no invoice of its own
     * and the invoice is the group's combined one, so only the note's edit
     * ties it to the payment.
     */
    async function seed(fixture: Fixture, options: { onCombinedInvoice?: boolean } = {}) {
      const ownInvoice = !options.onCombinedInvoice;
      const stay = { memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "PAID", totalPriceCents: 40_000, finalPriceCents: 40_000 } as const;
      if (fixture === "no-records") {
        await prisma.booking.create({ data: { ...stay, id: BOOKING_ID } });
      } else {
        await prisma.booking.create({ data: { ...stay, id: ORGANISER_BOOKING_ID } });
        await prisma.groupBooking.create({
          data: { id: GROUP_ID, organiserBookingId: ORGANISER_BOOKING_ID, organiserMemberId: MEMBER_ID, joinCode: GROUP_ID, paymentMode: "ORGANISER_PAYS" },
        });
        await prisma.groupBookingSettlement.create({
          data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "INTERNET_BANKING", amountCents: PAYMENT_CENTS, status: fixture.joinerUnder, ...(ownInvoice ? {} : { xeroInvoiceId: INVOICE_ID }) },
        });
        await prisma.booking.create({ data: { ...stay, id: BOOKING_ID, parentBookingId: ORGANISER_BOOKING_ID, organiserSettled: true } });
      }
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PAYMENT_CENTS, source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", refundedAmountCents: NOTE_CENTS,
          reference: "BOOKING-RACE3911", ...(ownInvoice ? { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-3911" } : {}),
        },
      });
      if (ownInvoice) {
        await prisma.xeroObjectLink.create({
          data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
        });
      }
      await seedEditNote(MODIFICATION_ID, NOTE_ID);
    }

    /** An edit's $100 invoice correction on the booking, synced AUTHORISED and allocated to its invoice, as the note's writers leave it. */
    async function seedEditNote(modificationId: string, noteId: string) {
      await prisma.bookingModification.create({
        data: { id: modificationId, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: -NOTE_CENTS, changeFeeCents: 0 },
      });
      await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "BookingModification", localId: modificationId,
          idempotencyKey: `${noteId}-mod-credit-note`, correlationKey: `${noteId}-mod-credit-note`, status: "SUCCEEDED", xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          requestPayload: { invoiceId: INVOICE_ID, refundAmountCents: NOTE_CENTS, noteWording: "invoice-correction" },
        },
      });
      const syncedAt = "2026-06-29T12:00:00.000Z";
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, role: "MODIFICATION_CREDIT_NOTE", active: true,
          metadata: { status: "AUTHORISED", total: NOTE_CENTS / 100, providerUpdatedAt: syncedAt },
        },
      });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: modificationId, xeroObjectType: "ALLOCATION", xeroObjectId: `${noteId}:${INVOICE_ID}:${NOTE_CENTS}`,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: true, metadata: { creditNoteId: noteId, invoiceId: INVOICE_ID, amountCents: NOTE_CENTS, providerUpdatedAt: syncedAt },
        },
      });
    }

    /** The note voided in Xero, its allocation gone with it. */
    function syncVoided(noteId = NOTE_ID) {
      return syncFakeXeroCreditNote({
        creditNoteID: noteId, creditNoteNumber: noteId === NOTE_ID ? "CN-3911" : "CN-3912", status: "VOIDED", total: NOTE_CENTS / 100, appliedAmount: 0, remainingCredit: 0,
        updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"), allocations: [], payments: [],
      });
    }

    /** The durable record an officer can always find, whatever the hourly email window did. */
    const unconfirmedRecords = () =>
      prisma.auditLog.findMany({
        where: { action: "xero.payment.paid-status-unconfirmed", entityId: PAYMENT_ID },
        select: { category: true, severity: true, targetId: true, subjectMemberId: true, metadata: true },
      });

    const payment = () => prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true, status: true } });

    /**
     * Run the void's sync while another transaction holds `lock(1)`: the
     * holder takes the key, waits until the restore is queued behind it,
     * then writes and commits, so the restore decides on what it left.
     */
    async function syncVoidedBehindLock1Holder(write: (tx: Prisma.TransactionClient) => Promise<void>) {
      let seenWaiting!: () => void;
      const restoreWaits = new Promise<void>((resolve) => { seenWaiting = resolve; });
      let holding!: (pid: number) => void;
      const holderPid = new Promise<number>((resolve) => { holding = resolve; });
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        holding(await backendPid(tx));
        await restoreWaits;
        await write(tx);
      }, { maxWait: 30_000, timeout: 60_000 });
      const sync = syncVoided();
      try {
        await untilBlockedBy(prisma, [await holderPid]);
      } finally {
        seenWaiting();
        await Promise.allSettled([holder, sync]);
      }
      await holder;
      await sync;
    }

    it.each(["SUCCEEDED", "PARTIALLY_REFUNDED"] as const)("MUTATION (settled joiner): under a combined settlement recorded %s, the void returns the joiner's payment to SUCCEEDED and alerts nobody", async (joinerUnder) => {
      await seed({ joinerUnder });
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(unconfirmedAlerts()).toEqual([]);
      expect(await unconfirmedRecords()).toEqual([]);
    });

    it.each(["PENDING", "REFUNDED"] as const)("MUTATION (unpaid joiner): under a combined settlement recorded %s, the void takes the refund off, leaves the status, and alerts an officer once", async (joinerUnder) => {
      await seed({ joinerUnder });
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "PARTIALLY_REFUNDED" });
      expect(unconfirmedAlerts()).toHaveLength(1);
      const [alert] = unconfirmedAlerts();
      expect(alert!.operation).toBe(`inbound-credit-note-repair:${NOTE_ID}`);
      expect(alert!.errorMessage).toContain(`payment ${PAYMENT_ID} on booking ${BOOKING_ID}`);
      expect(alert!.errorMessage).toContain("credit note CN-3911");
      expect(alert!.errorMessage).toContain("left as PARTIALLY_REFUNDED");
      expect(alert!.errorMessage).toContain("the group organiser's transfer");
      // How the app treats the booking while the status is left: a joiner reads as paid, so a cancel owes the whole amount back.
      expect(alert!.errorMessage).toContain("treats this booking as fully paid: a cancellation will count the full amount as paid and owe it back, so do not cancel or refund it before checking the bank");
      expect(await unconfirmedRecords()).toEqual([
        { category: "xero", severity: "critical", targetId: BOOKING_ID, subjectMemberId: null, metadata: expect.objectContaining({ xeroCreditNoteId: NOTE_ID, reason: "organiser-settled-child", statusLeft: "PARTIALLY_REFUNDED" }) },
      ]);
    });

    it("a joiner billed on the group's combined invoice follows the combined payment the same way: paid, SUCCEEDED; not paid, left with one alert", async () => {
      await seed({ joinerUnder: "SUCCEEDED" }, { onCombinedInvoice: true });
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(unconfirmedAlerts()).toEqual([]);

      await clean();
      await seed({ joinerUnder: "PENDING" }, { onCombinedInvoice: true });
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "PARTIALLY_REFUNDED" });
      expect(unconfirmedAlerts()).toHaveLength(1);
    });

    it("MUTATION (no records, once per payment): a payment with no payment records has the refund taken off, its status left, and one alert; a replay and a later note alert nobody again", async () => {
      await seed("no-records");
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "PARTIALLY_REFUNDED" });
      expect(unconfirmedAlerts()).toHaveLength(1);
      expect(unconfirmedAlerts()[0]!.errorMessage).toContain(`payment ${PAYMENT_ID} on booking ${BOOKING_ID}`);
      expect(unconfirmedAlerts()[0]!.errorMessage).toContain("no payment record showing its money was received");
      expect(unconfirmedAlerts()[0]!.errorMessage).toContain("treats this booking as never paid: a cancellation will treat it as unpaid");

      // The same reading again: nothing to write, the status still left, and the officer already told: no second alert or row.
      const before = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      alerts = [];
      await syncVoided();
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).toEqual(before);
      expect(unconfirmedAlerts()).toEqual([]);
      // Keyed on the payment and reason, not the note: a recount with no note of its own finds the row too.
      const { repairRefundedPaymentBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
      await repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: {}, directPaymentIds: [PAYMENT_ID], modificationRefundAmountsByPaymentId: new Map() });
      expect(unconfirmedAlerts()).toEqual([]);
      expect(await unconfirmedRecords()).toEqual([expect.objectContaining({ category: "xero", severity: "critical", metadata: expect.objectContaining({ reason: "no-payment-records" }) })]);
    });

    it("MUTATION (once per episode): an officer corrects the held payment by hand, a later edit's note is folded in and voided: a second alert; its replay and a note-less recount alert nobody", async () => {
      await seed("no-records");
      await syncVoided();
      expect(unconfirmedAlerts()).toHaveLength(1);

      // A day later the officer corrects it by hand; a later edit's note is then folded in, as its writers leave it. The
      // frozen clock is moved on so those writes stamp the payment later, as they would in real time; restored after.
      const frozenNow = new Date();
      try {
        vi.setSystemTime(new Date(frozenNow.getTime() + 24 * 60 * 60_000));
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { status: "SUCCEEDED" } });
        await seedEditNote(LATER_MODIFICATION_ID, LATER_NOTE_ID);
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: NOTE_CENTS } });
        alerts = [];
        await syncVoided(LATER_NOTE_ID);
      } finally {
        vi.setSystemTime(frozenNow);
      }
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "PARTIALLY_REFUNDED" });
      expect(unconfirmedAlerts()).toHaveLength(1);
      expect(unconfirmedAlerts()[0]!.errorMessage).toContain("credit note CN-3912");
      expect(await unconfirmedRecords()).toHaveLength(2);

      // The same episode again: nothing written, so the record is found and nobody is told twice.
      alerts = [];
      await syncVoided(LATER_NOTE_ID);
      const { repairRefundedPaymentBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
      await repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: {}, directPaymentIds: [PAYMENT_ID], modificationRefundAmountsByPaymentId: new Map() });
      expect(unconfirmedAlerts()).toEqual([]);
      expect(await unconfirmedRecords()).toHaveLength(2);
    });

    it("a payment whose own receipt shows the money arrived still returns to SUCCEEDED, with no alert", async () => {
      await seed("no-records");
      await prisma.paymentTransaction.create({
        data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PAYMENT_CENTS, status: "SUCCEEDED", reference: "BOOKING-RACE3911", reason: "xero_invoice_paid_reconciliation", xeroInvoiceId: INVOICE_ID },
      });
      await syncVoided();
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(unconfirmedAlerts()).toEqual([]);
    });

    it("RACE, MUTATION (settlement read under lock(1)): a combined payment handed back while the restore waits leaves the joiner's status, with one alert", async () => {
      await seed({ joinerUnder: "SUCCEEDED" });
      const decision = vi.spyOn(await import("@/lib/xero-inbound/unproven-unrefund"), "decideUnprovenUnrefund");
      await syncVoidedBehindLock1Holder(async (tx) => {
        // Before the holder writes: the sync is already inside the decision, waiting on lock(1), so it can only read what this leaves.
        expect(decision).toHaveBeenCalledTimes(1);
        await tx.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { status: "REFUNDED" } });
      });
      // The decision saw the seeded status (the void's removal had taken the figure off under the Payment row, leaving the
      // status to it), before the hand-back, and read the settlement only once it held lock(1).
      expect(decision).toHaveBeenCalledTimes(1);
      expect(decision.mock.calls[0]![0]).toMatchObject({ asRead: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 0 }, reason: "organiser-settled-child" });
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "PARTIALLY_REFUNDED" });
      expect(unconfirmedAlerts()).toHaveLength(1);
    });

    it("RACE: a combined payment settled while the restore waits returns the joiner's payment to SUCCEEDED, with no alert", async () => {
      await seed({ joinerUnder: "PENDING" });
      const decision = vi.spyOn(await import("@/lib/xero-inbound/unproven-unrefund"), "decideUnprovenUnrefund");
      await syncVoidedBehindLock1Holder(async (tx) => {
        // Before the holder writes: the sync is already inside the decision, waiting on lock(1), so it can only read what this leaves.
        expect(decision).toHaveBeenCalledTimes(1);
        await tx.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { status: "SUCCEEDED" } });
      });
      // Seeded unpaid; the decision saw the seeded status, waited on lock(1) and read the settlement the holder left.
      expect(await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: SETTLEMENT_ID }, select: { status: true } })).toEqual({ status: "SUCCEEDED" });
      expect(decision).toHaveBeenCalledTimes(1);
      expect(decision.mock.calls[0]![0]).toMatchObject({ asRead: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 0 }, reason: "organiser-settled-child" });
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(unconfirmedAlerts()).toEqual([]);
    });

    it("RACE, MUTATION (claim): a joiner's payment a lock(1) holder marks FAILED while the restore waits is never written SUCCEEDED over it", async () => {
      await seed({ joinerUnder: "SUCCEEDED" });
      // The holder takes lock(1) then the Payment row, as a cancel does, and fails the payment.
      await syncVoidedBehindLock1Holder(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "id" = ${PAYMENT_ID} FOR NO KEY UPDATE`;
        await tx.payment.update({ where: { id: PAYMENT_ID }, data: { status: "FAILED" } });
      });
      // The decision made on the PARTIALLY_REFUNDED row lost its claim; the re-run read FAILED, which nothing un-refunds.
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "FAILED" });
      expect(unconfirmedAlerts()).toEqual([]);
    });

    it("RACE, MUTATION (claim): a lock(1) holder that then writes the Payment row is never overwritten; the restore decides again from what it left", async () => {
      await seed("no-records");
      const decision = vi.spyOn(await import("@/lib/xero-inbound/unproven-unrefund"), "decideUnprovenUnrefund");
      // The holder records the money arriving: the captured receipt and the Payment row it touches, under lock(1) then that row.
      await syncVoidedBehindLock1Holder(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "id" = ${PAYMENT_ID} FOR NO KEY UPDATE`;
        await tx.paymentTransaction.create({
          data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PAYMENT_CENTS, status: "SUCCEEDED", reference: "BOOKING-RACE3911", reason: "xero_invoice_paid_reconciliation", xeroInvoiceId: INVOICE_ID },
        });
        await tx.$executeRaw`UPDATE "Payment" SET "updatedAt" = "updatedAt" + interval '1 second' WHERE "id" = ${PAYMENT_ID}`;
      });
      // The decision made before the holder wrote (no records: leave the status, alert) lost its claim: nothing written, nobody
      // alerted. The recount then decided once more from scratch, read the receipt, and the ordinary rule returned it to SUCCEEDED.
      expect(decision).toHaveBeenCalledTimes(1);
      expect(await decision.mock.results[0]!.value).toEqual({ outcome: "lost", alert: null });
      expect(await payment()).toEqual({ refundedAmountCents: 0, status: "SUCCEEDED" });
      expect(unconfirmedAlerts()).toEqual([]);
    });
  },
);
