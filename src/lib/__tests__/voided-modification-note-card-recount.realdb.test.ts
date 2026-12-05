/**
 * Real-PostgreSQL proof of #5562: an edit's credit note voided in Xero has
 * its card payment decided again, as #5289 A does a bank transfer's.
 *
 * A cancelled (VOIDED/DELETED) reading of a modification note turns off every
 * allocation link it still has. A bank-transfer payment on an allocated
 * invoice is decided under its Payment row as each link goes off; a card
 * payment's total is Stripe-led, so only the recount decides it, through the
 * shared step (`decideXeroRefundedColumns`): the raise-only floor (F5, #1353)
 * keeps its ledger and sends the `refund-ledger-divergence` alert. Before
 * #5562 a card payment that was not the note's anchor was handed to no
 * recount: nothing named it once its link was off, so its divergence and its
 * status went unchecked until another writer decided it.
 *
 * Here the note's edit is on a booking with no payment, so the note has no
 * anchor and the card payment counts it by its allocation to the card
 * payment's invoice (`countsByAllocation`). Each case runs the REAL sync
 * (`reconcileXeroCreditNote`) against a fake Xero (`syncFakeXeroCreditNote`).
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions,
 * which imports this file so CI reaches it; it cleans its own `race-5562-`
 * fixtures.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5562";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
// The edit's booking, with no payment of its own: the note has no anchor.
const EDITED_BOOKING_ID = `${P}-edited-booking`;
// The card payment's booking and invoice, to which the note was allocated.
const CARD_BOOKING_ID = `${P}-card-booking`;
const PAYMENT_ID = `${P}-payment`;
const INVOICE_ID = `${P}-invoice`;
const NOTE_ID = `${P}-note`;
const MODIFICATION_ID = `${P}-modification`;
const PAYMENT_CENTS = 50_000;
const BANK_REFUND_CENTS = 6_000;
const NOTE_CENTS = 10_000;
const ALLOCATION_LINK_ID = `${NOTE_ID}:${INVOICE_ID}:${NOTE_CENTS}`;
const CHECK_IN = new Date("2027-12-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-12-02T00:00:00.000Z");
const BOOKING_IDS = [EDITED_BOOKING_ID, CARD_BOOKING_ID];

let prisma: (typeof import("@/lib/prisma"))["prisma"];

(RUN ? describe : describe.skip)(
  "a correction voided in Xero has its card payment decided again - real PostgreSQL (#5562, F5 #1353)",
  { timeout: 60_000 },
  () => {
    let alerts: string[] = [];

    async function clean() {
      await releaseBookingJournalForTeardown(prisma, BOOKING_IDS);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...BOOKING_IDS, PAYMENT_ID] } }, { targetId: { in: BOOKING_IDS } }, { metadata: { path: ["creditNoteId"], equals: NOTE_ID } }] } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: [PAYMENT_ID, ...BOOKING_IDS, MODIFICATION_ID] } }, { xeroObjectId: { in: [INVOICE_ID, NOTE_ID, ALLOCATION_LINK_ID] } }] } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, ...BOOKING_IDS, MODIFICATION_ID] } } });
      await prisma.bookingModification.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.booking.deleteMany({ where: { id: { in: BOOKING_IDS } } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#5562 voided modification note card recount");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await clean();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Voided", lastName: "Card", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5562 Lodge", slug: P } });
    }, 60_000);

    beforeEach(async () => {
      await clean();
      vi.restoreAllMocks();
      alerts = [];
      const xeroAlerts = await import("@/lib/xero-error-alert");
      vi.spyOn(xeroAlerts, "notifyXeroSyncError").mockImplementation((async (alert: { errorType: string; errorMessage: string }) => {
        if (alert.errorType === "refund-ledger-divergence") alerts.push(alert.errorMessage);
      }) as never);
    });

    afterAll(async () => {
      if (!prisma) return;
      vi.restoreAllMocks();
      await clean();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    });

    /**
     * A $500 card payment (or, given, a bank transfer) on its own invoice, and an edit's $100 correction on
     * another booking with no payment, synced AUTHORISED and allocated to the
     * card payment's invoice, so the card payment shows $100 refunded.
     */
    async function seed(source: "STRIPE" | "INTERNET_BANKING" = "STRIPE") {
      for (const id of BOOKING_IDS) {
        await prisma.booking.create({
          data: { id, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "PAID", totalPriceCents: 40_000, finalPriceCents: 40_000 },
        });
      }
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID, bookingId: CARD_BOOKING_ID, amountCents: PAYMENT_CENTS, source, status: "PARTIALLY_REFUNDED", refundedAmountCents: NOTE_CENTS,
          ...(source === "STRIPE" ? { stripePaymentIntentId: `pi_${P}` } : {}), xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-5562",
        },
      });
      if (source === "INTERNET_BANKING") {
        // $60 handed back by bank transfer and recorded: the floor a void cannot take the total below.
        await prisma.paymentTransaction.create({
          data: {
            id: `${PAYMENT_ID}-txn`, paymentId: PAYMENT_ID, kind: "PRIMARY", source, amountCents: PAYMENT_CENTS, status: "SUCCEEDED",
            refundedAmountCents: BANK_REFUND_CENTS, createdAt: new Date("2026-05-01T00:00:00.000Z"),
          },
        });
      }
      await prisma.bookingModification.create({
        data: { id: MODIFICATION_ID, bookingId: EDITED_BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: -NOTE_CENTS, changeFeeCents: 0 },
      });
      const syncedAt = "2026-06-29T12:00:00.000Z";
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE_ID, role: "MODIFICATION_CREDIT_NOTE", active: true,
          metadata: { status: "AUTHORISED", total: NOTE_CENTS / 100, providerUpdatedAt: syncedAt },
        },
      });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "ALLOCATION", xeroObjectId: ALLOCATION_LINK_ID,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: true, metadata: { creditNoteId: NOTE_ID, invoiceId: INVOICE_ID, amountCents: NOTE_CENTS, providerUpdatedAt: syncedAt },
        },
      });
    }

    /** The sync's first reading of the note is its final one: cancelled in Xero, its allocations removed. */
    function syncCancelled(status: "VOIDED" | "DELETED") {
      return syncFakeXeroCreditNote({
        creditNoteID: NOTE_ID, creditNoteNumber: "CN-5562", status, total: NOTE_CENTS / 100, appliedAmount: 0, remainingCredit: 0,
        updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"), allocations: [], payments: [],
      });
    }

    const payment = () => prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true, status: true } });
    const allocationActive = async () => (await prisma.xeroObjectLink.findFirstOrThrow({ where: { xeroObjectId: ALLOCATION_LINK_ID }, select: { active: true } })).active;

    async function recountedDirectly(sync: () => Promise<unknown>): Promise<string[][]> {
      const repairs = await import("@/lib/xero-inbound/credit-note-repairs");
      const recount = vi.spyOn(repairs, "repairRefundedPaymentBusinessState");
      try {
        await sync();
        return recount.mock.calls.map(([input]) => input.directPaymentIds);
      } finally {
        recount.mockRestore();
      }
    }

    it.each(["VOIDED", "DELETED"] as const)(
      "MUTATION (#5562): a %s reading with no allocations hands the card payment to the recount, which keeps its ledger by the raise-only floor and alerts once",
      async (status) => {
        await seed();
        expect(await payment()).toEqual({ refundedAmountCents: NOTE_CENTS, status: "PARTIALLY_REFUNDED" });

        // MUTATION (card payment recounted): the note links no payment and anchors none, so the removal's are the only ids.
        expect(await recountedDirectly(() => syncCancelled(status))).toEqual([[PAYMENT_ID]]);

        // Stripe refunded the $100; Xero now shows nothing. The ledger is kept, the status with it, and the officer is told.
        expect(await payment()).toEqual({ refundedAmountCents: NOTE_CENTS, status: "PARTIALLY_REFUNDED" });
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain(PAYMENT_ID);
        expect(alerts[0]).toContain("raise-only floor, #1353");
        expect(await allocationActive()).toBe(false);
      },
    );

    it("MUTATION (switched-off links read): a retried sync after the removal committed still hands the card payment to the recount", async () => {
      await seed();
      await syncCancelled("VOIDED");
      expect(await allocationActive()).toBe(false);
      alerts = [];

      // The same final reading again, as a retried event delivers it: no link is left on to turn off.
      expect(await recountedDirectly(() => syncCancelled("VOIDED"))).toEqual([[PAYMENT_ID]]);
      expect(await payment()).toEqual({ refundedAmountCents: NOTE_CENTS, status: "PARTIALLY_REFUNDED" });
      expect(alerts).toHaveLength(1);
    });

    it("MUTATION (#5714, card payments only): a retried sync leaves a bank-transfer payment the removal already decided alone, and alerts nothing", async () => {
      await seed("INTERNET_BANKING");
      // The removal decides the transfer under its row: Xero now shows nothing, so the total falls to the $60 recorded.
      expect(await recountedDirectly(() => syncCancelled("VOIDED"))).toEqual([[PAYMENT_ID]]);
      expect(await payment()).toEqual({ refundedAmountCents: BANK_REFUND_CENTS, status: "PARTIALLY_REFUNDED" });
      expect(alerts).toHaveLength(1);
      alerts = [];

      // The retry finds no link left on: the transfer is not recounted and not alerted again (#4449).
      // MUTATION: drop the internet-banking filter from `readCardPaymentsCountingNoteAllocations` and it is, alerting again.
      expect(await recountedDirectly(() => syncCancelled("VOIDED"))).toEqual([[]]);
      expect(await payment()).toEqual({ refundedAmountCents: BANK_REFUND_CENTS, status: "PARTIALLY_REFUNDED" });
      expect(alerts).toHaveLength(0);
    });
  },
);
