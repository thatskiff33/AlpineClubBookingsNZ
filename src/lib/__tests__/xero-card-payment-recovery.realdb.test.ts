import { describe, expect, it, vi } from "vitest";
import { XeroValidationError } from "@/test/providers/xero-fake";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

describe.runIf(process.env.RUN_CONCURRENCY_RACE_TESTS === "1")("card payment recovery after linking the invoice", { timeout: 90_000 }, () => {
  const harness = unansweredCreatesHarness("race-1300", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  async function doubleFailure() {
    const { prisma, BOOKING, MEMBER, PAYMENT, fake } = harness;
    await harness.bookingOfTwoNights(BOOKING, 20_000, { status: "PAID" });
    await prisma.payment.create({ data: { id: PAYMENT, bookingId: BOOKING, amountCents: 15_997, creditAppliedCents: 4_003, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: "race-1300-intent" } });
    const contact = fake.createContact("contact", "Una Swered").contactID;
    await prisma.member.update({ where: { id: MEMBER }, data: { xeroContactId: contact } });
    const note = fake.createCreditNote("lot", contact, 4_003);
    await prisma.memberCredit.createMany({ data: [
      { memberId: MEMBER, amountCents: 4_003, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note.creditNoteID, createdAt: new Date("2026-06-30") },
      { memberId: MEMBER, amountCents: -4_003, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: BOOKING },
    ] });
    const payment = vi.spyOn(fake, "payInvoice").mockImplementationOnce(() => { throw new XeroValidationError("Payment refused"); });
    const allocation = vi.spyOn(fake, "allocate").mockImplementationOnce(() => { throw new XeroValidationError("Allocation refused"); });
    const { queueOperationId } = await harness.outbox.enqueueXeroBookingInvoiceOperation(BOOKING, { invoiceEmailDelivery: null });
    const row = () => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: queueOperationId! } });
    await harness.runWorkers();
    expect(payment).toHaveBeenCalledBefore(allocation);
    return { row, payment, allocation, first: await row() };
  }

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
    // What the lost outcome write leaves: the link's own record, and a FAILED row naming only the later error.
    await harness.prisma.xeroSyncOperation.update({ where: { id: first.id }, data: { status: "FAILED", lastErrorMessage: "Database unavailable", responsePayload: { message: "Database unavailable" }, xeroObjectType: null, xeroObjectId: null } });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL", lastErrorMessage: expect.stringMatching(/card payment was not recorded/), xeroObjectId: first.xeroObjectId });
    expect(harness.paymentCents()).toEqual([]);
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.invoiceCents()).toEqual([20_000]);
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
  });

  it("Retry cannot create a replacement or pay when the booking lost its link", async () => {
    const { row, first, payment } = await doubleFailure();
    await harness.prisma.payment.update({ where: { id: harness.PAYMENT }, data: { xeroInvoiceId: null } });
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "PARTIAL" });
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
