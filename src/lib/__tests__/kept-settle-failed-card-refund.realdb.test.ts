/**
 * Real-PostgreSQL proof that a KEPT bank-transfer settle takes a card refund
 * Stripe failed later off the refunded total it decides in its own
 * transaction (#4449 review, item 1; #4370, `INV-PAY-155`).
 *
 * A bank-transfer payment can carry a card capture an edit took; that capture
 * can be refunded, the refund given its own Xero note (#4312) and then failed
 * by Stripe. The note stays in Xero. The keep decides the payment's whole
 * refunded total from its links (`decideLinkedRefundedTotalCents`), on its
 * own locked transaction, so it must subtract that failure as the inbound
 * recount does, or a cancel queued behind it reads a net too high by it.
 *
 * Driven through the REAL writers: the `charge.refunded` sync
 * (`syncRefundsFromStripeCharge`), the failure recorder
 * (`recordRefusedCardRefund`) and the inbound settle
 * (`syncInternetBankingPaymentsForPaidInvoice`). Seeded as their writers
 * leave them: the booking, the payment with its bank receipt and the edit's
 * card capture, the runner's refund row, the invoice link and the two refund
 * notes' links. Stripe answers through the shared race double; no Stripe or
 * Xero call is made.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions; it cleans its own `race-4449f-`
 * fixtures.
 */
import type Stripe from "stripe";
import type { Invoice } from "xero-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { deleteDashboardAnswers } from "./support/booking-ledger-history";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-4449f";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const BANK_TXN_ID = `${P}-bank`;
const CARD_TXN_ID = `${P}-card`;
const OP_ID = `${P}-op`;
const INVOICE_ID = `${P}-invoice`;
const INTENT = "pi_race_4449f";
const CHARGE = "ch_race_4449f";
const CHECK_IN = new Date("2027-10-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-10-02T00:00:00.000Z");

const PAYMENT_CENTS = 30_000;
const CARD_CENTS = 10_000;
const FAILED_CENTS = 8_000;
const LATER_CENTS = 3_000;
const HALF_CENTS = 20_000;
const FAILED_REFUND = "re_race_4449f_failed";
const LATER_REFUND = "re_race_4449f_later";
const FAILED_NOTE = `${P}-cn-failed`;
const LATER_NOTE = `${P}-cn-later`;

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let syncRefundsFromStripeCharge: (typeof import("@/lib/payment-transactions"))["syncRefundsFromStripeCharge"];
let recordRefusedCardRefund: (typeof import("@/lib/card-refund-status-sync"))["recordRefusedCardRefund"];
let cardRefundOperationRefundMetadata: (typeof import("@/lib/payment-recovery-keys"))["cardRefundOperationRefundMetadata"];
let paidEffects: typeof import("@/lib/xero-inbound/invoice-paid-effects");
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];
/** When a refund was made: after both migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "a kept bank-transfer settle takes a card refund Stripe failed later off its whole refunded total - real PostgreSQL (#4449, #4370)",
  { timeout: 60_000 },
  () => {
    async function deletePaymentRows() {
      resetStripeRaceHooks();
      await deleteDashboardAnswers(prisma, [PAYMENT_ID]);
      await prisma.alertCooldown.deleteMany({ where: { key: { contains: P } } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { entityId: { in: [BOOKING_ID, PAYMENT_ID] } }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, BOOKING_ID] } } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: [PAYMENT_ID, BOOKING_ID] } }, { xeroObjectId: INVOICE_ID }] } });
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.refundRequest.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.booking.updateMany({ where: { id: BOOKING_ID }, data: { status: "CONFIRMED", totalPriceCents: PAYMENT_CENTS, finalPriceCents: PAYMENT_CENTS } });
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
    }

    async function deleteFixtures() {
      await deletePaymentRows();
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#4449 kept settle and a failed-later card refund");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      ({ syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions"));
      ({ recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync"));
      ({ cardRefundOperationRefundMetadata } = await import("@/lib/payment-recovery-keys"));
      paidEffects = await import("@/lib/xero-inbound/invoice-paid-effects");
      ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));

      // Refunds made on this install since the refund ledger and the failed-later cutoff arrived. Read, never rewritten.
      const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
        SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
      if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
        throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
      }
      refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;

      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Kept", lastName: "Failed", ageTier: "ADULT", role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4449f Lodge", slug: P } });
      await prisma.booking.create({
        data: {
          id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT,
          status: "CONFIRMED", totalPriceCents: PAYMENT_CENTS, finalPriceCents: PAYMENT_CENTS,
        },
      });
    }, 60_000);

    beforeEach(async () => {
      await deletePaymentRows();
      vi.restoreAllMocks();
      const alerts = await import("@/lib/xero-error-alert");
      vi.spyOn(alerts, "notifyXeroSyncError").mockResolvedValue(undefined as never);
      const recoveryAlert = await import("@/lib/payment-recovery-alert");
      vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(null);
    });

    afterAll(async () => {
      if (!prisma) return;
      vi.restoreAllMocks();
      await deleteFixtures();
    });

    /**
     * A $300 bank transfer, invoiced and not yet paid, with a $100 card capture
     * an edit took, and the runner's row that made an $80 refund of it.
     */
    async function seedPayment() {
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PAYMENT_CENTS, source: "INTERNET_BANKING", status: "PENDING",
          reference: "BOOKING-RACE4449F", xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-4449F",
        },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: BANK_TXN_ID, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PAYMENT_CENTS,
          status: "PENDING", reference: "BOOKING-RACE4449F", reason: "internet_banking_booking_payment",
          xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-4449F",
        },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: CARD_TXN_ID, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: INTENT,
          amountCents: CARD_CENTS, status: "SUCCEEDED", createdAt: new Date("2026-06-01T00:00:00.000Z"),
        },
      });
      await prisma.paymentRecoveryOperation.create({
        data: {
          id: OP_ID, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", bookingId: BOOKING_ID, paymentId: PAYMENT_ID,
          paymentIntentId: INTENT, amountCents: FAILED_CENTS,
          allocationPlan: [{ paymentTransactionId: CARD_TXN_ID, amountCents: FAILED_CENTS }],
          idempotencyKey: `booking_modification_refund_${P}`, attempts: 1, nextRetryAt: null,
          createdAt: new Date("2026-06-20T00:00:00.000Z"), succeededAt: new Date((refundCreatedSeconds + 30) * 1000),
        },
      });
      await prisma.xeroObjectLink.create({
        data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
      });
    }

    /** A Stripe refund as `charge.refunded` and `refund.failed` carry it; `madeBy` gives it the runner's metadata. */
    async function stripeRefund(id: string, cents: number, status: string, madeBy: string | null = OP_ID): Promise<Stripe.Refund> {
      const maker = madeBy ? await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: madeBy } }) : null;
      return {
        id, object: "refund", amount: cents, currency: "nzd", status, reason: "requested_by_customer",
        created: refundCreatedSeconds, charge: CHARGE, payment_intent: INTENT,
        metadata: maker ? cardRefundOperationRefundMetadata(maker) : {},
      } as unknown as Stripe.Refund;
    }

    const syncCharge = (refunds: Stripe.Refund[]) =>
      syncRefundsFromStripeCharge({
        paymentIntentId: INTENT,
        stripeChargeId: CHARGE,
        refundedAmountCents: refunds.filter((refund) => refund.status === "succeeded").reduce((sum, refund) => sum + refund.amount, 0),
        refunds: refunds as never,
      });

    /**
     * A card refund's own note in Xero (#4312), linked to the payment as the outbound writer links it, on a raising row
     * that names no refund. `typed`: no such row, as an officer typed it into Xero.
     */
    async function refundNote(noteId: string, cents: number, { typed = false }: { typed?: boolean } = {}) {
      if (!typed) {
        await prisma.xeroSyncOperation.create({
          data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "SUCCEEDED", localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, correlationKey: `raised-${noteId}`, idempotencyKey: `raised-${noteId}` },
        });
      }
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId,
          xeroObjectNumber: `CN-${noteId}`, role: "REFUND_CREDIT_NOTE", active: true,
          metadata: { amountCents: cents, status: "AUTHORISED", total: cents / 100 },
        },
      });
    }

    const refunded = () =>
      prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true, status: true } });

    /** Xero reports the invoice PAID with an amount paid it cannot quantify: the settle keeps the stored $300. */
    function settleKept() {
      const invoice = {
        invoiceID: INVOICE_ID,
        invoiceNumber: "INV-4449F",
        status: "PAID",
        amountPaid: "degraded",
        total: PAYMENT_CENTS / 100,
        payments: [{ paymentID: `${P}-xpay`, amount: 0, status: "AUTHORISED" }],
        creditNotes: [],
      } as unknown as Invoice;
      return paidEffects.syncInternetBankingPaymentsForPaidInvoice(invoice, [PAYMENT_ID], CLUB_FORMAT_TEST);
    }

    /** $300 by bank and $100 by card, an $80 card refund Stripe failed and a $30 one that stood, both noted, then the settle. */
    async function settledAfterAFailedRefund({ typed = false, later = true, noteCents = FAILED_CENTS } = {}) {
      await seedPayment();
      const made = await stripeRefund(FAILED_REFUND, FAILED_CENTS, "succeeded");
      await syncCharge([made]);
      await refundNote(FAILED_NOTE, noteCents, { typed });
      expect(await recordRefusedCardRefund({ ...made, status: "failed" } as Stripe.Refund)).toBe("recorded");
      await syncCharge([await stripeRefund(FAILED_REFUND, FAILED_CENTS, "failed"), ...(later ? [await stripeRefund(LATER_REFUND, LATER_CENTS, "succeeded", null)] : [])]);
      if (later) await refundNote(LATER_NOTE, LATER_CENTS);
      await settleKept();
    }

    it.each([
      ["another card", 20_000, 20_000, 15_000], ["another card", 10_000, 8_000, 5_000],
      ["a bank transfer", 20_000, 20_000, 15_000], ["a bank transfer", 10_000, 8_000, 5_000],
    ])("MUTATION (ALP-1230): beside 400 dollars by %s, a hand-made Stripe refund nobody has answered for is set aside once: charge %i, owed %i, by hand %i", async (other, first, debt, hand) => {
      const byCard = other === "another card";
      const total = 40_000 + debt;
      await seedPayment();
      const paid = first + 40_000;
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { totalPriceCents: paid, finalPriceCents: paid } });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { ...(byCard ? { source: "STRIPE", stripePaymentIntentId: "pi_other" } : {}), amountCents: paid, status: "SUCCEEDED" } });
      await prisma.paymentTransaction.update({ where: { id: BANK_TXN_ID }, data: { ...(byCard ? { source: "STRIPE", stripePaymentIntentId: "pi_other", reason: null } : {}), amountCents: 40_000, status: "SUCCEEDED" } });
      await prisma.paymentTransaction.update({ where: { id: CARD_TXN_ID }, data: { amountCents: first } });
      const raised = new Date("2026-06-20T00:00:00.000Z");
      await prisma.paymentRecoveryOperation.update({ where: { id: OP_ID }, data: { status: "FAILED", succeededAt: null, updatedAt: raised, amountCents: debt, allocationPlan: [{ paymentTransactionId: CARD_TXN_ID, amountCents: debt }] } });
      const refunds = [await stripeRefund(LATER_REFUND, hand, "succeeded", null)];
      stripeRaceHooks.listRefunds = async (intent) => refunds.filter((row) => row.payment_intent === intent);
      stripeRaceHooks.refund = async (args) => {
        const refund = { ...await stripeRefund(`re_sent_${refunds.length}`, args.amountCents, "succeeded", null), payment_intent: args.paymentIntentId, metadata: args.metadata };
        refunds.push(refund as Stripe.Refund);
        return refund;
      };
      await syncCharge(refunds);
      const { runPaymentRecoveryOperationNow } = await import("@/lib/payment-recovery");
      await prisma.paymentRecoveryOperation.update({ where: { id: OP_ID }, data: { nextRetryAt: raised } });
      expect(await runPaymentRecoveryOperationNow(OP_ID, CLUB_FORMAT_TEST)).toBe("failed");
      await prisma.paymentRecoveryOperation.update({ where: { id: OP_ID }, data: { updatedAt: raised } });
      const { credits, requests } = await cancelledInFull();
      const free = total - debt;
      const sent = byCard ? [hand, free] : [hand];
      expect(requests).toEqual([]);
      expect(credits).toEqual(byCard ? [] : [{ amountCents: free }]);
      expect(refunds.map((row) => row.amount)).toEqual(sent);
      const { answerDashboardRefund } = await import("@/lib/card-refund-dashboard-answer-officer");
      await answerDashboardRefund({ operationId: OP_ID, stripeRefundId: LATER_REFUND, actingMemberId: MEMBER_ID, expectedOwedCents: first - hand, paysNone: false });
      expect(refunds.map((row) => row.amount)).toEqual([...sent, debt - hand]);
      // Every cent but what nobody was owed: by hand, by the cancel, and the rest of the debt once the officer answers "repaid".
      expect(refunds.reduce((sum, row) => sum + row.amount, 0) + credits.reduce((sum, row) => sum + row.amountCents, 0)).toBe(total);
    });

    async function recount() {
      const { reconcilePaymentAggregates } = await import("@/lib/payment-transactions");
      await reconcilePaymentAggregates({ paymentId: PAYMENT_ID });
    }

    /** The real cancel under a 100% policy: the credit it gave, and what it holds for an officer. */
    async function cancelledInFull() {
      const cancellation = await import("@/lib/cancellation");
      vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100 }]);
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect((await cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      return {
        credits: await prisma.memberCredit.findMany({ where: { sourceBookingId: BOOKING_ID }, select: { amountCents: true } }),
        requests: await prisma.refundRequest.findMany({ where: { bookingId: BOOKING_ID }, select: { requestedAmountCents: true, status: true } }),
      };
    }

    /** The officer's "same refund" answer, through the real route. */
    async function approveHeld(cents: number) {
      const { raceSession } = await import("./support/race-session-double");
      const { NextRequest } = await import("next/server");
      const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
      const { id } = await prisma.refundRequest.findFirstOrThrow({ where: { bookingId: BOOKING_ID, status: "PENDING" } });
      raceSession.current = { user: { id: MEMBER_ID, role: "ADMIN" } } as never;
      try {
        const body = JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false });
        const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body }), { params: Promise.resolve({ id }) });
        return { http: response.status, error: ((await response.json()) as { error?: string }).error };
      } finally {
        raceSession.current = null;
      }
    }

    it("MUTATION (ALP-1230): nor does a recount or a cancel count the failed $80, whose note names no refund: $30 stays, and the cancel answers for the whole $300 left", async () => {
      await settledAfterAFailedRefund();
      await recount();
      expect((await refunded()).refundedAmountCents).toBe(LATER_CENTS);

      const { credits, requests } = await cancelledInFull();
      // $400 taken, less the $30 that went back and the $80 the failed refund's new request still owes, though its charge holds
      // only $70 of it. $30 of the rest waits for an officer: these notes name no refund, so one may be a second $30.
      expect(credits).toEqual([{ amountCents: PAYMENT_CENTS + CARD_CENTS - 2 * LATER_CENTS - FAILED_CENTS }]);
      expect(requests).toEqual([{ requestedAmountCents: LATER_CENTS, status: "PENDING" }]);
      // The approval nets the same $80, so what the cancel held is exactly what it can pay, and $400 goes back in all.
      expect(await approveHeld(LATER_CENTS)).toEqual({ http: 200, error: undefined });
      expect(await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID }, select: { amountCents: true, status: true } })).toEqual([{ amountCents: LATER_CENTS, status: "OPEN" }]);
    });

    it("MUTATION (ALP-1230): an $80 note the app never raised may be the $80 an officer sent by bank after the card refund failed, so the cancel holds it instead of paying it again", async () => {
      await settledAfterAFailedRefund({ typed: true });
      await recount();
      expect((await refunded()).refundedAmountCents).toBe(LATER_CENTS);
      const { credits, requests } = await cancelledInFull();
      expect(credits).toEqual([{ amountCents: PAYMENT_CENTS + CARD_CENTS - 2 * (LATER_CENTS + FAILED_CENTS) }]);
      expect(requests).toEqual([{ requestedAmountCents: LATER_CENTS + FAILED_CENTS, status: "PENDING" }]);
    });

    it("MUTATION (ALP-1230): with no other refund on record, the typed $80 is held all the same", async () => {
      await settledAfterAFailedRefund({ typed: true, later: false });
      await recount();
      expect((await refunded()).refundedAmountCents).toBe(0);
      const { credits, requests } = await cancelledInFull();
      // The failed $80 is queued for the card again. With the $240, and the $80 if it did go by bank, that is the $400 taken.
      expect(credits).toEqual([{ amountCents: PAYMENT_CENTS + CARD_CENTS - 2 * FAILED_CENTS }]);
      // If it never went by bank, the rest of the $300 price is still owed.
      expect(requests).toEqual([{ requestedAmountCents: 6_000, status: "PENDING" }]);
    });

    it.each([
      ["names no refund", {}, FAILED_CENTS],
      ["says it was a card refund", { refundMethod: "card" }, FAILED_CENTS],
      ["says so, and the note is for $75", { refundMethod: "card" }, 7_500],
      ["names an edit review's task too", { refundMethod: "card", reviewTaskId: "review-4449f" }, FAILED_CENTS],
    ])("MUTATION (ALP-1230): nor does the app's own queued row make it the app's note by closing against it, where the row %s", async (_name, requestPayload, noteCents) => {
      await settledAfterAFailedRefund({ typed: true, noteCents });
      await prisma.xeroSyncOperation.create({
        data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "SUCCEEDED", localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: FAILED_NOTE, correlationKey: "covered-4449f", idempotencyKey: "covered-4449f", requestPayload, responsePayload: { existingCreditNoteId: FAILED_NOTE, coveredByExistingNote: true } },
      });
      await recount();
      // Nothing proves it was sent, so late cash takes nothing off for it, and the officers are told of a doubt.
      const { readNoteOnlyRefunds } = await import("@/lib/xero-inbound/note-only-refunds");
      expect(await readNoteOnlyRefunds(prisma as never, PAYMENT_ID)).toEqual({ cents: 0, doubt: "may-be-recorded" });
      const { requests } = await cancelledInFull();
      expect(requests).toEqual([{ requestedAmountCents: LATER_CENTS + noteCents, status: "PENDING" }]);
    });

    /** ALP-1230: $200 by bank and $200 by card, both already in, for a $400 booking; the whole card payment refunded, noted, then failed by Stripe. */
    async function halfByCardRefundFailed({ note = true } = {}) {
      await seedPayment();
      const paidInFull = 2 * HALF_CENTS;
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { totalPriceCents: paidInFull, finalPriceCents: paidInFull } });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { amountCents: paidInFull, status: "SUCCEEDED" } });
      await prisma.paymentTransaction.updateMany({ where: { paymentId: PAYMENT_ID }, data: { amountCents: HALF_CENTS, status: "SUCCEEDED" } });
      await prisma.paymentRecoveryOperation.update({ where: { id: OP_ID }, data: { amountCents: HALF_CENTS, allocationPlan: [{ paymentTransactionId: CARD_TXN_ID, amountCents: HALF_CENTS }] } });
      const made = await stripeRefund(FAILED_REFUND, HALF_CENTS, "succeeded");
      await syncCharge([made]);
      if (note) await refundNote(FAILED_NOTE, HALF_CENTS);
      expect((await refunded()).refundedAmountCents).toBe(HALF_CENTS);
      expect(await recordRefusedCardRefund({ ...made, status: "failed" } as Stripe.Refund)).toBe("recorded");
    }

    /** What the card is still set to send. */
    const owedToCard = async () => {
      const { readOpenCardRefundDebt } = await import("@/lib/card-plan-held-back");
      return (await readOpenCardRefundDebt(prisma, PAYMENT_ID)).cardRefundOwedCents;
    };

    it("MUTATION (ALP-1230): the moment Stripe fails a noted card refund the total stops counting it, so a cancel straight after gives back the whole $400", async () => {
      await halfByCardRefundFailed();
      // No recount of the test's own: this is what recording the failure left behind.
      expect((await refunded()).refundedAmountCents).toBe(0);
      const { credits, requests } = await cancelledInFull();
      expect(credits).toEqual([{ amountCents: HALF_CENTS }]);
      expect(requests).toEqual([]);
      expect(await owedToCard()).toBe(HALF_CENTS);
    });

    it("MUTATION (ALP-1230): a note of another amount typed after the failure may be part of that $200 sent by bank, so the cancel holds its $130 and no more than $400 goes back unasked", async () => {
      await halfByCardRefundFailed({ note: false });
      await refundNote(LATER_NOTE, 13_000, { typed: true });
      const { credits, requests } = await cancelledInFull();
      expect(requests).toEqual([{ requestedAmountCents: 13_000, status: "PENDING" }]);
      expect(credits).toEqual([{ amountCents: HALF_CENTS - 13_000 }]);
      expect(await owedToCard() + credits[0]!.amountCents + 13_000).toBe(2 * HALF_CENTS);
    });

    it("MUTATION (ALP-1230): two $200 notes could each be the failed card refund's, so neither is taken as another refund: the officer is asked", async () => {
      await halfByCardRefundFailed();
      await refundNote(LATER_NOTE, HALF_CENTS);
      const { readNoteOnlyBesideRows } = await import("@/lib/xero-inbound/note-only-beside-rows");
      expect(await readNoteOnlyBesideRows(prisma as never, PAYMENT_ID)).toMatchObject({ provedCents: 0, heldCents: HALF_CENTS });
      const { credits, requests } = await cancelledInFull();
      expect({ credits, requests }).toEqual({ credits: [], requests: [{ requestedAmountCents: HALF_CENTS, status: "PENDING" }] });
      // Answered as no second refund, the member has the whole $400: $200 to the card and $200 by bank.
      expect(await approveHeld(HALF_CENTS)).toEqual({ http: 200, error: undefined });
      expect(await owedToCard()).toBe(HALF_CENTS);
    });

    it("MUTATION (#4449 item 1): the keep subtracts the $80 failure from the $80 and $30 notes, leaving the $30 that went back", async () => {
      await seedPayment();
      // The $80 refund made, synced and noted; then Stripe fails it, which takes the $80 back off the payment.
      const made = await stripeRefund(FAILED_REFUND, FAILED_CENTS, "succeeded");
      await syncCharge([made]);
      await refundNote(FAILED_NOTE, FAILED_CENTS);
      expect((await refunded()).refundedAmountCents).toBe(FAILED_CENTS);
      expect(await recordRefusedCardRefund({ ...made, status: "failed" } as Stripe.Refund)).toBe("recorded");
      expect((await refunded()).refundedAmountCents).toBe(0);
      // A later $30 refund from the Stripe dashboard, synced beside the failed one, and its own note.
      await syncCharge([await stripeRefund(FAILED_REFUND, FAILED_CENTS, "failed"), await stripeRefund(LATER_REFUND, LATER_CENTS, "succeeded", null)]);
      await refundNote(LATER_NOTE, LATER_CENTS);
      expect((await refunded()).refundedAmountCents).toBe(LATER_CENTS);

      await settleKept();

      // Captured at the stored figure, kept; its whole refunded total is the $30 that went back, never $110.
      const receipt = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: BANK_TXN_ID }, select: { status: true, amountCents: true } });
      expect(receipt).toEqual({ status: "SUCCEEDED", amountCents: PAYMENT_CENTS });
      expect(await refunded()).toEqual({ refundedAmountCents: LATER_CENTS, status: "PARTIALLY_REFUNDED" });
    });
  },
);
