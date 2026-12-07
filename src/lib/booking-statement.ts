/**
 * THE BOOKING STATEMENT (#5292), as plain data: one PDF for a booking on a
 * club that uses Xero, with the invoice, each credit note, the payments and the
 * balance (owner decisions of 17 Nov 2026 on PR #5201, point 4, and of 20 Nov
 * 2026 on #5066).
 *
 * Its figures are the booking page's Invoice and credits card's, row for row:
 * `bookingInvoiceSummaryRows` over the same `bookingInvoiceSummary` (`INV-SSOT`, `INV-MONEY`), never re-summed or
 * re-worded. Payments are that summary's one net row ("Paid, less refunds and
 * credits returned"), not an itemised history. Each credit note is listed by
 * its number and what it is for (`BOOKING_CREDIT_NOTE_KIND_LABEL`, the card's
 * words), with no amount: the app holds no per-note figure of its own.
 *
 * It is not the invoice of record and says so: no GST wording, no bank details,
 * no line items. The invoice and credit notes of record are Xero's, downloaded
 * beside it.
 *
 * Pure: everything the PDF prints, in integer cents.
 */
import { BOOKING_CREDIT_NOTE_KIND_LABEL } from "@/lib/booking-credit-note-labels";
import type { BookingCreditNote } from "@/lib/booking-invoice-access";
import type { BookingInvoiceSummary } from "@/lib/booking-invoice-summary";
import { bookingInvoiceSummaryRows, type BookingInvoiceSummaryRow } from "@/lib/booking-invoice-summary-rows";
import { formatBookingReference } from "@/lib/booking-reference";
import type { ClubInvoiceSupplier } from "@/lib/club-invoice-supplier";
import { calendarDateOfDateOnlyInstant, formatClubLongWeekdayDate, type ClubDateFormat } from "@/lib/club-time";
import { getStayNights } from "@/lib/policies/pricing";

export const BOOKING_STATEMENT_TITLE = "Statement";

/** The fixed line that says what the statement is drawn from, and where the documents of record are. */
export const BOOKING_STATEMENT_SOURCE_NOTE =
  "From the club's booking records; the invoice and credit notes of record are in the club's accounts.";

export interface BookingStatementInput {
  bookingId: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  /** `bookingOwnerName`: the organisation, else the member. */
  billToName: string;
  supplier: ClubInvoiceSupplier;
  lodgeName: string;
  /** The offer's primary Xero invoice number, when Xero gave one. */
  invoiceNumber: string | null;
  /** The offer's credit notes (`readBookingCreditNotes`). */
  creditNotes: readonly BookingCreditNote[];
  /** `resolveBookingInvoiceAccount`: the card's summary and its update line. */
  summary: BookingInvoiceSummary;
  invoiceUpdateNotice: string | null;
  /**
   * The download date, already formatted: the club's today through
   * `formatClubDate`, by the caller (`INV-SSOT-001`, as `BookingInvoiceInput`).
   */
  documentDate: string;
  format: ClubDateFormat;
}

export interface BookingStatementCreditNote {
  number: string | null;
  label: string;
}

export interface BookingStatementData {
  title: typeof BOOKING_STATEMENT_TITLE;
  supplier: ClubInvoiceSupplier;
  documentDate: string;
  bookingReference: string;
  invoiceNumber: string | null;
  billTo: string;
  placeOfStay: string;
  stay: { checkIn: string; checkOut: string; nights: number; guests: number };
  /** The card's rows, in its order and words. */
  rows: BookingInvoiceSummaryRow[];
  creditNotes: BookingStatementCreditNote[];
  invoiceUpdateNotice: string | null;
  sourceNote: typeof BOOKING_STATEMENT_SOURCE_NOTE;
}

export function buildBookingStatementData(input: BookingStatementInput): BookingStatementData {
  return {
    title: BOOKING_STATEMENT_TITLE,
    supplier: input.supplier,
    documentDate: input.documentDate,
    bookingReference: formatBookingReference(input.bookingId),
    invoiceNumber: input.invoiceNumber,
    billTo: input.billToName,
    placeOfStay: input.lodgeName,
    stay: {
      checkIn: formatClubLongWeekdayDate(calendarDateOfDateOnlyInstant(input.checkIn), input.format),
      checkOut: formatClubLongWeekdayDate(calendarDateOfDateOnlyInstant(input.checkOut), input.format),
      nights: getStayNights(input.checkIn, input.checkOut).length,
      guests: input.guestCount,
    },
    rows: bookingInvoiceSummaryRows(input.summary),
    creditNotes: input.creditNotes.map((note) => ({
      number: note.creditNoteNumber,
      label: BOOKING_CREDIT_NOTE_KIND_LABEL[note.kind],
    })),
    invoiceUpdateNotice: input.invoiceUpdateNotice,
    sourceNote: BOOKING_STATEMENT_SOURCE_NOTE,
  };
}
