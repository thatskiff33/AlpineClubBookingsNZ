import { describe, expect, it } from "vitest";
import { Payment } from "xero-node";

import {
  invoicePaymentLinkMetadata,
  invoicePaymentLinkMetadataFromXero,
  readPaymentLinkAmountCents,
} from "@/lib/xero-payment-link-metadata";

/**
 * #5749 (`INV-MONEY`, `INV-SSOT`): a payment link's amount is written in one
 * shape, integer cents, and read in either shape a stored link can hold.
 */
describe("invoicePaymentLinkMetadata", () => {
  it("stores the amount as integer cents, never as dollars, and reads back the same cents", () => {
    const metadata = invoicePaymentLinkMetadata({ invoiceId: "inv_1", amountCents: 12_050 });
    expect(metadata).toEqual({ invoiceId: "inv_1", amountCents: 12_050 });
    expect(readPaymentLinkAmountCents(metadata)).toBe(12_050);
  });

  it("keeps what the inbound sync records beside the amount, nulls included", () => {
    expect(
      invoicePaymentLinkMetadata({
        invoiceId: null,
        creditNoteId: "cn_1",
        amountCents: null,
        date: "2026-07-01",
        paymentType: null,
        status: "AUTHORISED",
      }),
    ).toEqual({ invoiceId: null, creditNoteId: "cn_1", amountCents: null, date: "2026-07-01", paymentType: null, status: "AUTHORISED" });
  });

  it("carries no key it does not name, so Xero's dollar amount cannot ride in on the input", () => {
    const input = { invoiceId: "inv_1", amountCents: 100, amount: 1 };
    expect(invoicePaymentLinkMetadata(input)).toEqual({ invoiceId: "inv_1", amountCents: 100 });
  });

  it("refuses an amount that is not whole cents", () => {
    expect(() => invoicePaymentLinkMetadata({ invoiceId: "inv_1", amountCents: 120.5 })).toThrow(/whole cents/);
    expect(() => invoicePaymentLinkMetadata({ invoiceId: "inv_1", amountCents: Number.NaN })).toThrow(/whole cents/);
  });
});

describe("invoicePaymentLinkMetadataFromXero", () => {
  // The inbound syncs hold Xero's dollars. They hand over the payment, never an amount, so a dollar
  // figure cannot be stored where cents are wanted (120.50 stored as 120 cents would read as $1.20).
  it("converts Xero's dollars to integer cents itself and reads back the same cents", () => {
    const metadata = invoicePaymentLinkMetadataFromXero(
      { amount: 120.5, date: "2026-07-01", status: Payment.StatusEnum.AUTHORISED },
      { invoiceId: "inv_1" },
    );
    expect(metadata).toEqual({ invoiceId: "inv_1", amountCents: 12_050, date: "2026-07-01", paymentType: null, status: "AUTHORISED" });
    expect(readPaymentLinkAmountCents(metadata)).toBe(12_050);
  });

  it("stores no amount, never zero, where Xero reported none, and keeps the credit note it names", () => {
    expect(invoicePaymentLinkMetadataFromXero({}, { invoiceId: null, creditNoteId: "cn_1" })).toEqual({
      invoiceId: null,
      creditNoteId: "cn_1",
      amountCents: null,
      date: null,
      paymentType: null,
      status: null,
    });
  });

  it("takes only what it names from Xero's payment, so nothing else Xero sent is stored", () => {
    const payment = { amount: 0.1 + 0.2, paymentID: "xpay_1", bankAmount: 0.3, reference: "private" };
    expect(invoicePaymentLinkMetadataFromXero(payment, { invoiceId: "inv_1", creditNoteId: null })).toEqual({
      invoiceId: "inv_1",
      creditNoteId: null,
      amountCents: 30,
      date: null,
      paymentType: null,
      status: null,
    });
  });
});

describe("readPaymentLinkAmountCents", () => {
  it("reads a link stored before #5749 with Xero's dollars as `amount`", () => {
    expect(readPaymentLinkAmountCents({ invoiceId: "inv_1", amount: 120.5 })).toBe(12_050);
    expect(readPaymentLinkAmountCents({ invoiceId: "inv_1", amount: 0.1 + 0.2 })).toBe(30);
  });

  it("prefers `amountCents` where a link holds both", () => {
    expect(readPaymentLinkAmountCents({ amountCents: 12_050, amount: 999 })).toBe(12_050);
  });

  // The PARTIAL repair's "already paid?" check read numeric text before #5749; reading it still means that
  // check never stops recognising a payment it used to, which would send the payment again.
  it("reads numeric text as the number it spells, as the repair's check always has", () => {
    expect(readPaymentLinkAmountCents({ amountCents: "12050" })).toBe(12_050);
    expect(readPaymentLinkAmountCents({ amount: "120.50" })).toBe(12_050);
  });

  it("reads nothing it cannot trust as money: no amount, null, words, a fraction of a cent, or no record", () => {
    for (const metadata of [
      {},
      { amount: null, amountCents: null },
      { amount: "a hundred" },
      { amountCents: "" },
      { amountCents: 120.5 },
      // A fraction of a cent is never rescued by the dollars beside it.
      { amountCents: 120.5, amount: 1.2 },
      { amount: Number.POSITIVE_INFINITY },
      null,
      "12050",
      [12_050],
    ]) {
      expect(readPaymentLinkAmountCents(metadata)).toBeNull();
    }
  });
});
