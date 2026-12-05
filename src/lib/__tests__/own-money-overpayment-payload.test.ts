import { describe, expect, it } from "vitest";
import { buildOwnMoneyOverpaymentPayload, readOwnMoneyOverpaymentPayload } from "@/lib/own-money-overpayment-payload";
import { receiptMismatch } from "@/lib/xero-own-money-overpayment";

// #5527: what approval stores for the receipt, read back by the outbox and the officer's Retry.
const stored = buildOwnMoneyOverpaymentPayload({
  memberCreditId: "lot-1", amountCents: 12_500, receiptAccount: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091", receivedOn: "2026-07-01", approvedContactId: "contact-1",
});

describe("the own-money receipt payload", () => {
  it("reads back exactly what approval stored, with or without a contact", () => {
    expect(readOwnMoneyOverpaymentPayload(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(readOwnMoneyOverpaymentPayload({ ...stored, approvedContactId: null })).toEqual({ ...stored, approvedContactId: null });
  });

  it("refuses a payload it cannot send as approved: no lot, bad cents, an unknown account, no code or a bad date", () => {
    for (const broken of [
      { memberCreditId: "" }, { amountCents: 0 }, { amountCents: 12.5 }, { receiptAccount: "GOODWILL" }, { bankAccountCode: "" }, { receivedOn: "1 July 2026" }, { receivedOn: "2026-02-30" }, { queueType: "ADMIN_GRANT_CREDIT_NOTE" },
    ]) {
      expect(readOwnMoneyOverpaymentPayload({ ...stored, ...broken })).toBeNull();
    }
  });
});

describe("whether a receipt in Xero is exactly this credit's", () => {
  const expected = { contactId: "contact-1", cents: 12_500, bankAccountCode: "091", reference: "App credit lot-1", currencyCode: "NZD" };
  const exact = {
    bankTransactionId: "bt-1", overpaymentId: "op-1", contactId: "contact-1", type: "RECEIVE-OVERPAYMENT", status: "AUTHORISED",
    cents: 12_500, bankAccountCode: "091", reference: "App credit lot-1", currencyCode: "NZD",
  };

  it("adopts only an exact match", () => {
    expect(receiptMismatch(exact, expected)).toBeNull();
  });

  it("names why any other is not adopted", () => {
    expect(receiptMismatch({ ...exact, status: "DELETED" }, expected)).toMatch(/removed/);
    expect(receiptMismatch({ ...exact, type: "RECEIVE" }, expected)).toMatch(/not a receive overpayment/);
    expect(receiptMismatch({ ...exact, overpaymentId: "" }, expected)).toMatch(/no overpayment/);
    expect(receiptMismatch({ ...exact, contactId: "contact-2" }, expected)).toMatch(/another Xero contact/);
    expect(receiptMismatch({ ...exact, cents: 12_499 }, expected)).toMatch(/amount differs/);
    expect(receiptMismatch({ ...exact, bankAccountCode: "090" }, expected)).toMatch(/another bank account/);
    expect(receiptMismatch({ ...exact, reference: "App credit lot-2" }, expected)).toMatch(/reference differs/);
    expect(receiptMismatch({ ...exact, currencyCode: "AUD" }, expected)).toMatch(/currency differs/);
    expect(receiptMismatch({ ...exact, currencyCode: null }, expected)).toMatch(/currency differs/);
  });
});
