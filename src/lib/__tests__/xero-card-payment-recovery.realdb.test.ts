import { describe, expect, it, vi } from "vitest";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { XERO_REQUEST_TIME_LIMIT_MS, XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { XeroValidationError } from "@/test/providers/xero-fake";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

describe.runIf(process.env.RUN_CONCURRENCY_RACE_TESTS === "1")("card payment recovery after linking the invoice", { timeout: 90_000 }, () => {
  const harness = unansweredCreatesHarness("race-1300", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  type Ended = "refused" | "unanswered";
  /** Both steps after the invoice fail: refused by Xero, or ended at the time limit, never arrived ("unanswered") or "made". */
  async function doubleFailure(ends: { payment: Ended | "made"; allocation: Ended } = { payment: "refused", allocation: "refused" }, refundedAmountCents = 0) {
    const { prisma, BOOKING, MEMBER, PAYMENT, fake } = harness;
    await harness.bookingOfTwoNights(BOOKING, 20_000, { status: "PAID" });
    await prisma.payment.create({ data: { id: PAYMENT, bookingId: BOOKING, amountCents: 15_997, refundedAmountCents, creditAppliedCents: 4_003, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: "race-1300-intent" } });
    const contact = fake.createContact("contact", "Una Swered").contactID;
    await prisma.member.update({ where: { id: MEMBER }, data: { xeroContactId: contact } });
    const note = fake.createCreditNote("lot", contact, 4_003);
    await prisma.memberCredit.createMany({ data: [
      { memberId: MEMBER, amountCents: 4_003, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note.creditNoteID, createdAt: new Date("2026-06-30") },
      { memberId: MEMBER, amountCents: -4_003, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: BOOKING },
    ] });
    const payment = vi.spyOn(fake, "payInvoice");
    const allocation = vi.spyOn(fake, "allocate");
    if (ends.payment !== "refused") harness.xero.loseNext("createPayment", ends.payment === "made" ? "made" : "never-arrived");
    else payment.mockImplementationOnce(() => { throw new XeroValidationError("Payment refused"); });
    if (ends.allocation === "unanswered") harness.xero.loseNext("createCreditNoteAllocation", "never-arrived");
    else allocation.mockImplementationOnce(() => { throw new XeroValidationError("Allocation refused"); });
    const { queueOperationId } = await harness.outbox.enqueueXeroBookingInvoiceOperation(BOOKING, { invoiceEmailDelivery: null });
    const row = () => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: queueOperationId! } });
    await harness.runWorkers();
    expect(harness.xero.allLost()).toBe(true);
    // ALP-1270: a payment that got no answer starts the app's pause, so the step after it is refused before it goes out.
    if (ends.payment !== "refused") {
      expect(allocation).not.toHaveBeenCalled();
      allocation.mockReset(); // The refusal it was to meet is not the Retry's.
    }
    if (ends.payment === ends.allocation && ends.payment === "refused") expect(payment).toHaveBeenCalledBefore(allocation);
    return { row, payment, allocation, first: await row() };
  }

  /** What a lost outcome write leaves: the link's own record, and a FAILED row naming only the later error. */
  const loseOutcomeWrite = (id: string) =>
    harness.prisma.xeroSyncOperation.update({ where: { id }, data: { status: "FAILED", lastErrorCode: null, lastErrorMessage: "Database unavailable", responsePayload: { message: "Database unavailable" }, xeroObjectType: null, xeroObjectId: null } });

  describe.each([0, 10_000])("after refunding %i cents", (refund) => {
    const cents = 15_997 - refund;
    it.each(["create", "repair", "dead worker", "failed read"])("links the one payment Xero made without answering: %s", async (path) => {
      const { first, row } = await doubleFailure({ payment: path === "create" || path === "failed read" ? "made" : "refused", allocation: "refused" }, refund);
      if (path === "repair" || path === "dead worker") {
        harness.xero.loseNext("createPayments", "made");
        await harness.retry(first.id);
        expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED" });
      }
      if (path === "dead worker") {
        const { markStaleRunningXeroOperationFailed, XERO_PARTIAL_REPAIR_RUNNING_CODE } = await import("@/lib/xero-stale-operations");
        await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { status: "RUNNING", startedAt: new Date("2026-06-30"), lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE } });
        await markStaleRunningXeroOperationFailed(first.id, async () => {});
        expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE });
      }
      expect(harness.paymentCents()).toEqual([cents]);
      harness.fake.expireIdempotencyKeys();
      harness.xero.forget();
      if (path === "failed read") {
        const api = harness.xero.session.xero.accountingApi;
        const get = vi.spyOn(api, "getInvoice").mockRejectedValueOnce(new XeroValidationError("Cannot read the invoice"));
        try {
          await harness.retry(first.id);
          expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/timed out.*Cannot read/) });
        } finally {
          get.mockRestore();
        }
      }
      await harness.retry(first.id);
      expect(harness.paymentCents()).toEqual([cents]);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(harness.allocationCents()).toEqual([4_003]);
      const { paymentID } = harness.fake.snapshot().payments[0]!;
      expect(await harness.prisma.xeroObjectLink.findFirst({ where: { localId: harness.PAYMENT, role: "INVOICE_PAYMENT", active: true } })).toMatchObject({ xeroObjectId: paymentID, metadata: { amountCents: cents } });
      const { readRecordedPrimaryInvoicePayment } = await import("@/lib/capture-receipt-senders");
      expect(await readRecordedPrimaryInvoicePayment(harness.PAYMENT)).toMatchObject({ providerPaymentId: paymentID, invoiceId: first.xeroObjectId });
    });

    it("holds the row from Retry all when a lock date stops the Retry of a payment Xero made", async () => {
      const { first, row, allocation } = await doubleFailure({ payment: "made", allocation: "refused" }, refund);
      allocation.mockImplementationOnce(() => { throw new XeroValidationError("The document date is before the period lock date"); });
      await harness.retry(first.id);
      const stopped = await row();
      expect(stopped).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/timed out.*lock date/) });
      const { unansweredCreateRetryRefusal } = await import("@/lib/xero-unanswered-write");
      expect(await unansweredCreateRetryRefusal(stopped, { unattended: true })).toMatch(/Retry all never sends it again/);
      await harness.retry(first.id);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(harness.paymentCents()).toEqual([cents]);
    });

    it("finds the payment Xero made after a later card payment replaced the booking's", async () => {
      const { first, row } = await doubleFailure({ payment: "made", allocation: "refused" }, refund);
      const stored = (await row()).requestPayload as { primaryInvoiceBilledFee: object };
      await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { requestPayload: { ...stored, primaryInvoiceBilledFee: { ...stored.primaryInvoiceBilledFee, paymentIntentIdsRecordedAtLink: ["race-1300-intent"] } } } });
      await harness.prisma.payment.update({ where: { id: harness.PAYMENT }, data: { stripePaymentIntentId: "race-1300-later-intent" } });
      await harness.retry(first.id);
      expect(harness.paymentCents()).toEqual([cents]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    });

    it("keeps the timeout through a lock date refusal, then finds the delayed payment", async () => {
      const { first, row, payment } = await doubleFailure({ payment: "unanswered", allocation: "refused" }, refund);
      payment.mockImplementationOnce(() => { throw new XeroValidationError("The document date is before the period lock date"); });
      await harness.retry(first.id);
      const stopped = await row();
      expect(stopped).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/timed out.*lock date/) });
      const { mayRepeatAnUnansweredWrite } = await import("@/lib/xero-unanswered-write");
      expect(mayRepeatAnUnansweredWrite(stopped)).toBe(true);
      harness.fake.payInvoice("delayed", first.xeroObjectId!, cents, "Stripe race-1300-intent");
      harness.fake.expireIdempotencyKeys();
      await harness.retry(first.id);
      expect(harness.paymentCents()).toEqual([cents]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    });
  });

  it("finds a payment Xero made though the app was told it failed, as a dropped connection leaves it", async () => {
    const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
    expect(first.lastErrorCode).not.toBe("XERO_WRITE_UNANSWERED");
    harness.fake.payInvoice("made-unheard", first.xeroObjectId!, 5_997, "Stripe race-1300-intent");
    harness.xero.forget();
    await harness.retry(first.id);
    expect(harness.xero.sent).not.toContain("createPayments");
    expect(harness.paymentCents()).toEqual([5_997]);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("does not take another writer's payment under the same reference for the booking's", async () => {
    const { first, row } = await doubleFailure({ payment: "unanswered", allocation: "refused" }, 10_000);
    const { CREDIT_RELEASE_PAYMENT_ROLE } = await import("@/lib/credit-release-payment-link");
    for (const [key, cents] of [["sweep-a", 2_000], ["sweep-b", 5_997]] as const) {
      const { paymentID } = harness.fake.payInvoice(key, first.xeroObjectId!, cents, "Stripe race-1300-intent");
      await harness.prisma.xeroObjectLink.create({ data: { localModel: "MemberCredit", localId: `race-1300-${key}`, xeroObjectType: "PAYMENT", xeroObjectId: paymentID, role: CREDIT_RELEASE_PAYMENT_ROLE, metadata: { invoiceId: first.xeroObjectId, amountCents: cents } } });
    }
    await harness.retry(first.id);
    expect(harness.fake.snapshot().payments.map(({ reference, amountCents }) => [reference, amountCents])).toEqual([["Stripe race-1300-intent", 2_000], ["Stripe race-1300-intent", 5_997], [expect.stringMatching(/invoice payment/), 5_997]]);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("knows the repair's own recorded payment after the club's name, and so its reference, changed", async () => {
    const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
    const { primaryInvoicePaymentKey } = await import("@/lib/capture-receipt-senders");
    // A repair paid and recorded its payment, then died before it closed the row.
    const { paymentID } = harness.fake.payInvoice("dead-repair", first.xeroObjectId!, 5_997, "Former Club Name invoice payment race-130");
    await harness.prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", status: "SUCCEEDED", localModel: "Payment", localId: harness.PAYMENT, idempotencyKey: primaryInvoicePaymentKey(harness.PAYMENT), xeroObjectType: "PAYMENT", xeroObjectId: paymentID } });
    await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } });
    harness.xero.forget();
    await harness.retry(first.id);
    expect(harness.xero.sent).not.toContain("createPayments");
    expect(harness.paymentCents()).toEqual([5_997]);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("keeps the inbound payment details when Retry finds the same payment in Xero", async () => {
    const { first, row } = await doubleFailure({ payment: "made", allocation: "refused" });
    const { paymentID } = harness.fake.snapshot().payments[0]!;
    const metadata = { invoiceId: first.xeroObjectId, amountCents: 15_997, status: "AUTHORISED", paymentType: "ACCRECPAYMENT" };
    const link = await harness.prisma.xeroObjectLink.create({ data: {
      localModel: "Payment", localId: harness.PAYMENT, xeroObjectType: "PAYMENT", xeroObjectId: paymentID, role: "INVOICE_PAYMENT", metadata,
    } });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(await harness.prisma.xeroObjectLink.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({ metadata });
  });

  it("pays again where the payment Xero made has since been deleted there", async () => {
    const { first, row } = await doubleFailure({ payment: "made", allocation: "refused" }, 10_000);
    harness.fake.deletePayment(harness.fake.snapshot().payments[0]!.paymentID);
    harness.fake.expireIdempotencyKeys();
    await harness.retry(first.id);
    expect(harness.paymentCents()).toEqual([5_997]);
    expect(harness.fake.snapshot().payments).toHaveLength(2);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("does not close a refused row on another writer's payment the inbound sync also linked at the card's cents", async () => {
    const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
    const { CREDIT_RELEASE_PAYMENT_ROLE } = await import("@/lib/credit-release-payment-link");
    const { INVOICE_PAYMENT_ROLE } = await import("@/lib/xero-inbound/object-links");
    const { paymentID } = harness.fake.payInvoice("sweep", first.xeroObjectId!, 5_997, "Stripe race-1300-other-intent");
    const link = { xeroObjectType: "PAYMENT", xeroObjectId: paymentID, metadata: { invoiceId: first.xeroObjectId, amountCents: 5_997 } };
    await harness.prisma.xeroObjectLink.createMany({ data: [{ ...link, localModel: "MemberCredit", localId: "race-1300-sweep", role: CREDIT_RELEASE_PAYMENT_ROLE }, { ...link, localModel: "Payment", localId: harness.PAYMENT, role: INVOICE_PAYMENT_ROLE }] });
    await harness.retry(first.id);
    expect(harness.paymentCents()).toEqual([5_997, 5_997]);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("knows a repair's payment Xero never answered for, sent under the club's former name", async () => {
    const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
    const { primaryInvoicePaymentKey } = await import("@/lib/capture-receipt-senders");
    const reference = "Former Club Name invoice payment race-130";
    harness.fake.payInvoice("unanswered-repair", first.xeroObjectId!, 5_997, reference);
    await harness.prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED", localModel: "Payment", localId: harness.PAYMENT, idempotencyKey: primaryInvoicePaymentKey(harness.PAYMENT), requestPayload: { payments: [{ reference }] } } });
    await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { lastErrorCode: "XERO_WRITE_UNANSWERED" } });
    harness.xero.forget();
    await harness.retry(first.id);
    expect(harness.xero.sent).not.toContain("createPayments");
    expect(harness.paymentCents()).toEqual([5_997]);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
  });

  describe("a Retry that proves the payment before it closes (ALP-1312)", () => {
    const CENTS = 5_997;
    const tasks = () => harness.prisma.xeroSyncOperation.findMany({ where: { ...harness.ours(), lastErrorCode: "PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT" } });
    const askedOf = (xeroPaymentId: string) => [expect.objectContaining({ status: "FAILED", replayable: false, localId: harness.BOOKING, requestPayload: expect.objectContaining({ gapCents: CENTS, xeroPaymentId }) })];
    const paymentLinks = () => harness.prisma.xeroObjectLink.findMany({ where: { localId: harness.PAYMENT, xeroObjectType: "PAYMENT" } });
    /** One press of Retry while Xero still remembers the payment's key. */
    async function retryInsideKeyLife(id: string) {
      const expire = vi.spyOn(harness.fake, "expireIdempotencyKeys").mockImplementation(() => {});
      await harness.retry(id);
      expire.mockRestore();
    }

    it.each((["refused", "unanswered"] as const).flatMap((payment) => [
      [payment, "a bank transfer", undefined] as const,
      [payment, "the card payment an officer typed in by hand", "Card, by hand"] as const,
      [payment, "a later card payment's own, which the app never heard of", "Stripe race-1300-other-intent"] as const,
    ]))("MUTATION: closes a row whose card payment was %s on %s of the same cents the sync linked, sends nothing and asks finance once", async (payment, _what, reference) => {
      const { first, row } = await doubleFailure({ payment, allocation: "refused" }, 10_000);
      const { paymentID } = harness.fake.payInvoice("arrived", first.xeroObjectId!, CENTS, reference);
      const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
      await reconcileXeroInvoice(first.xeroObjectId!, CLUB_FORMAT_TEST);
      expect((await paymentLinks()).map((link) => link.xeroObjectId)).toEqual([paymentID]);
      harness.xero.forget();
      await harness.retry(first.id);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(harness.paymentCents()).toEqual([CENTS]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(await tasks()).toEqual(askedOf(paymentID));
      const { readRecordedPrimaryInvoicePayment } = await import("@/lib/capture-receipt-senders");
      expect(await readRecordedPrimaryInvoicePayment(harness.PAYMENT)).toBeNull();
    });

    it("MUTATION: closes on one typed in by hand that the sync has not linked yet, and links it", async () => {
      const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
      const { paymentID } = harness.fake.payInvoice("arrived", first.xeroObjectId!, CENTS);
      expect(await paymentLinks()).toEqual([]);
      harness.xero.forget();
      await harness.retry(first.id);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(harness.paymentCents()).toEqual([CENTS]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(await tasks()).toEqual(askedOf(paymentID));
      expect(await paymentLinks()).toMatchObject([{ xeroObjectId: paymentID, metadata: { amountCents: CENTS } }]);
    });

    it("finds the app's own payment by its reference, sends nothing and asks nobody", async () => {
      const { first, row } = await doubleFailure({ payment: "made", allocation: "refused" }, 10_000);
      harness.xero.forget();
      await harness.retry(first.id);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(harness.paymentCents()).toEqual([CENTS]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(await tasks()).toEqual([]);
    });

    it("MUTATION: asks finance where another writer sent one under the same reference and never heard back", async () => {
      const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
      const { id } = await harness.prisma.paymentTransaction.create({ data: { paymentId: harness.PAYMENT, kind: "ADDITIONAL", status: "PENDING", amountCents: CENTS, stripePaymentIntentId: "race-1300-release-intent" } });
      const reference = "Stripe race-1300-intent";
      const { paymentID } = harness.fake.payInvoice("release", first.xeroObjectId!, CENTS, reference);
      await harness.prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED", localModel: "PaymentTransaction", localId: id, idempotencyKey: "race-1300-release", requestPayload: { payments: [{ invoice: { invoiceID: first.xeroObjectId }, amount: 59.97, reference }] } } });
      harness.xero.forget();
      await harness.retry(first.id);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(await tasks()).toEqual(askedOf(paymentID));
    });

    it("MUTATION: sends the card payment beside one of the same cents under another of the booking's captures, and asks nobody", async () => {
      const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
      await harness.prisma.paymentTransaction.create({ data: { paymentId: harness.PAYMENT, kind: "ADDITIONAL", status: "PENDING", amountCents: CENTS, stripePaymentIntentId: "race-1300-release-intent" } });
      harness.fake.payInvoice("release", first.xeroObjectId!, CENTS, "Stripe race-1300-release-intent");
      await harness.retry(first.id);
      expect(harness.fake.snapshot().payments.map(({ reference, amountCents }) => [reference, amountCents])).toEqual([["Stripe race-1300-release-intent", CENTS], [expect.stringMatching(/invoice payment/), CENTS]]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect(await tasks()).toEqual([]);
    });

    it("MUTATION: links nothing and stays open where Xero answers with a payment deleted since, then pays once its key is forgotten", async () => {
      const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
      harness.xero.loseNext("createPayments", "made");
      await retryInsideKeyLife(first.id);
      expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED" });
      const deleted = harness.fake.snapshot().payments[0]!.paymentID;
      harness.fake.deletePayment(deleted);
      await retryInsideKeyLife(first.id);
      const open = await row();
      expect(open).toMatchObject({ status: "PARTIAL", lastErrorCode: "CARD_PAYMENT_NOT_ON_INVOICE", lastErrorMessage: expect.stringMatching(/^Xero answered with a card payment that is no longer on the invoice.*again after ten minutes/) });
      expect(explainXeroFailure({ entityType: "INVOICE", code: open.lastErrorCode, message: open.lastErrorMessage, documentInXero: true })).toMatchObject({ kind: "CARD_PAYMENT_GONE", nextStep: expect.stringMatching(/^Wait ten minutes/) });
      expect(await paymentLinks()).toEqual([]);
      expect(harness.fake.snapshot().payments).toHaveLength(1);

      harness.fake.expireIdempotencyKeys();
      await harness.retry(first.id);
      expect(harness.paymentCents()).toEqual([CENTS]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      const links = await paymentLinks();
      expect(links).toHaveLength(1);
      expect(links[0]!.xeroObjectId).not.toBe(deleted);
      expect(await tasks()).toEqual([]);
    });

    it.each([
      ["fails", () => new XeroValidationError("Cannot read the invoice")],
      ["times out", () => new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, false)],
    ])("MUTATION: links nothing where the look after the payment %s, and the next Retry finds that payment and never sends a second", async (_how, failure) => {
      const { first, row } = await doubleFailure({ payment: "refused", allocation: "refused" }, 10_000);
      harness.xero.forget();
      const api = harness.xero.session.xero.accountingApi;
      const read = api.getInvoice.bind(api);
      let looksAfter = 0;
      const get = vi.spyOn(api, "getInvoice").mockImplementation(async (...args) => {
        if (!harness.xero.sent.includes("createPayments")) return read(...args);
        looksAfter += 1;
        throw failure();
      });
      try {
        await harness.retry(first.id);
      } finally {
        get.mockRestore();
      }
      expect(looksAfter).toBe(1);
      expect(harness.paymentCents()).toEqual([CENTS]);
      const open = await row();
      expect(open).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/^Xero accepted the card payment.*may already be in Xero/) });
      expect(explainXeroFailure({ entityType: "INVOICE", code: open.lastErrorCode, message: open.lastErrorMessage, documentInXero: true })).toMatchObject({ kind: "CARD_PAYMENT_NOT_CHECKED", nextStep: expect.stringMatching(/^Press Retry in background/) });
      expect(await paymentLinks()).toEqual([]);

      harness.fake.expireIdempotencyKeys();
      harness.xero.forget();
      // The same fault meets the next Retry's own look first.
      const again = vi.spyOn(api, "getInvoice").mockRejectedValue(failure());
      await harness.retry(first.id);
      again.mockRestore();
      expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/Xero accepted the card payment.*The last Retry stopped here/) });
      await harness.retry(first.id);
      expect(harness.xero.sent).not.toContain("createPayments");
      expect(harness.paymentCents()).toEqual([CENTS]);
      expect(await row()).toMatchObject({ status: "SUCCEEDED" });
      expect((await paymentLinks()).map((link) => link.xeroObjectId)).toEqual([harness.fake.snapshot().payments[0]!.paymentID]);
      expect(await tasks()).toEqual([]);
    });
  });

  it("sends nothing beside a card payment of ours for a different amount", async () => {
    const { first, row } = await doubleFailure({ payment: "unanswered", allocation: "refused" }, 10_000);
    harness.fake.payInvoice("ours", first.xeroObjectId!, 1_000, "Stripe race-1300-intent");
    await harness.retry(first.id);
    expect(harness.paymentCents()).toEqual([1_000]);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/timed out.*different amount/) });
  });

  it("Retry repairs the refused card payment and failed allocation once each", async () => {
    const { row, first } = await doubleFailure();
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.invoiceCents()).toEqual([20_000]);
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
    expect(first).toMatchObject({ status: "PARTIAL", xeroObjectId: harness.fake.snapshot().invoices[0]!.invoiceID, responsePayload: { paymentError: expect.anything() } });
  });

  it("a second payment refusal after credit succeeds still offers Retry, without allocating twice", async () => {
    const { row, first, payment } = await doubleFailure();
    payment.mockImplementationOnce(() => { throw new XeroValidationError("Still refused"); });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL", responsePayload: { paymentError: expect.anything() } });
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([]);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it("a row whose run died before it could say so is not closed as done without the payment", async () => {
    const { row, first } = await doubleFailure();
    await loseOutcomeWrite(first.id);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorMessage: expect.stringMatching(/card payment was not recorded/), xeroObjectId: first.xeroObjectId });
    expect(harness.paymentCents()).toEqual([]);
    // Nor is the officer's own request told as if nothing were left.
    const asked = await harness.prisma.xeroSyncOperation.findFirstOrThrow({ where: { responsePayload: { path: ["originalOperationId"], equals: first.id } } });
    expect(asked.responsePayload).toMatchObject({ result: { message: expect.stringMatching(/card payment is still not recorded/) } });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.invoiceCents()).toEqual([20_000]);
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it.each([
    ["payment", { payment: "unanswered", allocation: "refused" }],
    ["allocation", { payment: "refused", allocation: "unanswered" }],
  ] as const)("a %s Xero never answered is told once and sends the officer to Xero before Retry", async (_step, ends) => {
    const { row, first } = await doubleFailure(ends);
    expect(first).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/card payment was not recorded.*timed out/), responsePayload: { paymentError: expect.anything(), laterStepError: expect.anything() } });
    // Imported here, not at the top: it loads the Prisma client, which must not happen before the harness sets DATABASE_URL.
    const { mayRepeatAnUnansweredWrite } = await import("@/lib/xero-unanswered-write");
    expect(mayRepeatAnUnansweredWrite(first)).toBe(true);
    expect(explainXeroFailure({ entityType: "INVOICE", code: first.lastErrorCode, message: first.lastErrorMessage, documentInXero: true }).nextStep).toMatch(/already in Xero\. What did not finish is a later step/);
    expect(await harness.toldOf()).toEqual([expect.stringMatching(/:after$/)]);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it("an unanswered payment is never taken for a refused one, when the outcome write is lost or a Retry stops before it", async () => {
    const { row, first, payment, allocation } = await doubleFailure({ payment: "unanswered", allocation: "refused" });
    await loseOutcomeWrite(first.id);
    await harness.retry(first.id);
    const held = { status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/card payment was not recorded.*timed out/) };
    expect(await row()).toMatchObject(held);
    // A later Retry's plain error takes the code's place; the link still says it.
    await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { lastErrorCode: null, lastErrorMessage: "Database unavailable" } });
    allocation.mockImplementationOnce(() => { throw new XeroValidationError("The document date is before the period lock date"); });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ ...held, xeroObjectId: first.xeroObjectId, responsePayload: { laterStepError: expect.anything(), unfinishedBookingId: harness.BOOKING } });
    const stopped = await row();
    expect(explainXeroFailure({ entityType: "INVOICE", code: stopped.lastErrorCode, message: stopped.lastErrorMessage, documentInXero: true }).nextStep).toMatch(/already in Xero\. What did not finish is a later step/);
    expect(payment).not.toHaveBeenCalled();
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it.each(["XERO_WRITE_UNANSWERED", "ORPHANED"] as const)("a repair's own payment Xero never answered is still said to be, when the next Retry stops before it (%s)", async (left) => {
    const { row, first } = await doubleFailure();
    harness.xero.loseNext("createPayments", "never-arrived"); // the repair's own call
    await harness.retry(first.id);
    expect(harness.xero.allLost()).toBe(true);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED" });
    // What the stale reset leaves where the worker died with the payment sent.
    if (left === "ORPHANED") await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } });
    const linkTo = (xeroInvoiceId: string | null) => harness.prisma.payment.update({ where: { id: harness.PAYMENT }, data: { xeroInvoiceId } });
    await linkTo(null);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/card payment was not recorded.*timed out.*no longer links/) });
    await linkTo(first.xeroObjectId);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it("Retry cannot create a replacement or pay when the booking lost its link", async () => {
    const { row, first, payment } = await doubleFailure();
    await harness.prisma.payment.update({ where: { id: harness.PAYMENT }, data: { xeroInvoiceId: null } });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorMessage: expect.stringMatching(/card payment was not recorded.*no longer links/) });
    expect(harness.invoiceCents()).toEqual([20_000]);
    expect(payment).toHaveBeenCalledTimes(1);
  });

  it("a Retry that read FAILED before the payment fault landed cannot claim the PARTIAL row", async () => {
    const { row, first } = await doubleFailure();
    const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
    const stale = vi.spyOn(harness.prisma.xeroSyncOperation, "findUnique").mockResolvedValueOnce({ ...first, status: "FAILED", responsePayload: null });
    try {
      await expect(retryXeroSyncOperation(first.id, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409 });
    } finally {
      stale.mockRestore();
    }
    expect(await row()).toMatchObject({ status: "PARTIAL", responsePayload: first.responsePayload });
    expect(harness.allocationCents()).toEqual([]);
    expect(harness.paymentCents()).toEqual([]);
  });
});
