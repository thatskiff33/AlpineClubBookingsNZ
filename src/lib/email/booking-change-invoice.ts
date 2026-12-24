import { bookingOwnerEmailContext } from "@/lib/booking-email-contract";
import { internetBankingAskNote } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { bookingChangeInvoiceTemplate, bookingChangePaymentRequestTemplate } from "@/lib/email-templates/booking-change-invoice";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME } from "./booking-change-payment-request-template";
import { sendEmail } from "./core";

/**
 * #5528 (`INV-PAY-170`, owner decision 27 Nov 2026, "invoice to follow"): the
 * number of the supplementary invoice an Internet Banking booking's change is
 * billed on, to the booking's owner, once Xero has created it. The "Booking
 * Modified" email said a separate invoice would follow (`internetBankingAskNote`);
 * `sendSupplementaryInvoiceNotices` decides which invoices are told.
 *
 * Called by `createXeroSupplementaryInvoice` after the create returns. Durably
 * queued for the retry worker, keyed on the Xero invoice id, so a replayed
 * create (Xero answers its idempotency key with the same invoice) queues
 * nothing more. The member's payment instruction, so outside an officer's
 * per-edit notify choice, as the primary invoice's email is (`INV-LOCKOUT-073`);
 * the per-booking "No emails" switch still withholds it.
 */
export async function sendBookingChangeInvoiceEmail(params: {
  bookingId: string;
  /** The booking owner, or null for an `Organisation` (#3369); see `sendBookingModifiedEmail`. */
  recipientMemberId: string | null;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  invoiceId: string;
  /** What the invoice is called: its number, or its Xero id where it has none (`sendSupplementaryInvoiceNotices`). */
  invoiceNumber: string;
  /** The invoice's total: what it bills, unpaid. */
  amountCents: number;
  /** The booking's bank reference; the invoice number stands in for a payment that has none. */
  paymentReference: string | null;
  lodgeId?: string | null;
},
  format: ClubFormat,
) {
  const data = {
    firstName: params.firstName,
    checkIn: params.checkIn,
    checkOut: params.checkOut,
    amountCents: params.amountCents,
    xeroInvoiceNumber: params.invoiceNumber,
    paymentReference: params.paymentReference || params.invoiceNumber,
  };
  return sendEmail({
    to: params.email,
    subject: `Invoice for your booking change - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => bookingChangeInvoiceTemplate(data, format)),
    bookingContext: bookingOwnerEmailContext(params.bookingId, params.recipientMemberId),
    templateName: "booking-change-invoice",
    templateData: {
      firstName: data.firstName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      additionalAmount: formatMoneyCents(data.amountCents, format),
      xeroInvoiceNumber: data.xeroInvoiceNumber,
      paymentReference: data.paymentReference,
    },
    idempotencyKey: params.invoiceId,
    deferDelivery: true,
    lodgeId: params.lodgeId,
  });
}

/**
 * `INV-LOCKOUT-073` (owner decision 10 July 2026, #1705: Internet Banking
 * payment instructions are always sent): the payment request for a booking edit
 * an officer saved without emailing the member, when the edit's primary invoice
 * is what bills it. That invoice is raised unemailed (`INV-PAY-163`), so with
 * "Booking Modified" skipped nothing else asks. It names the amount now due
 * after credit and how to pay, in the "Booking Modified" email's own words
 * (`internetBankingAskNote`), and nothing about what changed.
 *
 * `sendSilentEditPaymentRequest` decides when it goes. Sent now, as "Booking
 * Modified" is, on a durable row keyed on the edit: a send that fails is the
 * email retry job's, which asks whether it is still wanted before it sends
 * (`silentEditPaymentRequestStillWanted`). The per-booking "No emails" switch
 * still withholds it.
 */
export async function sendBookingChangePaymentRequestEmail(params: {
  bookingId: string;
  /** The booking owner, or null for an `Organisation` (#3369); see `sendBookingModifiedEmail`. */
  recipientMemberId: string | null;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  /** What the booking owes now, after its credit (`primaryInvoiceDueCents`). */
  amountCents: number;
  /** The booking's bank reference, or null for a payment that has none. */
  paymentReference: string | null;
  /** One request per edit (`silentEditPaymentRequestKey`). */
  idempotencyKey: string;
  /** Told the row's id once it is written, which a send that then fails cannot return. */
  onAttemptLogged?: (emailLogId: string) => void;
  lodgeId?: string | null;
},
  format: ClubFormat,
) {
  const additionalAmount = formatMoneyCents(params.amountCents, format);
  const paymentNote = internetBankingAskNote({
    amount: additionalAmount,
    asksAmountNowDue: true,
    paymentReference: params.paymentReference,
    changeInvoiceFollows: false,
  });
  const data = { firstName: params.firstName, checkIn: params.checkIn, checkOut: params.checkOut, amountCents: params.amountCents, paymentNote };
  return sendEmail({
    to: params.email,
    subject: `Payment needed for your booking change - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => bookingChangePaymentRequestTemplate(data, format)),
    bookingContext: bookingOwnerEmailContext(params.bookingId, params.recipientMemberId),
    templateName: BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME,
    templateData: {
      firstName: data.firstName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      additionalAmount,
      paymentNote,
    },
    idempotencyKey: params.idempotencyKey,
    onAttemptLogged: params.onAttemptLogged,
    lodgeId: params.lodgeId,
  });
}
