import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { formatOrganisationLateCashReport, type OrganisationLateCashRow } from "@/lib/organisation-late-cash-audit";

/**
 * ALP-1111: what the report says of an organisation's late transfer once
 * reported as account credit. Which bookings it lists is proved on PostgreSQL in
 * `organisation-late-capacity-hand-back.realdb.test.ts`.
 */
const row: OrganisationLateCashRow = {
  paymentId: "pay-1",
  bookingId: "booking-1",
  xeroInvoiceNumber: "INV-1",
  paymentAmountCents: 30_000,
  refundedAmountCents: 30_000,
  reportedCreditCents: 30_000,
  creditNote: { state: "inXero", xeroCreditNoteId: "note-1" },
  handBackTask: false,
};

describe("formatOrganisationLateCashReport", () => {
  it("says how much was reported as credited, where its note is, and what a person has to do", () => {
    const report = formatOrganisationLateCashReport(
      [
        row,
        { ...row, bookingId: "booking-2", refundedAmountCents: 0, reportedCreditCents: null, creditNote: { state: "queued", status: "PENDING" }, handBackTask: true },
        { ...row, bookingId: "booking-3", xeroInvoiceNumber: null, creditNote: { state: "none" } },
      ],
      CLUB_FORMAT_TEST,
    );
    expect(report).toContain("bookings to check: 3");
    expect(report).toContain("booking booking-1 payment pay-1 invoice INV-1: reported as credited $300.00, payment figure $300.00, refunded $300.00; account-credit note note-1 is in Xero\n");
    expect(report).toContain("reported as credited (not recorded), payment figure $300.00, refunded $0.00; account-credit note not in Xero yet (Xero operation PENDING); a hand-back task names this payment, so read it first");
    expect(report).toContain("invoice not recorded: reported as credited $300.00");
    expect(report).toContain("no account-credit note was queued");
    expect(report).toContain("Do not ask anyone for money from this list.");
  });

  it("says plainly when there is nothing to check", () => {
    expect(formatOrganisationLateCashReport([], CLUB_FORMAT_TEST)).toMatch(/bookings to check: 0$/);
  });
});
