/**
 * The email-registry entries of the notices that bill a booking change by
 * Internet Banking. Two send a supplementary invoice's number once Xero has
 * raised it: the group organiser's extra invoice (#4299, `INV-PAY-148`) and an
 * Internet Banking member's booking change invoice (#5528, `INV-PAY-170`). The
 * third asks for what a change saved without emailing the member left owing,
 * where the primary invoice bills it (`INV-LOCKOUT-073`). Defined here, beside
 * each other, so `email-message-registry.ts`, past its size budget, spreads
 * each kind once (the `email-message-external-alerts.ts` pattern).
 */
import { internetBankingAskNote } from "@/lib/booking-modified-email-copy";
import { bookingModificationTypeLabel } from "@/lib/booking-money-lines";

/** Default subject and body of the two member notices, for the audit defaults' base map. */
export const BOOKING_CHANGE_INVOICE_NOTICE_DEFAULTS = {
  // #5528 (`INV-PAY-170`): the supplementary invoice an Internet Banking change is billed on.
  "booking-change-invoice": {
    "defaultSubject": "Invoice for your booking change - {{CLUB_LODGE_NAME}}",
    "defaultBody": "Invoice for Your Booking Change\n\nHi {{firstName}}, the invoice for the recent change to your booking is ready. Please pay it by internet banking.\n\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nAmount to pay: {{additionalAmount}}\nInvoice number: {{xeroInvoiceNumber}}\nPayment reference: {{paymentReference}}\n\nPlease quote the payment reference above when you pay, so the club can match your payment to your booking.\n\nIf you have already paid this amount using the payment reference, you do not need to pay again.\n\nIf you need the club's bank details or think this invoice is wrong, contact the club at {{SUPPORT_EMAIL}}.\n\nView Booking: {{BASE_URL}}/bookings"
  },
  // `INV-LOCKOUT-073` (#1705): what a change the member was not emailed about left owing.
  "booking-change-payment-request": {
    "defaultSubject": "Payment needed for your booking change - {{CLUB_LODGE_NAME}}",
    "defaultBody": "Payment Needed\n\nHi {{firstName}}, there is an amount to pay on your lodge booking.\n\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nAmount to pay: {{additionalAmount}}\n\n{{paymentNote}}\n\nIf you need the club's bank details, contact the club at {{SUPPORT_EMAIL}}.\n\nView Booking: {{BASE_URL}}/bookings"
  },
} as const;

/**
 * Tokens an edited body must keep: the invoice number IS the message; the
 * amount (and reference) are how it is paid. The payment request has no invoice
 * number yet, and its `paymentNote` carries the reference.
 */
export const INVOICE_NOTICE_REQUIRED_TOKENS = {
  "group-organiser-extra-invoice": ["joinerName", "changeSummary", "additionalAmount", "xeroInvoiceNumber"],
  "booking-change-invoice": ["additionalAmount", "xeroInvoiceNumber", "paymentReference"],
  "booking-change-payment-request": ["additionalAmount", "paymentNote"],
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
  "booking-change-payment-request": {
    triggerSummary:
      "A booking change saved without emailing the member left an amount owing by Internet Banking on a booking with no Xero invoice yet; the member is asked for that amount",
    frequency:
      "At most once per change, instead of the Booking Modified email; not withheld by the officer's notify choice, as it is the member's payment instruction. Sent as soon as the change is saved. If that send fails, it is not tried again once the booking is paid or cancelled, or a later change alters what is owing",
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
  "booking-change-payment-request": {
    additionalAmount: "$50.00",
    // The sender's own wording of the ask.
    paymentNote: internetBankingAskNote({ amount: "$50.00", asksAmountNowDue: true, paymentReference: "BOOKING-AB12CD34", changeInvoiceFollows: false }),
  },
};
