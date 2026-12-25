import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  auditIbSettledCash,
  formatIbSettledCashReport,
  recordedInvoiceCash,
} from "@/lib/ib-settled-cash-audit";
import { invoicePaymentLinkMetadata } from "@/lib/xero-payment-link-metadata";

/**
 * #3979 (`INV-PAY-125`): the read-only report of settled bank-transfer receipts
 * whose figure is not the cash Xero recorded. Report only; nothing is written.
 */
function link(localId: string, invoiceId: string, amount: unknown, status = "AUTHORISED") {
  return { localId, xeroObjectType: "PAYMENT", xeroObjectId: `xpay-${localId}-${amount}`, role: "INVOICE_PAYMENT", metadata: { invoiceId, amount, status } };
}

/** #5749: a link as every writer now stores it (the PARTIAL repair's shape), through the one builder. */
function centsLink(localId: string, invoiceId: string, amountCents: number) {
  return { ...link(localId, invoiceId, undefined), xeroObjectId: `xpay-${localId}-${amountCents}c`, metadata: invoicePaymentLinkMetadata({ invoiceId, amountCents }) };
}

/** The primary-invoice link the inbound sync marks when overpayments or prepayments paid it. */
function allocationsLink(localId: string, invoiceId: string, count = 1) {
  return { localId, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "PRIMARY_INVOICE", metadata: { overpaymentOrPrepaymentAllocations: count } };
}

describe("recordedInvoiceCash", () => {
  it("sums the invoice's recorded payments, leaving out DELETED ones and other invoices", () => {
    expect(
      recordedInvoiceCash(
        [link("p", "inv", 120), link("p", "inv", 80), link("p", "inv", 50, "DELETED"), link("p", "other", 999)],
        "inv",
      ),
    ).toEqual({ evidence: "payments", cashCents: 20_000, allocationsRecorded: false });
  });

  it("says when nothing is recorded, or a figure cannot be read", () => {
    expect(recordedInvoiceCash([], "inv")).toEqual({ evidence: "none", cashCents: null, allocationsRecorded: false });
    // Xero reported the payment with no amount (stored as null), or the stored figure is not a number at all.
    for (const amount of [null, "not a figure"]) {
      expect(recordedInvoiceCash([link("p", "inv", amount)], "inv")).toEqual({
        evidence: "unreadable",
        cashCents: null,
        allocationsRecorded: false,
      });
    }
  });

  it("reads a link stored in integer cents, alone or beside one stored in dollars (#5749)", () => {
    expect(recordedInvoiceCash([centsLink("p", "inv", 12_050)], "inv")).toEqual({
      evidence: "payments",
      cashCents: 12_050,
      allocationsRecorded: false,
    });
    expect(recordedInvoiceCash([link("p", "inv", 80), centsLink("p", "inv", 12_050)], "inv")).toEqual({
      evidence: "payments",
      cashCents: 20_050,
      allocationsRecorded: false,
    });
  });

  it("says whether the invoice's last sync recorded its allocations, a count of none included (#4095 item 13)", () => {
    expect(recordedInvoiceCash([allocationsLink("p", "inv", 0), link("p", "inv", 120)], "inv")).toEqual({
      evidence: "payments",
      cashCents: 12_000,
      allocationsRecorded: true,
    });
    expect(recordedInvoiceCash([allocationsLink("p", "inv", 2), link("p", "inv", 120)], "inv")).toEqual({
      evidence: "allocations",
      cashCents: null,
      allocationsRecorded: true,
    });
  });
});

describe("auditIbSettledCash", () => {
  function db(payments: unknown[], links: unknown[]) {
    const paymentFindMany = vi.fn().mockResolvedValue(payments);
    const linkFindMany = vi.fn().mockResolvedValue(links);
    return {
      store: { payment: { findMany: paymentFindMany }, xeroObjectLink: { findMany: linkFindMany } } as never,
      paymentFindMany,
      linkFindMany,
    };
  }
  const receipt = (id: string, recordedCents: number, refundedAmountCents = 0, rowRefundedCents = 0) => ({
    id,
    bookingId: `b-${id}`,
    amountCents: recordedCents,
    refundedAmountCents,
    booking: { status: "PAID" },
    transactions: [
      {
        kind: "PRIMARY",
        source: "INTERNET_BANKING",
        status: "SUCCEEDED",
        amountCents: recordedCents,
        refundedAmountCents: rowRefundedCents,
        xeroInvoiceId: `inv-${id}`,
        xeroInvoiceNumber: `INV-${id}`,
      },
    ],
  });

  it("lists a stale receipt, passes one that matches, and lists apart one it cannot judge", async () => {
    const { store, paymentFindMany } = db(
      [receipt("stale", 30_000), receipt("fine", 20_000), receipt("overpaid-by-allocation", 20_000)],
      [link("stale", "inv-stale", 200), link("fine", "inv-fine", 200)],
    );

    const result = await auditIbSettledCash(store);

    expect(result.scanned).toBe(3);
    expect(result.differences).toEqual([
      expect.objectContaining({ paymentId: "stale", recordedCents: 30_000, cashCents: 20_000, evidence: "payments" }),
    ]);
    expect(result.unjudged).toEqual([expect.objectContaining({ paymentId: "overpaid-by-allocation", evidence: "none" })]);
    expect(result.folded).toEqual([]);
    // Only bank-transfer payments not settled by hand, on a captured PRIMARY receipt.
    expect(paymentFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ source: "INTERNET_BANKING", manuallyMarkedPaidAt: null }),
      }),
    );

    const report = formatIbSettledCashReport(result, CLUB_FORMAT_TEST);
    expect(report).toContain("recorded figure differs from the cash: 1");
    expect(report).toContain("booking b-stale (PAID) payment stale invoice INV-stale: recorded $300.00, cash $200.00");
    expect(report).toContain("no payment recorded locally");
  });

  it("MUTATION: judges an invoice's receipts together, so a later transfer's own receipt is no difference (ALP-1117)", async () => {
    const twoReceipts = (id: string) => {
      const payment = receipt(id, 12_000);
      return { ...payment, transactions: [...payment.transactions, { ...payment.transactions[0]!, amountCents: 18_000 }] };
    };
    const { store } = db([twoReceipts("later"), twoReceipts("short")], [link("later", "inv-later", 120), link("later", "inv-later", 180), link("short", "inv-short", 250)]);

    const result = await auditIbSettledCash(store);

    expect(result.scanned).toBe(4);
    expect(result.differences).toEqual([expect.objectContaining({ paymentId: "short", recordedCents: 30_000, cashCents: 25_000 })]);
  });

  // #5749: before the reader took cents, a repaired invoice's receipt was listed as "cannot be read".
  it("judges a receipt whose invoice the PARTIAL repair paid, at the cents its link records (#5749)", async () => {
    const { store } = db(
      [receipt("repaired-short", 15_000), receipt("repaired-fine", 12_050)],
      [centsLink("repaired-short", "inv-repaired-short", 12_050), centsLink("repaired-fine", "inv-repaired-fine", 12_050)],
    );

    const result = await auditIbSettledCash(store);

    expect(result.differences).toEqual([
      expect.objectContaining({ paymentId: "repaired-short", recordedCents: 15_000, cashCents: 12_050, evidence: "payments" }),
    ]);
    expect(result.unjudged).toEqual([]);
  });

  it("flags a refunded total beyond the rows, and lists an allocation-paid invoice as not judged (#3979 review G)", async () => {
    const { store } = db(
      [receipt("folded", 30_000, 10_000, 0), receipt("allocated", 20_000)],
      [link("folded", "inv-folded", 300), allocationsLink("allocated", "inv-allocated"), link("allocated", "inv-allocated", 150)],
    );

    const result = await auditIbSettledCash(store);

    expect(result.folded).toEqual([
      expect.objectContaining({ paymentId: "folded", refundedAmountCents: 10_000, rowsRefundedCents: 0 }),
    ]);
    expect(result.differences).toEqual([]);
    expect(result.unjudged).toEqual([expect.objectContaining({ paymentId: "allocated", evidence: "allocations" })]);
    const report = formatIbSettledCashReport(result, CLUB_FORMAT_TEST);
    expect(report).toContain("refunded $100.00, rows record $0.00");
    expect(report).toContain("paid by an applied overpayment or prepayment");
    expect(report).toContain("Correct a receipt and the payment's refunded total TOGETHER");
    expect(report).toContain("the owner or a developer");
  });

  it("says a difference or a missing payment may hide an allocation when the invoice was last synced before they were recorded (#4095 item 13)", async () => {
    const { store } = db(
      [receipt("old-sync", 30_000), receipt("new-sync", 30_000), receipt("old-none", 20_000), receipt("new-none", 20_000)],
      [
        link("old-sync", "inv-old-sync", 200),
        allocationsLink("new-sync", "inv-new-sync", 0),
        link("new-sync", "inv-new-sync", 200),
        allocationsLink("new-none", "inv-new-none", 0),
      ],
    );

    const report = formatIbSettledCashReport(await auditIbSettledCash(store), CLUB_FORMAT_TEST);

    expect(report).toContain(
      "payment old-sync invoice INV-old-sync: recorded $300.00, cash $200.00, payment figure $300.00, refunded $0.00; last synced before overpayment and prepayment allocations were recorded, so one may be missing from the cash",
    );
    expect(report).toContain("payment new-sync invoice INV-new-sync: recorded $300.00, cash $200.00, payment figure $300.00, refunded $0.00\n");
    expect(report).toContain(
      "payment old-none invoice INV-old-none: recorded $200.00; no payment recorded locally - settled before payments were linked, or paid by an overpayment or prepayment before allocations were recorded",
    );
    expect(report).toMatch(/payment new-none invoice INV-new-none: recorded \$200\.00; no payment recorded locally - settled before payments were linked$/m);
  });

  it("reads no links when there is nothing to judge", async () => {
    const { store, linkFindMany } = db([], []);
    expect(await auditIbSettledCash(store)).toEqual({ scanned: 0, differences: [], folded: [], unjudged: [] });
    expect(linkFindMany).not.toHaveBeenCalled();
  });
});
