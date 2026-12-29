import { describe, expect, it, vi } from "vitest";
import { XeroValidationError } from "@/test/providers/xero-fake";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

describe.runIf(process.env.RUN_CONCURRENCY_RACE_TESTS === "1")("card payment recovery after linking the invoice", { timeout: 90_000 }, () => {
  const harness = unansweredCreatesHarness("race-1300", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  it("Retry repairs the refused card payment and failed allocation once each", async () => {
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
    const first = await row();
    await harness.retry(first.id);
    expect(await row()).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.invoiceCents()).toEqual([20_000]);
    expect(harness.allocationCents()).toEqual([4_003]);
    expect(harness.paymentCents()).toEqual([15_997]);
    expect(first).toMatchObject({ status: "PARTIAL", xeroObjectId: fake.snapshot().invoices[0]!.invoiceID, responsePayload: { paymentError: expect.anything() } });
  });
});
