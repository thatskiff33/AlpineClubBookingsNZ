/**
 * ALP-1131, ALP-1136, ALP-1245 (`INV-PAY-184`, `INV-PAY-188`, `INV-PAY-192`): the admin alert for bank transfer money on
 * a cancelled booking's Xero invoice that the app cannot place. It can't tell how
 * much was paid before the cancel, or the money rests on a refund task closed as
 * raised in error, or a refund only its Xero credit note records may have given
 * it back. It raised no task for that money and credited none
 * of it. Nothing on the payments board shows it, so this email is the prompt.
 *
 * Part of the finance/money-event family (`src/lib/email/admin-alerts-finance.ts`
 * and its settlement sub-module `admin-alerts-settlement.ts`).
 */
import { escapeHtml } from "./escape";
import { alertBox, button, formatCents, heading, infoTable, layout, paragraph } from "./layout";
import { formatBookingReference } from "@/lib/booking-reference";
import { type LateCashAfterCancelAmounts, lateCashAfterCancelNote } from "@/lib/late-cash-after-cancel-note";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";

// Its OWN template, not the generic payment-failure mail: nothing failed, the
// money arrived. The booking and the Xero invoice are one click away, because
// checking it needs both.
export function adminLateCashAfterCancelTemplate(data: LateCashAfterCancelAmounts & {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  xeroInvoiceNumber: string | null;
  xeroInvoiceUrl: string | null;
  bookingUrl: string;
  reviewUrl: string;
},
  format: ClubFormat,
): string {
  return layout(`
    ${heading("Money on a Cancelled Booking's Invoice")}
    ${alertBox("This booking's invoice holds bank transfer money the app can't place. The app has not refunded or credited that money, so a person needs to check it.", "warning")}
    ${paragraph(escapeHtml(lateCashAfterCancelNote(data, (cents) => formatCents(cents, format))))}
    ${infoTable([
      { label: "Member", value: escapeHtml(data.memberName) },
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Booking reference", value: escapeHtml(formatBookingReference(data.bookingId)) },
      { label: "Amount to check", value: formatCents(data.newMoneyCents, format) },
      { label: "Invoice shows", value: formatCents(data.invoiceCashCents, format) },
      { label: "Xero invoice", value: data.xeroInvoiceNumber ? escapeHtml(data.xeroInvoiceNumber) : "unknown" },
    ])}
    ${data.xeroInvoiceUrl ? button("Open the invoice in Xero", data.xeroInvoiceUrl) : ""}
    ${button("Open Booking", data.bookingUrl, { sameOrigin: true })}
    ${button("View Payments", data.reviewUrl, { sameOrigin: true })}
  `);
}
