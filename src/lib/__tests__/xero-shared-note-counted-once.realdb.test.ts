/**
 * Real-PostgreSQL proof of #5466 (`INV-PAY-126`, `shared-note-owner.ts`): an
 * edit's credit note that two payments reach - a direct refund or
 * account-credit row on payment A, and an allocation to payment B's invoice -
 * counts once, on the payment of the booking the edit was raised for.
 *
 * The bug: the recount counted a note once per payment, not once across
 * payments, so both A and B counted it. A card payment was bounded by the cap
 * at Stripe's refunds (#4444); a bank transfer only by its amount paid. One
 * payment per booking, so A and B are two bookings, and no current writer
 * gives another booking's payment a direct row for an edit's note: such a row
 * is one written before #4712 or by hand. The edit's own booking is what says
 * whose refund the note was.
 *
 * Both paths are pinned: the note's own sync (the recount's note being
 * synced, and for a bank transfer the allocation write under the Payment row)
 * and a later note's recount, which reads the note from the links
 * (`decideLinkedRefundedTotalCents`); and the recount a direct-link writer
 * runs after its commit (`recountPaymentsSharingNote`).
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

/** Two bookings, one payment each, $400 invoiced. Which of them an edit's note belongs to varies by case. */
const A = { booking: `${P}-booking-a`, payment: `${P}-payment-a`, invoice: `${P}-inv-a`, intent: "pi_race_5466_a", charge: "ch_race_5466_a" };
const B = { booking: `${P}-booking-b`, payment: `${P}-payment-b`, invoice: `${P}-inv-b`, intent: "pi_race_5466_b", charge: "ch_race_5466_b" };
const EDIT_A = `${P}-edit-a`;
const EDIT_B = `${P}-edit-b`;
const LATER_EDIT_B = `${P}-edit-b-later`;
const BOOKINGS = [A.booking, B.booking];
const PAYMENTS = [A.payment, B.payment];
const EDITS = [EDIT_A, EDIT_B, LATER_EDIT_B];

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
let recountPaymentsSharingNote: (typeof import("@/lib/xero-inbound/shared-note-recount"))["recountPaymentsSharingNote"];
/** When a refund was made: after both migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "an edit's credit note two payments reach counts once, on its own booking's payment - real PostgreSQL (#5466)",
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
      ({ recountPaymentsSharingNote } = await import("@/lib/xero-inbound/shared-note-recount"));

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

    /** Both payments, $400 each and invoiced in Xero, each paid its own way; the edits that lowered A's and B's prices. */
    async function seedPayments(sources: { A: "STRIPE" | "INTERNET_BANKING"; B: "STRIPE" | "INTERNET_BANKING" }) {
      for (const [side, source] of [[A, sources.A], [B, sources.B]] as const) {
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
      for (const [id, bookingId, cents] of [[EDIT_A, A.booking, SHARED_CENTS], [EDIT_B, B.booking, SHARED_CENTS], [LATER_EDIT_B, B.booking, LATER_CENTS]] as const) {
        await prisma.bookingModification.create({
          data: { id, bookingId, memberId: MEMBER_ID, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -cents },
        });
      }
    }

    /** A Stripe refund on a payment's charge, recorded through the `charge.refunded` sync (every refund on the charge). */
    const stripeRefunded = (side: typeof A, refunds: Array<[string, number]>) =>
      syncRefundsFromStripeCharge({
        paymentIntentId: side.intent,
        stripeChargeId: side.charge,
        refundedAmountCents: refunds.reduce((sum, [, cents]) => sum + cents, 0),
        refunds: refunds.map(([id, cents]) => ({
          id, object: "refund", amount: cents, currency: "nzd", status: "succeeded", reason: "requested_by_customer",
          created: refundCreatedSeconds, charge: side.charge, payment_intent: side.intent, metadata: {},
        })) as unknown as Stripe.Refund[] as never,
      });

    /** An edit's credit note as the outbound writer links it, on the edit (its own booking's). */
    const linkAsEditNote = (editId: string, noteId: string, cents: number) =>
      prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: editId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role: "MODIFICATION_CREDIT_NOTE", active: true,
          metadata: { amountCents: cents },
        },
      });

    /** A payment's own row for a note, with the note's amount and status as an inbound reading records them. */
    const linkOnPayment = (paymentId: string, noteId: string, role: "REFUND_CREDIT_NOTE" | "ACCOUNT_CREDIT_NOTE", options: { active?: boolean; metadata?: object } = {}) =>
      prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role, active: options.active ?? true,
          metadata: options.metadata ?? { amountCents: SHARED_CENTS, status: "AUTHORISED", total: SHARED_CENTS / 100 },
        },
      });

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

    it("MUTATION bank transfer: B's own edit note counts on B, never on A, whose stray refund row also names it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // N is B's edit note, allocated to B's invoice. A's row for it is one no current writer makes (before #4712, or by hand).
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");

      // The note's own sync: the allocation write decides B under its Payment row, then the recount decides both.
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      // main: { A: 5000, B: 5000 }; "a direct link outranks an allocation": { A: 5000, B: 0 }.
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS });

      // A later note of B's: B's recount reads N from the links, and A still never counts it.
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });

      // N synced again changes nothing, and nothing alerted: no total fell below a refund recorded on it.
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(alerts).toEqual([]);
    });

    it("MUTATION card: B's edit notes count on B as Stripe refunded them; A's stray row counts nothing", async () => {
      await seedPayments({ A: "STRIPE", B: "STRIPE" });
      // Stripe refunded B's two edits in turn, each before its note synced; nothing on A.
      await stripeRefunded(B, [["re_race_5466_b1", SHARED_CENTS]]);
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      await stripeRefunded(B, [["re_race_5466_b1", SHARED_CENTS], ["re_race_5466_b2", LATER_CENTS]]);
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);

      // main and "a direct link outranks an allocation" both read A's stray $50; the cap at Stripe's $0 hid it in the column.
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(alerts.filter((alert) => alert.errorType === "refund-ledger-divergence")).toEqual([]);
    });

    it("MUTATION card A and bank B: A's own edit note, allocated by hand to B's invoice, is A's; B never takes what A's cap leaves", async () => {
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
      // N is A's edit note, linked as A's refund note (the pre-#3993 shape), and Stripe recorded no refund on A.
      // A treasurer allocated N to B's invoice in Xero: it paid part of what B's invoice owed, never refunded B.
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);

      // A's links read $50, held at the $0 Stripe recorded (#4444); B's read nothing. main: B $50.
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await refunded()).toEqual({ A: 0, B: 0 });
    });

    it("MUTATION card A and bank B: B's own edit note stays B's beside A's stray card refund row", async () => {
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);

      // "A direct link outranks an allocation" gave B $0 and A's capped $0: the note counted nowhere.
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS });
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
    });

    it("MUTATION: B counts A's note by allocation until A's own row appears, then the direct-link writer's recount moves it to A", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // A's edit note, allocated by hand to B's invoice; no payment links it directly, so its allocation counts, as before #5466.
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });

      // A's own row for it is switched on (as a refund-note link repair does), and the writer recounts after its commit.
      const row = await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      expect((await recountPaymentsSharingNote(SHARED_NOTE)).unsettledPaymentIds).toEqual([]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      // And switched off again: the note is no payment's own row's, so its allocation counts on B once more.
      await prisma.xeroObjectLink.update({ where: { id: row.id }, data: { active: false } });
      await recountPaymentsSharingNote(SHARED_NOTE);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
    });

    it("MUTATION (one test of a counting row): a refund row turned off beside an active account-credit row counts nothing, in the note's sync and in a later recount alike", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // A's edit note, allocated by hand to B's invoice, as the inbound sync leaves its links. A's refund row was turned
      // off by a repair (not a void); its account-credit row is still active. The refund row decides (#4288, #4347).
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: EDIT_A, xeroObjectType: "CREDIT_NOTE", xeroObjectId: SHARED_NOTE,
          role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: SHARED_CENTS / 100 },
        },
      });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: EDIT_A, xeroObjectType: "ALLOCATION", xeroObjectId: `${SHARED_NOTE}-alloc-b`,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: true,
          metadata: { creditNoteId: SHARED_NOTE, invoiceId: B.invoice, amountCents: SHARED_CENTS },
        },
      });
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", { active: false });
      await linkOnPayment(A.payment, SHARED_NOTE, "ACCOUNT_CREDIT_NOTE");
      const { repairRefundedPaymentBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");

      // The note's own sync's recount: A linked directly, B by its allocation.
      await repairRefundedPaymentBusinessState({
        creditNoteId: SHARED_NOTE,
        creditNote: { status: "AUTHORISED", total: SHARED_CENTS / 100 } as never,
        directPaymentIds: [A.payment],
        modificationRefundAmountsByPaymentId: new Map([[B.payment, SHARED_CENTS]]),
      });
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
      // A later recount reads the note from the links. Before one test decided both: A $50, B $0.
      await repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: {}, directPaymentIds: PAYMENTS, modificationRefundAmountsByPaymentId: new Map() });
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS });
    });

    it("the read-only report lists the stored totals the rule would change, and changes none", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      // The totals as the rule before #5466 left them: N's $50 on both.
      await prisma.payment.update({ where: { id: A.payment }, data: { refundedAmountCents: SHARED_CENTS, status: "PARTIALLY_REFUNDED" } });

      const { findSharedNoteOwnerChanges } = await import("@/lib/xero-shared-note-owner-report");
      const report = await findSharedNoteOwnerChanges();
      // B's $50 is its own; A's comes down to nothing at its next recount.
      expect(report.changes.filter((change) => PAYMENTS.includes(change.paymentId))).toEqual([
        {
          paymentId: A.payment, bookingId: A.booking, source: "INTERNET_BANKING",
          storedRefundedCents: SHARED_CENTS, decidedRefundedCents: 0, storedStatus: "PARTIALLY_REFUNDED", decidedStatus: "SUCCEEDED",
          creditNoteIds: [SHARED_NOTE],
        },
      ]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
      expect(alerts).toEqual([]);
    });

    it("a direct row whose amount can't be read counts nothing, so the allocation still counts the note once, on its own booking's B", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, B.invoice);
      await inbound(LATER_NOTE, LATER_CENTS, B.invoice);
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });

      // A links it with no status or amount (a hand-resolved note): A counts nothing for it, and B keeps it.
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", { metadata: {} });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
    });
  },
);
