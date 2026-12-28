/** What a Xero invoice answer proves about its cash, and whether all of it was read (`INV-PAY-025`, `INV-PAY-026`). */
import type { Invoice } from "xero-node";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { classifyXeroInvoiceCashEvidence, quantifyXeroInvoiceCashCents } from "@/lib/xero-inbound/invoice-cash-evidence";

type Case = [name: string, invoice: Record<string, unknown>, expected: { evidence: string; knownCents: number; complete: boolean }, appAllocated?: [string, number][]];

const overpayment = (appliedAmount: unknown, extra: Record<string, unknown> = {}) => ({ overpaymentID: "o-1", appliedAmount, ...extra });

/** Both answers together: the two readers must agree on what is money. */
const read = (invoice: Record<string, unknown>, appAllocated: [string, number][] = []) => ({
  evidence: classifyXeroInvoiceCashEvidence(invoice as unknown as Invoice, new Map(appAllocated)),
  ...quantifyXeroInvoiceCashCents(invoice as unknown as Invoice, new Map(appAllocated)),
});

describe("an invoice answer with no payment fields (ALP-1224)", () => {
  it.each<Case>([
    ["MUTATION: an applied overpayment is only the least that was paid", { overpayments: [overpayment(50)] }, { evidence: "cash", knownCents: 5_000, complete: false }],
    ["MUTATION: an applied prepayment is only the least that was paid", { prepayments: [{ prepaymentID: "r-1", appliedAmount: 50 }] }, { evidence: "cash", knownCents: 5_000, complete: false }],
    ["MUTATION: null fields are missing fields", { amountPaid: null, payments: null, overpayments: [overpayment(50)] }, { evidence: "cash", knownCents: 5_000, complete: false }],
    ["MUTATION: nothing at all was read", {}, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: an overpayment applied at $0 proves no cash", { overpayments: [overpayment(0)] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: nor does it beside a total that cannot be read", { amountPaid: "50", overpayments: [overpayment(0)] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: nor one with no applied amount and a total of $0", { overpayments: [overpayment(undefined, { total: 0 })] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: an overpayment with neither amount readable may be cash", { overpayments: [overpayment(undefined)] }, { evidence: "cash", knownCents: 0, complete: false }],
    ["an overpayment with no applied amount is still cash", { overpayments: [overpayment(undefined, { total: 50 })] }, { evidence: "cash", knownCents: 5_000, complete: false }],
    ["the app's own credit is no cash", { overpayments: [overpayment(50)] }, { evidence: "indeterminate", knownCents: 0, complete: false }, [["o-1", 5_000]]],
  ])("%s", (_name, invoice, expected, appAllocated) => {
    expect(read(invoice, appAllocated)).toEqual(expected);
  });
});

describe("an invoice answer with either payment field stays as it was", () => {
  it.each<Case>([
    ["the total alone", { amountPaid: 100 }, { evidence: "cash", knownCents: 10_000, complete: true }],
    ["the payments alone", { payments: [{ paymentID: "p-1", amount: 100, status: "AUTHORISED" }] }, { evidence: "cash", knownCents: 10_000, complete: true }],
    ["no payments listed, and an overpayment", { payments: [], overpayments: [overpayment(50)] }, { evidence: "cash", knownCents: 5_000, complete: true }],
    ["a total of $0, and an overpayment", { amountPaid: 0, overpayments: [overpayment(50)] }, { evidence: "cash", knownCents: 5_000, complete: true }],
    ["MUTATION: a total of $0, and an overpayment applied at $0: the settle's own $0 alert answers", { amountPaid: 0, overpayments: [overpayment(0)] }, { evidence: "cash", knownCents: 0, complete: true }],
    ["MUTATION: no payments listed, and an overpayment applied at $0", { payments: [], overpayments: [overpayment(0)] }, { evidence: "cash", knownCents: 0, complete: true }],
    ["an overpayment of an unknown applied amount: its total is the most it can be", { amountPaid: 0, overpayments: [overpayment(undefined, { total: 50 })] }, { evidence: "cash", knownCents: 5_000, complete: false }],
    ["an unreadable total beside the payments", { amountPaid: "100", payments: [{ paymentID: "p-1", amount: 100, status: "AUTHORISED" }] }, { evidence: "cash", knownCents: 10_000, complete: false }],
    ["no cash", { amountPaid: 0, payments: [] }, { evidence: "none", knownCents: 0, complete: true }],
  ])("%s", (_name, invoice, expected, appAllocated) => {
    expect(read(invoice, appAllocated)).toEqual(expected);
  });
});

// Cash that quantifies to nothing and is not fully read is credited at the
// payment's own amount, so a $0 document may not be the only evidence for it.
describe("a $0 document never turns a partly read answer into cash (ALP-1224)", () => {
  it.each<Case>([
    ["MUTATION: an unreadable total, and no payments listed", { amountPaid: "50", payments: [], overpayments: [overpayment(0)] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: an unreadable total, and only a reversed payment", { amountPaid: "50", payments: [{ paymentID: "p-1", amount: 50, status: "DELETED" }], prepayments: [{ prepaymentID: "r-1", appliedAmount: 0 }] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: a total of $0, and a document with no applied amount and a total of $0", { amountPaid: 0, overpayments: [overpayment(undefined, { total: 0 })] }, { evidence: "none", knownCents: 0, complete: false }],
    ["a payment that is listed is still cash", { amountPaid: "50", payments: [{ paymentID: "p-1", amount: 50, status: "AUTHORISED" }], overpayments: [overpayment(0)] }, { evidence: "cash", knownCents: 5_000, complete: false }],
  ])("%s", (_name, invoice, expected, appAllocated) => {
    expect(read(invoice, appAllocated)).toEqual(expected);
  });
});

// ALP-1287: Xero gave a paid total the app cannot read, so an empty list is no proof that nothing was paid.
describe("an unreadable total with no payment left to count proves nothing either way (ALP-1287)", () => {
  const reversed = { paymentID: "p-1", amount: 50, status: "DELETED" };
  it.each<Case>([
    ["MUTATION: no payments listed", { amountPaid: "50", payments: [] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: only a reversed payment", { amountPaid: "50", payments: [reversed] }, { evidence: "indeterminate", knownCents: 0, complete: false }],
    ["MUTATION: only the app's own credit", { amountPaid: "50", payments: [], overpayments: [overpayment(50)] }, { evidence: "indeterminate", knownCents: 0, complete: false }, [["o-1", 5_000]]],
    ["MUTATION: with no total at all, an empty list says no cash", { payments: [] }, { evidence: "none", knownCents: 0, complete: true }],
    ["MUTATION: with no total at all, a list of reversed payments says no cash", { amountPaid: null, payments: [reversed] }, { evidence: "none", knownCents: 0, complete: true }],
  ])("%s", (_name, invoice, expected, appAllocated) => {
    expect(read(invoice, appAllocated)).toEqual(expected);
  });
});
