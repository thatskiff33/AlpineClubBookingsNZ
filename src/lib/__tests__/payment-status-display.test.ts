import { describe, expect, it } from "vitest";
import {
  getCancellationSettlementBreakdown,
  getPaymentDisplayStatus,
  getPaymentListRowDisplayStatus,
  NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE,
} from "@/lib/payment-status-display";

describe("getCancellationSettlementBreakdown", () => {
  it("separates account credit from card refunds", () => {
    const result = getCancellationSettlementBreakdown(7000, [
      {
        amountCents: 5000,
        description: "Cancellation refund for booking abc123",
        type: "CANCELLATION_REFUND",
        restoredFromBookingId: null,
      },
      {
        amountCents: 1200,
        description: "Credit restored from cancelled booking abc123",
        type: "CANCELLATION_REFUND",
        restoredFromBookingId: "abc123",
      },
    ]);

    expect(result.accountCreditCents).toBe(5000);
    expect(result.restoredAppliedCreditCents).toBe(1200);
    expect(result.refundToOriginalMethodCents).toBe(2000);
  });

  it("tells a restore apart by the one test: the marker, or a pre-8-Jul row's type and description", () => {
    const result = getCancellationSettlementBreakdown(0, [
      // Written before `restoredFromBookingId` existed (8 Jul 2026, #1636).
      {
        amountCents: 1200,
        description: "Credit restored from cancelled booking abc123",
        type: "CANCELLATION_REFUND",
        restoredFromBookingId: null,
      },
      // The marker decides, whatever the text says.
      {
        amountCents: 300,
        description: "Restored",
        type: "CANCELLATION_REFUND",
        restoredFromBookingId: "abc123",
      },
      // The restore text on another type is not a restore.
      {
        amountCents: 50,
        description: "Credit restored from cancelled booking abc123",
        type: "BOOKING_MODIFICATION_REFUND",
        restoredFromBookingId: null,
      },
    ]);

    expect(result.restoredAppliedCreditCents).toBe(1500);
    expect(result.accountCreditCents).toBe(0);
  });
});

describe("getPaymentDisplayStatus", () => {
  it("labels full account-credit cancellations clearly", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "REFUNDED",
      refundedAmountCents: 5000,
      credits: [
        {
          amountCents: 5000,
          description: "Cancellation refund for booking abc123",
          type: "CANCELLATION_REFUND",
          restoredFromBookingId: null,
        },
      ],
      paymentTaken: true,
    });

    expect(result.label).toBe("Credit Issued");
    expect(result.toneStatus).toBe("REFUNDED");
  });

  it("labels card refunds clearly", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "REFUNDED",
      refundedAmountCents: 5000,
      credits: [],
      paymentTaken: true,
    });

    expect(result.label).toBe("Refunded to Card");
  });

  it("labels mixed credit and card outcomes clearly", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "PARTIALLY_REFUNDED",
      refundedAmountCents: 7000,
      credits: [
        {
          amountCents: 5000,
          description: "Cancellation refund for booking abc123",
          type: "CANCELLATION_REFUND",
          restoredFromBookingId: null,
        },
      ],
      paymentTaken: true,
    });

    expect(result.label).toBe("Partial Credit + Card Refund");
  });

  it("explains processing as awaiting confirmation", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CONFIRMED",
      paymentStatus: "PROCESSING",
      refundedAmountCents: 0,
      paymentTaken: false,
    });

    expect(result.label).toBe("Awaiting Payment Confirmation");
    expect(result.detail).toContain("Stripe confirmation");
  });

  it("treats cancelled processing payments as cancelled before payment", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "PROCESSING",
      refundedAmountCents: 0,
      paymentTaken: false,
    });

    expect(result.label).toBe("Cancelled Before Payment");
  });

  it("distinguishes cancelled bookings that kept the original payment", () => {
    const result = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "SUCCEEDED",
      refundedAmountCents: 0,
      paymentTaken: true,
    });

    expect(result).toEqual({
      label: "Cancelled - No Refund",
      toneStatus: "SUCCEEDED",
      detail: "Original payment was retained under the cancellation policy.",
    });
  });

  // ALP-941: a cancelled booking settled wholly by account credit holds a $0
  // SUCCEEDED payment with nothing refunded. No payment was taken, so none
  // was "retained"; the booking page's headline says none was taken.
  it("never says a payment was retained when it is told none was taken", () => {
    const notTaken = getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus: "SUCCEEDED",
      refundedAmountCents: 0,
      paymentTaken: false,
    });
    expect(notTaken).toEqual({
      label: "Cancelled - No Payment Taken",
      toneStatus: "SUCCEEDED",
      detail: NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE,
    });
    expect(NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE).toBe(
      "No original payment was captured for this booking, so nothing needed to be returned.",
    );
    expect(`${notTaken.label} ${notTaken.detail}`).not.toMatch(/retained|no refund/i);
  });

  // #3924: a never-paid Internet Banking payment a Xero credit note folded to
  // PARTIALLY_REFUNDED, then cancelled. Nothing was taken, so nothing was
  // "refunded to card", whatever the status and whatever credit rows it holds.
  it("never says a payment was refunded or credited when it is told none was taken, whatever the status", () => {
    const credit = { amountCents: 40, description: "Cancellation refund for booking abc123", type: "CANCELLATION_REFUND", restoredFromBookingId: null };
    const cases = [
      { paymentStatus: "PARTIALLY_REFUNDED", refundedAmountCents: 40, credits: [] },
      { paymentStatus: "REFUNDED", refundedAmountCents: 5000, credits: [] },
      { paymentStatus: "PARTIALLY_REFUNDED", refundedAmountCents: 40, credits: [credit] },
      { paymentStatus: "REFUNDED", refundedAmountCents: 40, credits: [credit], ownerCreditHidden: true },
      { paymentStatus: "SUCCEEDED", refundedAmountCents: 40, credits: [] },
    ];
    for (const input of cases) {
      const notTaken = getPaymentDisplayStatus({ ...input, bookingStatus: "CANCELLED", paymentTaken: false });
      expect(notTaken).toEqual({
        label: "Cancelled - No Payment Taken",
        toneStatus: input.paymentStatus,
        detail: NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE,
      });
      // CONTROL: told a payment was taken, the same row keeps its refund wording.
      const taken = getPaymentDisplayStatus({ ...input, bookingStatus: "CANCELLED", paymentTaken: true });
      expect(taken.label).not.toBe(notTaken.label);
      expect(taken.label).toMatch(/Refund|Credit|Settled|Paid/);
    }
  });

  it("leaves a booking that is not cancelled, and one cancelled before payment, alone when told no payment was taken", () => {
    const cases = [
      { bookingStatus: "PAID", paymentStatus: "SUCCEEDED", refundedAmountCents: 0 },
      { bookingStatus: "CONFIRMED", paymentStatus: "PARTIALLY_REFUNDED", refundedAmountCents: 40 },
      { bookingStatus: "CANCELLED", paymentStatus: "PENDING", refundedAmountCents: 0 },
      { bookingStatus: "CANCELLED", paymentStatus: "FAILED", refundedAmountCents: 40 },
      { bookingStatus: "CANCELLED", paymentStatus: "PROCESSING", refundedAmountCents: 0 },
    ];
    for (const input of cases) {
      expect(getPaymentDisplayStatus({ ...input, paymentTaken: false })).toEqual(
        getPaymentDisplayStatus({ ...input, paymentTaken: true }),
      );
    }
    expect(getPaymentDisplayStatus({ ...cases[2], paymentTaken: false }).label).toBe("Cancelled Before Payment");
  });
});

// #3991: a viewer who cannot see the booking owner's account credit (a linked
// guest) is not told credit was issued — not in the badge, not in its sentence.
describe("getPaymentDisplayStatus with the owner's credit hidden (#3991)", () => {
  const credit = (amountCents: number) => ({
    amountCents,
    description: "Cancellation refund for booking abc123",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: null,
  });
  const display = (paymentStatus: string, refundedAmountCents: number, ownerCreditHidden?: boolean) =>
    getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus,
      refundedAmountCents,
      credits: [credit(5000)],
      ownerCreditHidden,
      paymentTaken: true,
    });

  it("reads neutrally, with no credit, for a credit-only and a split settlement", () => {
    for (const result of [display("REFUNDED", 5000, true), display("PARTIALLY_REFUNDED", 7000, true)]) {
      expect(result.label).not.toMatch(/credit/i);
      expect(result.detail).not.toMatch(/credit/i);
      expect(result.label).toMatch(/Settled on Cancellation/);
    }
  });

  it("CONTROL: the owner is told credit was issued", () => {
    expect(display("REFUNDED", 5000).label).toBe("Credit Issued");
    expect(display("PARTIALLY_REFUNDED", 7000).label).toBe("Partial Credit + Card Refund");
  });

  it("leaves a card-only refund's label alone", () => {
    const cardOnly = (hidden?: boolean) =>
      getPaymentDisplayStatus({ bookingStatus: "CANCELLED", paymentStatus: "REFUNDED", refundedAmountCents: 5000, ownerCreditHidden: hidden, paymentTaken: true });
    expect(cardOnly(true)).toEqual(cardOnly(false));
  });
});

// ALP-941: the finance payments list's badge is built from one of its rows here,
// so the screen cannot leave a field out, `paymentTaken` least of all.
describe("getPaymentListRowDisplayStatus", () => {
  const row = (paymentTaken: boolean) => ({
    status: "PARTIALLY_REFUNDED",
    refundedAmountCents: 7000,
    paymentTaken,
    booking: {
      status: "CANCELLED",
      creditsFromCancellation: [
        { amountCents: 5000, description: "Cancellation refund for booking abc123", type: "CANCELLATION_REFUND", restoredFromBookingId: null },
      ],
    },
  });

  it("MUTATION: is the badge for the row's own status, refund, credits and payment-taken answer", () => {
    expect(getPaymentListRowDisplayStatus(row(true))).toEqual(
      getPaymentDisplayStatus({
        bookingStatus: "CANCELLED",
        paymentStatus: "PARTIALLY_REFUNDED",
        refundedAmountCents: 7000,
        credits: row(true).booking.creditsFromCancellation,
        paymentTaken: true,
      }),
    );
    expect(getPaymentListRowDisplayStatus(row(true)).label).toBe("Partial Credit + Card Refund");
    expect(getPaymentListRowDisplayStatus(row(false)).label).toBe("Cancelled - No Payment Taken");
  });
});
