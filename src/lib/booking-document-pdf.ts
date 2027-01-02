/**
 * The shared jsPDF kit for the app's booking documents (#5066's generated
 * invoice, #5292's statement): Helvetica-safe text and money, the page
 * geometry, the supplier-and-meta header, the bill-to and stay block, the
 * amount rows and the footer. Each document lays out only what its own data
 * module decided; nothing here works out money beyond formatting cents in the
 * club's currency and locale (`formatCents`, `INV-CONFIG-006`).
 */
import { jsPDF } from "jspdf";

import type { ClubFormat } from "@/lib/club-format";
import type { ClubInvoiceSupplier } from "@/lib/club-invoice-supplier";
import { formatCents, formatCentsWithCurrencyCode } from "@/lib/utils";

export const PAGE = { width: 210, height: 297, margin: 18 } as const;
const FOOTER_Y = PAGE.height - 12;
const CONTENT_BOTTOM = PAGE.height - 24;
export const LINE = 5;
/** The supplier block's width (mm), clear of the title and date on the right. */
const SUPPLIER_WIDTH = 100;
/** The widest a header `meta` value may be (mm), leaving room for its label beside the supplier block. */
const META_VALUE_WIDTH = 40;

/** The kit's shared x positions (mm): labels end at `labelRight`, amounts at `right`. */
export const DOCUMENT_COLUMNS = {
  left: PAGE.margin,
  /** Where the stay block and the amount rows' rule start. */
  middle: 94,
  labelRight: 166,
  right: PAGE.width - PAGE.margin,
} as const;

/** Characters outside Latin-1 that WinAnsi (and so Helvetica) still draws. */
const WIN_ANSI_EXTRAS = "•–—‘’“”€";
const UNICODE_MINUS = String.fromCharCode(0x2212);

/**
 * One character as Helvetica can draw it, or null when it cannot. The Unicode
 * minus (U+2212, which sv-SE, nb-NO and fi-FI put before a negative amount) is
 * the ASCII hyphen-minus; anything else outside Latin-1 folds to its base
 * letter (a Māori macron, a narrow no-break space) when it has one.
 */
function pdfChar(char: string): string | null {
  if (char.codePointAt(0)! <= 0xff || WIN_ANSI_EXTRAS.includes(char)) return char;
  if (char === UNICODE_MINUS) return "-";
  const folded = char.normalize("NFKD").replace(/\p{M}/gu, "");
  return folded && [...folded].every((c) => c.codePointAt(0)! <= 0xff) ? folded : null;
}

/**
 * jsPDF's built-in Helvetica covers WinAnsi only. Names can carry macrons and
 * other letters outside it (Māori names, for example), which would print as
 * garbage, so each character is drawn as `pdfChar` gives it, or "?" when it
 * has no drawable form.
 */
export function pdfSafeText(value: string): string {
  return [...value].map((char) => pdfChar(char) ?? "?").join("");
}

/**
 * An amount in the club's currency and locale, drawable: `formatCents`, unless
 * that has a character Helvetica cannot draw even folded (`zł`, `₹`, `₺`, `₩`,
 * `₽`), when the same amount is formatted with the ISO code instead
 * (`formatCentsWithCurrencyCode`). Never a hand-built string.
 */
export function pdfMoney(cents: number, format: ClubFormat): string {
  const symbol = formatCents(cents, format);
  const drawable = [...symbol].every((char) => pdfChar(char) !== null);
  return pdfSafeText(drawable ? symbol : formatCentsWithCurrencyCode(cents, format));
}

export type Pen = {
  doc: jsPDF;
  y: number;
  text: (value: string, x: number, y: number, options?: { align?: "left" | "right" | "center" }) => void;
  wrap: (value: string, width: number) => string[];
  drawLines: (lines: readonly string[], x: number, top: number) => void;
  money: (cents: number) => string;
};

export const right = { align: "right" as const };

/** A new A4 document and the pen every drawing step writes through. */
export function newDocumentPen(format: ClubFormat): Pen {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  return {
    doc,
    y: PAGE.margin + 4,
    text: (value, x, y, options) => doc.text(pdfSafeText(value), x, y, options),
    // Long text wraps onto several lines; every caller advances by the lines it
    // actually drew, so a wrapped row never overlaps the next one.
    wrap: (value, width) => doc.splitTextToSize(pdfSafeText(value), width) as string[],
    drawLines: (lines, x, top) => lines.forEach((line, index) => doc.text(line, x, top + index * LINE)),
    money: (cents) => pdfMoney(cents, format),
  };
}

/** A new page when `needed` (mm) does not fit, then `onNewPage` (a table header, say). */
export function ensureRoom(p: Pen, needed: number, onNewPage?: () => void) {
  if (p.y + needed <= CONTENT_BOTTOM) return;
  p.doc.addPage();
  p.y = PAGE.margin + 4;
  onNewPage?.();
}

/** Supplier on the left, the title and the `meta` label/value pairs on the right. */
export function drawDocumentHeader(
  p: Pen,
  header: { supplier: ClubInvoiceSupplier; title: string; meta: ReadonlyArray<readonly [string, string]> },
) {
  const { doc } = p;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  const supplierLines = p.wrap(header.supplier.name, SUPPLIER_WIDTH);
  p.drawLines(supplierLines, PAGE.margin, p.y);
  doc.setFontSize(22);
  p.text(header.title, DOCUMENT_COLUMNS.right, p.y + 2, right);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  let y = p.y + supplierLines.length * LINE + 1;
  // Each address line wraps within the supplier column, so a long one never
  // runs under the date and booking reference.
  const addressLines = header.supplier.addressLines.flatMap((line) => p.wrap(line, SUPPLIER_WIDTH));
  p.drawLines(addressLines, PAGE.margin, y);
  y += addressLines.length * LINE;

  let metaY = PAGE.margin + 14;
  for (const [label, value] of header.meta) {
    doc.setFont("helvetica", "normal");
    // A long value (a GST number, say) wraps, and moves its label left, so
    // neither runs over the other or into the supplier column.
    const valueLines = p.wrap(value, META_VALUE_WIDTH);
    const widest = Math.max(...valueLines.map((line) => doc.getTextWidth(line)));
    valueLines.forEach((line, index) => doc.text(line, DOCUMENT_COLUMNS.right, metaY + index * LINE, right));
    doc.setFont("helvetica", "bold");
    p.text(`${label}:`, Math.min(DOCUMENT_COLUMNS.labelRight - 2, DOCUMENT_COLUMNS.right - widest - 2), metaY, right);
    doc.setFont("helvetica", "normal");
    metaY += valueLines.length * LINE;
  }
  p.y = Math.max(y, metaY) + 4;
}

export type DocumentStay = { checkIn: string; checkOut: string; nights: number; guests: number };

/** "Bill to" on the left, the place and dates of the stay beside it. */
export function drawBillToAndStay(p: Pen, block: { billTo: string; placeOfStay: string; stay: DocumentStay }) {
  const { doc } = p;
  const stayX = DOCUMENT_COLUMNS.middle;
  doc.setFont("helvetica", "bold");
  p.text("Bill to", PAGE.margin, p.y);
  p.text("Stay", stayX, p.y);
  doc.setFont("helvetica", "normal");
  p.y += LINE;
  const billToLines = p.wrap(block.billTo, stayX - PAGE.margin - 6);
  p.drawLines(billToLines, PAGE.margin, p.y);
  const { stay } = block;
  const stayLines = [
    ...p.wrap(`Place of stay: ${block.placeOfStay}`, DOCUMENT_COLUMNS.right - stayX),
    `Check-in: ${stay.checkIn}`,
    `Check-out: ${stay.checkOut}`,
    `${stay.nights} night${stay.nights === 1 ? "" : "s"} • ${stay.guests} guest${stay.guests === 1 ? "" : "s"}`,
  ].map(pdfSafeText);
  p.drawLines(stayLines, stayX, p.y);
  p.y += LINE * Math.max(stayLines.length, billToLines.length) + 6;
}

export type DocumentAmountRow = { label: string; cents: number; bold: boolean };

/**
 * Amount rows, each label right-aligned before its amount: under a rule after
 * a table (the invoice's lines), or with none where a heading introduces them
 * (the statement).
 */
export function drawAmountRows(p: Pen, rows: readonly DocumentAmountRow[], options: { rule: boolean } = { rule: true }) {
  const { doc } = p;
  ensureRoom(p, (LINE + 1) * rows.length + 6);
  p.y += 2;
  if (options.rule) doc.line(DOCUMENT_COLUMNS.middle, p.y - 3, DOCUMENT_COLUMNS.right, p.y - 3);
  for (const row of rows) {
    doc.setFont("helvetica", row.bold ? "bold" : "normal");
    p.text(row.label, DOCUMENT_COLUMNS.labelRight, p.y, right);
    p.text(p.money(row.cents), DOCUMENT_COLUMNS.right - 1, p.y, right);
    p.y += LINE + 1;
  }
  doc.setFont("helvetica", "normal");
}

/**
 * The footer's left text, fitted to `width` (mm) so it never runs into
 * "Page x of y": the `marks` (the title, and any mark such as "Not yet
 * approved") are always kept whole, and only the supplier's name is
 * shortened, with an ellipsis.
 */
function footerText(p: Pen, supplierName: string, marks: readonly string[], width: number): string {
  const suffix = marks.join(" • ");
  const fits = (text: string) => p.doc.getTextWidth(pdfSafeText(text)) <= width;
  let name = supplierName;
  if (fits(`${name} • ${suffix}`)) return `${name} • ${suffix}`;
  while (name.length > 0 && !fits(`${name}... • ${suffix}`)) name = name.slice(0, -1).trimEnd();
  return name ? `${name}... • ${suffix}` : suffix;
}

/** The footer on every page, then the finished document's bytes. */
export function finishDocument(p: Pen, footer: { supplierName: string; marks: readonly string[] }): Buffer {
  const { doc } = p;
  const pages = doc.getNumberOfPages();
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  const pageLabelWidth = doc.getTextWidth(`Page ${pages} of ${pages}`);
  const text = footerText(p, footer.supplierName, footer.marks, DOCUMENT_COLUMNS.right - PAGE.margin - pageLabelWidth - 6);
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page);
    p.text(text, PAGE.margin, FOOTER_Y);
    p.text(`Page ${page} of ${pages}`, DOCUMENT_COLUMNS.right, FOOTER_Y, right);
  }
  return Buffer.from(doc.output("arraybuffer"));
}
