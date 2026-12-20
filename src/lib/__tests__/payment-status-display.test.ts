import { PaymentSource } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { serverLabelOrNull } from "@/lib/diagnostics/tools/packs/finance-shared";
import {
  type CancellationCreditEntry,
  getCancellationSettlementBreakdown,
  getPaymentDisplayStatus,
  getPaymentListRowDisplayStatus,
  noPaymentCancellationWording,
  refundMethodWording,
  refundWentToCard,
} from "@/lib/payment-status-display";

// The sentences a cancelled booking that took no payment can read, word for word.
const NOTHING_RETURNED_SENTENCE =
  "No original payment was captured for this booking, so nothing needed to be returned.";
const CREDIT_RETURNED_SENTENCE =
  "No original payment was captured for this booking. The account credit used for it was returned to the member's account.";
const CREDIT_PART_RETURNED_SENTENCE =
  "No original payment was captured for this booking. Part of the account credit used for it was returned to the member's account; the rest was not.";
const CREDIT_NOT_RETURNED_SENTENCE =
  "No original payment was captured for this booking. The account credit used for it was not returned to the member's account.";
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
      paymentSource: PaymentSource.STRIPE,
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
      appliedCreditCents: 0,
    });

    expect(result.label).toBe("Credit Issued");
    expect(result.toneStatus).toBe("REFUNDED");
  });

  it("labels card refunds clearly", () => {
    const result = getPaymentDisplayStatus({
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CANCELLED",
      paymentStatus: "REFUNDED",
      refundedAmountCents: 5000,
      credits: [],
      paymentTaken: true,
      appliedCreditCents: 0,
    });

    expect(result.label).toBe("Refunded to Card");
  });

  it("labels mixed credit and card outcomes clearly", () => {
    const result = getPaymentDisplayStatus({
      paymentSource: PaymentSource.STRIPE,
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
      appliedCreditCents: 0,
    });

    expect(result.label).toBe("Partial Credit + Card Refund");
  });

  it("explains processing as awaiting confirmation", () => {
    const result = getPaymentDisplayStatus({
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CONFIRMED",
      paymentStatus: "PROCESSING",
      refundedAmountCents: 0,
      paymentTaken: false,
      appliedCreditCents: 0,
    });

    expect(result.label).toBe("Awaiting Payment Confirmation");
    expect(result.detail).toContain("Stripe confirmation");
  });

  it("treats cancelled processing payments as cancelled before payment", () => {
    const result = getPaymentDisplayStatus({
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CANCELLED",
      paymentStatus: "PROCESSING",
      refundedAmountCents: 0,
      paymentTaken: false,
      appliedCreditCents: 0,
    });

    expect(result.label).toBe("Cancelled Before Payment");
  });

  it("distinguishes cancelled bookings that kept the original payment", () => {
    const result = getPaymentDisplayStatus({
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CANCELLED",
      paymentStatus: "SUCCEEDED",
      refundedAmountCents: 0,
      paymentTaken: true,
      appliedCreditCents: 0,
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
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CANCELLED",
      paymentStatus: "SUCCEEDED",
      refundedAmountCents: 0,
      paymentTaken: false,
      appliedCreditCents: 0,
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
      const notTaken = getPaymentDisplayStatus({ paymentSource: PaymentSource.STRIPE, ...input, bookingStatus: "CANCELLED", paymentTaken: false, appliedCreditCents: 0 });
      expect(notTaken).toEqual({
        label: "Cancelled - No Payment Taken",
        toneStatus: input.paymentStatus,
        detail,
      });
      // CONTROL: told a payment was taken, the same row keeps its refund wording.
      const taken = getPaymentDisplayStatus({ paymentSource: PaymentSource.STRIPE, ...input, bookingStatus: "CANCELLED", paymentTaken: true, appliedCreditCents: 0 });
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
      paymentSource: PaymentSource.STRIPE,
      bookingStatus,
      paymentStatus,
      refundedAmountCents: paymentStatus.endsWith("REFUNDED") ? 40 : 0,
      paymentTaken,
      appliedCreditCents: 0,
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
          getPaymentDisplayStatus({ paymentSource: PaymentSource.STRIPE, bookingStatus: "CANCELLED", paymentStatus, refundedAmountCents: 0, credits: [RESTORE_ROW], paymentTaken, appliedCreditCents: 5000 }),
        ).toEqual({
          label: "Cancelled Before Payment",
          toneStatus: paymentStatus,
          detail: "No successful original payment was captured for this booking.",
        });
      }
    }
  });
});

// ALP-1001: a booking paid wholly by account credit is cancelled. The
// cancellation gives the credit back in whole or in part as the policy's tier
// allows (`restoreCreditFromBooking`), or keeps it. No payment was taken, but
// "nothing needed to be returned" is true only when no credit was applied.
describe("a cancelled booking that took no payment says what became of the credit applied to it (ALP-1001)", () => {
  // A $0 SUCCEEDED payment (credit covered the price), and a never-paid
  // Internet Banking payment a credit note folded to PARTIALLY_REFUNDED.
  const PAYMENTS = [
    { paymentStatus: "SUCCEEDED", refundedAmountCents: 0 },
    { paymentStatus: "PARTIALLY_REFUNDED", refundedAmountCents: 40 },
  ];
  /** A restore row giving back `amountCents` (`restoreCreditFromBooking`). */
  const restore = (amountCents: number): CancellationCreditEntry => ({ ...RESTORE_ROW, amountCents });
  const cancelled = (
    payment: (typeof PAYMENTS)[number],
    appliedCreditCents: number,
    credits: CancellationCreditEntry[],
    ownerCreditHidden = false,
  ) => getPaymentDisplayStatus({ paymentSource: PaymentSource.STRIPE, ...payment, bookingStatus: "CANCELLED", credits, ownerCreditHidden, paymentTaken: false, appliedCreditCents });

  // [case, applied, restore rows, label, sentence]
  const CASES: ReadonlyArray<readonly [string, number, CancellationCreditEntry[], string, string]> = [
    ["no credit applied", 0, [], "Cancelled - No Payment Taken", NOTHING_RETURNED_SENTENCE],
    ["all of it returned", 5000, [restore(5000)], "Cancelled - Credit Returned", CREDIT_RETURNED_SENTENCE],
    ["part of it returned", 5000, [restore(2500)], "Cancelled - Credit Partly Returned", CREDIT_PART_RETURNED_SENTENCE],
    ["none of it returned", 5000, [], "Cancelled - Credit Not Returned", CREDIT_NOT_RETURNED_SENTENCE],
  ];

  it.each(CASES)("MUTATION: credit %s reads its own badge and sentence", (_case, applied, credits, label, detail) => {
    for (const payment of PAYMENTS) {
      expect(cancelled(payment, applied, credits)).toEqual({ label, toneStatus: payment.paymentStatus, detail });
    }
    // Diagnostics returns the label through its allowlist; one it refuses would read "unparseable" there.
    expect(serverLabelOrNull(label)).toBe(label);
  });

  // A booking cancelled before #1547 with applied credit and no restore row
  // lost it to a defect, not by policy (`orphaned-applied-credit-backfill.ts`),
  // and reads the same sentence as one whose policy kept it.
  it("the credit-not-returned sentences state the fact and never give the policy as the reason", () => {
    for (const [, applied, credits] of CASES) {
      const { label, detail } = cancelled(PAYMENTS[0], applied, credits);
      expect(`${label} ${detail}`).not.toMatch(/policy|kept/i);
    }
  });

  it("CONTROL: credit the cancellation ISSUED from the booking is not a restore of applied credit", () => {
    const issued = { ...RESTORE_ROW, description: "Cancellation refund for booking abc123", restoredFromBookingId: null };
    expect(cancelled(PAYMENTS[0], 0, [issued]).detail).toBe(NOTHING_RETURNED_SENTENCE);
    expect(cancelled(PAYMENTS[0], 5000, [issued]).detail).toBe(CREDIT_NOT_RETURNED_SENTENCE);
  });

  it("a restore with no applied figure behind it still reads as returned, never as nothing to return", () => {
    expect(cancelled(PAYMENTS[0], 0, [restore(5000)]).detail).toBe(CREDIT_RETURNED_SENTENCE);
  });

  // #3991: restored credit is the owner's money. A viewer kept from it must
  // not be able to tell what the credit did from the badge or its sentence.
  it("a viewer kept from the owner's credit reads one badge in all four cases, naming no credit and no figure", () => {
    for (const payment of PAYMENTS) {
      for (const [, applied, credits] of CASES) {
        const hidden = cancelled(payment, applied, credits, true);
        expect(hidden).toEqual({ label: "Cancelled - No Payment Taken", toneStatus: payment.paymentStatus, detail: NEUTRAL_SENTENCE });
        expect(`${hidden.label} ${hidden.detail}`).not.toMatch(/credit|\d/i);
      }
    }
  });

  it("is the one choice: the badge's label and sentence are `noPaymentCancellationWording`'s for every case", () => {
    for (const [, applied, credits] of CASES) {
      for (const ownerCreditHidden of [false, true]) {
        const restoredCreditCents = getCancellationSettlementBreakdown(0, credits).restoredAppliedCreditCents;
        const { label, detail } = noPaymentCancellationWording({ appliedCreditCents: applied, restoredCreditCents, ownerCreditHidden });
        const badge = cancelled(PAYMENTS[0], applied, credits, ownerCreditHidden);
        expect({ label: badge.label, detail: badge.detail }).toEqual({ label, detail });
      }
    }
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
      paymentSource: PaymentSource.STRIPE,
      bookingStatus: "CANCELLED",
      paymentStatus,
      refundedAmountCents,
      credits: [credit(5000)],
      ownerCreditHidden,
      paymentTaken: true,
      appliedCreditCents: 0,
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
      getPaymentDisplayStatus({ paymentSource: PaymentSource.STRIPE, bookingStatus: "CANCELLED", paymentStatus: "REFUNDED", refundedAmountCents: 5000, ownerCreditHidden: hidden, paymentTaken: true, appliedCreditCents: 0 });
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
    appliedCreditCents: 0,
    source: PaymentSource.STRIPE,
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
        paymentSource: PaymentSource.STRIPE,
        bookingStatus: "CANCELLED",
        paymentStatus: "PARTIALLY_REFUNDED",
        refundedAmountCents: 7000,
        credits: row(true).booking.creditsFromCancellation,
        paymentTaken: true,
        appliedCreditCents: 0,
      }),
    );
    expect(getPaymentListRowDisplayStatus(row(true)).label).toBe("Partial Credit + Card Refund");
    expect(getPaymentListRowDisplayStatus(row(false)).label).toBe("Cancelled - No Payment Taken");
    // ALP-1001: and for a live booking's row.
    const live = { ...row(false), booking: { ...row(false).booking, status: "CONFIRMED" } };
    expect(getPaymentListRowDisplayStatus(live).label).toBe("No Payment Taken");
  });
});

// ALP-1009: a paid Internet Banking payment reaches REFUNDED or
// PARTIALLY_REFUNDED by a bank or cash hand-back, account credit (a member's
// own cancellation, an edit's reduction) or a Xero credit note. None of those
// is a card, so only a card payment's refund reads "to Card".
describe("a refund reads 'to Card' only for a card payment (ALP-1009)", () => {
  const OTHER_REFUND_SENTENCE =
    "Not refunded to a card. The club handed it back by bank transfer or in cash, gave account credit, or recorded a Xero credit note.";
  const OTHER_MIXED_SENTENCE =
    "Partly held as member credit. The rest was not refunded to a card: the club handed it back by bank transfer or in cash, gave account credit, or recorded a Xero credit note.";
  const ISSUED_CREDIT = {
    amountCents: 5000,
    description: "Cancellation refund for booking abc123",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: null,
  };
  const display = (
    paymentSource: PaymentSource | null,
    paymentStatus: string,
    credits: CancellationCreditEntry[] = [],
    ownerCreditHidden = false,
  ) =>
    getPaymentDisplayStatus({
      bookingStatus: "CANCELLED",
      paymentStatus,
      refundedAmountCents: 7000,
      credits,
      ownerCreditHidden,
      paymentTaken: true,
      appliedCreditCents: 0,
      paymentSource,
    });

  // [payment status, credits, Internet Banking label, its sentence, card label]
  const CASES: ReadonlyArray<readonly [string, CancellationCreditEntry[], string, string, string]> = [
    ["REFUNDED", [], "Refunded", OTHER_REFUND_SENTENCE, "Refunded to Card"],
    ["PARTIALLY_REFUNDED", [], "Partially Refunded", OTHER_REFUND_SENTENCE, "Partially Refunded to Card"],
    ["REFUNDED", [ISSUED_CREDIT], "Credit Issued + Refund", OTHER_MIXED_SENTENCE, "Credit Issued + Card Refund"],
    ["PARTIALLY_REFUNDED", [ISSUED_CREDIT], "Partial Credit + Refund", OTHER_MIXED_SENTENCE, "Partial Credit + Card Refund"],
  ];

  it.each(CASES)("MUTATION: a paid Internet Banking payment %s (credits: %j) reads '%s', naming no card", (paymentStatus, credits, label, detail, cardLabel) => {
    const internetBanking = display(PaymentSource.INTERNET_BANKING, paymentStatus, credits);
    expect(internetBanking).toEqual({ label, toneStatus: paymentStatus, detail });
    expect(internetBanking.label).not.toMatch(/card/i);
    // The sentence never says the money was "returned": a credit note can lower what is owed with no money moving.
    expect(internetBanking.detail).not.toMatch(/returned/i);
    // Diagnostics returns the label through its allowlist.
    expect(serverLabelOrNull(label)).toBe(label);
    // CONTROL: a card payment keeps naming the card.
    expect(display(PaymentSource.STRIPE, paymentStatus, credits).label).toBe(cardLabel);
  });

  it("MUTATION: no payment row (a null source) is not a card refund", () => {
    for (const [paymentStatus, credits, label] of CASES) {
      expect(display(null, paymentStatus, credits).label).toBe(label);
    }
  });

  it("CONTROL: a card payment keeps its sentences word for word", () => {
    expect(display(PaymentSource.STRIPE, "REFUNDED").detail).toBe("Returned to the original payment method.");
    expect(display(PaymentSource.STRIPE, "REFUNDED", [ISSUED_CREDIT]).detail).toBe(
      "Returned partly as member credit and partly to the original payment method.",
    );
  });

  // #3991: a viewer kept from the owner's credit reads one sentence whatever the payment's source.
  it("a viewer kept from the owner's credit reads the same 'Settled on Cancellation' for either source", () => {
    for (const paymentStatus of ["REFUNDED", "PARTIALLY_REFUNDED"]) {
      const label = paymentStatus === "REFUNDED" ? "Settled on Cancellation" : "Partly Settled on Cancellation";
      for (const source of [PaymentSource.INTERNET_BANKING, PaymentSource.STRIPE]) {
        expect(display(source, paymentStatus, [ISSUED_CREDIT], true)).toEqual({
          label,
          toneStatus: paymentStatus,
          detail: "Settled under the cancellation policy in effect at the time.",
        });
      }
    }
  });

  it("the payments list's row badge reads the row's own source", () => {
    const row = (source: PaymentSource) => ({
      status: "PARTIALLY_REFUNDED",
      refundedAmountCents: 7000,
      paymentTaken: true,
      appliedCreditCents: 0,
      source,
      booking: { status: "CANCELLED", creditsFromCancellation: [] },
    });
    expect(getPaymentListRowDisplayStatus(row(PaymentSource.INTERNET_BANKING)).label).toBe("Partially Refunded");
    expect(getPaymentListRowDisplayStatus(row(PaymentSource.STRIPE)).label).toBe("Partially Refunded to Card");
  });

  it("refund wording names a card only for a card payment", () => {
    expect(refundWentToCard(PaymentSource.STRIPE)).toBe(true);
    expect(refundWentToCard(PaymentSource.INTERNET_BANKING)).toBe(false);
    expect(refundWentToCard(null)).toBe(false);
    expect(refundMethodWording(PaymentSource.STRIPE)).toEqual({
      chip: "Card refund", line: "Card refund", filter: "Card refund",
      cancellationLine: "Returned to original payment method", requestLine: "To card",
    });
    for (const source of [PaymentSource.INTERNET_BANKING, null]) {
      expect(refundMethodWording(source)).toEqual({
        chip: "Refund or credit", line: "Refund or credit", filter: "Refund or credit (not to card)",
        cancellationLine: "Refund or credit", requestLine: "Refund or credit",
      });
    }
  });
});
