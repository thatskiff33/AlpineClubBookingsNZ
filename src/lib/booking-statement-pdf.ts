/**
 * Draws the booking statement (#5292) with jsPDF, on the server, through the
 * shared booking document kit (`booking-document-pdf.ts`). It lays out only what
 * `buildBookingStatementData` decided: the header, bill-to and stay, any line
 * saying the invoice in Xero does not yet show the latest change, the booking
 * page's account rows, the credit notes by number and purpose, and the fixed
 * line naming where the documents of record are. No GST wording, bank details
 * or line items.
 */
import { amountFieldLabel } from "@/lib/amount-field-copy";
import {
  LINE,
  PAGE,
  drawAmountRows,
  drawBillToAndStay,
  drawDocumentHeader,
  ensureRoom,
  finishDocument,
  newDocumentPen,
  type Pen,
} from "@/lib/booking-document-pdf";
import type { BookingStatementData } from "@/lib/booking-statement";
import type { ClubFormat } from "@/lib/club-format";

const TEXT_WIDTH = PAGE.width - PAGE.margin * 2;

/** A bold section heading, kept on the same page as at least its first line. */
function drawHeading(p: Pen, heading: string) {
  ensureRoom(p, LINE * 3);
  p.doc.setFont("helvetica", "bold");
  p.text(heading, PAGE.margin, p.y);
  p.doc.setFont("helvetica", "normal");
  p.y += LINE + 1;
}

/** Wrapped body text, a new page whenever the next line would not fit. */
function drawParagraph(p: Pen, value: string) {
  for (const line of p.wrap(value, TEXT_WIDTH)) {
    ensureRoom(p, LINE);
    p.drawLines([line], PAGE.margin, p.y);
    p.y += LINE;
  }
}

/** The app's "invoice in Xero does not show the latest change" line, boxed, as the card shows it. */
function drawUpdateNotice(p: Pen, notice: string) {
  const { doc } = p;
  const lines = p.wrap(notice, TEXT_WIDTH - 8);
  const height = lines.length * LINE + 4;
  ensureRoom(p, height + 6);
  doc.setDrawColor(160, 110, 20);
  doc.rect(PAGE.margin, p.y - 4, TEXT_WIDTH, height);
  doc.setDrawColor(0, 0, 0);
  p.drawLines(lines, PAGE.margin + 4, p.y + 1);
  p.y += height + 4;
}

function drawCreditNotes(p: Pen, data: BookingStatementData) {
  drawHeading(p, "Credit notes");
  if (data.creditNotes.length === 0) {
    drawParagraph(p, "None.");
    return;
  }
  for (const note of data.creditNotes) {
    drawParagraph(p, `${note.number ?? "Credit note"}: ${note.label}`);
  }
}

export function renderBookingStatementPdf(data: BookingStatementData, format: ClubFormat): Buffer {
  const p = newDocumentPen(format);

  drawDocumentHeader(p, {
    supplier: data.supplier,
    title: data.title,
    meta: [
      ["Date", data.documentDate],
      ["Booking reference", data.bookingReference],
      ...(data.invoiceNumber ? [["Invoice number", data.invoiceNumber] as const] : []),
    ],
  });
  drawBillToAndStay(p, data);
  if (data.invoiceUpdateNotice) drawUpdateNotice(p, data.invoiceUpdateNotice);

  drawHeading(p, amountFieldLabel("Account", format));
  drawAmountRows(
    p,
    data.rows.map((row) => ({ label: row.label, cents: row.cents, bold: row.emphasis })),
    { rule: false },
  );
  p.y += 4;

  drawCreditNotes(p, data);
  p.y += 4;
  p.doc.setFontSize(9);
  drawParagraph(p, data.sourceNote);

  return finishDocument(p, { supplierName: data.supplier.name, marks: [data.title] });
}
