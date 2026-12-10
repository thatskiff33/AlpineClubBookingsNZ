import "server-only";

import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import type { BookingCreditNote } from "@/lib/booking-invoice-access";
import type { BookingInvoiceSummary } from "@/lib/booking-invoice-summary";
import { bookingOwnerName } from "@/lib/booking-owner-name";
import { buildBookingStatementData, type BookingStatementData } from "@/lib/booking-statement";
import { renderBookingStatementPdf } from "@/lib/booking-statement-pdf";
import { getClubFormat } from "@/lib/club-format-settings";
import { getClubInvoiceSupplier } from "@/lib/club-invoice-supplier";
import { formatClubDate } from "@/lib/club-time";
import { clubTime } from "@/lib/club-time/server";
import { resolveBookingInvoiceAccount } from "./booking-invoice-account";
import type { BookingDetailRecord } from "./load-booking-detail";

const statementDependencies = {
  supplier: getClubInvoiceSupplier,
  format: getClubFormat,
  clubTime,
  amountOwed: (booking: BookingDetailRecord) => readBookingAmountOwed(booking),
  account: resolveBookingInvoiceAccount,
};

/**
 * The booking statement for a `XERO_INVOICE` offer (#5292): builds it from the
 * booking page's own readers and renders the PDF. Read-only: no provider call
 * and no write (the caller audits the download).
 *
 * The figures and the "invoice in Xero does not show the latest change" line
 * are `resolveBookingInvoiceAccount`'s over the one amount-owed read
 * (`readBookingAmountOwed`), exactly what the page's Invoice and credits card
 * shows; the credit notes are the offer's own list. The date is the club's
 * today in club time, never the server's.
 */
export async function renderBookingStatement(
  booking: BookingDetailRecord,
  offer: { invoiceNumber: string | null; creditNotes: readonly BookingCreditNote[] },
  dependencies = statementDependencies,
): Promise<{ body: Buffer; data: BookingStatementData; summary: BookingInvoiceSummary }> {
  const [supplier, format, club, amountOwed] = await Promise.all([
    dependencies.supplier(),
    dependencies.format(),
    dependencies.clubTime(),
    dependencies.amountOwed(booking),
  ]);
  const account = await dependencies.account(booking, amountOwed);
  const data = buildBookingStatementData({
    bookingId: booking.id,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    guestCount: booking.guests.length,
    billToName: bookingOwnerName(booking),
    supplier,
    lodgeName: booking.lodge.name,
    invoiceNumber: offer.invoiceNumber,
    creditNotes: offer.creditNotes,
    summary: account.summary,
    invoiceUpdateNotice: account.invoiceUpdateNotice,
    documentDate: formatClubDate(club.today(), format),
    format,
  });
  return { body: renderBookingStatementPdf(data, format), data, summary: account.summary };
}
