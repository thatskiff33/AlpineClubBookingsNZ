/**
 * Real-PostgreSQL proof of #4322 (`INV-PAY-110`): a refund of card money the
 * booking's Xero invoice never received raises no refund credit note against
 * that invoice, at the `charge.refunded` webhook and at the nightly self-heal.
 *
 * The invoice is raised by the real `createXeroInvoiceForBooking` on the Xero
 * test transport (`XeroFake`, #4460), so the list of captures its payment
 * recorded (`paymentIntentIdsRecordedAtLink`, `INV-PAY-139`) is the one the
 * real link save stores. Captures settle through `processStripeWebhookEvent`,
 * an officer's dashboard refund arrives as `charge.refunded` through the same
 * processor, the automatic duplicate refund is the real duplicate-capture
 * guard's, the superseded intent goes through the real cancel enqueue and
 * hand-off, the cancellation is the real `cancelBooking`, and the nightly pass
 * is the real `reconcileCreditBalances`.
 *
 * Fixture writes are the booking and its minted PENDING intent rows; clearing
 * the settler record for a booking paid before it existed (the kept duplicate,
 * as `completed-redelivery.realdb.test.ts` does); backdating a payment past
 * the self-heal's 24-hour grace; and, for the veto controls only, a capture
 * receipt link, a credit-release link and an invoice record stripped of its
 * list (one written before the list existed).
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL of the race harness (#1881) and owns its `race-4322-`
 * fixtures. No Stripe call is made: refunds go to the shared `@/lib/stripe`
 * double.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stripe } from "stripe";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { PRIMARY_INVOICE_FEE_AT_LINK_KEY } from "@/lib/xero-primary-invoice-fee-at-link";
import { XeroFake } from "@/test/providers/xero-fake";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-4322";
const MEMBER_ID = `${P}-member`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const ROOM_ID = `${P}-room`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const PRICE_CENTS = 20_000;
// A stay after the frozen today (2026-07-01), so the booking can still be cancelled.
const NIGHT_1 = new Date("2026-09-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-09-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-09-12T00:00:00.000Z");
const MINTED_AT = new Date("2026-06-10T00:00:00.000Z");
const MINTED_LATER = new Date("2026-06-10T00:05:00.000Z");

/** The capture that settles the booking and a second tab's capture, in mint order. */
const SETTLING = "pi_race_4322_settling";
const OTHER = "pi_race_4322_other";
const SKIPPED_ENTRY = "booking.payment.unreceived_capture_refunded";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)(
  "a refund of card money the Xero invoice never received raises no refund credit note - real PostgreSQL (#4322)",
  { timeout: 120_000 },
  () => {
    let fake: XeroFake;
    let webhookEventSequence = 0;
    const pendingAuditWrites = new Set<Promise<unknown>>();
    let restoreAuditCreate: (() => void) | undefined;

    /** `logAudit` returns before its insert settles: await every insert this suite's booking owns. */
    async function drainAuditWrites() {
      while (pendingAuditWrites.size > 0) {
        const writes = [...pendingAuditWrites];
        await Promise.allSettled(writes);
        for (const write of writes) pendingAuditWrites.delete(write);
      }
    }

    async function deleteBookingRows() {
      await drainAuditWrites();
      await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: "evt_race_4322_" } } });
      await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: "evt_race_4322_" } } });
      await prisma.alertCooldown.deleteMany({ where: { key: { contains: P } } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: [BOOKING_ID, PAYMENT_ID] } }, { memberId: MEMBER_ID }, { subjectMemberId: MEMBER_ID }] } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      const transactionIds = (await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, select: { id: true } })).map((row) => row.id);
      const localIds = [PAYMENT_ID, BOOKING_ID, MEMBER_ID, ...transactionIds];
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: localIds } } });
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      // #5535: a listed dashboard refund leaves an answer row, RESTRICT onto the payment and charge.
      await prisma.cardRefundDashboardAnswer.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      // Each case has its own Xero: the member's contact in the last one is not in the next.
      await prisma.member.updateMany({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
    }

    async function deleteFixtures() {
      await deleteBookingRows();
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeBed.deleteMany({ where: { roomId: ROOM_ID } });
      await prisma.lodgeRoom.deleteMany({ where: { id: ROOM_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    /** The booking, and its payment by card (both tabs' intents minted) or by bank transfer (the stale card tab's intent minted). */
    async function seedBooking(source: "STRIPE" | "INTERNET_BANKING") {
      await prisma.booking.create({
        // Admitted by an officer over capacity (#1771), so the settle's capacity
        // check passes on a lodge this suite gives no capacity setting.
        data: {
          id: BOOKING_ID,
          memberId: MEMBER_ID,
          lodgeId: LODGE_ID,
          checkIn: NIGHT_1,
          checkOut: CHECK_OUT,
          status: "PAYMENT_PENDING",
          totalPriceCents: PRICE_CENTS,
          finalPriceCents: PRICE_CENTS,
          capacityOverriddenAt: new Date("2026-06-01T00:00:00.000Z"),
          capacityOverriddenByMemberId: OFFICER_ID,
        },
      });
      for (const guest of ["g1", "g2"]) {
        await prisma.bookingGuest.create({
          data: {
            id: `${BOOKING_ID}-${guest}`,
            bookingId: BOOKING_ID,
            firstName: "Never",
            lastName: guest,
            ageTier: "ADULT",
            isMember: true,
            stayStart: NIGHT_1,
            stayEnd: CHECK_OUT,
            priceCents: PRICE_CENTS / 2,
            nights: {
              create: [
                { stayDate: NIGHT_1, priceCents: PRICE_CENTS / 4, priceSource: "SOLD" },
                { stayDate: NIGHT_2, priceCents: PRICE_CENTS / 4, priceSource: "SOLD" },
              ],
            },
          },
        });
      }
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: PRICE_CENTS,
          source,
          status: "PENDING",
          ...(source === "STRIPE" ? { stripePaymentIntentId: OTHER } : {}),
        },
      });
      // Each card tab minted its intent, so each has its PENDING row, in mint order.
      const minted = source === "STRIPE" ? [[SETTLING, MINTED_AT], [OTHER, MINTED_LATER]] as const : [[OTHER, MINTED_AT]] as const;
      for (const [paymentIntentId, createdAt] of minted) {
        await prisma.paymentTransaction.create({
          data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: paymentIntentId, amountCents: PRICE_CENTS, status: "PENDING", createdAt },
        });
      }
      if (source === "INTERNET_BANKING") {
        // The switch to bank transfer minted the newest PRIMARY row: the payment's source follows it.
        await prisma.paymentTransaction.create({
          data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PRICE_CENTS, status: "PENDING", createdAt: MINTED_LATER },
        });
      }
    }

    /** Stripe makes every refund it is asked for, recording the intents asked. */
    function stripeMakesRefunds(): Array<{ intent: string; refund: Stripe.Refund }> {
      const made: Array<{ intent: string; refund: Stripe.Refund }> = [];
      stripeRaceHooks.refund = async (args) => {
        const refund = {
          id: `re_race_4322_${made.length + 1}`,
          object: "refund",
          amount: args.amountCents,
          currency: "nzd",
          status: "succeeded",
          reason: "requested_by_customer",
          created: Math.floor(Date.UTC(2026, 6, 1) / 1000),
          charge: `ch_race_4322_${args.paymentIntentId}`,
          payment_intent: args.paymentIntentId,
          metadata: args.metadata ?? {},
        } as unknown as Stripe.Refund;
        made.push({ intent: args.paymentIntentId, refund });
        return refund;
      };
      return made;
    }

    /** Stripe's `payment_intent.succeeded` for one intent, through the real webhook processor. */
    async function captureArrives(paymentIntentId: string) {
      webhookEventSequence += 1;
      const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service");
      return processStripeWebhookEvent({
        id: `evt_race_4322_${webhookEventSequence}`,
        object: "event",
        type: "payment_intent.succeeded",
        request: null,
        data: {
          object: {
            id: paymentIntentId,
            object: "payment_intent",
            amount: PRICE_CENTS,
            currency: "nzd",
            status: "succeeded",
            payment_method: "pm_race_4322",
            metadata: { bookingId: BOOKING_ID },
            latest_charge: null,
            cancellation_reason: null,
            last_payment_error: null,
          },
        },
      } as unknown as Stripe.Event);
    }

    /** A refund as Stripe lists it: an officer's in the dashboard carries no metadata. */
    function stripeRefund(paymentIntentId: string, amountCents = PRICE_CENTS, id = `re_race_4322_dashboard_${paymentIntentId}`): Stripe.Refund {
      return {
        id,
        object: "refund",
        amount: amountCents,
        currency: "nzd",
        status: "succeeded",
        reason: "requested_by_customer",
        created: Math.floor(Date.UTC(2026, 6, 1) / 1000),
        charge: `ch_race_4322_${paymentIntentId}`,
        payment_intent: paymentIntentId,
        metadata: {},
      } as unknown as Stripe.Refund;
    }

    /** Stripe's `charge.refunded` for one capture's refunds, through the real webhook processor; a fresh event id each time. */
    async function chargeRefundedInStripe(paymentIntentId: string, refunds: Stripe.Refund[] = [stripeRefund(paymentIntentId)]) {
      webhookEventSequence += 1;
      stripeRaceHooks.listChargeRefunds = async () => refunds;
      const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service");
      const delivered = await processStripeWebhookEvent({
        id: `evt_race_4322_${webhookEventSequence}`,
        object: "event",
        type: "charge.refunded",
        request: null,
        data: {
          object: {
            id: `ch_race_4322_${paymentIntentId}`,
            object: "charge",
            payment_intent: paymentIntentId,
            amount: PRICE_CENTS,
            amount_refunded: refunds.reduce((sum, refund) => sum + refund.amount, 0),
            refunds: { data: refunds },
          },
        },
      } as unknown as Stripe.Event);
      expect(delivered.init?.status ?? 200, JSON.stringify(delivered.body)).toBe(200);
    }

    /** The card settles the booking through the webhook. */
    async function settleByCard() {
      const delivered = await captureArrives(SETTLING);
      expect(delivered.init?.status ?? 200, JSON.stringify(delivered.body)).toBe(200);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("PAID");
    }

    /** The real primary invoice create, on the Xero fake; answers the captures its link stored as recorded. */
    async function raiseInvoice(): Promise<string[] | undefined> {
      const { createXeroInvoiceForBooking } = await import("@/lib/xero-booking-invoices");
      const invoiceId = await createXeroInvoiceForBooking(BOOKING_ID);
      expect(invoiceId, "the production push raised no invoice").toBeTruthy();
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId).toBe(invoiceId);
      const { readPrimaryInvoiceFeeAtLink } = await import("@/lib/xero-primary-invoice-gap-anchors");
      const stored = await readPrimaryInvoiceFeeAtLink(BOOKING_ID, invoiceId!);
      return stored?.atLink.paymentIntentIdsRecordedAtLink ? [...stored.atLink.paymentIntentIdsRecordedAtLink] : undefined;
    }

    /** A booking paid before #4211 (or by the draining colour): no record of its settler, so a second capture is kept. */
    async function clearRecordedSettler() {
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { settledByTransactionId: null } });
    }

    /** The second tab's capture arrives on a booking with no settler record: kept, never refunded automatically. */
    async function keptDuplicateArrives() {
      await clearRecordedSettler();
      const delivered = await captureArrives(OTHER);
      expect(delivered.init?.status ?? 200, JSON.stringify(delivered.body)).toBe(200);
      expect(await captureRow(OTHER)).toMatchObject({ kind: "PRIMARY", status: "SUCCEEDED", refundedAmountCents: 0 });
    }

    const captureRow = (paymentIntentId: string) =>
      prisma.paymentTransaction.findUniqueOrThrow({
        where: { stripePaymentIntentId: paymentIntentId },
        select: { id: true, kind: true, status: true, refundedAmountCents: true },
      });

    /** The refund credit notes queued for the payment - the refund-note queue only. */
    const refundNotesQueued = () =>
      prisma.xeroSyncOperation.findMany({
        where: { localId: PAYMENT_ID, queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE },
        orderBy: { createdAt: "asc" },
        select: { status: true, requestPayload: true },
      });

    /** One refund note is queued, and the payment's notes cover these cents by the one production sum. */
    async function expectOneRefundNoteOf(cents: number) {
      expect(await refundNotesQueued(), "one refund credit note is queued").toHaveLength(1);
      const { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } = await import("@/lib/xero-resolved-in-xero-fences");
      expect(await sumRefundCreditNoteCoverageCents(PAYMENT_ID, await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, prisma), prisma)).toBe(cents);
    }

    /** The entries naming a refund no note was queued for. */
    async function skippedEntries() {
      await drainAuditWrites();
      const rows = await prisma.auditLog.findMany({
        where: { targetId: BOOKING_ID, action: SKIPPED_ENTRY },
        orderBy: { createdAt: "asc" },
        select: { category: true, severity: true, details: true },
      });
      return rows.map((row) => ({ category: row.category, severity: row.severity, ...(JSON.parse(String(row.details)) as Record<string, unknown>) }));
    }

    /** No refund note, and nothing recorded as exported for one (#4525): no manifest or coverage of a refund note. */
    async function expectNoRefundNote() {
      expect(await refundNotesQueued(), "no refund credit note is queued").toEqual([]);
      expect(
        await prisma.memberMoneyExportManifest.findMany({
          where: { bookingId: BOOKING_ID, documentRole: { in: ["REFUND_NOTE", "REFUND_NOTE_PAYMENT"] } },
          select: { documentRole: true, coverage: { select: { id: true } } },
        }),
        "no refund-note manifest or coverage",
      ).toEqual([]);
      expect(fake.snapshot().creditNotes, "nothing reached Xero").toEqual([]);
    }

    /** The payment's refund is older than the self-heal's 24-hour grace, then the real nightly pass runs. */
    async function nightlySelfHeal() {
      await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = '2020-01-01T00:00:00Z' WHERE "id" = ${PAYMENT_ID}`;
      const { reconcileCreditBalances } = await import("@/lib/cron-credit-reconciliation");
      return reconcileCreditBalances();
    }

    /** What the refund-note readers say the payment's notes may answer. */
    async function eligibleCash() {
      const { resolveRefundNoteEligibleCash } = await import("@/lib/refund-note-eligible-cash");
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true } });
      const { evidence, ...figures } = await resolveRefundNoteEligibleCash(payment);
      return { cashRefundCents: evidence.cashRefundCents, ...figures };
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "unreceived capture refund note proof");
      process.env.DATABASE_URL = RACE_DB_URL;
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      role = declareEnvironmentRoleForSuite("non-production");
      ({ prisma } = await import("@/lib/prisma"));
      xeroOverride = await import("@/lib/xero-test-client-override");
      ({ xeroTransport } = await import("@/test/providers/xero-transport"));
      const createAudit = prisma.auditLog.create.bind(prisma.auditLog);
      const auditCreate = vi.spyOn(prisma.auditLog, "create").mockImplementation((args) => {
        if (args.data.targetId !== BOOKING_ID) return createAudit(args);
        const write = (async () => createAudit(args))();
        pendingAuditWrites.add(write);
        // These audit calls are awaited, never passed to a Prisma transaction.
        return write as ReturnType<typeof createAudit>;
      });
      restoreAuditCreate = () => auditCreate.mockRestore();
      await deleteFixtures();
      for (const id of [MEMBER_ID, OFFICER_ID]) {
        await prisma.member.create({
          data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Never", lastName: "Received", ageTier: "ADULT" },
        });
      }
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4322 Lodge", slug: P } });
      await prisma.lodgeRoom.create({ data: { id: ROOM_ID, lodgeId: LODGE_ID, name: "Race 4322 Room" } });
      await prisma.lodgeBed.createMany({
        data: Array.from({ length: 4 }, (_, index) => ({ id: `${P}-bed-${index}`, roomId: ROOM_ID, name: `Bed ${index}`, bedType: "SINGLE" as const })),
      });
      // A cancellation hands the whole booking back, whenever it is made.
      await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
    }, 120_000);

    beforeEach(async () => {
      resetStripeRaceHooks();
      await deleteBookingRows();
      fake = new XeroFake(`${P}-`);
      xeroOverride.setXeroClientForTests(xeroTransport(fake));
    });

    afterEach(() => {
      resetStripeRaceHooks();
    });

    afterAll(async () => {
      resetStripeRaceHooks();
      try {
        if (!prisma) return;
        await deleteFixtures();
      } finally {
        restoreAuditCreate?.();
        xeroOverride?.resetXeroClientForTests();
        role?.restore();
      }
    }, 120_000);

    describe("card money the invoice never received", () => {
      it("(a) a stray extra capture the app never recorded as paid, refunded in the Stripe dashboard: the refund is recorded, no note is queued and an entry names it; a replay changes nothing", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        expect(await raiseInvoice(), "the invoice's payment recorded the settling capture only").toEqual([SETTLING]);

        // The second tab's card was charged too; its success notice never reached the app.
        await chargeRefundedInStripe(OTHER);

        expect(await captureRow(OTHER)).toMatchObject({ refundedAmountCents: PRICE_CENTS });
        await expectNoRefundNote();
        expect(await skippedEntries()).toEqual([
          {
            category: "payment",
            severity: "important",
            paymentIntentId: OTHER,
            refundIds: [`re_race_4322_dashboard_${OTHER}`],
            refundedCents: PRICE_CENTS,
            reason: "not-on-invoice",
            creditNoteQueued: false,
          },
        ]);
        expect(await eligibleCash()).toEqual({
          cashRefundCents: PRICE_CENTS,
          lateCaptureExcludedCents: 0,
          lateCaptureEligibleCents: 0,
          neverReceivedExcludedCents: PRICE_CENTS,
          neverReceivedPaymentIntentIds: [OTHER],
          eligibleCashCents: 0,
        });

        // Stripe redelivers the same refund: nothing new is counted, queued or written.
        await chargeRefundedInStripe(OTHER);
        await expectNoRefundNote();
        expect(await skippedEntries()).toHaveLength(1);
      });

      it("(b) a kept duplicate refunded in the Stripe dashboard: no note, and the settling capture's later refund still gets its own", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        await keptDuplicateArrives();

        await chargeRefundedInStripe(OTHER);

        expect(await captureRow(OTHER)).toMatchObject({ status: "REFUNDED", refundedAmountCents: PRICE_CENTS });
        await expectNoRefundNote();
        expect(await skippedEntries()).toMatchObject([{ paymentIntentId: OTHER, refundedCents: PRICE_CENTS, reason: "not-on-invoice", creditNoteQueued: false }]);

        // The capture the invoice did receive is refunded next: that refund is the invoice's.
        await chargeRefundedInStripe(SETTLING);
        await expectOneRefundNoteOf(PRICE_CENTS);
        expect(await skippedEntries()).toHaveLength(1);
        expect(await eligibleCash()).toMatchObject({ cashRefundCents: 2 * PRICE_CENTS, neverReceivedExcludedCents: PRICE_CENTS, eligibleCashCents: PRICE_CENTS });
      });

      it("(c) an automatic duplicate refund whose answer was lost, recorded first by Stripe's refund notice: no note", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        // Stripe makes the duplicate's refund, and the answer never reaches the app.
        let made: Stripe.Refund | undefined;
        stripeRaceHooks.refund = async (args) => {
          made = { ...stripeRefund(args.paymentIntentId, args.amountCents, "re_race_4322_lost_answer"), metadata: args.metadata ?? {} } as Stripe.Refund;
          throw new Error("The connection to Stripe dropped after the refund was made");
        };
        await captureArrives(OTHER);
        expect(made, "the duplicate-capture guard asked Stripe for the refund").toBeDefined();
        expect(
          await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID }, select: { idempotencyKey: true } }),
          "the duplicate's refund is owned, whatever became of the call",
        ).toEqual([{ idempotencyKey: `duplicate_capture_${BOOKING_ID}_${OTHER}` }]);
        expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENT_ID } }), "nothing recorded yet").toBe(0);

        await chargeRefundedInStripe(OTHER, [made!]);

        expect(await captureRow(OTHER)).toMatchObject({ refundedAmountCents: PRICE_CENTS });
        await expectNoRefundNote();
        expect(await skippedEntries()).toMatchObject([{ paymentIntentId: OTHER, refundIds: ["re_race_4322_lost_answer"], reason: "duplicate-refund", creditNoteQueued: false }]);
      });

      it("(d) a superseded card intent's refund on a bank-transfer booking, recorded first by Stripe's refund notice: no note", async () => {
        await seedBooking("INTERNET_BANKING");
        expect(await raiseInvoice(), "a bank transfer's invoice records no card capture").toEqual([]);
        // The member chose bank transfer with a card tab still open: the switch queued the cancel of its intent.
        const recovery = await import("@/lib/payment-recovery");
        const stale = await captureRow(OTHER);
        await recovery.enqueuePaymentIntentCancellationRecovery({
          bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentTransactionId: stale.id, paymentIntentId: OTHER, amountCents: PRICE_CENTS,
        });
        // The card captured anyway: the webhook's door hands it to its refund.
        expect(
          await recovery.queueSupersededPaymentIntentRefundRecovery({ id: OTHER, amount: PRICE_CENTS, payment_method: null, created: Math.floor(Date.UTC(2026, 5, 30) / 1000) }),
        ).toBe(true);
        expect(
          (await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { createdAt: "asc" }, select: { type: true } })).map((row) => row.type).sort(),
        ).toEqual(["CANCEL_PAYMENT_INTENT", "REFUND_SUPERSEDED_PAYMENT"]);

        // Stripe's notice of that refund is recorded before the refund's own row closes.
        await chargeRefundedInStripe(OTHER);

        expect(await captureRow(OTHER)).toMatchObject({ refundedAmountCents: PRICE_CENTS });
        await expectNoRefundNote();
        expect(await skippedEntries()).toMatchObject([{ paymentIntentId: OTHER, refundedCents: PRICE_CENTS, reason: "superseded-on-bank-transfer", creditNoteQueued: false }]);
      });

      it("(e) the nightly self-heal raises no note for the automatic duplicate refund, a day later or ever", async () => {
        await seedBooking("STRIPE");
        const made = stripeMakesRefunds();
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        // The duplicate-capture guard refunds the second capture and records the refund itself.
        await captureArrives(OTHER);
        expect(made.map((refund) => refund.intent)).toEqual([OTHER]);
        expect(await captureRow(OTHER)).toMatchObject({ status: "REFUNDED", refundedAmountCents: PRICE_CENTS });
        await expectNoRefundNote();

        await nightlySelfHeal();

        await expectNoRefundNote();
        expect(await eligibleCash()).toEqual({
          cashRefundCents: PRICE_CENTS,
          lateCaptureExcludedCents: 0,
          lateCaptureEligibleCents: 0,
          neverReceivedExcludedCents: PRICE_CENTS,
          neverReceivedPaymentIntentIds: [OTHER],
          eligibleCashCents: 0,
        });
        const { getRefundsMissingXeroCreditNotes } = await import("@/lib/xero-admin-health");
        expect((await getRefundsMissingXeroCreditNotes({ limit: 50 })).payments.filter((row) => row.paymentId === PAYMENT_ID)).toEqual([]);
      });

      it("(e) then a 6,000 refund of the settling capture whose payment-wide note Stripe fails later: the note reads as a failed refund's, never the duplicate's", async () => {
        await seedBooking("STRIPE");
        stripeMakesRefunds();
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        const { readPrimaryInvoiceFeeAtLink } = await import("@/lib/xero-primary-invoice-gap-anchors");
        const invoiceId = (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId!;
        expect(
          (await readPrimaryInvoiceFeeAtLink(BOOKING_ID, invoiceId))?.atLink.paymentIntentIdsRefundedAtBuild,
          "a new link stores the list even with nothing refunded in full",
        ).toEqual([]);
        await captureArrives(OTHER);
        await expectNoRefundNote();

        // Weeks later an officer refunds 6,000 of the settling capture: a card payment's note is payment-wide.
        await chargeRefundedInStripe(SETTLING, [stripeRefund(SETTLING, 6000, "re_race_4322_partial")]);
        await expectOneRefundNoteOf(6000);
        const [note] = await refundNotesQueued();
        expect(note!.requestPayload, "sized against cash that leaves the duplicate out, and says so").toMatchObject({ neverReceivedExcludedAtSizing: true });
        expect(note!.requestPayload).not.toHaveProperty("cardRefundId");

        // Stripe fails that refund later: the note's 6,000 is cover above cash a "Paid another way" close reverses.
        await prisma.paymentRefund.updateMany({ where: { paymentId: PAYMENT_ID, stripeRefundId: "re_race_4322_partial" }, data: { status: "failed" } });
        const { readRefundNoteCoverageAboveCashCents } = await import("@/lib/refund-note-coverage-above-cash");
        const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true } });
        expect(await readRefundNoteCoverageAboveCashCents(payment, prisma)).toBe(6000);

        // MUTATION control: the same note without the stamp (an older release sized it) may be the duplicate's.
        const unstamped = { ...(note!.requestPayload as Record<string, unknown>) };
        delete unstamped.neverReceivedExcludedAtSizing;
        await prisma.xeroSyncOperation.updateMany({ where: { localId: PAYMENT_ID, queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE }, data: { requestPayload: unstamped as never } });
        expect(await readRefundNoteCoverageAboveCashCents(payment, prisma)).toBeNull();

        // MUTATION: that same note, queued and completed before the duplicate's refund, then touched so updatedAt is after it, is not the duplicate's.
        const duplicateAt = (await prisma.paymentRefund.findFirstOrThrow({
          where: { paymentId: PAYMENT_ID, stripePaymentIntentId: OTHER }, select: { createdAt: true },
        })).createdAt;
        const sizedBefore = new Date(duplicateAt.getTime() - 24 * 60 * 60 * 1000);
        await prisma.xeroSyncOperation.updateMany({
          where: { localId: PAYMENT_ID, queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE },
          data: { createdAt: sizedBefore, completedAt: sizedBefore },
        });
        expect(await readRefundNoteCoverageAboveCashCents(payment, prisma)).toBe(6000);
      });

      it("(e') the automatic duplicate refunded BEFORE the invoice was built: on its list at nothing, yet the self-heal raises no note", async () => {
        await seedBooking("STRIPE");
        const made = stripeMakesRefunds();
        // Xero is not connected while the booking is paid and the duplicate is refunded, so no invoice is raised yet.
        xeroOverride.resetXeroClientForTests();
        await settleByCard();
        await captureArrives(OTHER);
        expect(made.map((refund) => refund.intent)).toEqual([OTHER]);
        expect(await captureRow(OTHER)).toMatchObject({ status: "REFUNDED", refundedAmountCents: PRICE_CENTS });
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId).toBeNull();
        xeroOverride.setXeroClientForTests(xeroTransport(fake));
        expect(await raiseInvoice(), "the refunded duplicate joins the list at nothing").toEqual([SETTLING, OTHER]);
        const { readPrimaryInvoiceFeeAtLink } = await import("@/lib/xero-primary-invoice-gap-anchors");
        const invoiceId = (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId!;
        const stored = await readPrimaryInvoiceFeeAtLink(BOOKING_ID, invoiceId);
        expect(stored?.atLink.paymentIntentIdsRefundedAtBuild, "the link says the build read it as refunded in full").toEqual([OTHER]);

        await nightlySelfHeal();

        await expectNoRefundNote();
        expect(await eligibleCash()).toMatchObject({ neverReceivedExcludedCents: PRICE_CENTS, neverReceivedPaymentIntentIds: [OTHER], eligibleCashCents: 0 });

        // A link stored before that list: every refund of the duplicate was recorded before the create was queued, so the same answer.
        const payload = (await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: stored!.operationId } })).requestPayload as Record<string, Record<string, unknown>>;
        const olderAtLink = { ...payload[PRIMARY_INVOICE_FEE_AT_LINK_KEY]! };
        delete olderAtLink.paymentIntentIdsRefundedAtBuild;
        await prisma.xeroSyncOperation.update({
          where: { id: stored!.operationId },
          data: { createdAt: new Date("2026-07-01T00:00:00.000Z"), requestPayload: { ...payload, [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: olderAtLink } as never },
        });
        expect((await readPrimaryInvoiceFeeAtLink(BOOKING_ID, invoiceId))?.atLink.paymentIntentIdsRefundedAtBuild).toBeUndefined();
        const refundRecordedAt = (at: string) =>
          prisma.paymentRefund.updateMany({ where: { paymentId: PAYMENT_ID, stripePaymentIntentId: OTHER }, data: { createdAt: new Date(at) } });
        await refundRecordedAt("2026-06-30T23:00:00.000Z");
        expect(await eligibleCash()).toMatchObject({ neverReceivedPaymentIntentIds: [OTHER], eligibleCashCents: 0 });

        // MUTATION control: on such a link, a refund recorded once the create was queued is not one the build is known to have netted.
        await refundRecordedAt("2026-07-01T00:00:00.000Z");
        expect(await eligibleCash()).toMatchObject({ neverReceivedPaymentIntentIds: [], eligibleCashCents: PRICE_CENTS });

        // A new link's stored list is the whole answer, empty too: a refund timed before the create is not read from timestamps.
        await refundRecordedAt("2026-06-30T23:00:00.000Z");
        await prisma.xeroSyncOperation.update({
          where: { id: stored!.operationId },
          data: { requestPayload: { ...payload, [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: { ...olderAtLink, paymentIntentIdsRefundedAtBuild: [] } } as never },
        });
        expect(await eligibleCash()).toMatchObject({ neverReceivedPaymentIntentIds: [], eligibleCashCents: PRICE_CENTS });
      });

      it("a cancellation whose card refund is taken from the kept duplicate gets no note; the settling capture's refund gets the invoice's one, and the totals balance", async () => {
        await seedBooking("STRIPE");
        const made = stripeMakesRefunds();
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        await keptDuplicateArrives();

        // Cancelled with a full refund to the card: the refund goes to the newest capture, the kept duplicate.
        const { cancelBooking } = await import("@/lib/booking-cancel");
        await cancelBooking(BOOKING_ID, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("CANCELLED");
        expect(made.map((refund) => [refund.intent, refund.refund.amount])).toEqual([[OTHER, PRICE_CENTS]]);
        // Xero's Stripe account holds the settling capture's 20,000, and so does Stripe: nothing to take out yet.
        await expectNoRefundNote();
        await nightlySelfHeal();
        await expectNoRefundNote();

        // The club still holds the settling capture; an officer refunds it in the dashboard.
        await chargeRefundedInStripe(SETTLING);
        await expectOneRefundNoteOf(PRICE_CENTS);
        expect(await eligibleCash()).toEqual({
          cashRefundCents: 2 * PRICE_CENTS,
          lateCaptureExcludedCents: 0,
          lateCaptureEligibleCents: 0,
          neverReceivedExcludedCents: PRICE_CENTS,
          neverReceivedPaymentIntentIds: [OTHER],
          eligibleCashCents: PRICE_CENTS,
        });
        // The invoice received 20,000 by card and its notes hand back 20,000: no more can be queued.
        await nightlySelfHeal();
        await expectOneRefundNoteOf(PRICE_CENTS);
      });
    });

    describe("controls: no evidence the invoice never received it, or evidence Xero did", () => {
      it("(f) no Xero invoice at all: the kept duplicate's dashboard refund still queues its note, and no entry is written", async () => {
        await seedBooking("STRIPE");
        // Xero is not connected while the booking is paid, so no invoice is raised for it.
        xeroOverride.resetXeroClientForTests();
        await settleByCard();
        await keptDuplicateArrives();
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId).toBeNull();
        xeroOverride.setXeroClientForTests(xeroTransport(fake));

        await chargeRefundedInStripe(OTHER);

        // The note is queued for the whole refund; with no invoice to credit it waits, as it did before.
        const queued = await refundNotesQueued();
        expect(queued, "one refund credit note is queued").toHaveLength(1);
        expect(queued[0]!.requestPayload).toMatchObject({ refundAmountCents: PRICE_CENTS });
        expect(await skippedEntries()).toEqual([]);
        expect(await eligibleCash()).toMatchObject({ lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0, eligibleCashCents: PRICE_CENTS });
      });

      it("(f) an invoice whose record predates the list of captures it recorded: still one note", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        expect(await raiseInvoice()).toEqual([SETTLING]);
        await keptDuplicateArrives();
        // A record written before #3953 holds no list: it cannot tell which captures the invoice received.
        const { readPrimaryInvoiceFeeAtLink } = await import("@/lib/xero-primary-invoice-gap-anchors");
        const invoiceId = (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId!;
        const create = await prisma.xeroSyncOperation.findUniqueOrThrow({
          where: { id: (await readPrimaryInvoiceFeeAtLink(BOOKING_ID, invoiceId))!.operationId },
          select: { id: true, requestPayload: true },
        });
        const payload = create.requestPayload as Record<string, Record<string, unknown>>;
        // An invoice recorded before the list existed: drop the list and its partial-capture note.
        const older = { ...payload[PRIMARY_INVOICE_FEE_AT_LINK_KEY]! };
        delete older.paymentIntentIdsRecordedAtLink;
        delete older.partiallyRecordedCaptureAtLink;
        await prisma.xeroSyncOperation.update({ where: { id: create.id }, data: { requestPayload: { ...payload, [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: older } as never } });

        await chargeRefundedInStripe(OTHER);

        await expectOneRefundNoteOf(PRICE_CENTS);
        expect(await skippedEntries()).toEqual([]);
      });

      it("(g) the capture has a receipt of its own in Xero: its refund is noted", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        const invoiceId = (await raiseInvoice(), (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId!);
        await keptDuplicateArrives();
        // Recorded in Xero by its own receipt, against the booking's invoice.
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "PaymentTransaction", localId: (await captureRow(OTHER)).id, xeroObjectType: "PAYMENT",
            xeroObjectId: `${P}-receipt-payment`, role: "ADDITIONAL_CAPTURE_PAYMENT", active: true, metadata: { invoiceId },
          },
        });

        await chargeRefundedInStripe(OTHER);

        await expectOneRefundNoteOf(PRICE_CENTS);
        expect(await skippedEntries()).toEqual([]);
        expect(await eligibleCash()).toMatchObject({ lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0, eligibleCashCents: PRICE_CENTS });
      });

      it("(h) the credit-release sweep recorded the capture in Xero: its refund is noted", async () => {
        await seedBooking("STRIPE");
        await settleByCard();
        const invoiceId = (await raiseInvoice(), (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).xeroInvoiceId!);
        await keptDuplicateArrives();
        const { CREDIT_RELEASE_PAYMENT_ROLE } = await import("@/lib/credit-release-payment-link");
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "PaymentTransaction", localId: (await captureRow(OTHER)).id, xeroObjectType: "PAYMENT",
            xeroObjectId: `${P}-sweep-payment`, role: CREDIT_RELEASE_PAYMENT_ROLE, active: true,
            metadata: { invoiceId, amountCents: PRICE_CENTS, paymentIntentId: OTHER },
          },
        });

        await chargeRefundedInStripe(OTHER);

        await expectOneRefundNoteOf(PRICE_CENTS);
        expect(await skippedEntries()).toEqual([]);
        expect(await eligibleCash()).toMatchObject({ lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0, eligibleCashCents: PRICE_CENTS });
      });
    });
  },
);
