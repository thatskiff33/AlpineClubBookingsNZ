/**
 * Real-PostgreSQL proof for #5343 (`INV-PAY-110`): on a bank-transfer
 * payment, a card refund's own Xero note naming a late capture is held to
 * what the capture's receipt recorded, when it is queued and when it is sent.
 *
 * The fixture: a cancelled booking paid by Internet Banking, and an edit's
 * $80 card payment captured after the cancel and kept by the treasurer. Its
 * receipt is recorded by the REAL receipt worker
 * (`recordAdditionalCaptureReceipt`) against a fake Xero, from the plan it
 * stores before its Xero call: $50 on the invoice, $30 left for an officer.
 * Then Stripe refunds the capture $20 (r1) and $60 (r2).
 *
 * THE APP DOES NOT PRODUCE THIS SHAPE TODAY. A card refund's own note exists
 * only on an Internet Banking payment, and the worker's only plan writer
 * stands down off a card payment ("not-a-card-booking"), so this plan is
 * hand-seeded. The cap is a safeguard; this file proves it holds if a later
 * change lets a capped receipt reach an Internet Banking payment.
 *
 * REAL: `charge.refunded` (`processStripeWebhookEvent`, every Stripe call
 * through the harness's one shared `@/lib/stripe` double); the note's enqueue
 * (`enqueueXeroRefundCreditNoteOperation`); and every note through the outbox
 * worker (`processQueuedXeroOutboxOperations`) against a fake Xero transport
 * (no provider call). SEEDED: the notes two racing note calls, or a release
 * before #4383, left queued - rows in the enqueue's own shape and key.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it, as does `scripts/ci/kept-change-realdb.sh`;
 * it owns and cleans its own `race-5343-` fixtures.
 */
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5343";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const BANK_TXN_ID = `${P}-bank-txn`;
const CARD_TXN_ID = `${P}-card-txn`;
const TASK_ID = `${P}-late-task`;
const CARD_INTENT_ID = "pi_race_5343";
const CHARGE_ID = "ch_race_5343";
const INVOICE_ID = `${P}-invoice`;
const R1 = "re_race_5343_r1";
const R2 = "re_race_5343_r2";
const CAPTURED_CENTS = 8_000;
const RECORDED_CENTS = 5_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let eventSequence = 0;
/** Stripe's refunds of the capture, as it lists them on the charge. */
let stripeRefunds: Stripe.Refund[] = [];
/** A second after the cutover marker finished here, so each refund gets a note of its own (#4312). */
let refundCreatedSeconds = 0;

function stripeRefund(id: string, amount: number, created: number): Stripe.Refund {
  return {
    id, object: "refund", amount, currency: "nzd", status: "succeeded", reason: "requested_by_customer", created,
    charge: CHARGE_ID, payment_intent: CARD_INTENT_ID, metadata: {},
  } as unknown as Stripe.Refund;
}

(RUN ? describe : describe.skip)(
  "a late capture's per-refund notes on a bank transfer stay within its capped receipt - real PostgreSQL (#5343)",
  { timeout: 90_000 },
  () => {
    async function clearRun() {
      await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: "evt_race_5343_" } } });
      await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: "evt_race_5343_" } } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [PAYMENT_ID, CARD_TXN_ID, TASK_ID] } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, CARD_TXN_ID] } } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { entityId: { startsWith: P } }] } });
      stripeRefunds = [];
    }

    async function deleteFixtures() {
      await clearRun();
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Late-capture card refund note cap (#5343)");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await deleteFixtures();
      const { CARD_REFUND_NOTE_CUTOVER_MIGRATION } = await import("@/lib/card-refund-own-note-share");
      const [marker] = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" = ${CARD_REFUND_NOTE_CUTOVER_MIGRATION}`;
      expect(marker?.finished_at).toBeInstanceOf(Date);
      refundCreatedSeconds = Math.floor(marker!.finished_at!.getTime() / 1000) + 60;
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Capped", lastName: "Receipt", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5343 Lodge", slug: P } });
      await prisma.booking.create({
        data: {
          id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, status: "CANCELLED", totalPriceCents: 28_000, finalPriceCents: 28_000,
          checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"),
        },
      });
    }, 120_000); // cold import of the webhook module graph

    beforeEach(async () => {
      resetStripeRaceHooks();
      await clearRun();
      stripeRaceHooks.listChargeRefunds = async () => stripeRefunds;
    }, 60_000);

    afterAll(async () => {
      resetStripeRaceHooks();
      if (!prisma) return;
      await deleteFixtures();
    }, 60_000);

    /**
     * The $200 Internet Banking payment and the edit's $80 card payment captured after the cancel,
     * held for the treasurer who kept it; then its receipt, recorded by the real worker from its
     * stored plan: `recordedCents` on the invoice, the rest left for an officer.
     */
    async function keptCaptureRecorded(recordedCents = RECORDED_CENTS) {
      const { CANCELLED_BOOKING_LATE_CAPTURE_REASON } = await import("@/lib/cancellation-settled-money");
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: 28_000, source: "INTERNET_BANKING", status: "SUCCEEDED", xeroInvoiceId: INVOICE_ID },
      });
      await prisma.paymentTransaction.create({
        data: { id: BANK_TXN_ID, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 20_000, status: "SUCCEEDED" },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: CARD_TXN_ID, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: CARD_INTENT_ID,
          amountCents: CAPTURED_CENTS, status: "SUCCEEDED", reason: CANCELLED_BOOKING_LATE_CAPTURE_REASON,
        },
      });
      await prisma.manualRefundTask.create({
        data: {
          id: TASK_ID, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, amountCents: CAPTURED_CENTS, raisedAmountCents: CAPTURED_CENTS,
          kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: CARD_INTENT_ID, reason: `${P} held late capture`, status: "DISMISSED",
        },
      });
      // Hand-seeded plan: no writer plans a capped receipt on an Internet Banking payment today (see the file header).
      const receipt = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", localModel: "PaymentTransaction", localId: CARD_TXN_ID,
          status: "PENDING", queueType: "ADDITIONAL_CAPTURE_RECEIPT", idempotencyKey: `${P}-receipt`, correlationKey: `${P}-receipt`,
          requestPayload: {
            queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentTransactionId: CARD_TXN_ID, paymentIntentId: CARD_INTENT_ID,
            plan: {
              target: "PRIMARY_INVOICE", invoiceId: INVOICE_ID, amountCents: recordedCents, capturedCents: CAPTURED_CENTS, date: "2026-06-20",
              legs: [{ target: "PRIMARY_INVOICE", invoiceId: INVOICE_ID, amountCents: recordedCents }],
            },
          },
        },
      });
      const { claimXeroSyncOperationToRunning } = await import("@/lib/xero-operation-claim");
      const { recordAdditionalCaptureReceipt } = await import("@/lib/additional-capture-xero-receipt");
      const claimed = await claimXeroSyncOperationToRunning(receipt.id, {
        direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", localModel: { in: ["PaymentTransaction"] },
      });
      const paid: number[] = [];
      await recordAdditionalCaptureReceipt(
        { syncOperation: claimed! },
        {
          getAuthenticatedXeroClient: async () =>
            ({
              tenantId: "tenant-5343",
              xero: { accountingApi: { getInvoice: async () => ({ body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", amountDue: recordedCents / 100, payments: [] }] } }) } },
            }) as never,
          callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
          createXeroPaymentForInvoice: async (input) => {
            paid.push((input as { amountCents: number }).amountCents);
            return `${P}-xero-payment`;
          },
          readStripeCaptureDocumentDate: async () => "2026-06-20",
        },
      );
      expect(paid).toEqual([recordedCents]);
      const { readLateCaptureXeroReceipt } = await import("@/lib/late-capture-xero-receipt");
      expect(await readLateCaptureXeroReceipt(CARD_INTENT_ID)).toMatchObject({ kind: "recorded", invoiceId: INVOICE_ID, recordedCents });
    }

    /** Stripe refunds the capture: r1 ($20) then r2 ($60), made since the cutover. */
    function refundInStripe() {
      stripeRefunds = [stripeRefund(R1, 2_000, refundCreatedSeconds), stripeRefund(R2, 6_000, refundCreatedSeconds + 60)];
    }

    /** Stripe's `charge.refunded` for the capture - the real webhook processor, Stripe listing both refunds. */
    async function deliverChargeRefunded() {
      eventSequence += 1;
      const event = {
        id: `evt_race_5343_${eventSequence}`, object: "event", type: "charge.refunded", request: null,
        data: { object: { id: CHARGE_ID, object: "charge", payment_intent: CARD_INTENT_ID, amount_refunded: 8_000, refunds: { data: stripeRefunds } } },
      } as unknown as Stripe.Event;
      const webhook = await import("@/lib/stripe-webhook-service");
      return webhook.processStripeWebhookEvent(event);
    }

    /** The ledger rows of the refunds as `charge.refunded` records them, for a note seeded before it. */
    async function refundsRecorded() {
      const { syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions");
      await syncRefundsFromStripeCharge({ paymentIntentId: CARD_INTENT_ID, stripeChargeId: CHARGE_ID, refundedAmountCents: 8_000, refunds: stripeRefunds });
    }

    /** A refund's own note row as the enqueue writes it (its key, its payload), asking `cents` - as a racing call or a release before #4383 left it. */
    async function seedOwnNote(cardRefundId: string, cents: number) {
      const { cardRefundNoteKey } = await import("@/lib/card-refund-own-note-share");
      const key = await cardRefundNoteKey(PAYMENT_ID, cardRefundId, 0, prisma);
      return prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "PENDING",
          queueType: "REFUND_CREDIT_NOTE", idempotencyKey: key, correlationKey: key,
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: cents, refundMethod: "card", paymentIntentId: CARD_INTENT_ID, cardRefundId },
        },
      });
    }

    /** Runs every queued note through the outbox worker, oldest first, against a fake Xero: what Xero was asked to raise, in cents. */
    async function drainNotes(): Promise<number[]> {
      const sent: number[] = [];
      const xero = {
        accountingApi: {
          createCreditNotes: async (_t: string, body: { creditNotes: Array<{ lineItems: Array<{ unitAmount: number }> }> }) => {
            const total = body.creditNotes[0]!.lineItems[0]!.unitAmount;
            sent.push(Math.round(total * 100));
            const noteId = `${P}-note-${sent.length}`;
            return { body: { creditNotes: [{ creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, total, remainingCredit: total, status: "AUTHORISED", payments: [] }] } };
          },
          getCreditNote: async () => ({ body: { creditNotes: [] } }),
        },
      };
      const apiClient = await import("@/lib/xero-api-client");
      const contacts = await import("@/lib/xero-contacts");
      const invoicedParty = await import("@/lib/organisation-xero-contacts");
      const invoicePayments = await import("@/lib/xero-invoice-payments");
      const spies = [
        vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero, tenantId: "tenant-5343" } as never),
        vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => call()) as never),
        vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue("contact-5343"),
        vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (opts: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
          opts.run({ contactId: opts.currentContactId })) as never),
        vi.spyOn(invoicePayments, "resolveRefundSettlement").mockResolvedValue({ kind: "unsettled", reason: P }),
      ];
      try {
        const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
        // One at a time: sends are one per payment (`assertNoRefundCreditNoteInFlight`), oldest first.
        for (let run = 0; run < 5; run += 1) {
          const pending = await prisma.xeroSyncOperation.count({ where: { localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE", status: "PENDING" } });
          if (pending === 0) break;
          await processQueuedXeroOutboxOperations({ limit: 1 });
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      return sent;
    }

    /** The card refund note rows on the payment, oldest first. */
    async function noteRows() {
      const { parsePaymentCreditNoteRetryInput } = await import("@/lib/xero-payment-credit-note-payload");
      const rows = await prisma.xeroSyncOperation.findMany({
        where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, status: true, requestPayload: true, xeroObjectId: true },
      });
      return rows.map((row) => ({ id: row.id, status: row.status, cents: parsePaymentCreditNoteRetryInput(row)?.amountCents, cardRefundId: parsePaymentCreditNoteRetryInput(row)?.cardRefundId ?? null, xeroObjectId: row.xeroObjectId }));
    }

    it("MUTATION: after the capped receipt, a $60 note queued before the cap is sent at $50 through charge.refunded, and a replay adds nothing", async () => {
      await keptCaptureRecorded();
      refundInStripe();
      await seedOwnNote(R2, 6_000);

      // The door records both refunds and asks for the capture: the $60 row already asks more than the receipt left.
      expect((await deliverChargeRefunded()).init?.status ?? 200).toBe(200);
      expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENT_ID, stripePaymentIntentId: CARD_INTENT_ID } })).toBe(2);
      expect(await drainNotes()).toEqual([5_000]);

      // Stripe sends charge.refunded again: nothing more is asked of Xero.
      expect((await deliverChargeRefunded()).init?.status ?? 200).toBe(200);
      expect(await drainNotes()).toEqual([]);
      expect((await noteRows()).filter((row) => row.xeroObjectId)).toEqual([expect.objectContaining({ cardRefundId: R2, cents: 5_000, status: "SUCCEEDED" })]);
    });

    it("charge.refunded alone, after the capped receipt: the two refunds' notes together raise $50", async () => {
      await keptCaptureRecorded();
      refundInStripe();
      expect((await deliverChargeRefunded()).init?.status ?? 200).toBe(200);
      const sent = await drainNotes();
      expect(sent.reduce((sum, cents) => sum + cents, 0)).toBe(5_000);
      expect((await deliverChargeRefunded()).init?.status ?? 200).toBe(200);
      expect(await drainNotes()).toEqual([]);
    });

    it("MUTATION: the enqueue holds a $60 ask on r2 to what the receipt left, $50", async () => {
      await keptCaptureRecorded();
      refundInStripe();
      await refundsRecorded();
      const { enqueueXeroRefundCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
      const queued = await enqueueXeroRefundCreditNoteOperation(PAYMENT_ID, 6_000, { refundMethod: "card", paymentIntentId: CARD_INTENT_ID, cardRefundId: R2 });
      expect(queued.queueOperationId).not.toBeNull();
      expect(await noteRows()).toEqual([expect.objectContaining({ cardRefundId: R2, cents: 5_000 })]);
      // With r2's $50 asked, r1's ask is held to nothing: no row.
      const second = await enqueueXeroRefundCreditNoteOperation(PAYMENT_ID, 2_000, { refundMethod: "card", paymentIntentId: CARD_INTENT_ID, cardRefundId: R1 });
      expect(second.queueOperationId).toBeNull();
    });

    it("MUTATION: two racing note calls left r2 asked $50 and r1 $20: sent oldest first, Xero gets $50 in all", async () => {
      await keptCaptureRecorded();
      refundInStripe();
      await refundsRecorded();
      await seedOwnNote(R2, 5_000);
      await seedOwnNote(R1, 2_000);
      const sent = await drainNotes();
      expect(sent).toEqual([3_000, 2_000]);
    });

    it("an uncapped receipt: each refund's note is its whole refund, as before", async () => {
      await keptCaptureRecorded(CAPTURED_CENTS);
      refundInStripe();
      expect((await deliverChargeRefunded()).init?.status ?? 200).toBe(200);
      expect((await drainNotes()).sort((a, b) => a - b)).toEqual([2_000, 6_000]);
    });
  },
);
