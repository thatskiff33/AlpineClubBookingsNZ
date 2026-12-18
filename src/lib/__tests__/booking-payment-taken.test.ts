// ALP-941: "was a payment taken for this booking?" is one rule,
// `bookingPaymentTaken`. The booking page's headline, its Transaction History,
// its Cancellation Outcome and the payment-link page all ask it, so they cannot
// disagree about a booking the way they did when the headline looked for a
// payment event and the outcome looked at the payment.
import { describe, expect, it } from "vitest";

import { bookingPaymentTaken } from "@/lib/payment-net-collected";

const OWN_BOOKING = { organiserSettled: false, parentBookingId: null };
const ORGANISER_PAID_JOINER = { organiserSettled: true, parentBookingId: "organiser-booking" };

function payment(overrides: {
  status: string;
  source?: string;
  amountCents?: number;
  refundedAmountCents?: number;
  capturedRows?: number;
}) {
  return {
    status: overrides.status,
    source: overrides.source ?? "STRIPE",
    amountCents: overrides.amountCents ?? 12_000,
    refundedAmountCents: overrides.refundedAmountCents ?? 0,
    _count: { transactions: overrides.capturedRows ?? 0 },
  };
}

describe("bookingPaymentTaken (ALP-941, INV-SSOT)", () => {
  it.each([
    ["a captured card payment", OWN_BOOKING, payment({ status: "SUCCEEDED", capturedRows: 1 }), 12_000],
    // The reported booking: paid, then every cent sent back. Money WAS taken.
    ["a payment refunded in full", OWN_BOOKING, payment({ status: "REFUNDED", refundedAmountCents: 12_000 }), 12_000],
    ["a payment refunded in part", OWN_BOOKING, payment({ status: "PARTIALLY_REFUNDED", refundedAmountCents: 3_000 }), 12_000],
    // Internet Banking: SUCCEEDED is taken at its word; a refunded status
    // counts with a captured ledger row behind it (the never-paid case below
    // has none).
    [
      "a settled Internet Banking payment",
      OWN_BOOKING,
      payment({ status: "SUCCEEDED", source: "INTERNET_BANKING", capturedRows: 1 }),
      12_000,
    ],
    [
      "an Internet Banking payment refunded in full, with a captured ledger row",
      OWN_BOOKING,
      payment({ status: "REFUNDED", source: "INTERNET_BANKING", refundedAmountCents: 12_000, capturedRows: 1 }),
      12_000,
    ],
    // #3949: a joiner's mirror of the organiser's Internet Banking payment has
    // no ledger row of its own, and is still money paid for this booking.
    [
      "an organiser-paid joiner's mirror, paid back in part",
      ORGANISER_PAID_JOINER,
      payment({ status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 4_500, refundedAmountCents: 1_500 }),
      4_500,
    ],
    [
      "an organiser-paid joiner's card mirror",
      ORGANISER_PAID_JOINER,
      payment({ status: "SUCCEEDED", amountCents: 4_500 }),
      4_500,
    ],
  ] as const)("%s is a payment taken, at the payment's amount", (_label, booking, row, amountCents) => {
    expect(bookingPaymentTaken({ ...booking, payment: row })).toEqual({ amountCents });
  });

  it.each([
    ["no payment at all", OWN_BOOKING, null],
    ["a payment still pending", OWN_BOOKING, payment({ status: "PENDING" })],
    ["a failed payment", OWN_BOOKING, payment({ status: "FAILED" })],
    // Paid wholly by account credit or a 100% promotion: no money moved.
    ["a zero-dollar settled payment", OWN_BOOKING, payment({ status: "SUCCEEDED", amountCents: 0 })],
    // #3924: a never-paid Internet Banking invoice a Xero credit note folded to
    // PARTIALLY_REFUNDED. The status says captured; no money was ever taken.
    [
      "a never-paid Internet Banking payment folded to PARTIALLY_REFUNDED",
      OWN_BOOKING,
      payment({ status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", refundedAmountCents: 1_500 }),
    ],
  ] as const)("%s is not a payment taken", (_label, booking, row) => {
    expect(bookingPaymentTaken({ ...booking, payment: row })).toBeNull();
  });
});
