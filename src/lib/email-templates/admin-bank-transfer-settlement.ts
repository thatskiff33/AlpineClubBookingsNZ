/**
 * #3979 (`INV-PAY-125`): the admin alert for a bank transfer the inbound Xero
 * settle recorded but whose figure needs a person - the stored amount was kept
 * instead of the invoice's cash, or the cash is not what the booking owes -
 * and (#5561, `INV-PAY-180`) for one left above its booking by a credit note
 * that stopped counting.
 *
 * Part of the finance/money-event family (`src/lib/email/admin-alerts-finance.ts`
 * and its settlement sub-module `admin-alerts-settlement.ts`); split off from
 * `./admin-finance` for size.
 */
import { escapeHtml } from "./escape";
import { alertBox, button, formatCents, heading, infoTable, layout, paragraph } from "./layout";
import { ibSettlementFigureParagraph, type IbSettlementKeptReason } from "@/lib/ib-settlement-figure-note";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import type { ClubFormat } from "@/lib/club-format";

// ---- #3979: Admin Alert — bank-transfer amount needs checking ----
//
// Its OWN template, not the generic payment-failure mail it first shipped as:
// nothing failed, the money arrived (#2761's finding about that subject). The
// booking and the Xero invoice are one click away, because checking it needs
// both.
export function adminBankTransferSettlementFigureTemplate(data: {
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  bookingId: string;
  keptReason: IbSettlementKeptReason | null;
  owed: "overpaid" | "underpaid" | null;
  hasSupplementaryInvoice: boolean;
  /** The receipt figure the app recorded. */
  recordedCents: number;
  /** The invoice's cash as Xero reported it, or null when this alert read none. */
  cashCents: number | null;
  /** What the booking owes, when the cash disagrees with it. */
  owedCents: number | null;
  /** #5561: what a credit note that stopped counting left above the booking. */
  uncountedExcessCents: number | null;
  /** #5561: the most this and an alert already emailed can be about together, where they may share money. */
  uncountedWithEarlierAlertsCents: number | null;
  /** #5561: all the paid cancel kept above the price, on an ask it wrote: that can include what a policy kept on an earlier edit. */
  uncountedKeptAboveCents: number | null;
  xeroInvoiceNumber: string | null;
  xeroInvoiceUrl: string | null;
  bookingUrl: string;
  reviewUrl: string;
},
  format: ClubFormat,
): string {
  return layout(`
    ${heading("Bank Transfer Amount Needs Checking")}
    ${alertBox(
      "The amount recorded for this booking's bank transfer needs a person to check it.",
      "warning"
    )}
    ${
      // The SAME sentence the {{settlementFigureNote}} token renders (#2268).
      paragraph(
        ibSettlementFigureParagraph({
          keptReason: data.keptReason,
          owed: data.owed,
          hasSupplementaryInvoice: data.hasSupplementaryInvoice,
          uncountedExcess: data.uncountedExcessCents ? formatCents(data.uncountedExcessCents, format) : null,
          uncountedWithEarlierAlerts: data.uncountedWithEarlierAlertsCents ? formatCents(data.uncountedWithEarlierAlertsCents, format) : null,
          uncountedKeptAbove: data.uncountedKeptAboveCents ? formatCents(data.uncountedKeptAboveCents, format) : null,
        }),
      )
    }
    ${infoTable([
      { label: "Member", value: escapeHtml(data.memberName) },
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Booking", value: escapeHtml(data.bookingId) },
      { label: "Amount recorded", value: formatCents(data.recordedCents, format) },
      { label: "Cash Xero shows", value: data.cashCents === null ? "check in Xero" : formatCents(data.cashCents, format) },
      {
        label: "Booking owes",
        value: data.owedCents === null ? "as recorded" : formatCents(data.owedCents, format),
      },
      {
        label: "Xero invoice",
        value: data.xeroInvoiceNumber ? escapeHtml(data.xeroInvoiceNumber) : "unknown",
      },
    ])}
    ${data.xeroInvoiceUrl ? button("Open the invoice in Xero", data.xeroInvoiceUrl) : ""}
    ${button("Open Booking", data.bookingUrl, { sameOrigin: true })}
    ${button("View Payments", data.reviewUrl, { sameOrigin: true })}
  `);
}
