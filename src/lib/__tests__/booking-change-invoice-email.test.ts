/**
 * #5528 (`INV-PAY-170`, owner decision 27 Nov 2026, "invoice to follow"): the
 * member's email carrying the number of the supplementary invoice an Internet
 * Banking change is billed on. The "Booking Modified" email said it would
 * follow; this is the message that keeps that promise. Below it, its sibling:
 * the payment request for an edit saved without emailing (`INV-LOCKOUT-073`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/core", () => ({ sendEmail }));

import { sendBookingChangeInvoiceEmail, sendBookingChangePaymentRequestEmail } from "@/lib/email/booking-change-invoice";
import { getEmailTemplateDefinition } from "@/lib/email-message-registry";
import { ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES } from "@/lib/booking-email-suppression";
import { BOOKING_URL_TEMPLATE_NAMES } from "@/lib/booking-email-template-contract";
import { renderTemplateString } from "@/lib/email-message-renderer";
import { CHANGE_INVOICE_ALREADY_PAID_SENTENCE, internetBankingAskNote } from "@/lib/booking-modified-email-copy";
import { CLUB_FORMAT_TEST, CLUB_FORMAT_TEST_OTHER } from "./support/club-format-fixture";

const params = {
  bookingId: "booking-1",
  recipientMemberId: "member-1",
  email: "member@example.org",
  firstName: "Eve",
  checkIn: new Date("2026-07-20T00:00:00.000Z"),
  checkOut: new Date("2026-07-22T00:00:00.000Z"),
  invoiceId: "xero-supplementary-id",
  invoiceNumber: "INV-0099",
  amountCents: 5000,
  paymentReference: "BOOKING-AB12CD34",
};
type Params = Parameters<typeof sendBookingChangeInvoiceEmail>[0];
const send = (overrides: Partial<Params> = {}, format = CLUB_FORMAT_TEST) =>
  sendBookingChangeInvoiceEmail({ ...params, ...overrides }, format);
const lastCall = () => sendEmail.mock.calls.at(-1)?.[0];

beforeEach(() => {
  sendEmail.mockReset();
  sendEmail.mockResolvedValue({ status: "queued", emailLogId: "log-1" });
});

describe("the booking change invoice email (#5528)", () => {
  it("sends the member the supplementary invoice's number, amount and the booking's bank reference", async () => {
    await send();
    expect(lastCall()).toMatchObject({
      to: "member@example.org",
      templateName: "booking-change-invoice",
      templateData: {
        firstName: "Eve",
        additionalAmount: "$50.00",
        xeroInvoiceNumber: "INV-0099",
        paymentReference: "BOOKING-AB12CD34",
      },
      bookingContext: { bookingId: "booking-1", recipient: { kind: "member", memberId: "member-1" } },
    });
    for (const value of ["INV-0099", "$50.00", "BOOKING-AB12CD34", "Invoice for Your Booking Change"]) {
      expect(lastCall().html).toContain(value);
    }
  });

  it("is durably queued once per Xero invoice, so a replayed create queues nothing more", async () => {
    await send();
    // The key is the invoice, not the change: a second ask for the same change
    // is a different invoice with a different number.
    expect(lastCall()).toMatchObject({ idempotencyKey: "xero-supplementary-id", deferDelivery: true });
  });

  it("an organisation's booking goes to the public contact, not a member", async () => {
    await send({ recipientMemberId: null });
    expect(lastCall().bookingContext).toEqual({ bookingId: "booking-1", recipient: { kind: "non-login-public-contact" } });
  });

  it("the HTML and the editable body say the same thing, and the HTML escapes what it is given", async () => {
    await send({ firstName: "Eve <b>", invoiceNumber: "INV-<1>", paymentReference: "REF&1" });
    const call = lastCall();
    const definition = getEmailTemplateDefinition("booking-change-invoice");
    if (!definition) throw new Error("missing booking-change-invoice");
    const flat = renderTemplateString(definition.defaultBody, call.templateData);
    for (const line of ["Hi Eve <b>,", "Amount to pay: $50.00", "Invoice number: INV-<1>", "Payment reference: REF&1"]) {
      expect(flat).toContain(line);
    }
    expect(call.html).toContain("Eve &lt;b&gt;");
    expect(call.html).toContain("INV-&lt;1&gt;");
    expect(call.html).toContain("REF&amp;1");
    expect(call.html).not.toContain("<b>,");
  });

  it("tells a member who already paid by the reference not to pay again, in the HTML and the editable body", async () => {
    // The Booking Modified email gave the amount and the reference before this
    // invoice existed, so a member may have paid already (review of #5637).
    await send();
    const definition = getEmailTemplateDefinition("booking-change-invoice");
    if (!definition) throw new Error("missing booking-change-invoice");
    expect(lastCall().html).toContain(CHANGE_INVOICE_ALREADY_PAID_SENTENCE);
    expect(renderTemplateString(definition.defaultBody, lastCall().templateData)).toContain(CHANGE_INVOICE_ALREADY_PAID_SENTENCE);
  });

  it("quotes the invoice number when the payment has no reference", async () => {
    await send({ paymentReference: null });
    expect(lastCall().templateData.paymentReference).toBe("INV-0099");
  });

  it("uses the club's format for the amount", async () => {
    await send({}, CLUB_FORMAT_TEST_OTHER);
    expect(lastCall().templateData.additionalAmount).toContain("CHF");
    expect(lastCall().templateData.additionalAmount).not.toContain("$");
  });

  it("registers the money facts as required, booking-scoped for the No emails switch, with the booking link", () => {
    const definition = getEmailTemplateDefinition("booking-change-invoice");
    expect(definition?.audience).toBe("member");
    expect(definition?.requiredTokens).toEqual(["additionalAmount", "xeroInvoiceNumber", "paymentReference"]);
    expect(ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES.has("booking-change-invoice")).toBe(true);
    expect(BOOKING_URL_TEMPLATE_NAMES.has("booking-change-invoice")).toBe(true);
    expect(definition?.defaultBody).toContain("{{bookingUrl}}");
  });
});

describe("the payment request for an edit saved without emailing (`INV-LOCKOUT-073`)", () => {
  const requestParams = {
    bookingId: "booking-1",
    recipientMemberId: "member-1",
    email: "member@example.org",
    firstName: "Sam",
    checkIn: params.checkIn,
    checkOut: params.checkOut,
    amountCents: 5000,
    paymentReference: "BOOKING-AB12CD34",
    idempotencyKey: "modification-1:5000",
  };
  const NOTE = internetBankingAskNote({ amount: "$50.00", asksAmountNowDue: true, paymentReference: "BOOKING-AB12CD34", changeInvoiceFollows: false });
  const request = (overrides: Partial<Parameters<typeof sendBookingChangePaymentRequestEmail>[0]> = {}, format = CLUB_FORMAT_TEST) =>
    sendBookingChangePaymentRequestEmail({ ...requestParams, ...overrides }, format);

  it("asks for the amount now due, in the Booking Modified email's own words, and says nothing of the change", async () => {
    await request();
    expect(lastCall()).toMatchObject({
      to: "member@example.org",
      subject: expect.stringContaining("Payment needed for your booking change"),
      templateName: "booking-change-payment-request",
      templateData: { firstName: "Sam", additionalAmount: "$50.00", paymentNote: NOTE },
      bookingContext: { bookingId: "booking-1", recipient: { kind: "member", memberId: "member-1" } },
      idempotencyKey: "modification-1:5000",
    });
    // Sent with the save: only a send that failed is the email retry job's.
    expect(lastCall()).not.toHaveProperty("deferDelivery");
    expect(lastCall().html).toContain("Payment Needed");
    expect(lastCall().html).toContain(NOTE);
    expect(lastCall().html).not.toContain("Booking Modified");
  });

  it("the HTML and the editable body say the same thing, and the HTML escapes what it is given", async () => {
    await request({ firstName: "Sam <b>", paymentReference: "REF&1" });
    const definition = getEmailTemplateDefinition("booking-change-payment-request");
    if (!definition) throw new Error("missing booking-change-payment-request");
    const flat = renderTemplateString(definition.defaultBody, lastCall().templateData);
    for (const line of ["Hi Sam <b>, there is an amount to pay on your lodge booking.", "Amount to pay: $50.00", "Payment reference: REF&1.", "If you need the club's bank details, contact the club at"]) {
      expect(flat).toContain(line);
    }
    expect(lastCall().html).toContain("Sam &lt;b&gt;");
    expect(lastCall().html).toContain("Payment reference: REF&amp;1.");
  });

  it("goes to an organisation's public contact, names no reference where there is none, and uses the club's format", async () => {
    await request({ recipientMemberId: null, paymentReference: null }, CLUB_FORMAT_TEST_OTHER);
    expect(lastCall().bookingContext).toEqual({ bookingId: "booking-1", recipient: { kind: "non-login-public-contact" } });
    expect(lastCall().templateData.paymentNote).not.toContain("Payment reference:");
    expect(lastCall().templateData.additionalAmount).toContain("CHF");
  });

  it("registers the amount and how to pay as required, booking-scoped for the No emails switch, with the booking link", () => {
    const definition = getEmailTemplateDefinition("booking-change-payment-request");
    expect(definition?.audience).toBe("member");
    expect(definition?.requiredTokens).toEqual(["additionalAmount", "paymentNote"]);
    expect(ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES.has("booking-change-payment-request")).toBe(true);
    expect(BOOKING_URL_TEMPLATE_NAMES.has("booking-change-payment-request")).toBe(true);
    expect(definition?.defaultBody).toContain("{{bookingUrl}}");
  });
});
