/**
 * The email-registry entries of the two notices that send a supplementary
 * invoice's number once Xero has raised it: the group organiser's extra invoice
 * (#4299, `INV-PAY-148`) and an Internet Banking member's booking change
 * invoice (#5528, `INV-PAY-169`). Defined here, beside each other, so
 * `email-message-registry.ts`, past its size budget, spreads each kind once
 * (the `email-message-external-alerts.ts` pattern).
 */
import { bookingModificationTypeLabel } from "@/lib/booking-money-lines";

/** Tokens an edited body must keep: the invoice number IS the message; the amount (and reference) are how it is paid. */
export const INVOICE_NOTICE_REQUIRED_TOKENS = {
  "group-organiser-extra-invoice": ["joinerName", "changeSummary", "additionalAmount", "xeroInvoiceNumber"],
  "booking-change-invoice": ["additionalAmount", "xeroInvoiceNumber", "paymentReference"],
};

/** When each notice goes and how often, for the registry's `TEMPLATE_TRIGGER_METADATA`. */
export const INVOICE_NOTICE_TRIGGERS = {
  "group-organiser-extra-invoice": {
    triggerSummary:
      "A change increased the cost of a place in an organiser-paid Internet Banking group, and an extra invoice was raised to the organiser (#4299)",
    frequency: "Once per extra invoice, to the organiser; scoped to the organiser's booking",
  },
  "booking-change-invoice": {
    triggerSummary:
      "A change raised what an Internet Banking booking costs and Xero has created the supplementary invoice billing it; the member is sent its number (#5528)",
    frequency:
      "Once per supplementary invoice, usually after the Booking Modified email said it would follow (not while Xero is switched off); not withheld by the officer's notify choice, as it is the member's payment instruction",
  },
};

/** Preview samples a sender can produce, for `TEMPLATE_SAMPLE_VALUE_OVERRIDES` (`email-message-template-sample-overrides.ts`). */
export const INVOICE_NOTICE_SAMPLES = {
  "group-organiser-extra-invoice": {
    joinerName: "Sam Joiner",
    // The sender's own wording of a change (`bookingModificationTypeLabel`).
    changeSummary: bookingModificationTypeLabel("DATE_CHANGE"),
    additionalAmount: "$65.00",
    xeroInvoiceNumber: "INV-0042",
  },
  "booking-change-invoice": {
    additionalAmount: "$50.00",
    xeroInvoiceNumber: "INV-0042",
    paymentReference: "BOOKING-AB12CD34",
  },
};
