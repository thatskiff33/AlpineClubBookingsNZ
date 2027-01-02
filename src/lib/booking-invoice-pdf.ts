/**
 * Draws the app's generated booking invoice (#5066, slice 2) with jsPDF, on the
 * server.
 *
 * It only lays out what `buildBookingInvoiceData` decided: no money is worked
 * out here beyond formatting cents in the club's currency and locale
 * (`formatCents`, `INV-CONFIG-006`). The table header repeats on every page.
 *
 * The GST number and "GST included" rows print only on a "Tax invoice" (#5291,
 * `data.taxInvoice`); the plain "Invoice" has no GST wording. Neither prints
 * (owner decisions of 15 Nov 2026 on #5066) a payment box or bank details
 * (#4526), an invoice number or an issuer contact line.
 *
 * The page geometry, header, amount rows and footer are the shared booking
 * document kit's (`booking-document-pdf.ts`), which the statement (#5292) draws
 * with too.
 */
import { amountFieldLabel } from "@/lib/amount-field-copy";
import {
  BOOKING_INVOICE_NOT_YET_APPROVED,
  BOOKING_INVOICE_NOT_YET_APPROVED_NOTE,
  type BookingInvoiceData,
  type BookingInvoiceLine,
} from "@/lib/booking-invoice";
import {
  DOCUMENT_COLUMNS,
  LINE,
  PAGE,
  drawAmountRows,
  drawBillToAndStay,
  drawDocumentHeader,
  ensureRoom,
  finishDocument,
  newDocumentPen,
  right,
  type Pen,
} from "@/lib/booking-document-pdf";
import type { ClubFormat } from "@/lib/club-format";

// Column right edges / left edges for the line table (mm).
const COLUMNS = {
  guest: DOCUMENT_COLUMNS.left,
  category: 74,
  nightsRight: 140,
  rateRight: DOCUMENT_COLUMNS.labelRight,
  amountRight: DOCUMENT_COLUMNS.right,
} as const;

/** A booking the club has not approved yet is marked so, prominently, above everything it bills. */
function drawNotYetApproved(p: Pen) {
  const { doc } = p;
  const note = p.wrap(BOOKING_INVOICE_NOT_YET_APPROVED_NOTE, PAGE.width - PAGE.margin * 2 - 8);
  const height = (note.length + 1) * LINE + 5;
  doc.setDrawColor(160, 40, 40);
  doc.setLineWidth(0.6);
  doc.rect(PAGE.margin, p.y, PAGE.width - PAGE.margin * 2, height);
  doc.setLineWidth(0.2);
  doc.setDrawColor(0, 0, 0);
  doc.setTextColor(160, 40, 40);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(13);
  p.text(BOOKING_INVOICE_NOT_YET_APPROVED.toUpperCase(), PAGE.margin + 4, p.y + 6);
  doc.setTextColor(0, 0, 0);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  p.drawLines(note, PAGE.margin + 4, p.y + 6 + LINE);
  p.y += height + 6;
}

function drawLineTable(p: Pen, lines: readonly BookingInvoiceLine[]) {
  const { doc } = p;
  const drawTableHeader = () => {
    doc.setFillColor(235, 235, 235);
    doc.rect(PAGE.margin, p.y - 4, PAGE.width - PAGE.margin * 2, 7, "F");
    doc.setFont("helvetica", "bold");
    p.text("Guest", COLUMNS.guest + 1, p.y);
    p.text("Category", COLUMNS.category, p.y);
    p.text("Nights", COLUMNS.nightsRight, p.y, right);
    p.text("Rate / night", COLUMNS.rateRight, p.y, right);
    p.text("Amount", COLUMNS.amountRight - 1, p.y, right);
    doc.setFont("helvetica", "normal");
    p.y += 8;
  };
  drawTableHeader();
  for (const line of lines) {
    const columns =
      line.kind === "GUEST"
        ? [
            { lines: p.wrap(line.guest, COLUMNS.category - COLUMNS.guest - 3), x: COLUMNS.guest + 1 },
            { lines: p.wrap(line.category, COLUMNS.nightsRight - COLUMNS.category - 14), x: COLUMNS.category },
          ]
        : [{ lines: p.wrap(line.description, COLUMNS.rateRight - COLUMNS.guest - 20), x: COLUMNS.guest + 1 }];
    const rows = Math.max(...columns.map((column) => column.lines.length));
    ensureRoom(p, rows * LINE + 1, drawTableHeader);
    for (const column of columns) p.drawLines(column.lines, column.x, p.y);
    if (line.kind === "GUEST") {
      p.text(String(line.nights), COLUMNS.nightsRight, p.y, right);
      p.text(p.money(line.ratePerNightCents), COLUMNS.rateRight, p.y, right);
    }
    p.text(p.money(line.amountCents), COLUMNS.amountRight - 1, p.y, right);
    p.y += rows * LINE + 1;
  }
}

export function renderBookingInvoicePdf(data: BookingInvoiceData, format: ClubFormat): Buffer {
  const p = newDocumentPen(format);
  const { doc } = p;

  drawDocumentHeader(p, {
    supplier: data.supplier,
    title: data.title,
    meta: [
      ["Date", data.documentDate],
      ["Booking reference", data.bookingReference],
      ...(data.taxInvoice ? [["GST number", data.taxInvoice.gstNumber] as const] : []),
    ],
  });
  if (data.notYetApproved) drawNotYetApproved(p);
  drawBillToAndStay(p, data);
  drawLineTable(p, data.lines);
  // The total, then the account rows the booking page's card shows, in its words.
  drawAmountRows(p, [
    { label: amountFieldLabel("Total", format), cents: data.totalCents, bold: true },
    ...(data.taxInvoice ? [{ label: "GST included", cents: data.taxInvoice.gstCents, bold: false }] : []),
    ...data.accountRows.map((row) => ({ label: row.label, cents: row.cents, bold: row.emphasis })),
  ]);

  ensureRoom(p, LINE * 2);
  p.y += 8;
  doc.setFont("helvetica", "bold");
  p.text("Thank you for your booking", PAGE.width / 2, p.y, { align: "center" });

  // Footer on every page, repeating the mark on an unapproved booking.
  return finishDocument(p, {
    supplierName: data.supplier.name,
    marks: [data.title, ...(data.notYetApproved ? [BOOKING_INVOICE_NOT_YET_APPROVED] : [])],
  });
}
