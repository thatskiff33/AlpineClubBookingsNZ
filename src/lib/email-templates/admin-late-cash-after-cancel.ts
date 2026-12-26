/**
 * ALP-1131 (`INV-PAY-184`): the admin alert for bank transfer money on a
 * cancelled booking's Xero invoice that the app cannot place: it can't tell
 * how much was paid before the cancel, so it raised no task and credited
 * nothing. Nothing on the payments board shows it, so this email is the prompt.
 *
 * Part of the finance/money-event family (`src/lib/email/admin-alerts-finance.ts`
 * and its settlement sub-module `admin-alerts-settlement.ts`).
 */
import { escapeHtml } from "./escape";
import { alertBox, button, formatCents, heading, infoTable, layout, paragraph } from "./layout";
import { formatBookingReference } from "@/lib/booking-reference";
import { lateCashAfterCancelParagraph } from "@/lib/late-cash-after-cancel-note";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";

/** What one notice says, its amounts in integer cents. */
export type LateCashAfterCancelAmounts = {
  /** The invoice's bank-transfer cash, in all. */
  invoiceCashCents: number;
  /** What the app's receipts held of it before the report that raised the notice. */
  receiptCents: number;
  /** Receipts that same report made the app record, or 0. */
  justRecordedCents: number;
  /** The highest total an earlier notice named for this invoice, or null on the first. */
  toldOfCents: number | null;
  /** What the officers are asked to check. */
  newMoneyCents: number;
  /** Whether the payment is, or was once, on another invoice too. */
  otherInvoice: boolean;
};

/** The one sentence set the HTML and the {{lateCashNote}} token render (#2268). */
export function lateCashAfterCancelNote(amounts: LateCashAfterCancelAmounts, format: ClubFormat): string {
  return lateCashAfterCancelParagraph({
    invoiceCash: formatCents(amounts.invoiceCashCents, format),
    receipts: formatCents(amounts.receiptCents, format),
    justRecorded: amounts.justRecordedCents > 0 ? formatCents(amounts.justRecordedCents, format) : null,
    toldOf: amounts.toldOfCents === null ? null : formatCents(amounts.toldOfCents, format),
    newMoney: formatCents(amounts.newMoneyCents, format),
    otherInvoice: amounts.otherInvoice,
  });
}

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
    ${alertBox("This booking's invoice holds bank transfer money the app can't place. Nothing was refunded or credited, so a person needs to check it.", "warning")}
    ${paragraph(escapeHtml(lateCashAfterCancelNote(data, format)))}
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
