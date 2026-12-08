import { describe, expect, it, vi } from "vitest";

/**
 * #5292: the statement is built from the booking page's own readers — the
 * summary and update line `resolveBookingInvoiceAccount` gives the card, over
 * the one amount-owed read, and the offer's credit notes — so the two agree.
 */
vi.mock("server-only", () => ({}));

import { renderBookingStatement } from "../_lib/booking-statement-render";
import { requireCalendarDate } from "@/lib/club-time";

const booking = {
  id: "ckbooking1234567",
  memberId: "owner-1",
  member: { id: "owner-1", firstName: "Ada", lastName: "Owner" },
  organisationId: null,
  organisation: null,
  checkIn: new Date("2026-08-03T00:00:00.000Z"),
  checkOut: new Date("2026-08-05T00:00:00.000Z"),
  lodge: { name: "Summit Lodge" },
  guests: [{}, {}],
} as never;

const SUMMARY = {
  totalCents: 45_000,
  changeFeeCents: 5_000,
  creditAppliedCents: 0,
  paidCents: 50_000,
  keptCents: 0,
  balanceCents: 0,
  balanceWhen: "NOW" as const,
};
const NOTICE = "The latest change is not on the invoice in the club's accounts yet.";
const AMOUNT_OWED = { owedCents: 50_000, dueCents: 50_000, appliedCreditCents: 0 };

function dependencies() {
  return {
    supplier: vi.fn(async () => ({ name: "Alpine Sports Club Incorporated", addressLines: ["PO Box 7"] })),
    format: vi.fn(async () => ({ currencyCode: "NZD", locale: "en-NZ" })),
    clubTime: vi.fn(async () => ({ today: () => requireCalendarDate("2026-07-01") }) as never),
    amountOwed: vi.fn(async () => AMOUNT_OWED),
    account: vi.fn(async () => ({ summary: SUMMARY, invoiceUpdateNotice: NOTICE })),
  };
}

describe("renderBookingStatement", () => {
  it("prints the card's account over the page's amount-owed read, with the offer's invoice and credit notes", async () => {
    const deps = dependencies();
    const offer = { invoiceNumber: "INV-0042", creditNotes: [{ creditNoteId: "cn-1", creditNoteNumber: "CN-0007", kind: "REFUND" as const }] };
    const { body, data, summary } = await renderBookingStatement(booking, offer, deps);

    expect(deps.amountOwed).toHaveBeenCalledTimes(1);
    expect(deps.account).toHaveBeenCalledWith(booking, AMOUNT_OWED);
    expect(summary).toBe(SUMMARY);
    expect(body.toString("latin1").startsWith("%PDF-")).toBe(true);
    expect(data).toMatchObject({
      title: "Statement",
      billTo: "Ada Owner",
      placeOfStay: "Summit Lodge",
      documentDate: "1 Jul 2026",
      invoiceNumber: "INV-0042",
      invoiceUpdateNotice: NOTICE,
      stay: { nights: 2, guests: 2 },
      creditNotes: [{ number: "CN-0007", label: "For a refund" }],
    });
    expect(data.rows.map((row) => row.cents)).toEqual([45_000, 5_000, 0, 50_000, 0]);
  });
});
