import { describe, expect, it } from "vitest";
import { serverLabelOrNull } from "@/lib/diagnostics/tools/packs/finance-shared";
import {
  type CancellationCreditEntry,
  getCancellationSettlementBreakdown,
  getPaymentDisplayStatus,
  getPaymentListRowDisplayStatus,
  noPaymentCapturedDetail,
} from "@/lib/payment-status-display";

// The three sentences a booking that took no payment can read, word for word.
const NOTHING_RETURNED_SENTENCE =
  "No original payment was captured for this booking, so nothing needed to be returned.";
const CREDIT_RETURNED_SENTENCE =
  "No original payment was captured for this booking. The account credit used for it was returned to the member's account, in whole or in part, as the cancellation policy allows.";
const NEUTRAL_SENTENCE = "No original payment was captured for this booking.";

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
      detail: NOTHING_RETURNED_SENTENCE,
    });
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
      // ALP-1001: a viewer kept from the owner's credit reads one neutral sentence.
      { paymentStatus: "REFUNDED", refundedAmountCents: 40, credits: [credit], ownerCreditHidden: true, detail: NEUTRAL_SENTENCE },
      { paymentStatus: "SUCCEEDED", refundedAmountCents: 40, credits: [] },
    ];
    for (const { detail = NOTHING_RETURNED_SENTENCE, ...input } of cases) {
      const notTaken = getPaymentDisplayStatus({ ...input, bookingStatus: "CANCELLED", paymentTaken: false });
      expect(notTaken).toEqual({
        label: "Cancelled - No Payment Taken",
        toneStatus: input.paymentStatus,
        detail,
      });
      // CONTROL: told a payment was taken, the same row keeps its refund wording.
      const taken = getPaymentDisplayStatus({ ...input, bookingStatus: "CANCELLED", paymentTaken: true });
      expect(taken.label).not.toBe(notTaken.label);
      expect(taken.label).toMatch(/Refund|Credit|Settled|Paid/);
    }
  });
});

/** The cancellation's restore of credit the member had applied to the booking (`restoreCreditFromBooking`). */
const RESTORE_ROW = {
  amountCents: 5000,
  description: "Credit restored from cancelled booking abc123",
  type: "CANCELLATION_REFUND",
  restoredFromBookingId: "abc123",
};

// ALP-1001: the rule is asked for every booking status, not only a cancelled
// one. An unpaid Internet Banking booking edited down, whose payment a Xero
// credit note moved to PARTIALLY_REFUNDED (#3924), is still live: the officer
// payments list badged it "Partially Refunded to Card" though no money was
// taken and it was never a card.
describe("getPaymentDisplayStatus asks whether a payment was taken, whatever the booking's status (ALP-1001)", () => {
  // [payment status, label when a payment was taken, label when none was]
  const LIVE: ReadonlyArray<readonly [string, string, string]> = [
    ["PENDING", "Pending", "Pending"],
    ["PROCESSING", "Awaiting Payment Confirmation", "Awaiting Payment Confirmation"],
    ["FAILED", "Payment Failed", "Payment Failed"],
    // Settled wholly by account credit: a $0 payment that took no money, and the booking is paid.
    ["SUCCEEDED", "Paid", "Paid"],
    ["PARTIALLY_REFUNDED", "Partially Refunded to Card", "No Payment Taken"],
    ["REFUNDED", "Refunded to Card", "No Payment Taken"],
  ];
  const CANCELLED: ReadonlyArray<readonly [string, string, string]> = [
    ["PENDING", "Cancelled Before Payment", "Cancelled Before Payment"],
    ["PROCESSING", "Cancelled Before Payment", "Cancelled Before Payment"],
    ["FAILED", "Cancelled Before Payment", "Cancelled Before Payment"],
    ["SUCCEEDED", "Cancelled - No Refund", "Cancelled - No Payment Taken"],
    ["PARTIALLY_REFUNDED", "Partially Refunded to Card", "Cancelled - No Payment Taken"],
    ["REFUNDED", "Refunded to Card", "Cancelled - No Payment Taken"],
  ];
  const TABLE = [
    ...LIVE.map((row) => ["CONFIRMED", ...row] as const),
    ...LIVE.map((row) => ["PAID", ...row] as const),
    ...CANCELLED.map((row) => ["CANCELLED", ...row] as const),
  ];
  const display = (bookingStatus: string, paymentStatus: string, paymentTaken: boolean) =>
    getPaymentDisplayStatus({
      bookingStatus,
      paymentStatus,
      refundedAmountCents: paymentStatus.endsWith("REFUNDED") ? 40 : 0,
      paymentTaken,
    });

  it.each(TABLE)("a %s booking's %s payment reads '%s' when one was taken and '%s' when none was", (bookingStatus, paymentStatus, takenLabel, notTakenLabel) => {
    const taken = display(bookingStatus, paymentStatus, true);
    const notTaken = display(bookingStatus, paymentStatus, false);

    expect(taken.label).toBe(takenLabel);
    expect(notTaken.label).toBe(notTakenLabel);
    // Told none was taken, no wording says money was refunded, kept or turned into credit, or names a card.
    expect(`${notTaken.label} ${notTaken.detail ?? ""}`).not.toMatch(/Refund|Card|[Rr]etained|Credit Issued/);
    // Diagnostics returns the label through its allowlist; one it refuses would read "unparseable" there.
    expect(serverLabelOrNull(taken.label)).toBe(takenLabel);
    expect(serverLabelOrNull(notTaken.label)).toBe(notTakenLabel);
  });

  it("a live booking's refund-status payment that took no money says so, in the payment status's own colour", () => {
    for (const bookingStatus of ["CONFIRMED", "PAID"]) {
      for (const paymentStatus of ["PARTIALLY_REFUNDED", "REFUNDED"]) {
        expect(display(bookingStatus, paymentStatus, false)).toEqual({
          label: "No Payment Taken",
          toneStatus: paymentStatus,
          detail: "No payment has been taken for this booking.",
        });
      }
    }
  });

  it("a booking cancelled while its payment was pending, failed or processing keeps 'Cancelled Before Payment', whatever credit was restored", () => {
    for (const paymentStatus of ["PENDING", "FAILED", "PROCESSING"]) {
      for (const paymentTaken of [true, false]) {
        expect(
          getPaymentDisplayStatus({ bookingStatus: "CANCELLED", paymentStatus, refundedAmountCents: 0, credits: [RESTORE_ROW], paymentTaken }),
        ).toEqual({
          label: "Cancelled Before Payment",
          toneStatus: paymentStatus,
          detail: "No successful original payment was captured for this booking.",
        });
      }
    }
  });
});

// ALP-1001: a booking paid wholly by account credit is cancelled and its
// credit is given back (`restoreCreditFromBooking`, on every cancel path). No
// payment was taken, but "nothing needed to be returned" is then untrue.
describe("a cancelled booking that took no payment and had its applied credit restored (ALP-1001)", () => {
  // A $0 SUCCEEDED payment (credit covered the price), and a never-paid
  // Internet Banking payment a credit note folded to PARTIALLY_REFUNDED.
  const PAYMENTS = [
    { paymentStatus: "SUCCEEDED", refundedAmountCents: 0 },
    { paymentStatus: "PARTIALLY_REFUNDED", refundedAmountCents: 40 },
  ];
  const cancelled = (payment: (typeof PAYMENTS)[number], credits: CancellationCreditEntry[], ownerCreditHidden = false) =>
    getPaymentDisplayStatus({ ...payment, bookingStatus: "CANCELLED", credits, ownerCreditHidden, paymentTaken: false });

  it("says the credit was returned, never that nothing needed to be", () => {
    for (const payment of PAYMENTS) {
      expect(cancelled(payment, [RESTORE_ROW])).toEqual({
        label: "Cancelled - Credit Returned",
        toneStatus: payment.paymentStatus,
        detail: CREDIT_RETURNED_SENTENCE,
      });
      expect(serverLabelOrNull("Cancelled - Credit Returned")).toBe("Cancelled - Credit Returned");
    }
  });

  it("CONTROL: with no restore row, nothing was returned and it still says so", () => {
    // Credit the cancellation ISSUED from the booking is not a restore of applied credit.
    const issued = { ...RESTORE_ROW, description: "Cancellation refund for booking abc123", restoredFromBookingId: null };
    for (const payment of PAYMENTS) {
      for (const credits of [[], [issued]]) {
        expect(cancelled(payment, credits)).toEqual({
          label: "Cancelled - No Payment Taken",
          toneStatus: payment.paymentStatus,
          detail: NOTHING_RETURNED_SENTENCE,
        });
      }
    }
  });

  // #3991: restored credit is the owner's money. A viewer kept from it must
  // not be able to tell a restore happened from the badge or its sentence.
  it("a viewer kept from the owner's credit reads the same badge with or without a restore, naming no credit and no figure", () => {
    for (const payment of PAYMENTS) {
      const withRestore = cancelled(payment, [RESTORE_ROW], true);
      expect(withRestore).toEqual(cancelled(payment, [], true));
      expect(withRestore).toEqual({
        label: "Cancelled - No Payment Taken",
        toneStatus: payment.paymentStatus,
        detail: NEUTRAL_SENTENCE,
      });
      expect(`${withRestore.label} ${withRestore.detail}`).not.toMatch(/credit|\d/i);
    }
  });

  it("the outcome card's sentence for a booking with no payment row follows the same three answers", () => {
    expect(noPaymentCapturedDetail([RESTORE_ROW], false)).toBe(CREDIT_RETURNED_SENTENCE);
    expect(noPaymentCapturedDetail([], false)).toBe(NOTHING_RETURNED_SENTENCE);
    expect(noPaymentCapturedDetail([RESTORE_ROW], true)).toBe(NEUTRAL_SENTENCE);
    expect(noPaymentCapturedDetail([], true)).toBe(NEUTRAL_SENTENCE);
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
    // ALP-1001: and for a live booking's row.
    const live = { ...row(false), booking: { ...row(false).booking, status: "CONFIRMED" } };
    expect(getPaymentListRowDisplayStatus(live).label).toBe("No Payment Taken");
  });
});
