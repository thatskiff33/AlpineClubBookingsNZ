/**
 * Real-PostgreSQL proof of #5466 (`INV-PAY-126`): a credit note one payment
 * links as its own refund note, which Xero also allocated to another
 * payment's invoice, is counted once, on the payment it is linked to. A direct
 * link outranks an allocation.
 *
 * The bug: the recount counted a note once per payment, not once across
 * payments. Payment A links note N as its refund note; N is also a
 * modification note, and Xero allocated it to payment B's invoice. A's total
 * counted N by its link and B's counted it again by the allocation. A card
 * payment was bounded by the cap at Stripe's refunds (#4444); a bank transfer
 * only by its amount paid, so N's $50 showed as refunded on B, which never
 * refunded it.
 *
 * Both paths are pinned: the note's own sync (the recount's note being
 * synced, and for a bank transfer the allocation write under the Payment row)
 * and a later note's recount, which reads N from the links
 * (`decideLinkedRefundedTotalCents`).
 *
 * Ordinary Vitest runs skip the whole file; CI's `realdb-all` job and
 * Sekreton's `kept-change-realdb` run it against a disposable loopback
 * PostgreSQL. It owns and cleans its own `race-5466-` fixtures. No Stripe or
 * Xero call is made: the refunds are the payloads Stripe sends, and Xero is
 * read from a fake client.
 */
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5466";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const NIGHT = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-03T00:00:00.000Z");

/** Payment A links the shared note as its own refund note; payment B's invoice is where Xero also allocated it. */
const A = { booking: `${P}-booking-a`, payment: `${P}-payment-a`, invoice: `${P}-inv-a`, intent: "pi_race_5466_a", charge: "ch_race_5466_a" };
const B = { booking: `${P}-booking-b`, payment: `${P}-payment-b`, invoice: `${P}-inv-b`, intent: "pi_race_5466_b", charge: "ch_race_5466_b" };
const EDIT_B = `${P}-edit-b`;
const LATER_EDIT_B = `${P}-edit-b-later`;
const BOOKINGS = [A.booking, B.booking];
const PAYMENTS = [A.payment, B.payment];
const EDITS = [EDIT_B, LATER_EDIT_B];

const PAID_CENTS = 40_000;
const SHARED_CENTS = 5_000;
const LATER_CENTS = 3_000;
const SHARED_NOTE = `${P}-cn-shared`;
const LATER_NOTE = `${P}-cn-later`;

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let syncRefundsFromStripeCharge: (typeof import("@/lib/payment-transactions"))["syncRefundsFromStripeCharge"];
let decideLinkedRefundedTotalCents: (typeof import("@/lib/xero-inbound/linked-refunded-total"))["decideLinkedRefundedTotalCents"];
/** When a refund was made: after both migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "a credit note direct on one payment and allocated to another's invoice counts once - real PostgreSQL (#5466)",
  { timeout: 60_000 },
  () => {
    let alerts: Array<{ errorType: string; errorMessage: string }> = [];
    /** Each note's Xero `UpdatedDateUTC`, advanced per reading so a later one is never refused as stale (#4288). */
    let xeroClock = 0;

    async function deletePaymentRows() {
      const localIds = [...PAYMENTS, ...BOOKINGS, ...EDITS];
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: BOOKINGS } }, { entityId: { startsWith: P } }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: { startsWith: P } }] } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: { startsWith: P } }] } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, BOOKINGS);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.bookingModification.deleteMany({ where: { id: { in: EDITS } } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: PAYMENTS } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: PAYMENTS } } });
      await prisma.payment.deleteMany({ where: { id: { in: PAYMENTS } } });
    }

    async function deleteFixtures() {
      await deletePaymentRows();
      await prisma.booking.deleteMany({ where: { id: { in: BOOKINGS } } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#5466 shared credit note counted once");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      ({ syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions"));
      ({ decideLinkedRefundedTotalCents } = await import("@/lib/xero-inbound/linked-refunded-total"));

      // Refunds made on this install since the refund ledger and the failed-later cutoff arrived. Read, never rewritten.
      const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
        SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
      if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
        throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
      }
      refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;

      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Shared", lastName: "Note", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5466 Lodge", slug: P } });
      for (const id of BOOKINGS) {
        await prisma.booking.create({
          data: {
            id, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT,
            status: "CONFIRMED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS,
          },
        });
      }
    });

    beforeEach(async () => {
      await deletePaymentRows();
      vi.restoreAllMocks();
      alerts = [];
      xeroClock = 0;
      const errorAlerts = await import("@/lib/xero-error-alert");
      vi.spyOn(errorAlerts, "notifyXeroSyncError").mockImplementation((async (alert: { errorType: string; errorMessage: string }) => {
        alerts.push({ errorType: alert.errorType, errorMessage: alert.errorMessage });
      }) as never);
    });

    afterEach(() => {
      resetStripeRaceHooks();
    });

    afterAll(async () => {
      if (!prisma) return;
      vi.restoreAllMocks();
      await deleteFixtures();
    });

    // ---------------------------------------------------------------- fixtures

    /** Both payments, $400 each and invoiced in Xero, paid the one way; B's two edits that each lowered its price. */
    async function seedPayments(source: "STRIPE" | "INTERNET_BANKING") {
      for (const side of [A, B]) {
        await prisma.payment.create({
          data: {
            id: side.payment, bookingId: side.booking, amountCents: PAID_CENTS, source, status: "SUCCEEDED", xeroInvoiceId: side.invoice,
            ...(source === "STRIPE" ? { stripePaymentIntentId: side.intent } : {}),
          },
        });
        await prisma.paymentTransaction.create({
          data: {
            id: `${side.payment}-txn`, paymentId: side.payment, kind: "PRIMARY", source, amountCents: PAID_CENTS, status: "SUCCEEDED",
            createdAt: new Date(Date.UTC(2026, 4, 1)), ...(source === "STRIPE" ? { stripePaymentIntentId: side.intent } : {}),
          },
        });
      }
      for (const [id, cents] of [[EDIT_B, SHARED_CENTS], [LATER_EDIT_B, LATER_CENTS]] as const) {
        await prisma.bookingModification.create({
          data: { id, bookingId: B.booking, memberId: MEMBER_ID, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -cents },
        });
      }
    }

    /** A Stripe refund on a payment's charge, recorded through the `charge.refunded` sync. */
    const stripeRefunded = (side: typeof A, refundId: string, cents: number) =>
      syncRefundsFromStripeCharge({
        paymentIntentId: side.intent,
        stripeChargeId: side.charge,
        refundedAmountCents: cents,
        refunds: [
          {
            id: refundId, object: "refund", amount: cents, currency: "nzd", status: "succeeded", reason: "requested_by_customer",
            created: refundCreatedSeconds, charge: side.charge, payment_intent: side.intent, metadata: {},
          } as unknown as Stripe.Refund,
        ] as never,
      });

    /** A modification note as the outbound writer links it, on the edit. */
    const linkAsEditNote = (editId: string, noteId: string, cents: number, invoiceId: string) =>
      prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: editId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role: "MODIFICATION_CREDIT_NOTE", active: true,
          metadata: { amountCents: cents, invoiceId },
        },
      });

    /**
     * The shared note: B's edit note, which payment A also links as its own
     * refund note (as a refund-note repair links one).
     */
    async function linkSharedNote() {
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS, B.invoice);
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: A.payment, xeroObjectType: "CREDIT_NOTE", xeroObjectId: SHARED_NOTE,
          xeroObjectNumber: `CN-${SHARED_NOTE}`, role: "REFUND_CREDIT_NOTE", active: true,
          metadata: { amountCents: SHARED_CENTS, status: "AUTHORISED", total: SHARED_CENTS / 100 },
        },
      });
    }

    /** The inbound reconcile of a note allocated in full to `invoiceId`, read from a fake Xero (no provider call). */
    async function inbound(noteId: string, cents: number, invoiceId: string) {
      xeroClock += 1;
      const note = {
        creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status: "AUTHORISED", total: cents / 100,
        appliedAmount: cents / 100, remainingCredit: 0,
        updatedDateUTC: new Date(Date.UTC(2026, 5, 1, 0, xeroClock)).toISOString(),
        allocations: [{ invoice: { invoiceID: invoiceId }, amount: cents / 100 }],
        payments: [],
      };
      const xero = { accountingApi: { getCreditNote: async () => ({ body: { creditNotes: [note] } }) } };
      const apiClient = await import("@/lib/xero-api-client");
      const spies = [
        vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero, tenantId: "tenant-5466" } as never),
        vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => call()) as never),
      ];
      try {
        const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
        return await reconcileXeroCreditNote(noteId);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    const refunded = async () =>
      Object.fromEntries(
        (await prisma.payment.findMany({ where: { id: { in: PAYMENTS } }, select: { id: true, refundedAmountCents: true } })).map((row) => [
          row.id === A.payment ? "A" : "B",
          row.refundedAmountCents,
        ]),
      );

    /** What each payment's links record now, as every writer from Xero decides it, before any floor or cap. */
    async function linkedCents() {
      const payments = await prisma.payment.findMany({
        where: { id: { in: PAYMENTS } },
        select: { id: true, bookingId: true, refundedAmountCents: true, source: true, xeroInvoiceId: true },
      });
      const decided = await decideLinkedRefundedTotalCents(prisma, payments);
      return { A: decided.get(A.payment)?.cents, B: decided.get(B.payment)?.cents };
    }

    // ---------------------------------------------------------------- proofs

    it("MUTATION bank transfer: the shared note counts on A, which links it, and never on B, whose invoice Xero allocated it to", async () => {
      await seedPayments("INTERNET_BANKING");
      await linkSharedNote();

      // The note's own sync: the allocation write decides B under its Payment row, then the recount decides both.
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      // Before #5466: { A: 5000, B: 5000 }. B refunded nothing.
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });

      // A later note on B's invoice: B's recount reads the shared note from the links, and still leaves it to A.
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS, B.invoice);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);
      // Before #5466: B read $50 + $30.
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: LATER_CENTS });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: LATER_CENTS });

      // The shared note synced again changes nothing, and nothing alerted: the totals never fell below a recorded refund.
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: LATER_CENTS });
      expect(alerts).toEqual([]);
    });

    it("MUTATION card: the shared note counts on A, and B's links read only its own refund", async () => {
      await seedPayments("STRIPE");
      // Stripe recorded A's $50 refund and B's $30 one.
      await stripeRefunded(A, "re_race_5466_a", SHARED_CENTS);
      await stripeRefunded(B, "re_race_5466_b", LATER_CENTS);
      // B's own note first, so neither total is ever below its ledger; then the shared note, then B's again (read from links).
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS, B.invoice);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);
      await linkSharedNote();
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);

      // The cap at Stripe's refunds (#4444) already kept B's column at $30; the decision itself now reads $30, not $80.
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: LATER_CENTS });
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: LATER_CENTS });
      // A kept the note (a lost one would read $0 below its $50 ledger and alert), and B's own refund was read whole.
      expect(alerts.filter((alert) => alert.errorType === "refund-ledger-divergence")).toEqual([]);
    });

    it("MUTATION: a direct link whose amount can't be read counts nothing, so the allocation still counts the note once, on B", async () => {
      await seedPayments("INTERNET_BANKING");
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS, B.invoice);
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS, B.invoice);
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });

      // A links it with no status or amount (a hand-resolved note): A counts nothing for it, so B keeps it.
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: A.payment, xeroObjectType: "CREDIT_NOTE", xeroObjectId: SHARED_NOTE,
          xeroObjectNumber: `CN-${SHARED_NOTE}`, role: "REFUND_CREDIT_NOTE", active: true, metadata: {},
        },
      });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
    });
  },
);
