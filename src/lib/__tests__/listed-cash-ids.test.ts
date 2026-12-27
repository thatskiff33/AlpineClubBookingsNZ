/** ALP-1136 (`INV-PAY-188`): which Xero payments an invoice lists as its cash, or null when the list cannot say. */
import type { Invoice } from "xero-node";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { listedCashIds } from "@/lib/xero-inbound/invoice-cash-evidence";

const ids = (invoice: Record<string, unknown>, appAllocated: [string, number][] = []) => listedCashIds(invoice as unknown as Invoice, new Map(appAllocated));
const paid = (paymentID: string | undefined, status = "AUTHORISED") => ({ paymentID, amount: 100, status });
const overpaid = (overpaymentID: string | undefined, appliedAmount: number) => ({ overpaymentID, appliedAmount, total: 500 });

describe("listedCashIds", () => {
  it.each<[string, string[] | null, Record<string, unknown>, [string, number][]?]>([
    ["every payment", ["p-1", "p-2"], { amountPaid: 200, payments: [paid("p-1"), paid("p-2")] }],
    ["MUTATION: not one reversed in Xero", ["p-2"], { amountPaid: 100, payments: [paid("p-1", "DELETED"), paid("p-2")] }],
    ["an overpayment and a prepayment put on the invoice", ["p-1", "o-1", "r-1"], { amountPaid: 100, payments: [paid("p-1")], overpayments: [overpaid("o-1", 50)], prepayments: [{ prepaymentID: "r-1", appliedAmount: 20, total: 20 }] }],
    ["MUTATION: not an overpayment that is wholly the app's own credit", ["p-1"], { amountPaid: 100, payments: [paid("p-1")], overpayments: [overpaid("o-1", 50)] }, [["o-1", 5_000]]],
    ["one that holds more than the app's own credit", ["p-1", "o-1"], { amountPaid: 100, payments: [paid("p-1")], overpayments: [overpaid("o-1", 50)] }, [["o-1", 4_999]]],
    ["MUTATION: unknown when any payment has no id", null, { amountPaid: 200, payments: [paid("p-1"), paid(undefined)] }],
    ["MUTATION: unknown when cash is reported and none is listed", null, { amountPaid: 200 }],
    ["MUTATION: unknown when the payments are missing, whatever else is listed", null, { amountPaid: 200, overpayments: [overpaid("o-1", 50)] }],
    ["unknown for an empty invoice", null, { amountPaid: 0, payments: [] }],
  ])("%s", (_label, expected, invoice, appAllocated) => {
    expect(ids(invoice, appAllocated)).toEqual(expected);
  });
});
