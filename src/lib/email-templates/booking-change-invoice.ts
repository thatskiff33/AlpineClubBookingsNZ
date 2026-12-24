/**
 * The two notices that ask for a booking change's Internet Banking money
 * outside the "Booking Modified" email. Split off `./booking` for its size
 * budget; the sender module is `src/lib/email/booking-change-invoice.ts`.
 */
import { CHANGE_INVOICE_ALREADY_PAID_SENTENCE } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { escapeHtml } from "./escape";
import {
  alertBox,
  BASE_URL,
  button,
  formatCents,
  heading,
  infoTable,
  invoiceQueryContactSentence,
  layout,
  paragraph,
  supportContactSentence,
} from "./layout";

/**
 * #5528 (`INV-PAY-170`, owner decision 27 Nov 2026, "invoice to follow"): the
 * number of the supplementary invoice an Internet Banking booking's change is
 * billed on, sent once Xero has created it. The "Booking Modified" email said
 * a separate invoice would follow; this is that invoice. The bank reference is
 * the booking's, as on every Internet Banking payment.
 */
export function bookingChangeInvoiceTemplate(data: {
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  amountCents: number;
  xeroInvoiceNumber: string;
  /** The booking's bank reference (`sendBookingChangeInvoiceEmail` says what stands in for a missing one). */
  paymentReference: string;
},
  format: ClubFormat,
): string {
  return layout(`
    ${heading("Invoice for Your Booking Change")}
    ${paragraph(`Hi ${escapeHtml(data.firstName)}, the invoice for the recent change to your booking is ready. Please pay it by internet banking.`)}
    ${infoTable([
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Amount to pay", value: formatCents(data.amountCents, format) },
      { label: "Invoice number", value: escapeHtml(data.xeroInvoiceNumber) },
      { label: "Payment reference", value: escapeHtml(data.paymentReference) },
    ])}
    ${paragraph("Please quote the payment reference above when you pay, so the club can match your payment to your booking.")}
    ${paragraph(escapeHtml(CHANGE_INVOICE_ALREADY_PAID_SENTENCE))}
    ${invoiceQueryContactSentence()}
    ${button("View Booking", BASE_URL + "/bookings")}
  `);
}

/**
 * `INV-LOCKOUT-073` (#1705): what a booking owes after an edit the member was
 * not otherwise emailed about, and how to pay it by Internet Banking. The note
 * is the "Booking Modified" email's own (`internetBankingAskNote`).
 */
export function bookingChangePaymentRequestTemplate(data: {
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  amountCents: number;
  paymentNote: string;
},
  format: ClubFormat,
): string {
  return layout(`
    ${heading("Payment Needed")}
    ${paragraph(`Hi ${escapeHtml(data.firstName)}, there is an amount to pay on your lodge booking.`)}
    ${infoTable([
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Amount to pay", value: formatCents(data.amountCents, format) },
    ])}
    ${alertBox(escapeHtml(data.paymentNote), "warning")}
    ${supportContactSentence("If you need the club's bank details, contact the club at ")}
    ${button("View Booking", BASE_URL + "/bookings")}
  `);
}
