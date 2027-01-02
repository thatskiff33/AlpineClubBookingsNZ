import { beforeEach, describe, expect, it, vi } from "vitest";
import { Invoice, Payment } from "xero-node";

/** #4519 (Ledger M7, `INV-MONEY-061`): which doors one read of a charge's invoice reaches, and in what order. */
const mocks = vi.hoisted(() => {
  const links = vi.fn();
  return { charge: vi.fn(), links, tx: { xeroObjectLink: { findMany: links } } };
});
vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/prisma", () => ({ prisma: {
  membershipSubscriptionCharge: { findUnique: mocks.charge }, xeroObjectLink: { findMany: mocks.links },
  $transaction: async (run: (tx: unknown) => unknown) => run(mocks.tx),
} }));
import {
  lockSubscriptionCharges, postSubscriptionXeroReceipt, reverseSubscriptionXeroReceipt, reverseSubscriptionXeroReceiptsOfVoid, TEST_JOURNAL, topUpSubscriptionManualReceipt,
} from "./support/subscription-doors-double";
import { recordSubscriptionInvoicePayments } from "@/lib/subscription-xero-receipts";

const pay = (paymentID: string, amount: number, status = Payment.StatusEnum.AUTHORISED): Payment => ({ paymentID, amount, status, date: "2026-06-20" });
const read = (payments: Payment[], status = Invoice.StatusEnum.AUTHORISED, deletedPaymentIds?: string[]) =>
  recordSubscriptionInvoicePayments({ tenantId: "t", invoice: { invoiceID: "inv", payments, status, currencyCode: "NZD" }, deletedPaymentIds });
const order = (door: { mock: { invocationCallOrder: number[] } }) => door.mock.invocationCallOrder[0]!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.charge.mockResolvedValue({ id: "c" });
  mocks.links.mockResolvedValue([]);
});

describe("recordSubscriptionInvoicePayments (#4519)", () => {
  it("takes deleted payments out, then posts the others, then tops a hand mark up, holding the charge", async () => {
    mocks.links.mockResolvedValue([{ xeroObjectId: "retired" }]);
    await read([pay("new", 115), pay("gone", 50, Payment.StatusEnum.DELETED)], undefined, ["confirmed"]);
    expect(lockSubscriptionCharges).toHaveBeenCalledExactlyOnceWith(mocks.tx, ["c"]);
    expect(reverseSubscriptionXeroReceipt.mock.calls.map((call) => (call[2] as { paymentId: string }).paymentId)).toEqual(["confirmed", "gone", "retired"]);
    expect(postSubscriptionXeroReceipt).toHaveBeenCalledExactlyOnceWith(mocks.tx, TEST_JOURNAL,
      { paymentId: "new", amountCents: 11_500, paidOn: "2026-06-20", tenantId: "t", invoiceId: "inv", chargeId: "c", currency: "NZD" });
    expect(topUpSubscriptionManualReceipt).toHaveBeenCalledExactlyOnceWith(mocks.tx, TEST_JOURNAL, { chargeId: "c" });
    expect(order(lockSubscriptionCharges)).toBeLessThan(order(reverseSubscriptionXeroReceipt));
    expect(order(reverseSubscriptionXeroReceipt)).toBeLessThan(order(postSubscriptionXeroReceipt));
    expect(order(postSubscriptionXeroReceipt)).toBeLessThan(order(topUpSubscriptionManualReceipt));
    expect(reverseSubscriptionXeroReceiptsOfVoid).not.toHaveBeenCalled();
  });

  it.each([Invoice.StatusEnum.VOIDED, Invoice.StatusEnum.DELETED])("an invoice that reads %s has no payment left, whatever the read lists", async (status) => {
    await read([], status);
    await read([pay("stale", 50)], status);
    expect(reverseSubscriptionXeroReceiptsOfVoid.mock.calls.map((call) => call[2])).toEqual([{ chargeId: "c", invoiceId: "inv" }, { chargeId: "c", invoiceId: "inv" }]);
    expect(postSubscriptionXeroReceipt).not.toHaveBeenCalled();
  });

  it("a payment confirmed deleted while the charge's row was waited for is not recorded: what the app holds is read again under the row", async () => {
    mocks.links.mockResolvedValueOnce([]);
    mocks.links.mockResolvedValueOnce([{ xeroObjectId: "gone-since" }]);
    await read([pay("new", 115)]);
    expect(order(lockSubscriptionCharges)).toBeLessThan(mocks.links.mock.invocationCallOrder[1]!);
    expect(reverseSubscriptionXeroReceipt.mock.calls.map((call) => (call[2] as { paymentId: string }).paymentId)).toEqual(["gone-since"]);
  });

  it("does nothing for an invoice no charge names, or a live one with no payment to read", async () => {
    await read([]);
    mocks.charge.mockResolvedValue(null);
    await read([pay("a", 1)], Invoice.StatusEnum.VOIDED);
    expect(lockSubscriptionCharges).not.toHaveBeenCalled();
  });

  it("posts exact whole cents only", async () => {
    await read([pay("fraction", 10.005), pay("none", 0), { amount: 5 }]);
    expect(postSubscriptionXeroReceipt).not.toHaveBeenCalled();
  });
});
