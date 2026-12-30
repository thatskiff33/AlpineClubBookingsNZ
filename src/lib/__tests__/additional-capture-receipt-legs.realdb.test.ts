/**
 * #4434 (`INV-PAY-139`): a receipt whose stored plan splits the capture
 * across two invoices, sent and retried leg by leg. Real database writes, the
 * worker and the officer's Retry; only Xero is replaced by the provider seam,
 * which writes each payment's link as the real create does. No live provider
 * is called.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const OWNER = "race-4434-owner";
const LODGE = "race-4434-lodge";
const BOOKING = "race-4434-booking";
const PAYMENT = "race-4434-payment";
const CAPTURE = "race-4434-capture";
const INTENT = "pi_race_4434_capture";
const PRIMARY = "race-4434-primary-invoice";
const CHANGE = "race-4434-change-invoice";
const edits = [`${BOOKING}-first`, `${BOOKING}-second`];
const LATER_EDIT = `${BOOKING}-later`;
const LATER_INVOICE = "race-4434-later-invoice";
const SWEEP_ASK = "race-4434-sweep-ask";
const SWEEP_PAYMENT = "race-4434-sweep-payment";
const CHANGE_CENTS = 5_000;
const PRIMARY_CENTS = 3_000;
const CAPTURED_CENTS = CHANGE_CENTS + PRIMARY_CENTS;
let prisma: PrismaClient;
let worker: typeof import("@/lib/additional-capture-xero-receipt");
let claim: typeof import("@/lib/xero-operation-claim");
let retry: typeof import("@/lib/xero-operation-retry");
let sweep: typeof import("@/lib/credit-release-payment-link");
let receipt: typeof import("@/lib/additional-capture-receipt-link");

type XeroPayment = { paymentID: string; reference: string; amount: number; status: string };
type Invoices = Record<string, { amountDueCents: number; payments: XeroPayment[] }>;

async function clean() {
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [CAPTURE, SWEEP_ASK, LATER_EDIT, ...edits] } } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [CAPTURE, BOOKING, PAYMENT, LATER_EDIT, ...edits] } } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT } });
  await prisma.payment.deleteMany({ where: { id: PAYMENT } });
  // #4525: each stored leg payment records a capture-receipt manifest naming the booking.
  await releaseBookingJournalForTeardown(prisma, [BOOKING]);
  await prisma.booking.deleteMany({ where: { id: BOOKING } });
  await prisma.lodge.deleteMany({ where: { id: LODGE } });
  await prisma.member.deleteMany({ where: { id: OWNER } });
}

async function seed() {
  await prisma.member.create({ data: {
    id: OWNER, email: `${OWNER}@example.invalid`, passwordHash: "not-a-real-password",
    firstName: "Receipt", lastName: "Legs", ageTier: "ADULT", canLogin: true,
  } });
  await prisma.lodge.create({ data: { id: LODGE, name: "Receipt Legs Proof", slug: "race-4434" } });
  await prisma.booking.create({ data: {
    id: BOOKING, memberId: OWNER, lodgeId: LODGE, status: "CONFIRMED",
    checkIn: new Date("2026-09-10T00:00:00.000Z"), checkOut: new Date("2026-09-12T00:00:00.000Z"),
    totalPriceCents: 38_000, finalPriceCents: 38_000,
  } });
  await prisma.payment.create({ data: {
    id: PAYMENT, bookingId: BOOKING, source: "STRIPE", status: "SUCCEEDED",
    amountCents: 38_000, creditAppliedCents: 0, xeroInvoiceId: PRIMARY,
  } });
  await prisma.paymentTransaction.create({ data: {
    id: CAPTURE, paymentId: PAYMENT, kind: "ADDITIONAL", source: "STRIPE",
    status: "SUCCEEDED", amountCents: CAPTURED_CENTS, stripePaymentIntentId: INTENT,
  } });
}

/** A stored two-leg decision with nothing sent yet: the change's invoice first, then the primary. */
async function queueTwoLegReceipt() {
  const key = worker.additionalCaptureReceiptKey(INTENT);
  return prisma.xeroSyncOperation.create({ data: {
    direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE",
    localModel: "PaymentTransaction", localId: CAPTURE, status: "PENDING",
    queueType: "ADDITIONAL_CAPTURE_RECEIPT", correlationKey: key, idempotencyKey: key,
    requestPayload: {
      queueType: "ADDITIONAL_CAPTURE_RECEIPT", bookingId: BOOKING, paymentId: PAYMENT,
      paymentTransactionId: CAPTURE, paymentIntentId: INTENT,
      plan: {
        target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: CHANGE_CENTS,
        capturedCents: CAPTURED_CENTS, date: "2026-06-30",
        legs: [
          { target: "CHANGE_INVOICE", invoiceId: CHANGE, amountCents: CHANGE_CENTS },
          { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: PRIMARY_CENTS },
        ],
        targetInvoiceIds: [CHANGE, PRIMARY],
      },
    },
  } });
}

async function claimRow(id: string) {
  const claimed = await claim.claimXeroSyncOperationToRunning(id, {
    direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE",
    localModel: { in: ["PaymentTransaction"] },
  });
  if (!claimed) throw new Error("Receipt legs proof could not claim its operation");
  return claimed;
}

/**
 * Xero, faked. `failures` says, per invoice, how its next create goes wrong:
 * `refused` never reaches Xero; `lost` lands in Xero but its response is lost.
 * A create that succeeds writes its link, as `createXeroPaymentForInvoice` does.
 */
function fakeXero(invoices: Invoices, failures: Record<string, "refused" | "lost"> = {}) {
  let next = 0;
  const createPayment = vi.fn(async (params: {
    invoiceId: string; amountCents: number; reference: string; role: string;
    localId: string; metadata?: Record<string, unknown>;
  }) => {
    const failure = failures[params.invoiceId];
    delete failures[params.invoiceId];
    if (failure === "refused") throw new Error(`Xero refused the payment on ${params.invoiceId}`);
    const paymentID = `race-4434-payment-${++next}`;
    const invoice = invoices[params.invoiceId];
    if (!invoice) throw new Error(`No fake invoice ${params.invoiceId}`);
    invoice.amountDueCents -= params.amountCents;
    invoice.payments.push({ paymentID, reference: params.reference, amount: params.amountCents / 100, status: "AUTHORISED" });
    if (failure === "lost") throw new Error(`The response for the payment on ${params.invoiceId} was lost`);
    await prisma.xeroObjectLink.create({ data: {
      localModel: "PaymentTransaction", localId: params.localId, xeroObjectType: "PAYMENT",
      // The real helper takes `Record<string, unknown>`; Prisma's JSON input wants its own type.
      xeroObjectId: paymentID, role: params.role, active: true, metadata: (params.metadata ?? {}) as Prisma.InputJsonObject,
    } });
    return paymentID;
  });
  const providers: import("@/lib/additional-capture-xero-receipt").AdditionalCaptureReceiptProviders = {
    getAuthenticatedXeroClient: vi.fn().mockResolvedValue({
      tenantId: "race-4434-tenant",
      xero: { accountingApi: { getInvoice: async (_tenant: string, invoiceId: string) => {
        const invoice = invoices[invoiceId];
        return { body: { invoices: invoice ? [{
          invoiceID: invoiceId, status: "AUTHORISED", amountDue: invoice.amountDueCents / 100,
          payments: invoice.payments.map((payment) => ({ ...payment })),
        }] : [] } };
      } } },
    }),
    callXeroApi: (async (call: () => Promise<unknown>) => call()) as never,
    createXeroPaymentForInvoice: createPayment as never,
    readStripeCaptureDocumentDate: async () => null,
  };
  return { providers, createPayment };
}

/**
 * The capture's payment links in LEG order, the marker production reads
 * (`readAdditionalCaptureReceiptLinkedInvoiceId`). Never by `createdAt`: a
 * Retry that adopts one leg and sends the other writes both links in one
 * transaction, so their creation times tie and PostgreSQL may return either
 * first (#5162).
 */
async function receiptLinks() {
  const links = await prisma.xeroObjectLink.findMany({
    where: { localId: CAPTURE, role: receipt.ADDITIONAL_CAPTURE_PAYMENT_ROLE, active: true },
    select: { xeroObjectId: true, metadata: true },
  });
  const leg = (link: (typeof links)[number]) => {
    const value = (link.metadata as { leg?: unknown } | null)?.leg;
    if (typeof value !== "number") throw new Error(`Receipt link ${link.xeroObjectId} carries no leg marker`);
    return value;
  };
  return [...links].sort((a, b) => leg(a) - leg(b));
}

/** The worker failed the row; the officer's Retry puts it back, and the next run claims it. */
async function officerRetries(id: string) {
  expect(await prisma.xeroSyncOperation.findUnique({ where: { id } })).toMatchObject({ status: "FAILED" });
  await retry.retryXeroSyncOperation(id, CLUB_FORMAT_TEST);
  return claimRow(id);
}

(RUN ? describe : describe.skip)("a receipt split across two invoices, retried on PostgreSQL (#4434)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Receipt legs");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    worker = await import("@/lib/additional-capture-xero-receipt");
    claim = await import("@/lib/xero-operation-claim");
    retry = await import("@/lib/xero-operation-retry");
    sweep = await import("@/lib/credit-release-payment-link");
    receipt = await import("@/lib/additional-capture-receipt-link");
    await clean();
  }, 120_000);

  beforeEach(async () => {
    await clean();
    await seed();
  });

  afterAll(async () => {
    if (prisma) await clean();
  });

  /**
   * ALP-1257: the first invoice billed 100.00, paid, and two edits raced it:
   * 20.00 on the first and 30.00 on the second, so 50.00 is short. An ordinary
   * 20.00 invoice for the first edit waits, so the treasurer has the shortfall's
   * task. The member then pays the second edit's 30.00 by card (`CAPTURE`).
   */
  describe("a receipt refused because the shortfall is with the treasurer (ALP-1257)", () => {
    const CARD_CENTS = 3_000;
    const SHORT_CENTS = 5_000;
    let alert: import("vitest").MockInstance;

    beforeEach(async () => {
      alert = vi.spyOn(await import("@/lib/email"), "sendAdminXeroSyncErrorAlert").mockResolvedValue(undefined as never);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const theRow = () => prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: CAPTURE } });
    const sweepShortfalls = async () => (await import("@/lib/xero-primary-invoice-shortfall-sweep")).queueShortfallInvoicesNowPossible();
    const theGapInvoice = () => prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: { in: edits }, status: { not: "CANCELLED" }, requestPayload: { path: ["primaryInvoiceGap"], equals: true } } });
    const readGap = async () => {
      const anchors = await import("@/lib/xero-primary-invoice-gap-anchors");
      return anchors.findPrimaryInvoiceGapInvoice(BOOKING, (await anchors.readPrimaryInvoiceFeeAtLink(BOOKING, PRIMARY))!);
    };
    const linkInvoice = (localId: string, xeroObjectId: string, active = true) =>
      prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId, xeroObjectType: "INVOICE", xeroObjectId, role: "SUPPLEMENTARY_INVOICE", active } });

    /** `earlierDueCents`: that much of the first invoice was never paid, and the card payment is for it and the second edit's rest (`INV-PAY-140`). `settledAgainstPrimary: false`: no edit can carry the shortfall. */
    async function toldOfTheShortfall(beforeTheCheck?: () => Promise<unknown>, { earlierDueCents = 0, settledAgainstPrimary = true } = {}) {
      const { buildXeroBookingInvoiceCorrelationKey } = await import("@/lib/xero-booking-invoice-key");
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      const { recheckPrimaryInvoiceWorthGap } = await import("@/lib/xero-primary-invoice-fee-gap");
      await prisma.booking.update({ where: { id: BOOKING }, data: { totalPriceCents: 15_000, finalPriceCents: 15_000 } });
      await prisma.payment.update({ where: { id: PAYMENT }, data: { amountCents: 13_000 - earlierDueCents } });
      await prisma.bookingModification.createMany({ data: edits.map((id, index) => ({
        id, bookingId: BOOKING, memberId: OWNER, modificationType: "GUEST_ADD", previousData: {},
        newData: settledAgainstPrimary ? { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } } : {}, priceDiffCents: index ? CARD_CENTS - earlierDueCents : 2_000 + earlierDueCents,
      })) });
      await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { amountCents: CARD_CENTS, bookingModificationId: edits[1], hadIssuedXeroInvoice: false } });
      const primaryIntent = `${INTENT}-primary`;
      await prisma.paymentTransaction.create({ data: { paymentId: PAYMENT, kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 10_000 - earlierDueCents, stripePaymentIntentId: primaryIntent } });
      await prisma.xeroSyncOperation.create({ data: {
        direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT,
        status: "SUCCEEDED", xeroObjectId: PRIMARY, correlationKey: buildXeroBookingInvoiceCorrelationKey(BOOKING),
        requestPayload: { primaryInvoiceBilledFee: { xeroInvoiceId: PRIMARY, billedChangeFeeCents: 0, billedTotalCents: 10_000,
          recordedChangeFeeCentsAtLink: 0, primaryInvoiceCashCents: 10_000 - earlierDueCents, paymentIntentIdsRecordedAtLink: [primaryIntent],
          worth: { atBuildCents: 10_000, builtTotalCents: 10_000, atLinkCents: 15_000, markedModificationIdsAtBuild: [] } } },
      } });
      const other = (await enqueueXeroSupplementaryInvoiceOperation({ bookingId: BOOKING, bookingModificationId: edits[0], priceDiffCents: 2_000 + earlierDueCents, changeFeeCents: 0 }, { recordPayment: false })).queueOperationId!;
      await beforeTheCheck?.();
      expect(await recheckPrimaryInvoiceWorthGap({ bookingId: BOOKING, xeroInvoiceId: PRIMARY })).toMatchObject({ queueOperationId: null, reviewOperationId: expect.any(String) });
      const invoices: Invoices = { [PRIMARY]: { amountDueCents: earlierDueCents, payments: [] }, [CHANGE]: { amountDueCents: SHORT_CENTS, payments: [] } };
      const xero = fakeXero(invoices);
      return {
        invoices,
        createPayment: xero.createPayment,
        run: async () => worker.recordAdditionalCaptureReceipt({ syncOperation: await claimRow((await theRow()).id) }, xero.providers),
        withdrawTheOther: () => prisma.xeroSyncOperation.update({ where: { id: other }, data: { status: "CANCELLED" } }),
      };
    }

    /** Xero took the shortfall's invoice, unpaid. */
    async function theGapInvoiceIsSent() {
      const gap = await theGapInvoice();
      expect(gap).toMatchObject({ status: "PENDING", requestPayload: { priceDiffCents: SHORT_CENTS, recordPayment: false } });
      await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: { status: "SUCCEEDED", xeroObjectId: CHANGE } });
      await linkInvoice(gap.localId!, CHANGE);
    }

    const paid = ({ createPayment }: Awaited<ReturnType<typeof toldOfTheShortfall>>) => createPayment.mock.calls.map(([call]) => [call.invoiceId, call.amountCents]);

    /** A change the shortfall's invoice does not bill: it raced nothing, and is billed by itself. */
    const aLaterEdit = () => prisma.bookingModification.create({ data: { id: LATER_EDIT, bookingId: BOOKING, memberId: OWNER, modificationType: "GUEST_ADD", previousData: {}, newData: {}, priceDiffCents: 2_000 } });

    async function recordedOnce({ run, createPayment, invoices }: Awaited<ReturnType<typeof toldOfTheShortfall>>) {
      await theGapInvoiceIsSent();
      await run();
      await sweepShortfalls();
      expect(await theRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(createPayment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoiceId: CHANGE, amountCents: CARD_CENTS }));
      expect(invoices[CHANGE].amountDueCents).toBe(SHORT_CENTS - CARD_CENTS);
    }

    it("MUTATION: once the app queues the shortfall's invoice, the refused receipt waits for it and is recorded on it once", async () => {
      const told = await toldOfTheShortfall();
      await told.run();
      expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
      expect(alert).toHaveBeenCalledOnce();
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      expect(await theRow()).toMatchObject({ status: "PENDING", lastErrorCode: null });
      await recordedOnce(told);
    });

    describe("where the first invoice still has 10.00 due, so part of the 30.00 would fit it", () => {
      const EARLIER_DUE_CENTS = 1_000;
      const theTask = () => prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "Booking", localId: BOOKING, lastErrorCode: "PRIMARY_INVOICE_UNDERBILLED" } });
      const aPersonResolves = async () => prisma.xeroSyncOperation.update({ where: { id: (await theTask()).id }, data: { manuallyResolvedAt: new Date(), manuallyResolvedById: OWNER, manuallyResolvedReason: "Billed by hand" } });
      const recordedInPart = async (told: Awaited<ReturnType<typeof toldOfTheShortfall>>) => {
        expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: CARD_CENTS - EARLIER_DUE_CENTS } });
        expect(paid(told)).toEqual([[PRIMARY, EARLIER_DUE_CENTS]]);
        expect(told.invoices[PRIMARY].amountDueCents).toBe(0);
      };

      it("MUTATION: none of it is recorded while the app may still bill the shortfall, and all of it is once the app does", async () => {
        const told = await toldOfTheShortfall(undefined, { earlierDueCents: EARLIER_DUE_CENTS });
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
        expect((await theRow()).requestPayload).not.toHaveProperty("plan");
        expect(told.createPayment).not.toHaveBeenCalled();
        expect(alert).toHaveBeenCalledOnce();
        await told.withdrawTheOther();
        expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
        expect(await theRow()).toMatchObject({ status: "PENDING", lastErrorCode: null });
        await theGapInvoiceIsSent();
        await told.run();
        await sweepShortfalls();
        expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: 0 } });
        // INV-PAY-139's order: the gap invoice comes before the first one, and has room for all 30.00.
        expect(paid(told)).toEqual([[CHANGE, 3_000]]);
        expect(told.invoices[PRIMARY].amountDueCents).toBe(1_000);
        expect(told.invoices[CHANGE].amountDueCents).toBe(2_000);
        expect(alert).toHaveBeenCalledOnce();
      });

      it("MUTATION: a person had resolved the shortfall's task: the part that fits is recorded at once, and an officer is told of the rest", async () => {
        const told = await toldOfTheShortfall(undefined, { earlierDueCents: EARLIER_DUE_CENTS });
        await aPersonResolves();
        await told.run();
        await recordedInPart(told);
        expect(alert).toHaveBeenCalledOnce();
      });

      it("MUTATION: a person resolves the task after the refusal: the officer's Retry records the part that fits, once", async () => {
        const told = await toldOfTheShortfall(undefined, { earlierDueCents: EARLIER_DUE_CENTS });
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
        await aPersonResolves();
        await told.withdrawTheOther();
        expect(await sweepShortfalls()).toMatchObject({ asked: 0, queued: 0 });
        expect(await theRow()).toMatchObject({ status: "FAILED" });
        await retry.retryXeroSyncOperation((await theRow()).id, CLUB_FORMAT_TEST);
        await told.run();
        await recordedInPart(told);
        expect(alert).toHaveBeenCalledTimes(2);
      });

      it("MUTATION: no change can carry the shortfall, so the app never bills it: the part that fits is recorded at once", async () => {
        const told = await toldOfTheShortfall(undefined, { earlierDueCents: EARLIER_DUE_CENTS, settledAgainstPrimary: false });
        expect(await theTask()).toMatchObject({ requestPayload: { noChangeCarriesShortfall: true } });
        await told.run();
        await recordedInPart(told);
        expect(alert).toHaveBeenCalledOnce();
      });
    });

    /**
     * The hold is for money the shortfall's invoice is known to be owed: a payment
     * for one of its changes, or one that carried their unpaid balance (below).
     */
    it.each([
      ["for a change the shortfall's invoice does not bill", LATER_EDIT],
      ["that names no change", null],
    ])("MUTATION: a payment %s is not held: 10.00 of its 30.00 is recorded at once, and an officer is told of the 20.00", async (_which, changeId) => {
      const told = await toldOfTheShortfall(undefined, { earlierDueCents: 1_000 });
      await aLaterEdit();
      await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { bookingModificationId: changeId } });
      await told.run();
      expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: 2_000 } });
      expect(paid(told)).toEqual([[PRIMARY, 1_000]]);
      expect(told.invoices[PRIMARY].amountDueCents).toBe(0);
      expect(alert).toHaveBeenCalledOnce();
      expect(alert.mock.calls[0]?.[0].errorMessage).toContain("The remaining $20.00 is not on any Xero invoice");
      // The shortfall's invoice is queued and sent later: this payment stays as it was recorded.
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      await theGapInvoiceIsSent();
      expect(await theRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(told.invoices[CHANGE].amountDueCents).toBe(SHORT_CENTS);
      expect(alert).toHaveBeenCalledOnce();
    });

    describe("where another change's unpaid 20.00 invoice names the 50.00 payment too, and comes first", () => {
      async function namedOnTheLaterInvoice(changeId: string) {
        const told = await toldOfTheShortfall();
        await aLaterEdit();
        await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { amountCents: 5_000, bookingModificationId: changeId } });
        await prisma.xeroSyncOperation.create({ data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: LATER_EDIT,
          status: "SUCCEEDED", xeroObjectId: LATER_INVOICE, queueType: "SUPPLEMENTARY_INVOICE",
          requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: BOOKING, bookingModificationId: LATER_EDIT, priceDiffCents: 2_000, changeFeeCents: 0, recordPayment: false, paymentIntentId: INTENT },
        } });
        await linkInvoice(LATER_EDIT, LATER_INVOICE);
        told.invoices[LATER_INVOICE] = { amountDueCents: 2_000, payments: [] };
        return told;
      }

      it("MUTATION: for a change in the shortfall, none of it is recorded until the app bills the shortfall, and then all of it is", async () => {
        const told = await namedOnTheLaterInvoice(edits[1]!);
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
        expect((await theRow()).requestPayload).not.toHaveProperty("plan");
        expect(told.createPayment).not.toHaveBeenCalled();
        expect(alert).toHaveBeenCalledOnce();
        await told.withdrawTheOther();
        expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
        expect(await theRow()).toMatchObject({ status: "PENDING", lastErrorCode: null });
        await theGapInvoiceIsSent();
        await told.run();
        await sweepShortfalls();
        expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: 0 } });
        expect(paid(told)).toEqual([[LATER_INVOICE, 2_000], [CHANGE, 3_000]]);
        expect(told.invoices[LATER_INVOICE].amountDueCents).toBe(0);
        expect(told.invoices[CHANGE].amountDueCents).toBe(2_000);
        expect(alert).toHaveBeenCalledOnce();
      });

      it("MUTATION: for a change in the shortfall, once the app can bill it, the receipt queues that invoice itself and waits", async () => {
        const told = await namedOnTheLaterInvoice(edits[1]!);
        await told.withdrawTheOther();
        await expect(told.run()).rejects.toMatchObject({ name: "XeroAppliedCreditOperationBusyError" });
        expect(await theGapInvoice()).toMatchObject({ status: "PENDING", requestPayload: { priceDiffCents: SHORT_CENTS, recordPayment: false } });
        expect(told.createPayment).not.toHaveBeenCalled();
        expect(alert).not.toHaveBeenCalled();
      });

      it("MUTATION: for that other change itself, its 20.00 is recorded at once, an officer is told of the rest, and no shortfall is looked for", async () => {
        const told = await namedOnTheLaterInvoice(LATER_EDIT);
        await told.withdrawTheOther();
        await told.run();
        expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: 3_000 } });
        expect(paid(told)).toEqual([[LATER_INVOICE, 2_000]]);
        expect(await prisma.xeroSyncOperation.count({ where: { localId: { in: edits }, status: "PENDING" } })).toBe(0);
        expect(alert).toHaveBeenCalledOnce();
      });
    });

    /** ALP-1328 (`INV-PAY-191`): a later change's payment, all of it carried from earlier requests. */
    async function carriedByALaterChange(options: { earlierDueCents?: number; carriedCents: number }) {
      const told = await toldOfTheShortfall(undefined, options);
      await aLaterEdit();
      await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { bookingModificationId: LATER_EDIT, amountCents: options.carriedCents, carriedAskCents: options.carriedCents } });
      return told;
    }

    it("MUTATION: a later change's payment that carried the shortfall's money is held whole beside the task, and recorded once the app bills it", async () => {
      // 60.00, of which 30.00 may be for the first edit's own invoice, not linked to this payment.
      const told = await carriedByALaterChange({ earlierDueCents: 1_000, carriedCents: 6_000 });
      await told.run();
      expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
      expect((await theRow()).lastErrorMessage).toContain("or carries the unpaid balance of one");
      expect(told.createPayment).not.toHaveBeenCalled();
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      expect(await theRow()).toMatchObject({ status: "PENDING", lastErrorCode: null });
      await theGapInvoiceIsSent();
      await told.run();
      // Another change's payment pays the first invoice, then the shortfall's.
      expect(paid(told)).toEqual([[PRIMARY, 1_000], [CHANGE, 5_000]]);
      expect(alert).toHaveBeenCalledOnce();
    });

    it("MUTATION: that payment on a booking cancelled since pays no part of the shortfall's invoice", async () => {
      const told = await carriedByALaterChange({ carriedCents: CARD_CENTS });
      await told.withdrawTheOther();
      await sweepShortfalls();
      await theGapInvoiceIsSent();
      const { readCaptureRecorder } = await import("@/lib/additional-capture-recorder");
      const ask = () => readCaptureRecorder({ bookingId: BOOKING, primaryInvoiceId: PRIMARY, paymentIntentId: INTENT, bookingModificationId: LATER_EDIT });
      expect(await ask()).toMatchObject({ gapMayTakeCents: CARD_CENTS, targets: [{ kind: "PRIMARY_INVOICE" }, { kind: "GAP_INVOICE" }] });
      await prisma.booking.update({ where: { id: BOOKING }, data: { status: "CANCELLED" } });
      expect(await ask()).toMatchObject({ gapMayTakeCents: 0, targets: [{ kind: "PRIMARY_INVOICE" }] });
    });

    it("MUTATION: a payment naming no change waits for the shortfall's invoice on its way, then pays it after the first", async () => {
      const told = await toldOfTheShortfall(undefined, { earlierDueCents: 1_000 });
      await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { bookingModificationId: null } });
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      await expect(told.run()).rejects.toMatchObject({ name: "XeroAppliedCreditOperationBusyError" });
      expect(told.createPayment).not.toHaveBeenCalled();
      await prisma.xeroSyncOperation.update({ where: { id: (await theRow()).id }, data: { status: "PENDING", startedAt: null } });
      await theGapInvoiceIsSent();
      await told.run();
      expect(paid(told)).toEqual([[PRIMARY, 1_000], [CHANGE, 2_000]]);
      expect(alert).not.toHaveBeenCalled();
    });

    describe("Xero refused the shortfall's invoice, and it is in Xero later (ALP-1328)", () => {
      const sent = async () => (await import("@/lib/additional-capture-receipt-requeue")).returnReceiptsOnceGapInvoiceIsInXero({ bookingId: BOOKING });
      /** The receipt was refused for want of the failed invoice; then that invoice's link is stored, as its Retry stores it. */
      async function refusedThenInXero(gapAnswer: Prisma.XeroSyncOperationUpdateInput = {}) {
        const told = await toldOfTheShortfall();
        await told.withdrawTheOther();
        await sweepShortfalls();
        const gap = await theGapInvoice();
        await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: { status: "FAILED", ...gapAnswer } });
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero", supplementaryOperationId: gap.id } });
        return { told, gap, link: () => linkInvoice(gap.localId!, CHANGE) };
      }

      it("MUTATION: nothing goes back before the invoice is in Xero, and the receipt does once it is, once", async () => {
        const { told, link } = await refusedThenInXero();
        expect(await sent()).toBe(0);
        expect(await theRow()).toMatchObject({ status: "FAILED" });
        await link();
        expect(await sent()).toBe(1);
        expect(await sent()).toBe(0);
        await told.run();
        expect(paid(told)).toEqual([[CHANGE, CARD_CENTS]]);
      });

      it.each([
        ["an officer resolved", { manuallyResolvedAt: new Date("2026-07-01T00:00:00.000Z"), manuallyResolvedById: OWNER, manuallyResolvedReason: "Billed by hand" }, null],
        ["Xero voided", {}, { active: false }],
      ])("MUTATION: %s the shortfall's invoice: a carried payment is no longer held, and what fits is recorded on its Retry, as its refusal said", async (_which, mark, linked) => {
        const told = await toldOfTheShortfall(undefined, { earlierDueCents: 1_000 });
        await aLaterEdit();
        await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { bookingModificationId: LATER_EDIT, carriedAskCents: CARD_CENTS } });
        await told.withdrawTheOther();
        await sweepShortfalls();
        const gap = await theGapInvoice();
        await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: { status: "FAILED" } });
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero" } });
        expect(told.createPayment).not.toHaveBeenCalled();
        expect((await theRow()).lastErrorMessage).toContain("Once that invoice is voided, or you resolve its operation (with its number, where you are asked for one), retry this operation");
        await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: mark });
        if (linked) await linkInvoice(gap.localId!, CHANGE, linked.active);
        expect(await sent()).toBe(0);
        await retry.retryXeroSyncOperation((await theRow()).id, CLUB_FORMAT_TEST);
        await told.run();
        expect(paid(told)).toEqual([[PRIMARY, 1_000]]);
        expect(await theRow()).toMatchObject({ status: "SUCCEEDED", responsePayload: { unrecordedCents: 2_000 } });
        expect(alert).toHaveBeenCalledTimes(2);
      });

      it.each([
        ["given its number", { resolved: true, link: true as boolean | null }, [[CHANGE, 3_000]]],
        ["resolved without one", { resolved: true, link: null as boolean | null }, []],
        ["voided in Xero", { resolved: false, link: false as boolean | null }, []],
      ])("a payment whose own missing invoice comes first, once that is %s: its Retry does what its refusal said", async (_which, answer, recorded) => {
        const { told, gap } = await refusedThenInXero();
        expect((await theRow()).lastErrorMessage).toContain("If you are asked for that invoice's number when you resolve its operation, and give it, retry this operation");
        told.invoices[PRIMARY].amountDueCents = 1_000;
        if (answer.resolved) await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: { manuallyResolvedAt: new Date(), manuallyResolvedById: OWNER, manuallyResolvedReason: "Answered by hand" } });
        if (answer.link !== null) await linkInvoice(gap.localId!, CHANGE, answer.link);
        await retry.retryXeroSyncOperation((await theRow()).id, CLUB_FORMAT_TEST);
        await told.run();
        expect(paid(told)).toEqual(recorded);
        expect(await theRow()).toMatchObject(recorded.length > 0 ? { status: "SUCCEEDED" } : { status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero" } });
      });

      it("MUTATION: an officer answered the shortfall's invoice by hand: nothing goes back", async () => {
        const { link } = await refusedThenInXero({ manuallyResolvedAt: new Date(), manuallyResolvedById: OWNER, manuallyResolvedReason: "Billed by hand" });
        await link();
        expect(await sent()).toBe(0);
        expect(await theRow()).toMatchObject({ status: "FAILED" });
      });

      it.each([
        ["marked resolved", { manuallyResolvedAt: new Date("2026-07-01T00:00:00.000Z") }],
        ["marked non-replayable", { replayable: false }],
      ])("MUTATION: a refused receipt an officer %s stays theirs", async (_which, mark) => {
        const { link } = await refusedThenInXero();
        await prisma.xeroSyncOperation.update({ where: { id: (await theRow()).id }, data: mark });
        await link();
        expect(await sent()).toBe(0);
        expect(await theRow()).toMatchObject({ status: "FAILED" });
      });

      it("MUTATION: a receipt refused for want of a different invoice is left, and does not go round when the shortfall's is in Xero", async () => {
        const told = await toldOfTheShortfall();
        await told.withdrawTheOther();
        await sweepShortfalls();
        await aLaterEdit();
        const missing = await prisma.xeroSyncOperation.create({ data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: LATER_EDIT,
          status: "FAILED", queueType: "SUPPLEMENTARY_INVOICE",
          requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: BOOKING, bookingModificationId: LATER_EDIT, priceDiffCents: 2_000, changeFeeCents: 0, recordPayment: false, paymentIntentId: INTENT },
        } });
        await theGapInvoiceIsSent();
        await told.run();
        expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero", supplementaryOperationId: missing.id } });
        expect(alert).toHaveBeenCalledOnce();
        expect(await sent()).toBe(0);
        expect(await theRow()).toMatchObject({ status: "FAILED" });
      });
    });

    it("MUTATION: a person had resolved the task and nothing fits: the officer is not told to retry, or that the app may send the invoice", async () => {
      const told = await toldOfTheShortfall();
      await prisma.xeroSyncOperation.updateMany({ where: { localModel: "Booking", localId: BOOKING, lastErrorCode: "PRIMARY_INVOICE_UNDERBILLED" }, data: { manuallyResolvedAt: new Date(), manuallyResolvedById: OWNER, manuallyResolvedReason: "Billed by hand" } });
      await told.run();
      const row = await theRow();
      expect(row).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
      expect(row.lastErrorMessage).toContain("the app sends none for the Xero Operations task on this booking's invoice");
      expect(row.lastErrorMessage).not.toContain("tried again then");
      expect(told.createPayment).not.toHaveBeenCalled();
    });

    it("MUTATION: a receipt that comes after the other invoice is withdrawn and before the scheduled run queues the shortfall's itself and waits for it", async () => {
      const told = await toldOfTheShortfall();
      await told.withdrawTheOther();
      await expect(told.run()).rejects.toMatchObject({ name: "XeroAppliedCreditOperationBusyError" });
      expect(alert).not.toHaveBeenCalled();
      // The outbox puts a waiting row back; this suite runs the worker alone.
      await prisma.xeroSyncOperation.update({ where: { id: (await theRow()).id }, data: { status: "PENDING", startedAt: null } });
      await recordedOnce(told);
    });

    it("MUTATION: the scheduled run queues the invoice while the receipt is being refused: the refusal waits for it, and no officer is told", async () => {
      const told = await toldOfTheShortfall();
      const feeGap = await import("@/lib/xero-primary-invoice-fee-gap");
      const requeue = await import("@/lib/additional-capture-receipt-requeue");
      const check = feeGap.recheckPrimaryInvoiceWorthGap;
      const putBack = requeue.returnReceiptsWaitingForGapInvoice;
      let looked!: () => void;
      let release!: () => void;
      const sweepLooked = new Promise<void>((resolve) => { looked = resolve; });
      const sweepReleased = new Promise<void>((resolve) => { release = resolve; });
      let pid = 0;
      let returned = -1;
      // The scheduled run's transaction: it finds no refused receipt yet, and is held uncommitted.
      vi.spyOn(requeue, "returnReceiptsWaitingForGapInvoice").mockImplementationOnce(async (tx, input) => {
        returned = await putBack(tx, input);
        [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        looked();
        await sweepReleased;
        return returned;
      });
      let sweeping: Promise<unknown> = Promise.resolve();
      vi.spyOn(feeGap, "recheckPrimaryInvoiceWorthGap").mockImplementationOnce(async (input) => {
        const answer = await check(input);
        await told.withdrawTheOther();
        sweeping = sweepShortfalls();
        await sweepLooked;
        return answer;
      });
      const refusing = told.run();
      await sweepLooked;
      let waiting = 0;
      const startedAt = process.hrtime.bigint();
      while (waiting === 0 && realElapsedMs(startedAt) < 5_000) {
        [{ waiting }] = await prisma.$queryRaw<Array<{ waiting: number }>>`SELECT COUNT(*)::int AS "waiting" FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
      }
      const whileHeld = await theRow();
      release();
      await sweeping;
      await refusing;
      expect(returned).toBe(0);
      expect(waiting).toBe(1);
      expect(whileHeld).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-review-task" } });
      expect(await theRow()).toMatchObject({ status: "PENDING" });
      expect(alert).not.toHaveBeenCalled();
      await recordedOnce(told);
    });

    it("MUTATION: the scheduled run has already put the refused receipt back when the refusal looks: no officer is told", async () => {
      const told = await toldOfTheShortfall();
      const requeue = await import("@/lib/additional-capture-receipt-requeue");
      const look = requeue.refusedReceiptWaitsForNewGapInvoice;
      vi.spyOn(requeue, "refusedReceiptWaitsForNewGapInvoice").mockImplementationOnce(async (input) => {
        await told.withdrawTheOther();
        expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
        return look(input);
      });
      await told.run();
      expect(await theRow()).toMatchObject({ status: "PENDING" });
      expect(alert).not.toHaveBeenCalled();
      await recordedOnce(told);
    });

    it("MUTATION: the shortfall's invoice was voided in Xero: the receipt is refused once, an officer is told, and it does not go round", async () => {
      const told = await toldOfTheShortfall();
      await told.withdrawTheOther();
      await sweepShortfalls();
      const gap = await theGapInvoice();
      await prisma.xeroSyncOperation.update({ where: { id: gap.id }, data: { status: "SUCCEEDED", xeroObjectId: CHANGE } });
      await linkInvoice(gap.localId!, CHANGE, false);
      await told.run();
      expect(await theRow()).toMatchObject({ status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero" } });
      expect(alert).toHaveBeenCalledOnce();
      expect(told.createPayment).not.toHaveBeenCalled();
    });

    it.each([
      ["an officer marked resolved", () => ({ manuallyResolvedAt: new Date() })],
      ["an officer marked non-replayable", () => ({ replayable: false })],
      ["refused for another reason", () => ({ responsePayload: { refused: "nothing-due" } })],
      ["that failed, not refused", () => ({ responsePayload: {} })],
      ["with a stored decision", (payload: Prisma.JsonObject) => ({ requestPayload: { ...payload, plan: { target: "PRIMARY_INVOICE", invoiceId: PRIMARY, amountCents: CARD_CENTS, capturedCents: CARD_CENTS, date: "2026-06-30" } } })],
      ["whose stored decision cannot be read", (payload: Prisma.JsonObject) => ({ requestPayload: { ...payload, plan: { target: "PRIMARY_INVOICE" } } })],
      ["of another booking", (payload: Prisma.JsonObject) => ({ requestPayload: { ...payload, bookingId: `${BOOKING}-other` } })],
    ] as const)("MUTATION: a receipt %s is left as it is when the shortfall's invoice is queued", async (_which, over) => {
      const told = await toldOfTheShortfall();
      await told.run();
      const { id, requestPayload } = await theRow();
      await prisma.xeroSyncOperation.update({ where: { id }, data: over(requestPayload as Prisma.JsonObject) as Prisma.XeroSyncOperationUpdateInput });
      const before = await theRow();
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      expect(await theRow()).toEqual(before);
    });

    it("MUTATION: another invoice for one of the same edits is never read as the shortfall's, sent or beside it", async () => {
      const told = await toldOfTheShortfall();
      expect(await readGap()).toBeNull();
      const other = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: { in: edits } } });
      await prisma.xeroSyncOperation.update({ where: { id: other.id }, data: { status: "SUCCEEDED", xeroObjectId: "race-4434-ordinary" } });
      await linkInvoice(edits[0], "race-4434-ordinary");
      expect(await readGap()).toBeNull();
      // The shortfall's own, waiting on the same edit: its row, and not the other's link.
      await prisma.xeroSyncOperation.create({ data: {
        id: `${BOOKING}-gap`, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: edits[0], status: "PENDING",
        queueType: "SUPPLEMENTARY_INVOICE", correlationKey: `${BOOKING}-gap`, requestPayload: { primaryInvoiceGap: true, priceDiffCents: SHORT_CENTS, changeFeeCents: 0 },
      } });
      expect(await readGap()).toMatchObject({ operation: { id: `${BOOKING}-gap` }, link: null });
      // An invoice whose row is gone still counts, on an edit no row was queued for.
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: edits } } });
      expect(await readGap()).toMatchObject({ operation: null, link: { xeroObjectId: "race-4434-ordinary" } });
      expect(told.createPayment).not.toHaveBeenCalled();
    });

    it.each([
      ["a treasurer has not decided about", () => prisma.manualRefundTask.create({ data: {
        bookingId: BOOKING, paymentId: PAYMENT, amountCents: SHORT_CENTS, raisedAmountCents: SHORT_CENTS,
        kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: INTENT, reason: "a payment a treasurer has not decided about",
      } })],
      ["being refunded because another ask replaced it", () => prisma.paymentRecoveryOperation.create({ data: {
        type: "REFUND_SUPERSEDED_PAYMENT", bookingId: BOOKING, paymentId: PAYMENT, paymentIntentId: INTENT, amountCents: SHORT_CENTS, idempotencyKey: `${INTENT}-superseded`,
      } })],
    ] as const)("MUTATION: a card payment %s gets no receipt however often the shortfall is asked about, and never pays its invoice", async (_which, notKept) => {
      const told = await toldOfTheShortfall(async () => {
        await prisma.paymentTransaction.update({ where: { id: CAPTURE }, data: { amountCents: SHORT_CENTS } });
        await notKept();
      });
      const receipts = () => prisma.xeroSyncOperation.count({ where: { localId: CAPTURE } });
      expect(await receipts()).toBe(0);
      expect(await sweepShortfalls()).toMatchObject({ queued: 0 });
      expect(await receipts()).toBe(0);
      await told.withdrawTheOther();
      expect(await sweepShortfalls()).toMatchObject({ queued: 1 });
      expect(await theGapInvoice()).toMatchObject({ requestPayload: { recordPayment: false } });
      expect(await receipts()).toBe(0);
    });
  });

  it("the second leg refused: the Retry sends only the second leg, and a refund names the first leg's invoice", async () => {
    const invoices: Invoices = { [CHANGE]: { amountDueCents: CHANGE_CENTS, payments: [] }, [PRIMARY]: { amountDueCents: 10_000, payments: [] } };
    const xero = fakeXero(invoices, { [PRIMARY]: "refused" });
    const operation = await queueTwoLegReceipt();

    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await claimRow(operation.id) }, xero.providers)).rejects.toThrow(/refused/);
    expect(await receiptLinks()).toEqual([expect.objectContaining({ xeroObjectId: "race-4434-payment-1", metadata: expect.objectContaining({ invoiceId: CHANGE }) })]);
    // While the row waits, the refund paths read the first leg too.
    expect(await receipt.findAdditionalCaptureReceiptInvoiceId(INTENT)).toBe(CHANGE);

    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await officerRetries(operation.id) }, xero.providers)).resolves.toBe("race-4434-payment-1");

    expect(xero.createPayment.mock.calls.map(([call]) => [call.invoiceId, call.amountCents])).toEqual([
      [CHANGE, CHANGE_CENTS], [PRIMARY, PRIMARY_CENTS], [PRIMARY, PRIMARY_CENTS],
    ]);
    expect(xero.createPayment.mock.calls.at(-1)?.[0]).toMatchObject({ idempotencyKey: worker.additionalCapturePaymentKey(INTENT, PRIMARY) });
    expect(invoices[CHANGE].payments).toHaveLength(1);
    expect(invoices[PRIMARY].payments).toHaveLength(1);
    expect(await prisma.xeroSyncOperation.findUnique({ where: { id: operation.id } })).toMatchObject({
      status: "SUCCEEDED", xeroObjectId: "race-4434-payment-1",
      responsePayload: expect.objectContaining({ paymentIds: ["race-4434-payment-1", "race-4434-payment-2"], unrecordedCents: 0 }),
    });
    expect((await receiptLinks()).map((link) => link.xeroObjectId)).toEqual(["race-4434-payment-1", "race-4434-payment-2"]);
    expect(await receipt.findAdditionalCaptureReceiptInvoiceId(INTENT)).toBe(CHANGE);
  });

  it("the second leg's response lost: the Retry adopts its payment by reference and amount and sends nothing new", async () => {
    const invoices: Invoices = { [CHANGE]: { amountDueCents: CHANGE_CENTS, payments: [] }, [PRIMARY]: { amountDueCents: 10_000, payments: [] } };
    const xero = fakeXero(invoices, { [PRIMARY]: "lost" });
    const operation = await queueTwoLegReceipt();

    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await claimRow(operation.id) }, xero.providers)).rejects.toThrow(/lost/);
    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await officerRetries(operation.id) }, xero.providers)).resolves.toBe("race-4434-payment-1");

    expect(xero.createPayment).toHaveBeenCalledTimes(2);
    expect(invoices[PRIMARY].payments).toHaveLength(1);
    expect(await prisma.xeroSyncOperation.findUnique({ where: { id: operation.id } })).toMatchObject({
      status: "SUCCEEDED",
      responsePayload: expect.objectContaining({ paymentIds: ["race-4434-payment-1", "race-4434-payment-2"], recoveredExisting: true }),
    });
  });

  it("the first leg's response lost: the Retry adopts it, sends the second, and a refund still names the first leg's invoice", async () => {
    const invoices: Invoices = { [CHANGE]: { amountDueCents: CHANGE_CENTS, payments: [] }, [PRIMARY]: { amountDueCents: 10_000, payments: [] } };
    const xero = fakeXero(invoices, { [CHANGE]: "lost" });
    const operation = await queueTwoLegReceipt();

    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await claimRow(operation.id) }, xero.providers)).rejects.toThrow(/lost/);
    expect(await receiptLinks()).toEqual([]);
    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await officerRetries(operation.id) }, xero.providers)).resolves.toBe("race-4434-payment-1");

    expect(xero.createPayment.mock.calls.map(([call]) => call.invoiceId)).toEqual([CHANGE, PRIMARY]);
    expect(invoices[CHANGE].payments).toHaveLength(1);
    // The adopted first leg is linked before the second leg's create writes its own.
    expect((await receiptLinks()).map((link) => link.xeroObjectId)).toEqual(["race-4434-payment-1", "race-4434-payment-2"]);
    expect(await receipt.findAdditionalCaptureReceiptInvoiceId(INTENT)).toBe(CHANGE);
  });

  it("a later leg never adopts the credit-release sweep's payment of the same reference and amount", async () => {
    const reference = worker.additionalCapturePaymentReference(INTENT);
    const invoices: Invoices = {
      [CHANGE]: { amountDueCents: CHANGE_CENTS, payments: [] },
      [PRIMARY]: { amountDueCents: 10_000, payments: [{ paymentID: SWEEP_PAYMENT, reference, amount: PRIMARY_CENTS / 100, status: "AUTHORISED" }] },
    };
    await prisma.xeroObjectLink.create({ data: {
      localModel: "PaymentTransaction", localId: SWEEP_ASK, xeroObjectType: "PAYMENT",
      xeroObjectId: SWEEP_PAYMENT, role: sweep.CREDIT_RELEASE_PAYMENT_ROLE, active: true,
    } });
    const xero = fakeXero(invoices);
    const operation = await queueTwoLegReceipt();

    await expect(worker.recordAdditionalCaptureReceipt({ syncOperation: await claimRow(operation.id) }, xero.providers)).resolves.toBe("race-4434-payment-1");

    expect(xero.createPayment.mock.calls.map(([call]) => [call.invoiceId, call.amountCents])).toEqual([[CHANGE, CHANGE_CENTS], [PRIMARY, PRIMARY_CENTS]]);
    expect(await prisma.xeroSyncOperation.findUnique({ where: { id: operation.id } })).toMatchObject({
      status: "SUCCEEDED",
      responsePayload: expect.objectContaining({ paymentIds: ["race-4434-payment-1", "race-4434-payment-2"], recoveredExisting: false }),
    });
    expect(await prisma.xeroObjectLink.count({
      where: { localId: CAPTURE, role: receipt.ADDITIONAL_CAPTURE_PAYMENT_ROLE, xeroObjectId: SWEEP_PAYMENT },
    })).toBe(0);
  });
});
