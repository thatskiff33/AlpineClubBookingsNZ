import { describe, expect, it } from "vitest";

import { pdfMoney } from "@/lib/booking-document-pdf";
import { bookingInvoiceSummary, type BookingInvoiceSummaryBooking } from "@/lib/booking-invoice-summary";
import { bookingInvoiceSummaryRows } from "@/lib/booking-invoice-summary-rows";
import {
  BOOKING_STATEMENT_SOURCE_NOTE,
  buildBookingStatementData,
  type BookingStatementInput,
} from "@/lib/booking-statement";
import { renderBookingStatementPdf } from "@/lib/booking-statement-pdf";

/**
 * #5292: the booking statement for a club that uses Xero prints the booking
 * page's Invoice and credits card's figures, row for row and in integer cents,
 * with the invoice number and each credit note by number and purpose, and
 * nothing that would make it read as the invoice of record.
 */
const FORMAT = { currencyCode: "NZD", locale: "en-NZ" };
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** A booking as the page loads it, enough for `bookingInvoiceSummary` (its own test's shape). */
function booking(
  overrides: Partial<BookingInvoiceSummaryBooking> = {},
  payment: Partial<NonNullable<BookingInvoiceSummaryBooking["payment"]>> = {},
): BookingInvoiceSummaryBooking {
  return {
    status: "PAID",
    deletedAt: null,
    manualRefundTasks: [],
    creditsFromCancellation: [],
    organiserSettled: false,
    parentBookingId: null,
    finalPriceCents: 60_000,
    payment: {
      status: "SUCCEEDED",
      source: "STRIPE",
      amountCents: 60_000,
      refundedAmountCents: 0,
      changeFeeCents: 0,
      _count: { transactions: 1 },
      dashboardRefundAnswers: [],
      recoveryOperations: [],
      refunds: [],
      ...payment,
    },
    ...overrides,
  } as BookingInvoiceSummaryBooking;
}

const owed = (owedCents: number, appliedCreditCents = 0) => ({
  owedCents,
  dueCents: Math.max(0, owedCents),
  appliedCreditCents,
});

/** The page's figures for each case the card distinguishes. */
const CASES = [
  ["a plain paid booking", bookingInvoiceSummary(booking(), owed(60_000))],
  [
    "a date change with a change fee",
    bookingInvoiceSummary(
      booking({ finalPriceCents: 45_000 }, { status: "PARTIALLY_REFUNDED", refundedAmountCents: 10_000, changeFeeCents: 5_000 }),
      owed(50_000),
    ),
  ],
  [
    "a reduction refunded only in part (kept under the change terms)",
    bookingInvoiceSummary(booking({ finalPriceCents: 45_000 }, { status: "PARTIALLY_REFUNDED", refundedAmountCents: 7_500 }), owed(45_000)),
  ],
  [
    "a booking held for review",
    bookingInvoiceSummary(
      booking({ status: "AWAITING_REVIEW" }, { status: "PENDING", source: "INTERNET_BANKING", amountCents: 60_000 }),
      owed(60_000),
    ),
  ],
  [
    "a booking part-paid with account credit",
    bookingInvoiceSummary(booking({}, { amountCents: 50_000 }), owed(50_000, 10_000)),
  ],
] as const;

function input(overrides: Partial<BookingStatementInput> = {}): BookingStatementInput {
  return {
    bookingId: "ckbooking1234567",
    checkIn: day("2026-08-03"),
    checkOut: day("2026-08-05"),
    guestCount: 2,
    billToName: "Aroha Smith",
    supplier: { name: "Alpine Sports Club Incorporated", addressLines: ["PO Box 7", "Ohakune 4625"] },
    lodgeName: "Summit Lodge",
    invoiceNumber: "INV-0042",
    creditNotes: [
      { creditNoteId: "xero-cn-1", creditNoteNumber: "CN-0007", kind: "CHANGE" },
      { creditNoteId: "xero-cn-2", creditNoteNumber: "CN-0009", kind: "CREDIT_USED" },
    ],
    summary: CASES[0][1],
    invoiceUpdateNotice: null,
    documentDate: "1 July 2026",
    format: FORMAT,
    ...overrides,
  };
}

const pdfText = (buffer: Buffer) => buffer.toString("latin1");
/**
 * A string as jsPDF writes it inside a PDF text literal: brackets and
 * backslashes escaped, and the euro sign as its WinAnsi byte (0x80).
 */
const inPdf = (value: string) => value.replace(/([()\\])/g, "\\$1").replace(/€/g, "\x80");

describe("buildBookingStatementData", () => {
  it("is fed cases that each exercise the row they are named for", () => {
    expect(CASES[1][1].changeFeeCents).toBeGreaterThan(0);
    expect(CASES[2][1].keptCents).toBeGreaterThan(0);
    expect(CASES[3][1]).toMatchObject({ balanceWhen: "AFTER_REVIEW", balanceCents: 60_000 });
    expect(CASES[4][1].creditAppliedCents).toBeGreaterThan(0);
  });

  it.each(CASES)("prints exactly the card's rows for %s, in integer cents", (_label, summary) => {
    const data = buildBookingStatementData(input({ summary }));
    expect(data.rows).toEqual(bookingInvoiceSummaryRows(summary));
    // Every row is a figure the summary holds, never a re-summed one.
    const figures = new Set(Object.values(summary).filter((value) => typeof value === "number"));
    for (const row of data.rows) {
      expect(Number.isInteger(row.cents)).toBe(true);
      expect(figures.has(row.cents)).toBe(true);
    }
  });

  it("names the invoice, each credit note by number and purpose, and the stay", () => {
    const data = buildBookingStatementData(input());
    expect(data).toMatchObject({
      title: "Statement",
      invoiceNumber: "INV-0042",
      bookingReference: "CKBOOKIN",
      billTo: "Aroha Smith",
      placeOfStay: "Summit Lodge",
      stay: { nights: 2, guests: 2 },
      creditNotes: [
        { number: "CN-0007", label: "For a change to the booking" },
        { number: "CN-0009", label: "Account credit used on this booking" },
      ],
      sourceNote: BOOKING_STATEMENT_SOURCE_NOTE,
    });
  });
});

describe("renderBookingStatementPdf", () => {
  it.each(CASES)("prints every figure of %s, each credit note and the source line", (_label, summary) => {
    const data = buildBookingStatementData(input({ summary }));
    const content = pdfText(renderBookingStatementPdf(data, FORMAT));
    expect(content.startsWith("%PDF-")).toBe(true);
    for (const row of data.rows) {
      expect(content).toContain(`(${inPdf(row.label)})`);
      expect(content).toContain(`(${inPdf(pdfMoney(row.cents, FORMAT))})`);
    }
    for (const expected of [
      "(Statement)",
      "(INV-0042)",
      "CN-0007: For a change to the booking",
      "CN-0009: Account credit used on this booking",
      "Account \\(NZD\\)",
      "From the club's booking records; the invoice and credit notes of record are in the club's",
    ]) {
      expect(content).toContain(expected);
    }
  });

  it("says when there are no credit notes, and prints the invoice update line when the app has one", () => {
    const notice = "A change to this booking could not be made to the invoice in the club's accounts, so the invoice does not show it.";
    const content = pdfText(renderBookingStatementPdf(buildBookingStatementData(input({ creditNotes: [], invoiceUpdateNotice: notice })), FORMAT));
    expect(content).toContain("(None.)");
    expect(content).toContain("A change to this booking could not be made");
  });

  it("prints no GST wording, bank details or line items", () => {
    const content = pdfText(renderBookingStatementPdf(buildBookingStatementData(input()), FORMAT));
    expect(content).not.toMatch(/GST/i);
    expect(content).not.toMatch(/\btax\b/i);
    expect(content).not.toMatch(/direct credit|Account number|bank/i);
    expect(content).not.toContain("Rate / night");
    expect(content).not.toContain("(Invoice)");
  });

  it("draws a macron name in its base letters, never a ?", () => {
    const content = pdfText(renderBookingStatementPdf(buildBookingStatementData(input({ billToName: "Āwhina Tūhoe" })), FORMAT));
    expect(content).toContain("(Awhina Tuhoe)");
  });

  it("prints an sv-SE statement's amounts as the club's locale formats them, with no ?", () => {
    const sv = { currencyCode: "EUR", locale: "sv-SE" };
    const data = buildBookingStatementData(input({ summary: CASES[1][1], format: sv }));
    const content = pdfText(renderBookingStatementPdf(data, sv));
    for (const row of data.rows) {
      const amount = pdfMoney(row.cents, sv);
      expect(amount).not.toContain("?");
      expect(content).toContain(`(${inPdf(amount)})`);
    }
  });
});
