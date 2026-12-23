/**
 * Real-PostgreSQL proof for #4051 case 1 (`INV-PAY-110`, `INV-INT-025`): a
 * late capture's card refund note that FAILED, then an officer's retry that
 * landed the note on a NEW row, counts ONCE in what Xero holds - in the
 * capture's card-note reader (`readLateCaptureCardNotesInXero`) and in the
 * payment's refund-note coverage (`readResolvedRefundCreditNoteCoverage`,
 * summed by `sumRefundCreditNoteCoverageCents`, which the enqueue and
 * execution caps read).
 *
 * The fixture is #5343's: a cancelled booking paid by Internet Banking and an
 * edit's $80 card payment captured after the cancel and kept, its receipt
 * recorded by the REAL receipt worker. Stripe refunds the capture $20; the
 * REAL `charge.refunded` door queues the card refund's own note. Xero refuses
 * it (the row is left FAILED as the outbox leaves a refused create). The
 * officer retries it through the REAL retry route; the REAL queued-retry
 * worker runs the retry against a fake Xero, and the note lands on a new row.
 *
 * Then the officer tries "Resolve by hand" on the original row through the
 * REAL resolve route, offering the retry's note. Since #4424 (`INV-INT-028`)
 * that is refused: a run of the note already raised it
 * (`findSupersedingRefundNoteRun`). So the double count is reachable only on a
 * row resolved before #4424, which named no note: that row is seeded as such
 * a resolve left it, and both readers must count the note once. Then Xero
 * voids the retry's note (case 4): both readers count the hand resolve
 * instead, whether or not the nightly cleanup has switched the link off.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-4051-`
 * fixtures. No Stripe or Xero call is made.
 */
import type Stripe from "stripe";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-4051";
const MEMBER_ID = `${P}-member`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const BANK_TXN_ID = `${P}-bank-txn`;
const CARD_TXN_ID = `${P}-card-txn`;
const TASK_ID = `${P}-late-task`;
const CARD_INTENT_ID = "pi_race_4051";
const CHARGE_ID = "ch_race_4051";
const INVOICE_ID = `${P}-invoice`;
const R1 = "re_race_4051_r1";
const CAPTURED_CENTS = 8_000;
const REFUND_CENTS = 2_000;
const RETRY_NOTE = `${P}-retry-note`;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let eventSequence = 0;
let stripeRefunds: Stripe.Refund[] = [];
let refundCreatedSeconds = 0;

(RUN ? describe : describe.skip)(
  "a late capture's retried card note counts once in what Xero holds - real PostgreSQL (#4051 case 1)",
  { timeout: 90_000 },
  () => {
    async function clearRun() {
      await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: "evt_race_4051_" } } });
      await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: "evt_race_4051_" } } });
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [PAYMENT_ID, CARD_TXN_ID, TASK_ID] } } });
      const ops = await prisma.xeroSyncOperation.findMany({ where: { localId: { in: [PAYMENT_ID, CARD_TXN_ID] } }, select: { id: true } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: [BOOKING_ID, ...ops.map((op) => op.id)] } }, { memberId: OFFICER_ID }, { entityId: { startsWith: P } }] } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, CARD_TXN_ID] } } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      stripeRefunds = [];
    }

    async function deleteFixtures() {
      await clearRun();
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Late-capture retried card note counted once (#4051)");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await deleteFixtures();
      const { CARD_REFUND_NOTE_CUTOVER_MIGRATION } = await import("@/lib/card-refund-own-note-share");
      const [marker] = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" = ${CARD_REFUND_NOTE_CUTOVER_MIGRATION}`;
      expect(marker?.finished_at).toBeInstanceOf(Date);
      refundCreatedSeconds = Math.floor(marker!.finished_at!.getTime() / 1000) + 60;
      for (const [id, role] of [[MEMBER_ID, "USER"], [OFFICER_ID, "ADMIN"]] as const) {
        await prisma.member.create({
          data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Retried", lastName: "Note", role, ageTier: "ADULT", canLogin: true },
        });
      }
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4051 Lodge", slug: P } });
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
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    }, 60_000);

    afterEach(() => {
      raceSession.current = null;
    });

    afterAll(async () => {
      resetStripeRaceHooks();
      raceSession.current = null;
      if (!prisma) return;
      await deleteFixtures();
    }, 60_000);

    /** #5343's kept late capture, its whole $80 recorded on the invoice by the real receipt worker. */
    async function keptCaptureRecorded() {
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
      const receipt = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", localModel: "PaymentTransaction", localId: CARD_TXN_ID,
          status: "PENDING", queueType: "ADDITIONAL_CAPTURE_RECEIPT", idempotencyKey: `${P}-receipt`, correlationKey: `${P}-receipt`,
          requestPayload: {
            queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentTransactionId: CARD_TXN_ID, paymentIntentId: CARD_INTENT_ID,
            plan: {
              target: "PRIMARY_INVOICE", invoiceId: INVOICE_ID, amountCents: CAPTURED_CENTS, capturedCents: CAPTURED_CENTS, date: "2026-06-20",
              legs: [{ target: "PRIMARY_INVOICE", invoiceId: INVOICE_ID, amountCents: CAPTURED_CENTS }],
            },
          },
        },
      });
      const { claimXeroSyncOperationToRunning } = await import("@/lib/xero-operation-claim");
      const { recordAdditionalCaptureReceipt } = await import("@/lib/additional-capture-xero-receipt");
      const claimed = await claimXeroSyncOperationToRunning(receipt.id, {
        direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", localModel: { in: ["PaymentTransaction"] },
      });
      await recordAdditionalCaptureReceipt(
        { syncOperation: claimed! },
        {
          getAuthenticatedXeroClient: async () =>
            ({
              tenantId: "tenant-4051",
              xero: { accountingApi: { getInvoice: async () => ({ body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", amountDue: CAPTURED_CENTS / 100, payments: [] }] } }) } },
            }) as never,
          callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
          createXeroPaymentForInvoice: async () => `${P}-xero-payment`,
          readStripeCaptureDocumentDate: async () => "2026-06-20",
        },
      );
      const { readLateCaptureXeroReceipt } = await import("@/lib/late-capture-xero-receipt");
      expect(await readLateCaptureXeroReceipt(CARD_INTENT_ID)).toMatchObject({ kind: "recorded", invoiceId: INVOICE_ID });
    }

    /** Stripe refunds the capture $20; the real `charge.refunded` door records it and queues its note. */
    async function refundQueuesNote(): Promise<string> {
      stripeRefunds = [
        {
          id: R1, object: "refund", amount: REFUND_CENTS, currency: "nzd", status: "succeeded", reason: "requested_by_customer", created: refundCreatedSeconds,
          charge: CHARGE_ID, payment_intent: CARD_INTENT_ID, metadata: {},
        } as unknown as Stripe.Refund,
      ];
      eventSequence += 1;
      const event = {
        id: `evt_race_4051_${eventSequence}`, object: "event", type: "charge.refunded", request: null,
        data: { object: { id: CHARGE_ID, object: "charge", payment_intent: CARD_INTENT_ID, amount_refunded: REFUND_CENTS, refunds: { data: stripeRefunds } } },
      } as unknown as Stripe.Event;
      const webhook = await import("@/lib/stripe-webhook-service");
      expect((await webhook.processStripeWebhookEvent(event)).init?.status ?? 200).toBe(200);
      const queued = await prisma.xeroSyncOperation.findMany({
        where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE", status: "PENDING" },
        select: { id: true, requestPayload: true },
      });
      expect(queued).toEqual([expect.objectContaining({ requestPayload: expect.objectContaining({ paymentIntentId: CARD_INTENT_ID }) })]);
      return queued[0]!.id;
    }

    /** Swap in a fake Xero (no provider call) for the length of `run`. */
    async function withFakeXero<T>(run: () => Promise<T>): Promise<T> {
      const accountingApi = {
        createCreditNotes: async (_t: string, body: { creditNotes: Array<{ lineItems: Array<{ unitAmount: number }> }> }) => {
          const total = body.creditNotes[0]!.lineItems[0]!.unitAmount;
          return { body: { creditNotes: [{ creditNoteID: RETRY_NOTE, creditNoteNumber: `CN-${RETRY_NOTE}`, total, remainingCredit: total, status: "AUTHORISED", payments: [] }] } };
        },
        getCreditNote: async () => ({
          body: { creditNotes: [{ creditNoteID: RETRY_NOTE, creditNoteNumber: `CN-${RETRY_NOTE}`, status: "AUTHORISED", total: REFUND_CENTS / 100, appliedAmount: 0, remainingCredit: REFUND_CENTS / 100, allocations: [], payments: [] }] },
        }),
        getCreditNotes: async () => ({
          body: { creditNotes: [{ creditNoteID: RETRY_NOTE, creditNoteNumber: `CN-${RETRY_NOTE}`, status: "AUTHORISED", type: "ACCRECCREDIT", total: REFUND_CENTS / 100, contact: { contactID: "contact-4051" }, allocations: [] }] },
        }),
        getInvoice: async () => ({ body: { invoices: [{ contact: { contactID: "contact-4051" } }] } }),
      };
      const apiClient = await import("@/lib/xero-api-client");
      const contacts = await import("@/lib/xero-contacts");
      const invoicedParty = await import("@/lib/organisation-xero-contacts");
      const invoicePayments = await import("@/lib/xero-invoice-payments");
      const spies = [
        vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi }, tenantId: "tenant-4051" } as never),
        vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => call()) as never),
        vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue("contact-4051"),
        vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (opts: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
          opts.run({ contactId: opts.currentContactId })) as never),
        vi.spyOn(invoicePayments, "resolveRefundSettlement").mockResolvedValue({ kind: "unsettled", reason: P }),
      ];
      try {
        return await run();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    /** The officer's Retry through the real route; the queued retry it schedules runs here, against the fake Xero. */
    async function retryThroughRoute(rowId: string) {
      const scheduler = await import("@/lib/schedule-after-response");
      const scheduled: Array<() => Promise<void>> = [];
      const spy = vi.spyOn(scheduler, "scheduleAfterResponse").mockImplementation((task) => {
        scheduled.push(task);
      });
      try {
        const { POST } = await import("@/app/api/admin/xero/operations/[id]/retry/route");
        const response = await POST(new NextRequest(`http://localhost/api/admin/xero/operations/${rowId}/retry`, { method: "POST" }), {
          params: Promise.resolve({ id: rowId }),
        });
        expect(response.status).toBe(202);
      } finally {
        spy.mockRestore();
      }
      expect(scheduled).toHaveLength(1);
      await withFakeXero(() => scheduled[0]!());
    }

    /** The officer's "Resolve by hand" on `rowId` offering the retry's note, through the real route. */
    async function resolveThroughRoute(rowId: string) {
      const { POST } = await import("@/app/api/admin/xero/operations/[id]/resolve/route");
      return withFakeXero(() =>
        POST(
          new NextRequest(`http://localhost/api/admin/xero/operations/${rowId}/resolve`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reason: "Made the note by hand in Xero", creditNoteNumber: `CN-${RETRY_NOTE}` }),
          }),
          { params: Promise.resolve({ id: rowId }) },
        ),
      );
    }

    /** What Xero holds of the capture's card notes, and the payment's refund-note coverage. */
    async function counted() {
      const { readLateCaptureCardNotesInXero } = await import("@/lib/late-capture-card-notes-in-xero");
      const fences = await import("@/lib/xero-resolved-in-xero-fences");
      const resolved = await fences.readResolvedRefundCreditNoteCoverage(PAYMENT_ID);
      return {
        cardNotesInXeroCents: (await readLateCaptureCardNotesInXero(PAYMENT_ID, CARD_INTENT_ID)).inXeroCents,
        coverageCents: await fences.sumRefundCreditNoteCoverageCents(PAYMENT_ID, resolved),
      };
    }

    it("MUTATION: a failed card note retried through the route lands once; #4424 refuses resolving the original, and one resolved before #4424 still counts the note once", async () => {
      await keptCaptureRecorded();
      const originalId = await refundQueuesNote();
      // As the outbox leaves a create Xero refused: FAILED, no note.
      await prisma.xeroSyncOperation.update({
        where: { id: originalId },
        data: { status: "FAILED", lastErrorCode: "400", lastErrorMessage: "Xero refused the credit note", completedAt: new Date() },
      });
      expect(await counted()).toEqual({ cardNotesInXeroCents: 0, coverageCents: 0 });

      await retryThroughRoute(originalId);
      const retries = await prisma.xeroSyncOperation.findMany({
        where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE", id: { not: originalId } },
        select: { id: true, status: true, xeroObjectId: true, requestPayload: true },
      });
      expect(retries).toEqual([
        expect.objectContaining({ status: "SUCCEEDED", xeroObjectId: RETRY_NOTE, requestPayload: expect.objectContaining({ retryOfOperationId: originalId }) }),
      ]);
      expect((await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: originalId } })).status).toBe("FAILED");
      expect(await counted()).toEqual({ cardNotesInXeroCents: REFUND_CENTS, coverageCents: REFUND_CENTS });

      // #4424 (`INV-INT-028`): a run of the note already raised it, so the resolve is refused and writes nothing.
      const response = await resolveThroughRoute(originalId);
      expect(response.status).toBe(409);
      const { RESOLVE_NOTE_SUPERSEDED_MESSAGE } = await import("@/lib/bank-refund-void-follow-up-copy");
      expect((await response.json()).error).toBe(RESOLVE_NOTE_SUPERSEDED_MESSAGE);
      expect((await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: originalId } })).manuallyResolvedAt).toBeNull();
      expect(await counted()).toEqual({ cardNotesInXeroCents: REFUND_CENTS, coverageCents: REFUND_CENTS });

      // A resolve made before #4424 named no note: the row as it left it.
      await prisma.xeroSyncOperation.update({
        where: { id: originalId },
        data: { manuallyResolvedAt: new Date(), manuallyResolvedReason: "Made the note by hand in Xero", manuallyResolvedById: OFFICER_ID },
      });
      // The original and its retry are one note: $20 in Xero, never $40.
      expect(await counted()).toEqual({ cardNotesInXeroCents: REFUND_CENTS, coverageCents: REFUND_CENTS });

      // #4051 review (money F1): Xero voids the retry's note. Its link records the void while still
      // active (the nightly cleanup has yet to switch it off), then switched off: in both states the
      // note counts nothing and the original's hand resolve counts its $20, in both readers alike.
      const retryLink = { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: RETRY_NOTE, role: "REFUND_CREDIT_NOTE" };
      const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: retryLink, select: { id: true, metadata: true, active: true } });
      expect(link.active).toBe(true);
      await prisma.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...(link.metadata as Record<string, unknown>), status: "VOIDED" } } });
      expect(await counted()).toEqual({ cardNotesInXeroCents: REFUND_CENTS, coverageCents: REFUND_CENTS });
      await prisma.xeroObjectLink.update({ where: { id: link.id }, data: { active: false } });
      expect(await counted()).toEqual({ cardNotesInXeroCents: REFUND_CENTS, coverageCents: REFUND_CENTS });
    });
  },
);
