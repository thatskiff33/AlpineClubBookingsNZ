import { bookingOwnerEmailContext } from "@/lib/booking-email-contract";
import type { ClubFormat } from "@/lib/club-format";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { bookingChangeInvoiceTemplate } from "@/lib/email-templates/booking";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import { sendEmail } from "./core";

/**
 * #5528 (`INV-PAY-168`, owner decision 27 Nov 2026, "invoice to follow"): the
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
