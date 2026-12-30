import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/booking-supplementary-invoice-identities", () => ({ readBookingChangeInvoices: read }));
vi.mock("@/lib/xero-invoicing-guard", () => import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"));

import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { setXeroInvoicingEnabled } from "@/lib/__tests__/helpers/xero-invoicing-guard-mock";
import { CHANGE_INVOICE_FOLLOWS_SENTENCE, CHANGE_INVOICE_LABEL, CHANGE_INVOICES_BILLED_SEPARATELY_SENTENCE, internetBankingAskNote } from "@/lib/booking-modified-email-copy";
import type { BookingChangeInvoices } from "@/lib/booking-supplementary-invoice-identities";
import { BookingPaymentCards } from "../_components/booking-payment-cards";
import { InternetBankingPaymentCard } from "../_components/internet-banking-payment-card";
import { loadBookingDetailChangeInvoices } from "../_lib/booking-detail-change-invoices";

/**
 * #5528 (`INV-PAY-170`, owner decision 27 Nov 2026, "invoice to follow"): the
 * member's Internet Banking card. Its amount due is the primary invoice's, so
 * the primary number stays beside it; a change billed on a supplementary
 * invoice is named once Xero has raised it, and said to follow until then, in
 * the "Booking Modified" email's own words.
 */
const ibPayment = { source: "INTERNET_BANKING", status: "PENDING", amountCents: 20_000, reference: "BOOKING-AB12CD34", xeroInvoiceNumber: "INV-0001", xeroInvoiceId: "primary-id" };
const booking = { id: "booking-1", status: "PAYMENT_PENDING", organiserSettled: false, finalPriceCents: 25_000, payment: ibPayment };

const viewer = { canManageBooking: true, isBookingOwner: true, nonOwnerAdminViewer: false, canSeeAdminTools: false, canEditFinance: false } as never;
const access = { isDeleted: false, isDraft: false, isWaitlisted: false, isWaitlistOffered: false } as never;
const payment = { internetBankingPayment: ibPayment } as never;

/** The card as the page renders it, with the change invoices the read returns. */
async function render(changeInvoices: BookingChangeInvoices) {
  read.mockResolvedValue(changeInvoices);
  return renderToStaticMarkup(await InternetBankingPaymentCard({
    booking: booking as never, viewer, access, payment,
    money: bindClubFormat(CLUB_FORMAT_TEST), description: "Pay by internet banking.",
  }));
}

describe("the booking page's Internet Banking card names a change's own invoice (#5528, INV-PAY-170)", () => {
  it("before Xero raises it: says it will follow, in the email's wording, and names no change invoice", async () => {
    const html = await render({ invoices: [], awaitingInvoice: true });
    expect(html).toContain(CHANGE_INVOICE_FOLLOWS_SENTENCE);
    expect(internetBankingAskNote({ amount: "$50.00", asksAmountNowDue: false, changeInvoiceFollows: true })).toContain(CHANGE_INVOICE_FOLLOWS_SENTENCE);
    expect(html).not.toContain(`${CHANGE_INVOICE_LABEL}:`);
    // The amount due is the primary invoice's, so its number stays beside it.
    expect(html).toContain("INV-0001");
  });

  it("once raised: names the change's invoice with its amount, billed apart from the amount due, and no longer says one will follow", async () => {
    const html = await render({ invoices: [{ name: "INV-0042", amountCents: 5000 }], awaitingInvoice: false });
    expect(html).toContain(`${CHANGE_INVOICE_LABEL}:</span> <span class="font-medium">INV-0042</span> ($50.00)`);
    // "Amount due" is the primary invoice's alone, so the change invoices are said to be separate (#5528 review).
    expect(html).toContain(CHANGE_INVOICES_BILLED_SEPARATELY_SENTENCE);
    expect(html).not.toContain(CHANGE_INVOICE_FOLLOWS_SENTENCE);
  });

  it("a change invoice with no amount on record is named without one", async () => {
    const html = await render({ invoices: [{ name: "INV-0042", amountCents: null }], awaitingInvoice: false });
    expect(html).toContain(`${CHANGE_INVOICE_LABEL}:</span> <span class="font-medium">INV-0042</span></div>`);
  });

  it("with no change invoice, the card is as before", async () => {
    const html = await render({ invoices: [], awaitingInvoice: false });
    expect(html).toContain("INV-0001");
    expect(html).not.toContain(CHANGE_INVOICE_LABEL);
    expect(html).not.toContain(CHANGE_INVOICE_FOLLOWS_SENTENCE);
    expect(html).not.toContain(CHANGE_INVOICES_BILLED_SEPARATELY_SENTENCE);
  });

  it("an unnumbered primary invoice is shown by its Xero id, the one rule the email uses (xeroInvoiceDisplayName)", async () => {
    read.mockResolvedValue({ invoices: [], awaitingInvoice: false });
    const html = renderToStaticMarkup(await InternetBankingPaymentCard({
      booking: booking as never, viewer, access, payment: { internetBankingPayment: { ...ibPayment, xeroInvoiceNumber: null } } as never,
      money: bindClubFormat(CLUB_FORMAT_TEST), description: "Pay by internet banking.",
    }));
    expect(html).toContain(`<span class="font-medium">primary-id</span>`);
  });
});

describe("BookingPaymentCards renders the Internet Banking card only while the booking's own payment is owed", () => {
  // The card is async, so its element is asserted on the tree rather than rendered.
  const tree = (bookingOverride: object) => JSON.stringify(BookingPaymentCards({
    booking: { ...booking, ...bookingOverride } as never, waitlistPlace: { position: null, pausedReason: null }, club: {} as never,
    money: bindClubFormat(CLUB_FORMAT_TEST), viewer, access, party: { hasProvisionalChildren: false, provisionalChildGuestCount: 0 } as never,
    payment, messages: { internetBankingPendingDescription: "Pay by internet banking." } as never,
  }), (_key, value) => (typeof value === "function" ? value.name : value));
  it("owed: rendered", () => expect(tree({})).toContain("InternetBankingPaymentCard"));
  it.each([["PENDING", false], ["APPROVED", true]])("owed, with the review %s: rendered %s (ALP-1276)", (adminReviewStatus, shown) =>
    expect(tree({ status: "PAYMENT_PENDING", requiresAdminReview: true, adminReviewStatus }).includes("InternetBankingPaymentCard")).toBe(shown));
  it("paid: not rendered", () => expect(tree({ status: "PAID", payment: { ...ibPayment, status: "SUCCEEDED" } })).not.toContain("InternetBankingPaymentCard"));
});

describe("loadBookingDetailChangeInvoices reads only where the card renders on a linked primary", () => {
  beforeEach(() => { read.mockReset(); read.mockResolvedValue({ invoices: [{ name: "INV-0042", amountCents: 5000 }], awaitingInvoice: false }); setXeroInvoicingEnabled(true); });

  it("returns the change invoices for an owed, linked Internet Banking booking", async () => {
    await expect(loadBookingDetailChangeInvoices({ booking: booking as never, viewer, access, payment })).resolves.toEqual({ invoices: [{ name: "INV-0042", amountCents: 5000 }], awaitingInvoice: false });
    expect(read).toHaveBeenCalledWith("booking-1");
  });

  it.each([
    ["no linked primary invoice", { booking, payment: { internetBankingPayment: { ...ibPayment, xeroInvoiceId: null } } }],
    ["an organiser's place", { booking: { ...booking, organiserSettled: true }, payment }],
    ["a paid booking", { booking: { ...booking, status: "PAID", payment: { ...ibPayment, status: "SUCCEEDED" } }, payment }],
    ["a viewer who cannot manage it", { booking, payment, viewer: { canManageBooking: false } }],
    ["a deleted booking", { booking, payment, access: { isDeleted: true } }],
  ])("reads nothing for %s", async (_label, input) => {
    const result = await loadBookingDetailChangeInvoices({ viewer, access, ...input } as never);
    expect(result).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("with the club's Xero switched off, a queued change invoice is not promised (#5528 review)", async () => {
    read.mockResolvedValue({ invoices: [], awaitingInvoice: true });
    setXeroInvoicingEnabled(false);
    await expect(loadBookingDetailChangeInvoices({ booking: booking as never, viewer, access, payment })).resolves.toBeNull();
    setXeroInvoicingEnabled(true);
    await expect(loadBookingDetailChangeInvoices({ booking: booking as never, viewer, access, payment })).resolves.toEqual({ invoices: [], awaitingInvoice: true });
  });

  it("returns null when there is no change invoice to name or await", async () => {
    read.mockResolvedValue({ invoices: [], awaitingInvoice: false });
    await expect(loadBookingDetailChangeInvoices({ booking: booking as never, viewer, access, payment })).resolves.toBeNull();
  });
});
