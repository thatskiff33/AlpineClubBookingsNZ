/**
 * Real-PostgreSQL proof of #5466 (`INV-PAY-126`, `shared-note-owner.ts`): a
 * credit note two payments reach counts once. An edit's note counts on the
 * payment of the booking it was raised for - by its own row, else wherever it
 * is allocated - whatever rows other payments hold (D1). Only the cents that
 * booking has already given back count on the payment whose invoice the note
 * paid (D2): for a card payment, what its actual card returns and the note
 * come to above what it paid (owner decision, 30 Dec 2026), never what its
 * card cap hides; for a bank transfer, what its clamp leaves out. What each
 * booking then gives back when it is cancelled is proved through the real
 * cancellation in `shared-note-cancellation.realdb.test.ts`.
 *
 * The bug: the recount counted a note once per payment, not once across
 * payments, so a note with a row on payment A and an allocation to payment
 * B's invoice counted on both. One payment per booking, so A and B are two
 * bookings: the edit's own booking says whose refund the note was.
 *
 * Pinned: the note's own sync (the inbound reconcile, and for a bank transfer
 * the allocation write under its Payment row; #5685: the edit's own payment in
 * that same transaction, raced in `xero-shared-note-cancel.realdb.test.ts`), a later recount from the links
 * (`decideLinkedRefundedTotalCents`), the recount after each writer that turns
 * a row on or off outside the sync (the resolve withdrawal, the Stripe
 * refund-note link repair, the nightly canonical-link cleanup), the follow-on
 * recount of the payments an anchor's notes spill into, and the report.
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
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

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

/** Three bookings, one payment each, $400 invoiced. Which of them an edit's note belongs to varies by case. */
const side = (key: string) => ({
  booking: `${P}-booking-${key}`, payment: `${P}-payment-${key}`, invoice: `${P}-inv-${key}`, intent: `pi_race_5466_${key}`, charge: `ch_race_5466_${key}`,
});
const A = side("a");
const B = side("b");
const C = side("c");
const EDIT_A = `${P}-edit-a`;
const EDIT_B = `${P}-edit-b`;
const LATER_EDIT_B = `${P}-edit-b-later`;
const BOOKINGS = [A.booking, B.booking, C.booking];
const PAYMENTS = [A.payment, B.payment, C.payment];
const EDITS = [EDIT_A, EDIT_B, LATER_EDIT_B];
const OPERATION = `${P}-op-resolve`;

const PAID_CENTS = 40_000;
const SHARED_CENTS = 5_000;
const LATER_CENTS = 3_000;
const PART_CENTS = 2_000;
const SHARED_NOTE = `${P}-cn-shared`;
const LATER_NOTE = `${P}-cn-later`;
const UNSHARED_NOTE = `${P}-cn-unshared`;
const CANCEL_NOTE_A = `${P}-cn-cancel-a`;

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";

type Source = "STRIPE" | "INTERNET_BANKING";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let syncRefundsFromStripeCharge: (typeof import("@/lib/payment-transactions"))["syncRefundsFromStripeCharge"];
let decideLinkedRefundedTotalCents: (typeof import("@/lib/xero-inbound/linked-refunded-total"))["decideLinkedRefundedTotalCents"];
let recountPaymentsSharingNote: (typeof import("@/lib/xero-inbound/shared-note-recount"))["recountPaymentsSharingNote"];
let repairRefundedPaymentBusinessState: (typeof import("@/lib/xero-inbound/credit-note-repairs"))["repairRefundedPaymentBusinessState"];
/** When a refund was made: after both migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "a credit note two payments reach counts once: an edit's note on its own booking's payment, what it has already given back on the invoice it paid - real PostgreSQL (#5466)",
  { timeout: 60_000 },
  () => {
    let alerts: Array<{ errorType: string; errorMessage: string; operation?: string }> = [];
    /** Each note's Xero `UpdatedDateUTC`, advanced per reading so a later one is never refused as stale (#4288). */
    let xeroClock = 0;

    async function deletePaymentRows() {
      const localIds = [...PAYMENTS, ...BOOKINGS, ...EDITS];
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: BOOKINGS } }, { entityId: { startsWith: P } }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ id: OPERATION }, { localId: { in: localIds } }, { xeroObjectId: { startsWith: P } }] } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: { startsWith: P } }] } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, BOOKINGS);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
      await prisma.bookingModification.deleteMany({ where: { id: { in: EDITS } } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: PAYMENTS } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: PAYMENTS } } });
      await prisma.payment.deleteMany({ where: { id: { in: PAYMENTS } } });
      // Every case starts with the bookings live and at the price they were made at.
      await prisma.booking.updateMany({ where: { id: { in: BOOKINGS } }, data: { status: "CONFIRMED", finalPriceCents: PAID_CENTS } });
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
      ({ repairRefundedPaymentBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs"));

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
      vi.spyOn(errorAlerts, "notifyXeroSyncError").mockImplementation((async (alert: { errorType: string; errorMessage: string; operation?: string }) => {
        alerts.push({ errorType: alert.errorType, errorMessage: alert.errorMessage, operation: alert.operation });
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

    /**
     * The payments, $400 each and invoiced in Xero, each paid its own way, and the edits that lowered A's and B's
     * prices. A payment's `amountCents` is its invoice: where a note of A's paid $50 of B's invoice, B's member paid
     * $350 in cash for B's $400.
     */
    async function seedPayments(sources: { A: Source; B: Source; C?: Source }) {
      for (const [entry, source] of [[A, sources.A], [B, sources.B], [C, sources.C]] as const) {
        if (!source) continue;
        await prisma.payment.create({
          data: {
            id: entry.payment, bookingId: entry.booking, amountCents: PAID_CENTS, source, status: "SUCCEEDED", xeroInvoiceId: entry.invoice,
            ...(source === "STRIPE" ? { stripePaymentIntentId: entry.intent } : {}),
          },
        });
        await prisma.paymentTransaction.create({
          data: {
            id: `${entry.payment}-txn`, paymentId: entry.payment, kind: "PRIMARY", source, amountCents: PAID_CENTS, status: "SUCCEEDED",
            createdAt: new Date(Date.UTC(2026, 4, 1)), ...(source === "STRIPE" ? { stripePaymentIntentId: entry.intent } : {}),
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
    const stripeRefunded = (entry: typeof A, refunds: Array<[string, number]>) =>
      syncRefundsFromStripeCharge({
        paymentIntentId: entry.intent,
        stripeChargeId: entry.charge,
        refundedAmountCents: refunds.reduce((sum, [, cents]) => sum + cents, 0),
        refunds: refunds.map(([id, cents]) => ({
          id, object: "refund", amount: cents, currency: "nzd", status: "succeeded", reason: "requested_by_customer",
          created: refundCreatedSeconds, charge: entry.charge, payment_intent: entry.intent, metadata: {},
        })) as unknown as Stripe.Refund[] as never,
      });

    /**
     * An edit's credit note as the outbound writer links it, on the edit (its own booking's), as a reading leaves it. The
     * edit that raised it took the same cents off its booking's price: what a card booking still holds is read from that.
     */
    const linkAsEditNote = async (editId: string, noteId: string, cents: number) => {
      const { bookingId } = await prisma.bookingModification.findUniqueOrThrow({ where: { id: editId }, select: { bookingId: true } });
      await prisma.booking.update({ where: { id: bookingId }, data: { finalPriceCents: { decrement: cents } } });
      return prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: editId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role: "MODIFICATION_CREDIT_NOTE", active: true,
          metadata: { amountCents: cents, status: "AUTHORISED", total: cents / 100 },
        },
      });
    };

    /**
     * A card refund as a server on the code before the recount records it (both versions run during a deploy): the row, the
     * charge and the payment, and no recount of B.
     */
    async function refundedByOlderServer(entry: typeof A, id: string, cents: number) {
      await prisma.paymentRefund.create({
        data: { paymentId: entry.payment, paymentTransactionId: `${entry.payment}-txn`, stripePaymentIntentId: entry.intent, stripeRefundId: id, amountCents: cents, currency: "nzd", status: "succeeded" },
      });
      const { refundedAmountCents } = await prisma.payment.findUniqueOrThrow({ where: { id: entry.payment }, select: { refundedAmountCents: true } });
      const data = { refundedAmountCents: refundedAmountCents + cents, status: refundedAmountCents + cents >= PAID_CENTS ? ("REFUNDED" as const) : ("PARTIALLY_REFUNDED" as const) };
      await prisma.paymentTransaction.update({ where: { id: `${entry.payment}-txn` }, data });
      await prisma.payment.update({ where: { id: entry.payment }, data });
    }

    /**
     * A cancelled at a full refund of its $350, as its CANCELLED event froze it: the policy kept nothing, and the $50 the
     * card paid above the price is what it kept beyond the policy.
     */
    async function cancelA() {
      await prisma.booking.update({ where: { id: A.booking }, data: { status: "CANCELLED" } });
      await prisma.bookingEvent.create({
        data: {
          bookingId: A.booking, type: "CANCELLED", amountCents: PAID_CENTS,
          snapshot: { paidAmountCents: PAID_CENTS, settledAmountCents: PAID_CENTS - SHARED_CENTS, retainedAmountCents: SHARED_CENTS, ledger: { keptCents: SHARED_CENTS, policyKeptCents: 0, appliedCreditCents: 0, creditRestoredCents: 0 } },
        },
      });
    }

    /** An edit note's allocation to an invoice, as the inbound sync links it on the edit. */
    const allocateEditNote = (editId: string, noteId: string, invoiceId: string, cents: number) =>
      prisma.xeroObjectLink.create({
        data: {
          localModel: "BookingModification", localId: editId, xeroObjectType: "ALLOCATION", xeroObjectId: `${noteId}-alloc-${invoiceId}`,
          role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: true, metadata: { creditNoteId: noteId, invoiceId, amountCents: cents },
        },
      });

    /** A payment's own row for a note, with the note's amount and status as an inbound reading records them. */
    const linkOnPayment = (
      paymentId: string,
      noteId: string,
      role: "REFUND_CREDIT_NOTE" | "ACCOUNT_CREDIT_NOTE",
      options: { active?: boolean; cents?: number; metadata?: object } = {},
    ) =>
      prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role, active: options.active ?? true,
          metadata: options.metadata ?? { amountCents: options.cents ?? SHARED_CENTS, status: "AUTHORISED", total: (options.cents ?? SHARED_CENTS) / 100 },
        },
      });

    /** The inbound reconcile of a note allocated to these invoices, read from a fake Xero (no provider call). */
    async function inbound(noteId: string, cents: number, allocations: Array<[string, number]>, options: { status?: "AUTHORISED" | "VOIDED" } = {}) {
      xeroClock += 1;
      const applied = allocations.reduce((sum, [, amount]) => sum + amount, 0);
      const note = {
        creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status: options.status ?? "AUTHORISED", total: cents / 100,
        appliedAmount: applied / 100, remainingCredit: (cents - applied) / 100,
        updatedDateUTC: new Date(Date.UTC(2026, 5, 1, 0, xeroClock)).toISOString(),
        allocations: allocations.map(([invoiceId, amount]) => ({ invoice: { invoiceID: invoiceId }, amount: amount / 100 })),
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

    /** The recount with no note being synced, as a later note's event or a writer's recount runs it. */
    const recount = async (paymentIds: string[]) =>
      repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: {}, directPaymentIds: paymentIds, modificationRefundAmountsByPaymentId: new Map() });

    const label = (id: string) => (id === A.payment ? "A" : id === B.payment ? "B" : "C");

    /** Each seeded payment's stored refunded total. */
    const refunded = async () =>
      Object.fromEntries(
        (await prisma.payment.findMany({ where: { id: { in: PAYMENTS } }, select: { id: true, refundedAmountCents: true }, orderBy: { id: "asc" } })).map((row) => [
          label(row.id),
          row.refundedAmountCents,
        ]),
      );

    /** What each payment's links record now, as every writer from Xero decides it, before any floor or cap. */
    async function linkedCents() {
      const payments = await prisma.payment.findMany({
        where: { id: { in: PAYMENTS } },
        select: { id: true, bookingId: true, refundedAmountCents: true, source: true, xeroInvoiceId: true },
        orderBy: { id: "asc" },
      });
      const decided = await decideLinkedRefundedTotalCents(prisma, payments);
      return Object.fromEntries(payments.map((payment) => [label(payment.id), decided.get(payment.id)?.cents]));
    }

    // ---------------------------------------------------------------- D1: an edit's note counts on its own booking's payment

    it("MUTATION bank transfer: B's own edit note counts on B, never on A, whose stray refund row also names it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // N is B's edit note, allocated to B's invoice. A's row for it is one no current writer makes (a hand edit).
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");

      // The note's own sync: the allocation write decides B under its Payment row, then the recount decides both.
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      // main: { A: 5000, B: 5000 }; "a direct link outranks an allocation": { A: 5000, B: 0 }.
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS });

      // A later note of B's: B's recount reads N from the links, and A still never counts it.
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, [[B.invoice, LATER_CENTS]]);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });

      // N synced again changes nothing, and nothing alerted: no total fell below a refund recorded on it.
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(alerts).toEqual([]);
    });

    it("MUTATION card: B's edit notes count on B as Stripe refunded them; A's stray row counts nothing", async () => {
      await seedPayments({ A: "STRIPE", B: "STRIPE" });
      // Stripe refunded B's two edits in turn, each before its note synced; nothing on A.
      await stripeRefunded(B, [["re_race_5466_b1", SHARED_CENTS]]);
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      await stripeRefunded(B, [["re_race_5466_b1", SHARED_CENTS], ["re_race_5466_b2", LATER_CENTS]]);
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, [[B.invoice, LATER_CENTS]]);

      // main and "a direct link outranks an allocation" both read A's stray $50; the cap at Stripe's $0 hid it in the column.
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(await refunded()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
      expect(alerts.filter((alert) => alert.errorType === "refund-ledger-divergence")).toEqual([]);
    });

    it("MUTATION D1: A's edit note allocated by hand to B's invoice is A's, and a row on A turning on or off never moves it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // No payment links it directly. Before D1, B counted it by its allocation until a row on A appeared.
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });

      // A's own row for it is switched on (as a pointer backfill or the Stripe repair does), and recounted: nothing moves.
      const row = await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      expect((await recountPaymentsSharingNote(SHARED_NOTE)).unsettledPaymentIds).toEqual([]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      // And off again (as the nightly cleanup does): still A's.
      await prisma.xeroObjectLink.update({ where: { id: row.id }, data: { active: false } });
      await recountPaymentsSharingNote(SHARED_NOTE);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(alerts).toEqual([]);
    });

    it("MUTATION D1: a stray row on an unrelated payment C neither takes A's edit note nor stops A counting it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING", C: "INTERNET_BANKING" });
      // A's edit note, allocated by hand to B's invoice, with a stray row on C. Before D1 it counted on nobody.
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(C.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0, C: 0 });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0, C: 0 });
    });

    /** B stamped with its own invoice, and still linked to an older one, which the settle's rule still names B by. */
    async function linkOlderInvoiceOfB() {
      const olderInvoice = `${P}-inv-b-older`;
      await prisma.xeroObjectLink.create({
        data: { localModel: "Payment", localId: B.payment, xeroObjectType: "INVOICE", xeroObjectId: olderInvoice, role: "PRIMARY_INVOICE", active: true, metadata: {} },
      });
      return olderInvoice;
    }

    it("MUTATION D1 (review N1): A's edit note allocated to an older invoice B is still linked to is still A's refund; B never counts it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      const olderInvoice = await linkOlderInvoiceOfB();
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[olderInvoice, SHARED_CENTS]]);
      // The $50 paid B's older invoice, so A's cancellation must pay $350, not $400. B reads only its own invoice (#5289 C).
      // MUTATION: name the anchor's allocations by decision invoice only (`ownerOfAnchoredInvoice` from `invoicePayments`)
      // and A reads 0 (the shape 8d3eb6c9ec pinned); drop A from the allocation write (`paymentsOfAllocatedInvoices`) and make
      // `anchorDecisionOfSync` return "none", and A's links read 5000 but the sync never writes it (refunded A 0).
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
    });

    it("MUTATION D1 (review N1, a card B): A's edit note on an older invoice a stamped card B is still linked to is A's refund", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "STRIPE" });
      const olderInvoice = await linkOlderInvoiceOfB();
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[olderInvoice, SHARED_CENTS]]);
      // The settle's rule is bank-only, so only B's link names the invoice. MUTATION: drop the linked-payment step from
      // `paymentsOfInvoices` and A reads 0.
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
    });

    it("MUTATION D2: what A's clamp leaves out spills only to an invoice a recount reads: C's own, never B's older one", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING", C: "INTERNET_BANKING" });
      const olderInvoice = await linkOlderInvoiceOfB();
      // A paid $400 and was refunded $370; its $50 edit note paid $30 of B's older invoice and $20 of C's invoice.
      await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS - LATER_CENTS });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[olderInvoice, LATER_CENTS], [C.invoice, PART_CENTS]]);
      // A's links read $420 and its clamp keeps $400: $20 is left over. B's recount never reads its older invoice, so the
      // $20 goes to C, up to C's $20; none is lost to the older invoice, which sorts first.
      // MUTATION: drop the `spillPaymentOfInvoice` filter on `elsewhere` and the older invoice takes the $20: C reads 0.
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: 0, C: PART_CENTS });
      expect(await linkedCents()).toEqual({ A: PAID_CENTS + PART_CENTS, B: 0, C: PART_CENTS });
    });

    // ---------------------------------------------------------------- a retired allocation or a void reaches the anchor

    it("MUTATION (a live reading that lists nothing): A's edit note unallocated from bank B's invoice leaves A's figure too, A $0, B $0", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      // The treasurer removes the allocation. The removal decides A and B under their rows (#5685); before #5466's
      // recount A kept $50 no refund paid, and A's cancellation paid $350, not $400.
      // MUTATION: drop A from `paymentsOfAllocatedInvoices` and make `anchorDecisionOfSync` return "none": A stays at 5000.
      await inbound(SHARED_NOTE, SHARED_CENTS, []);
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      expect(await linkedCents()).toEqual({ A: 0, B: 0 });
      expect(alerts).toEqual([]);
    });

    it("MUTATION (a void with only a card recipient): A's edit note on stamped card B's invoice, voided, takes A back to $0", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "STRIPE" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      // Voided in Xero: no bank transfer is allocated the note, so the status write and the removal decide A alone (#5685).
      // MUTATION: drop A from both and make `anchorDecisionOfSync` return "none": A stays at 5000.
      await inbound(SHARED_NOTE, SHARED_CENTS, [], { status: "VOIDED" });
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      expect(await linkedCents()).toEqual({ A: 0, B: 0 });
    });

    /** The sync's recount fails once, after the removal and the status write have committed (a lost claim, a crash). */
    async function failNextSyncRecount() {
      const repairs = await import("@/lib/xero-inbound/credit-note-repairs");
      vi.spyOn(repairs, "repairRefundedPaymentBusinessState").mockRejectedValueOnce(new Error("the recount failed after the removal committed"));
    }

    /** #5685: A's total as a server before it left it when its recount failed: the link already off, the $50 still counted. */
    const leaveAStale = () =>
      prisma.payment.update({ where: { id: A.payment }, data: { refundedAmountCents: SHARED_CENTS, status: "PARTIALLY_REFUNDED" } });

    it("MUTATION (a removal whose recount failed): A and B are already right (#5685), and an A an older server left at $50 is decided by the retry, from the stored links: A $0", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      // The removal commits A and B together, then the recount fails, so the event fails for its retry. MUTATION: drop A
      // from `paymentsOfAllocatedInvoices` and A reads 5000 here.
      await failNextSyncRecount();
      await expect(inbound(SHARED_NOTE, SHARED_CENTS, [])).rejects.toThrow(/recount failed/);
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      await leaveAStale();
      // The retry: the link is already off and nothing is named. A is decided because its stored (inactive) allocation is
      // on B's invoice. MUTATION: trigger on this attempt's changes only (`removal.retired > 0`) and A stays at 5000.
      await inbound(SHARED_NOTE, SHARED_CENTS, []);
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      // Every later sync recounts A again from the same stored state, and moves nothing.
      await inbound(SHARED_NOTE, SHARED_CENTS, []);
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      expect(alerts).toEqual([]);
    });

    it("MUTATION (a void with only a card recipient whose recount failed): A is already right (#5685), and a stale A is decided by the retry from the stored allocation and status: A $0", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "STRIPE" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });

      await failNextSyncRecount();
      await expect(inbound(SHARED_NOTE, SHARED_CENTS, [], { status: "VOIDED" })).rejects.toThrow(/recount failed/);
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      await leaveAStale();
      // MUTATION: trigger on this attempt's changes only (a link retired or the status turned) and A stays at 5000.
      await inbound(SHARED_NOTE, SHARED_CENTS, [], { status: "VOIDED" });
      expect(await refunded()).toEqual({ A: 0, B: 0 });
    });

    it("MUTATION (a cancelled note with no allocation link at all): the stored status alone decides A: A $0", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      // A hand repair deleted the note's allocation links outright, so no stored allocation names B; A still reads $50.
      await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectType: "ALLOCATION", metadata: { path: ["creditNoteId"], equals: SHARED_NOTE } } });

      // The status write takes and decides A, which no allocation names (#5685).
      await inbound(SHARED_NOTE, SHARED_CENTS, [], { status: "VOIDED" });
      expect(await refunded()).toEqual({ A: 0, B: 0 });
      // Delivered again over an A left stale, the status no longer changes. MUTATION: drop the cancelled-status clause from
      // `anchorDecisionOfSync` and A stays at 5000.
      await leaveAStale();
      await inbound(SHARED_NOTE, SHARED_CENTS, [], { status: "VOIDED" });
      expect(await refunded()).toEqual({ A: 0, B: 0 });
    });

    it("MUTATION (a removed allocation while the reading lists another invoice): A drops to the $20 the note still pays C", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING", C: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS - PART_CENTS], [C.invoice, PART_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0, C: 0 });

      // B's $30 is removed; C's $20 stays: one write, which decides A, B and C (#5685). The sync names C, so the recount
      // after it decides A again by that alone.
      await inbound(SHARED_NOTE, SHARED_CENTS, [[C.invoice, PART_CENTS]]);
      expect(await refunded()).toEqual({ A: PART_CENTS, B: 0, C: 0 });
      expect(await linkedCents()).toEqual({ A: PART_CENTS, B: 0, C: 0 });
    });

    it("MUTATION (one test of a counting row): a refund row turned off beside an active account-credit row counts nothing, in the note's sync and in a later recount alike", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // A's edit note, allocated by hand to B's invoice, as the inbound sync leaves its links. A's refund row was turned
      // off by a repair (not a void); its account-credit row is still active. The refund row decides (#4288, #4347), so A's
      // rows count nothing and A counts the note by its allocation, wherever it landed (D1).
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await allocateEditNote(EDIT_A, SHARED_NOTE, B.invoice, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", { active: false });
      await linkOnPayment(A.payment, SHARED_NOTE, "ACCOUNT_CREDIT_NOTE");
      // And a note no edit raised, with the same two rows on A: it counts nothing, as #4347 reads the note being synced.
      await linkOnPayment(A.payment, UNSHARED_NOTE, "REFUND_CREDIT_NOTE", { active: false, cents: LATER_CENTS });
      await linkOnPayment(A.payment, UNSHARED_NOTE, "ACCOUNT_CREDIT_NOTE", { cents: LATER_CENTS });

      // The note's own sync's recount: A linked directly, B by its allocation.
      await repairRefundedPaymentBusinessState({
        creditNoteId: SHARED_NOTE,
        creditNote: { status: "AUTHORISED", total: SHARED_CENTS / 100 } as never,
        directPaymentIds: [A.payment],
        modificationRefundAmountsByPaymentId: new Map([[B.payment, SHARED_CENTS]]),
      });
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      // A later recount reads every note from the links: the same, and the unshared note's account row adds nothing (main: $30).
      await recount(PAYMENTS.slice(0, 2));
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });
    });

    it("a direct row whose amount can't be read counts nothing, so B's own note still counts once, on B", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkAsEditNote(LATER_EDIT_B, LATER_NOTE, LATER_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      await inbound(LATER_NOTE, LATER_CENTS, [[B.invoice, LATER_CENTS]]);
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });

      // A links it with no status or amount (a hand-resolved note): A counts nothing for it, and B keeps it.
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", { metadata: {} });
      expect(await linkedCents()).toEqual({ A: 0, B: SHARED_CENTS + LATER_CENTS });
    });

    // ---------------------------------------------------------------- D2: what a card anchor has already given back

    /**
     * Card A's edit note N, linked as A's refund note, allocated by hand to bank B's invoice; Stripe refunded nothing on
     * A, so the note is still A's to give up and B counts none of it. Two orders of readings: A's row before N's sync, or
     * N's sync first and A's row switched on later (as a pointer backfill does, recounting after it).
     */
    const D2_ORDERS = {
      "A's row first": async () => {
        await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
        await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
        await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      },
      "N's sync first": async () => {
        await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
        await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
        expect(await refunded()).toEqual({ A: 0, B: 0 });
        await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
        expect((await recountPaymentsSharingNote(SHARED_NOTE)).unsettledPaymentIds).toEqual([]);
      },
    } as const;

    /** Only A is recounted, as its cancellation note's sync does; B follows it (`followSpills`). */
    const recountA = async () => expect((await recount([A.payment])).unsettledPaymentIds).toBeUndefined();

    for (const [order, seed] of Object.entries(D2_ORDERS)) {
      describe(`D2, card A and bank B, ${order}`, () => {
        beforeEach(async () => {
          await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
          await seed();
        });

        it("MUTATION: A's links read the $50 its card cap cannot show, and B counts none of it", async () => {
          // MUTATION: decide a card anchor as a bank one (the rule of 2 Dec 2026: skip the card branch of
          // `readAnchorSharedNotes`) and B reads 5000.
          expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: 0 });
          expect(await refunded()).toEqual({ A: 0, B: 0 });
        });

        it("A's $350 cancellation refund beside the $50 note is all A paid, so B still counts none of it", async () => {
          await cancelA();
          await stripeRefunded(A, [["re_race_5466_a_cancel", PAID_CENTS - SHARED_CENTS]]);
          await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS - SHARED_CENTS });
          await recountA();
          expect(await refunded()).toEqual({ A: PAID_CENTS - SHARED_CENTS, B: 0 });
        });

        it("MUTATION (the follow-on recount): a full $400 returned on A's card puts the $50 on B at A's next recount", async () => {
          await refundedByOlderServer(A, "re_race_5466_a_full", PAID_CENTS);
          expect(await refunded()).toEqual({ A: PAID_CENTS, B: 0 });
          // MUTATION: drop A's follow-on recount of its recipients (`followSpills`) and B stays at 0.
          await recountA();
          expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });
        });
      });
    }

    /**
     * What counts as returned on A's card (`organiserChildRefundedCents`): the larger of the payment's stored total and its
     * refund rows, so each refund counts once. MUTATIONS, one at a time in `readAnchorSharedNotes`: add the two together,
     * and "both" and "both, two refunds" at $350 spill $50; read the stored total alone, and "rows only" spills $0 of its
     * $20; read the rows alone, and "stored only" does.
     */
    describe("D2, card A: each card refund counts once", () => {
      const row = (id: string, cents: number, status = "succeeded") =>
        prisma.paymentRefund.create({
          data: { paymentId: A.payment, paymentTransactionId: `${A.payment}-txn`, stripePaymentIntentId: A.intent, stripeRefundId: `re_race_5466_${id}`, amountCents: cents, currency: "nzd", status },
        });
      const store = (cents: number) =>
        prisma.payment.update({ where: { id: A.payment }, data: { refundedAmountCents: cents, status: cents === 0 ? "SUCCEEDED" : "PARTIALLY_REFUNDED" } });
      const SOURCES: Record<string, (cents: number) => Promise<unknown>> = {
        // An organiser-paid joiner from before #3653: its share on the payment, no refund row.
        "stored only": (cents) => store(cents),
        // The same joiner since, after `reconcilePaymentAggregates` zeroed its stored total: the refund row alone.
        "rows only": (cents) => row("rows_only", cents),
        // The ordinary recorded card refund: one refund, in both places.
        both: (cents) => stripeRefunded(A, [["re_race_5466_both", cents]]),
      };

      beforeEach(async () => {
        await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
        await D2_ORDERS["A's row first"]();
        await cancelA();
      });

      for (const [source, refund] of Object.entries(SOURCES)) {
        it.each([
          { returned: PAID_CENTS - SHARED_CENTS, spilled: 0 },
          { returned: 37_000, spilled: PART_CENTS },
        ])(`MUTATION, ${source}: $returned cents returned on A leave $spilled cents of the note on B`, async ({ returned, spilled }) => {
          await refund(returned);
          await recountA();
          expect((await refunded()).B).toBe(spilled);
          expect((await linkedCents()).B).toBe(spilled);
        });
      }

      it("the same Stripe refund replayed moves nothing", async () => {
        for (let replay = 0; replay < 2; replay += 1) {
          await stripeRefunded(A, [["re_race_5466_both", 37_000]]);
          await recountA();
          expect(await refunded()).toEqual({ A: 37_000, B: PART_CENTS });
        }
      });

      it("both, two refunds: the edit's $50 leaves A holding nothing for its note, so B counts the $50, and the cancellation's $350 changes nothing", async () => {
        await prisma.booking.update({ where: { id: A.booking }, data: { status: "CONFIRMED" } });
        const edit: [string, number] = ["re_race_5466_edit", SHARED_CENTS];
        await stripeRefunded(A, [edit]);
        await recountA();
        // $50 returned and a $350 price are all A paid. MUTATION: hold nothing for the price of a live A and B reads 0.
        expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
        await stripeRefunded(A, [edit, ["re_race_5466_cancel", PAID_CENTS - SHARED_CENTS]]);
        await recountA();
        expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });
      });

      it.each(["failed", "canceled"])("a %s refund returned nothing, so B counts none of the note", async (status) => {
        await row(status, PAID_CENTS, status);
        await recountA();
        expect((await refunded()).B).toBe(0);
      });
    });

    /**
     * Bank A refunded in full under its $400 refund note, and A's $50 edit note on bank B's invoice. A's links read $450,
     * its clamp keeps $400, and the $50 it cannot show counts on B (D2 for a bank payment, the third decision).
     */
    async function seedBankClampOnA() {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
    }

    it("MUTATION D2 for a bank payment refunded in full (the third decision): A stays at $400 and B shows the $50 A's clamp leaves out", async () => {
      await seedBankClampOnA();
      // MUTATION: give the spill only to a card anchor (skip `spilledNoteCents` when the anchor is a bank transfer) and B reads 0.
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });
      // The same reading synced again recounts both from the same stored state: nothing moves twice.
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });
      expect(await linkedCents()).toEqual({ A: PAID_CENTS + SHARED_CENTS, B: SHARED_CENTS });
    });

    it("MUTATION (#4449, INV-ADDPAY-021): a removal that decides A, then the recount of A as the note's anchor, raise A's floor alert once", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // $100 handed back on A and recorded: A's floor is $100 whatever the note's links say.
      await prisma.paymentTransaction.update({ where: { id: `${A.payment}-txn` }, data: { refundedAmountCents: 10_000 } });
      await prisma.payment.update({ where: { id: A.payment }, data: { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[A.invoice, SHARED_CENTS - PART_CENTS], [B.invoice, PART_CENTS]]);
      alerts = [];
      // Both allocations removed: the removal decides A under its row (held at $100, alerted), and the stored link on B's
      // invoice recounts A as the anchor in the same sync. MUTATION: drop `onRecount` from credit-note-reading-recount.ts
      // and A is alerted twice.
      await inbound(SHARED_NOTE, SHARED_CENTS, []);
      expect(await refunded()).toEqual({ A: 10_000, B: 0 });
      expect(alerts.filter((alert) => alert.errorType === "refund-ledger-divergence" && alert.errorMessage.includes(A.payment))).toHaveLength(1);
    });

    it("MUTATION (#4449, seventh review): a spill recipient the removal decided, then A's follow-on recount decides, is alerted once", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // A paid $400 and was refunded $370; B has $60 handed back and recorded, so B's floor is $60.
      await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS - LATER_CENTS });
      await prisma.paymentTransaction.update({ where: { id: `${B.payment}-txn` }, data: { refundedAmountCents: 6_000 } });
      await prisma.payment.update({ where: { id: B.payment }, data: { refundedAmountCents: 6_000, status: "PARTIALLY_REFUNDED" } });
      // A's two edit notes, both on B's invoice: N1 ($30) and N2 ($50).
      await linkAsEditNote(EDIT_A, LATER_NOTE, LATER_CENTS);
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      await inbound(LATER_NOTE, LATER_CENTS, [[B.invoice, LATER_CENTS]]);
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: 6_000 });
      alerts = [];
      // N1 unallocated: the removal decides B under its row (held at $60, alerted), and A's recount follows N2 to B.
      // MUTATION: pass no `onRecount` to the spill recount (credit-note-repairs.ts) and B is alerted twice.
      await inbound(LATER_NOTE, LATER_CENTS, []);
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: 6_000 });
      expect(alerts.filter((alert) => alert.errorType === "refund-ledger-divergence" && alert.errorMessage.includes(B.payment))).toHaveLength(1);
    });

    it("#5779: B's spill decision keeps the first pass's paid-status email, and a replay sends none", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await allocateEditNote(EDIT_A, SHARED_NOTE, B.invoice, SHARED_CENTS);
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: B.payment } });
      await prisma.payment.update({ where: { id: B.payment }, data: { refundedAmountCents: SHARED_CENTS, status: "PARTIALLY_REFUNDED" } });

      const passes: string[][] = [];
      const run = () => repairRefundedPaymentBusinessState({
        creditNoteId: null, creditNote: {}, directPaymentIds: [B.payment, A.payment], modificationRefundAmountsByPaymentId: new Map(),
        onRecount: (ids) => passes.push(ids.map(label)),
      });
      await run();
      expect(passes).toEqual([["B", "A"], ["B"]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
      expect(alerts).toEqual([expect.objectContaining({ errorType: "bank-transfer-paid-status-unconfirmed", operation: `inbound-credit-note-repair:recount:${B.payment}` })]);

      alerts = [];
      await run();
      expect(alerts).toEqual([]);
      expect(await prisma.auditLog.count({ where: { entityId: B.payment, action: "xero.payment.paid-status-unconfirmed" } })).toBe(1);
    });

    /**
     * #5714 (`INV-ADDPAY-021`): A paid $400 by bank transfer and was refunded $370; A's two edit notes, N1 ($30) and N2
     * ($50), are both on B's invoice, and B has $60 handed back that Xero does not show. N1 read VOIDED: the recount decides
     * B (a card payment N1 reached, or a bank transfer the removal decided), then A as the notes' anchor, and A's figure
     * moves what N2 spills into B, so B is decided again. B's floor alert goes out once, with that last decision.
     */
    describe.each([
      ["card", "STRIPE"],
      ["bank", "INTERNET_BANKING"],
    ] as const)("#5714: a voided edit note whose anchor's recount decides %s B again", (label, source) => {
      it(`MUTATION: one floor alert for ${label} B, its last decision's, and B keeps its $60`, async () => {
        await seedPayments({ A: "INTERNET_BANKING", B: source });
        await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS - LATER_CENTS });
        if (source === "STRIPE") {
          await stripeRefunded(B, [["re_race_5466_b_floor", 6_000]]);
        } else {
          await prisma.paymentTransaction.update({ where: { id: `${B.payment}-txn` }, data: { refundedAmountCents: 6_000 } });
          await prisma.payment.update({ where: { id: B.payment }, data: { refundedAmountCents: 6_000, status: "PARTIALLY_REFUNDED" } });
        }
        await linkAsEditNote(EDIT_A, LATER_NOTE, LATER_CENTS);
        await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
        await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
        await inbound(LATER_NOTE, LATER_CENTS, [[B.invoice, LATER_CENTS]]);
        expect(await refunded()).toEqual({ A: PAID_CENTS, B: 6_000 });
        alerts = [];

        // MUTATION: send every decision's alerts (drop `lastPerPayment` from `sendLastDecisionFloorAlerts`) and B is
        // alerted twice, the main pass's under the note and the spill pass's under `recount:B`.
        await inbound(LATER_NOTE, LATER_CENTS, [], { status: "VOIDED" });
        expect(await refunded()).toEqual({ A: PAID_CENTS, B: 6_000 });
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: B.payment }, select: { status: true } })).status).toBe("PARTIALLY_REFUNDED");
        const bAlerts = alerts.filter((alert) => alert.errorType === "refund-ledger-divergence" && alert.errorMessage.includes(B.payment));
        expect(bAlerts).toHaveLength(1);
        // The last decision is the spill pass's, a recount with no note being synced.
        expect(bAlerts[0].operation).toBe(`inbound-credit-note-repair:recount:${B.payment}`);
      });
    });

    /** A's two edit notes: N1 ($30) on A's own invoice, N2 ($50) on bank B's. */
    async function seedTwoEditNotesOnA() {
      await linkAsEditNote(EDIT_A, LATER_NOTE, LATER_CENTS);
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, [[A.invoice, LATER_CENTS]]);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
    }

    it("MUTATION (sixth review, bank A): unallocating N1 from A's own invoice re-decides B's spill of N2: $50 down to $20", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // A paid $400 and was refunded $370: its links read $370 + $30 + $50 = $450, clamped to $400, $50 over for B.
      await linkOnPayment(A.payment, CANCEL_NOTE_A, "REFUND_CREDIT_NOTE", { cents: PAID_CENTS - LATER_CENTS });
      await seedTwoEditNotesOnA();
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });
      // N1 unallocated: A's links read $420, so $20 is over. MUTATION: drop the switched-off own-invoice clause from
      // `anchorDecisionOfSync` and B stays at 5000.
      await inbound(LATER_NOTE, LATER_CENTS, []);
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: PART_CENTS });
    });

    it("card A: a note on A's own invoice never moves what overflows; unallocating one from B takes C's share off", async () => {
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING", C: "INTERNET_BANKING" });
      // Three cuts of A take its price to $270, and $70 has gone back on its card: A holds $60. N1 ($30) pays C's invoice and
      // N2 ($50) B's, $20 more than that, and N1, first in note order, takes it.
      await stripeRefunded(A, [["re_race_5466_a_sixth", 7_000]]);
      await linkAsEditNote(EDIT_A, LATER_NOTE, LATER_CENTS);
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await linkAsEditNote(EDIT_A, UNSHARED_NOTE, SHARED_CENTS);
      await inbound(LATER_NOTE, LATER_CENTS, [[C.invoice, LATER_CENTS]]);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: 7_000, B: 0, C: PART_CENTS });
      await inbound(UNSHARED_NOTE, SHARED_CENTS, [[A.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: 7_000, B: 0, C: PART_CENTS });
      // N2 unallocated from B: A's $60 covers N1's $30, so nothing overflows. MUTATION: make `anchorDecisionOfSync`
      // return "none" and C stays at 2000.
      await inbound(SHARED_NOTE, SHARED_CENTS, []);
      expect(await refunded()).toEqual({ A: 7_000, B: 0, C: 0 });
    });

    it("MUTATION (the follow-on reaches a note counted at $0): A's edit note cancelled with its allocation left on takes the spill off bank B at A's next recount", async () => {
      await seedBankClampOnA();
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: SHARED_CENTS });

      // The note's status reads cancelled while its allocation to B's invoice stays active (a removal its snapshot refused,
      // or a status recorded by hand): A now counts it at $0, so nothing is left over for B.
      await prisma.xeroObjectLink.updateMany({
        where: { localId: EDIT_A, xeroObjectId: SHARED_NOTE, role: "MODIFICATION_CREDIT_NOTE" },
        data: { metadata: { amountCents: SHARED_CENTS, status: "VOIDED", total: SHARED_CENTS / 100 } },
      });
      // Only A is recounted (a later note's event on A); B follows it even though A counts the note at $0.
      // MUTATION: skip a note A counts at $0 before `followNoteIdsByPayment` in linked-refunded-total.ts and B stays at 5000.
      expect((await recount([A.payment])).unsettledPaymentIds).toBeUndefined();
      expect(await refunded()).toEqual({ A: PAID_CENTS, B: 0 });
    });

    // ---------------------------------------------------------------- the writers that turn a row on or off

    /** Bank A's edit note, $50, $20 of it allocated to B's invoice (the rest held as credit), with A's own row for it. */
    async function seedPartlyAllocatedNoteOnA(row: { metadata?: object } = {}) {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await allocateEditNote(EDIT_A, SHARED_NOTE, B.invoice, PART_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", row);
      await recount(PAYMENTS.slice(0, 2));
      // By its row, A counts the whole $50; B, not its anchor, nothing.
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: 0 });
    }

    it("MUTATION (writer: resolve withdrawal): a withdrawn hand-recorded row is recounted at once - A drops to the $20 the note paid", async () => {
      const resolvedAt = new Date("2026-06-20T00:00:00.000Z");
      await prisma.xeroSyncOperation.create({
        data: {
          id: OPERATION, direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "FAILED",
          localModel: "Payment", localId: A.payment, manuallyResolvedAt: resolvedAt, xeroObjectType: "CREDIT_NOTE", xeroObjectId: SHARED_NOTE,
        },
      });
      await seedPartlyAllocatedNoteOnA({ metadata: { amountCents: SHARED_CENTS, status: "AUTHORISED", total: SHARED_CENTS / 100, resolvedOperationId: OPERATION } });

      const { withdrawResolveRecordingRefundNote } = await import("@/lib/xero-resolve-refund-note");
      await expect(
        withdrawResolveRecordingRefundNote({ operationId: OPERATION, paymentId: A.payment, resolvedAt, creditNoteId: SHARED_NOTE, previousXeroObjectType: null }),
      ).resolves.toEqual({ sharedNoteRecountProblem: null });
      // Without the withdrawal's recount A would keep the $50 until its next credit-note event.
      expect(await refunded()).toEqual({ A: PART_CENTS, B: 0 });
    });

    it("MUTATION (writer: nightly canonical-link cleanup): a refund row it turns off is recounted at once", async () => {
      await seedPartlyAllocatedNoteOnA();
      const { cleanupStaleCanonicalXeroObjectLinks } = await import("@/lib/xero-hardening-canonical-links");
      const result = await cleanupStaleCanonicalXeroObjectLinks();
      expect(result.sharedNoteRecountProblems.filter((problem) => problem.creditNoteId.startsWith(P))).toEqual([]);
      expect(await prisma.xeroObjectLink.count({ where: { localId: A.payment, xeroObjectId: SHARED_NOTE, active: true } })).toBe(0);
      expect(await refunded()).toEqual({ A: PART_CENTS, B: 0 });
    });

    it("(writer: Stripe refund-note link repair) the edit note's own row switched back on moves no payment's figure", async () => {
      // Card A's edit note, its row on A left off, the note paying $50 of bank B's invoice; Stripe refunded A's $50.
      // A counts the note by its row now instead of by its allocation: the same $50, all of it given back, so B counts it (D2).
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
      await stripeRefunded(A, [["re_race_5466_a_edit", SHARED_CENTS]]);
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE", { active: false });
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });

      const { applyStripeRefundNoteLinkRepairs } = await import("@/lib/xero-refund-note-link-repair");
      expect(await applyStripeRefundNoteLinkRepairs(CLUB_FORMAT_TEST, { paymentIds: [A.payment] })).toMatchObject({ appliedPayments: 1, reactivatedLinks: 1 });
      expect(await prisma.xeroObjectLink.count({ where: { localId: A.payment, xeroObjectId: SHARED_NOTE, active: true } })).toBe(1);
      // What any later recount decides is what is stored already.
      await recount(PAYMENTS.slice(0, 2));
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
      expect(await linkedCents()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
    });

    it("MUTATION (writer: Stripe refund-note link repair): a refund note switched back on recounts B, which takes the rest of the $50 A's card has since returned", async () => {
      // Card A, $20 of its $50 returned; A's edit note N ($50) paid $50 of bank B's invoice; A's $50 refund note R is off.
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
      const first: [string, number] = ["re_race_5466_a_r", PART_CENTS];
      await stripeRefunded(A, [first]);
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, UNSHARED_NOTE, "REFUND_CREDIT_NOTE", { active: false });
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      expect(await refunded()).toEqual({ A: PART_CENTS, B: PART_CENTS });
      // The other $30 goes back on the card, recorded by an older server that recounts nothing.
      await refundedByOlderServer(A, "re_race_5466_a_rest", LATER_CENTS);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: PART_CENTS });

      // The repair switches R back on and recounts: A has given back all it was paid above its price, so the note's $50 is B's.
      const { applyStripeRefundNoteLinkRepairs } = await import("@/lib/xero-refund-note-link-repair");
      const result = await applyStripeRefundNoteLinkRepairs(CLUB_FORMAT_TEST, { paymentIds: [A.payment] });
      expect(result).toMatchObject({ appliedPayments: 1, reactivatedLinks: 1, sharedNoteRecountProblems: [] });
      // MUTATION: drop the recount after the repair's commit (`recountEditNotesOfBookingAfterCommit`) and B stays at 2000 until A's next recount.
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
    });

    // ---------------------------------------------------------------- the report

    it("the read-only report, run after the new figures were written, still lists each payment the rule changed with both figures", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      // B's edit note with a stray row on A (main counted it on both) - synced after the deploy, so A already reads $0.
      await linkAsEditNote(EDIT_B, SHARED_NOTE, SHARED_CENTS);
      await linkOnPayment(A.payment, SHARED_NOTE, "REFUND_CREDIT_NOTE");
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);
      const before = await refunded();
      expect(before).toEqual({ A: 0, B: SHARED_CENTS });

      const { findSharedNoteOwnerChanges } = await import("@/lib/xero-shared-note-owner-report");
      const report = await findSharedNoteOwnerChanges();
      expect(report.changes.filter((change) => PAYMENTS.includes(change.paymentId))).toEqual([
        {
          paymentId: A.payment, bookingId: A.booking, source: "INTERNET_BANKING",
          storedRefundedCents: 0, oldRuleRefundedCents: SHARED_CENTS, previousCardRuleRefundedCents: 0, newRuleRefundedCents: 0,
          storedStatus: "SUCCEEDED", oldRuleStatus: "PARTIALLY_REFUNDED", previousCardRuleStatus: "SUCCEEDED", newRuleStatus: "SUCCEEDED",
          creditNoteIds: [SHARED_NOTE], sharedNotes: [],
        },
      ]);
      // Read-only: nothing written, nothing alerted.
      expect(await refunded()).toEqual(before);
      expect(alerts).toEqual([]);
    });

    it("the report lists both sides of a hand allocation D1 moves: B loses A's note and A gains it", async () => {
      await seedPayments({ A: "INTERNET_BANKING", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);

      const { findSharedNoteOwnerChanges } = await import("@/lib/xero-shared-note-owner-report");
      const changes = (await findSharedNoteOwnerChanges()).changes.filter((change) => PAYMENTS.includes(change.paymentId));
      expect(changes.map((change) => [label(change.paymentId), change.oldRuleRefundedCents, change.newRuleRefundedCents])).toEqual([
        ["A", 0, SHARED_CENTS],
        ["B", SHARED_CENTS, 0],
      ]);
    });

    it("the report on card A's note: B's figure under each rule, and the note to check by hand once A's card has returned money", async () => {
      await seedPayments({ A: "STRIPE", B: "INTERNET_BANKING" });
      await linkAsEditNote(EDIT_A, SHARED_NOTE, SHARED_CENTS);
      await inbound(SHARED_NOTE, SHARED_CENTS, [[B.invoice, SHARED_CENTS]]);

      const { findSharedNoteOwnerChanges } = await import("@/lib/xero-shared-note-owner-report");
      const read = async () => {
        const report = await findSharedNoteOwnerChanges();
        return {
          changes: report.changes.filter((change) => PAYMENTS.includes(change.paymentId)),
          check: report.possibleDoubleReturns.filter((use) => use.creditNoteId === SHARED_NOTE),
        };
      };
      const use = (returnedCents: number) => ({
        creditNoteId: SHARED_NOTE, anchorPaymentId: A.payment, anchorBookingId: A.booking, anchorSource: "STRIPE", sharedCents: SHARED_CENTS,
        anchorGivenBackCents: returnedCents, recipients: [{ paymentId: B.payment, cents: SHARED_CENTS }],
      });
      const untouched = await read();
      expect(untouched.changes).toMatchObject([
        { paymentId: B.payment, oldRuleRefundedCents: SHARED_CENTS, previousCardRuleRefundedCents: SHARED_CENTS, newRuleRefundedCents: 0, storedRefundedCents: 0, sharedNotes: [use(0)] },
      ]);
      expect(untouched.check).toEqual([]);

      // The treasurer also refunds A's $50 by card. The rule of 2 Dec counted none of it on B; now B counts all $50, and the note is listed to check.
      // MUTATION: list only the notes of a changed payment and nothing is here.
      await stripeRefunded(A, [["re_race_5466_a_by_hand", SHARED_CENTS]]);
      const byHand = await read();
      expect(byHand.changes.map(({ previousCardRuleRefundedCents, newRuleRefundedCents }) => [previousCardRuleRefundedCents, newRuleRefundedCents])).toEqual([[0, SHARED_CENTS]]);
      expect(byHand.check).toEqual([use(SHARED_CENTS)]);
      expect(await refunded()).toEqual({ A: SHARED_CENTS, B: SHARED_CENTS });
      expect(alerts).toEqual([]);
    });
  },
);
