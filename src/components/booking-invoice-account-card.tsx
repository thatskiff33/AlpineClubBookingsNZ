"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { BookingDocumentDownloadButton } from "@/components/download-invoice-button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BOOKING_CREDIT_NOTE_KIND_LABEL } from "@/lib/booking-credit-note-labels";
import type { BookingCreditNote, BookingInvoiceAccount } from "@/lib/booking-invoice-access";
import { bookingInvoiceSummaryRows } from "@/lib/booking-invoice-summary-rows";
import { formatCents } from "@/lib/utils";

/**
 * The booking's invoice account (#5066; owner decision on PR #5201, 17 Nov
 * 2026), after the Payment card whenever the page offers an invoice — Xero's,
 * or with Xero off the app's own: a line when the app knows the invoice in Xero
 * does not show the latest change, a short summary from the app's own records
 * (`bookingInvoiceSummaryRows`; the generated invoice prints the same account rows), and
 * one download per Xero credit note raised against the booking (none with Xero
 * off). With Xero's invoice on offer it also offers the booking statement
 * (#5292): one PDF of these same rows and credit notes. Renders the server's
 * answer only; the routes re-check everything.
 */
export function BookingInvoiceAccountCard({
  bookingId,
  creditNotes,
  account,
  offersStatement,
}: {
  bookingId: string;
  creditNotes: readonly BookingCreditNote[];
  account: BookingInvoiceAccount;
  /** True only for Xero's invoice (`XERO_INVOICE`); the route refuses any other offer. */
  offersStatement: boolean;
}) {
  const format = useClubFormat();
  const { summary } = account;
  const rows = bookingInvoiceSummaryRows(summary);
  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Invoice and credits</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {account.invoiceUpdateNotice && (
          <p role="status" className="rounded-md bg-warning-3 p-3 text-sm text-warning-11">
            {account.invoiceUpdateNotice}
          </p>
        )}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm" aria-label="Booking account summary">
          {rows.map(({ label, cents }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right font-medium">{formatCents(cents, format)}</dd>
            </div>
          ))}
        </dl>
        {offersStatement && (
          <BookingDocumentDownloadButton
            href={`/api/bookings/${bookingId}/invoice/statement`}
            label="Download statement"
            documentName="statement"
            fallbackName="statement.pdf"
          />
        )}
        {creditNotes.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Credit notes</h3>
            <ul className="space-y-2">
              {creditNotes.map((note) => (
                <li key={note.creditNoteId} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-muted-foreground">{BOOKING_CREDIT_NOTE_KIND_LABEL[note.kind]}</span>
                  <BookingDocumentDownloadButton
                    href={`/api/bookings/${bookingId}/invoice/credit-notes/${encodeURIComponent(note.creditNoteId)}`}
                    label={note.creditNoteNumber ? `Download credit note ${note.creditNoteNumber}` : "Download credit note"}
                    documentName="credit note"
                    fallbackName="credit-note.pdf"
                  />
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
