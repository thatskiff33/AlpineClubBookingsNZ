import { PaymentSource } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { deriveSettlementKind } from "@/lib/admin-operational-state";
import type { CancellationCreditEntry } from "@/lib/payment-status-display";

const ISSUED_CREDIT: CancellationCreditEntry = {
  amountCents: 3000,
  description: "Cancellation refund for booking abc123",
  type: "CANCELLATION_REFUND",
  restoredFromBookingId: null,
};

const kind = (paymentSource: PaymentSource | null, credits: CancellationCreditEntry[] = [], refundedAmountCents = 4000) =>
  deriveSettlementKind({ refundedAmountCents, credits, paymentTaken: true, paymentSource });

// ALP-1009: the Settlement chip and filter bucket name a card only for a card
// payment's refund. A paid Internet Banking payment's refund was a bank or
// cash hand-back, account credit or a Xero credit note.
describe("deriveSettlementKind names a card refund only for a card payment (ALP-1009)", () => {
  it("MUTATION: a paid Internet Banking payment's refund is otherRefund", () => {
    expect(kind(PaymentSource.INTERNET_BANKING)).toBe("otherRefund");
  });

  it("MUTATION: a card payment's refund stays cardRefund", () => {
    expect(kind(PaymentSource.STRIPE)).toBe("cardRefund");
  });

  it("no payment row (a null source) is not a card refund", () => {
    expect(kind(null)).toBe("otherRefund");
  });

  it("a refund beside cancellation credit is mixed, whatever the source", () => {
    for (const source of [PaymentSource.STRIPE, PaymentSource.INTERNET_BANKING, null]) {
      expect(kind(source, [ISSUED_CREDIT], 7000)).toBe("mixed");
    }
  });

  it("credit alone, or nothing refunded, is not a refund of either kind", () => {
    for (const source of [PaymentSource.STRIPE, PaymentSource.INTERNET_BANKING]) {
      expect(kind(source, [ISSUED_CREDIT], 3000)).toBe("accountCredit");
      expect(kind(source, [], 0)).toBe("none");
    }
  });
});
