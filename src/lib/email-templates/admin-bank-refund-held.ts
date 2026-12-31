/**
 * ALP-1230 (`INV-PAY-195`): the admin alert that a bank transfer refund waits
 * for an officer, because a credit note in Xero may be the paperwork for a
 * refund already made, or for a second one.
 *
 * Part of the finance/money-event family (`src/lib/email/admin-alerts-settlement.ts`).
 */
import { escapeHtml } from "./escape";
import { alertBox, button, heading, infoTable, layout, paragraph } from "./layout";
import { heldRefundNote, type HeldRefundNoteFacts } from "@/lib/bank-refund-held-note";
import { formatBookingReference } from "@/lib/booking-reference";
import { emailCalendarDay } from "@/lib/email-templates-club-time";

export function adminBankRefundHeldTemplate(data: HeldRefundNoteFacts & {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  bookingUrl: string;
  reviewUrl: string;
}): string {
  return layout(`
    ${heading("Bank Transfer Refund to Check")}
    ${alertBox(data.held ? "A refund is on hold until you say whether it has already been paid." : "Check the bank account and cash records before you pay this refund.", "warning")}
    ${paragraph(escapeHtml(heldRefundNote(data)))}
    ${infoTable([
      { label: "Member", value: escapeHtml(data.memberName) },
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Booking reference", value: escapeHtml(formatBookingReference(data.bookingId)) },
      { label: "Refund to check", value: escapeHtml(data.amount) },
    ])}
    ${button(data.held ? "Open Refund Requests" : "Open the Refund List", data.reviewUrl, { sameOrigin: true })}
    ${button("Open Booking", data.bookingUrl, { sameOrigin: true })}
  `);
}
