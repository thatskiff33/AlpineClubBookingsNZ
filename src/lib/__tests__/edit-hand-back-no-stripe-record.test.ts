/**
 * #5290: a card payment Stripe holds no record of (no intent, no captured row naming one) is paid back by hand. The
 * realdb proofs are in `modification-refund-prepersist.realdb.test.ts`; these pin the two pure rules they rest on:
 * the one row the refund allocator may write for such a payment, and when a completed hand-back on a card payment
 * still posts its own bank refund line.
 */
import { describe, expect, it, vi } from "vitest";
import { PaymentSource, PaymentStatus } from "@prisma/client";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { unevidencedCardCaptureRow } from "@/lib/payment-transactions";
import { UNEVIDENCED_CARD_CAPTURE_REASON } from "@/lib/payment-transaction-status";
import { handBackHasNoCardRefund } from "@/lib/booking-ledger-hand-back";
import { CANCEL_CARD_SHORTFALL_KEY_PREFIX } from "@/lib/manual-refund-task-settlement-rules";

type LoadedPayment = Parameters<typeof unevidencedCardCaptureRow>[0];
const OWN_BOOKING = { organiserSettled: false, parentBookingId: null };

/** A succeeded $200 card payment with no intent and no ledger rows: the shape the allocator writes a row for. */
function payment(overrides: Partial<LoadedPayment> = {}): LoadedPayment {
  return {
    id: "payment-1", source: PaymentSource.STRIPE, status: PaymentStatus.SUCCEEDED, amountCents: 20_000, refundedAmountCents: 0,
    stripePaymentIntentId: null, additionalPaymentIntentId: null, stripePaymentMethodId: null, transactions: [],
    ...overrides,
  } as unknown as LoadedPayment;
}

describe("unevidencedCardCaptureRow (#5290)", () => {
  it("is one captured PRIMARY card row naming no intent, carrying the payment's own figures", () => {
    expect(unevidencedCardCaptureRow(payment({ refundedAmountCents: 5_000, status: PaymentStatus.PARTIALLY_REFUNDED }), OWN_BOOKING)).toEqual({
      paymentId: "payment-1", kind: "PRIMARY", source: "STRIPE", amountCents: 20_000, refundedAmountCents: 5_000,
      status: "PARTIALLY_REFUNDED", paymentMethodId: undefined, reason: UNEVIDENCED_CARD_CAPTURE_REASON,
    });
    expect(unevidencedCardCaptureRow(payment(), OWN_BOOKING)).toMatchObject({ status: "SUCCEEDED", refundedAmountCents: 0 });
  });

  // Each guard on its own: dropping any one of them lets the allocator invent a row it must not.
  it.each([
    ["a bank payment", { source: PaymentSource.INTERNET_BANKING }],
    ["a payment not taken", { status: PaymentStatus.PENDING }],
    ["a fully refunded payment", { status: PaymentStatus.REFUNDED }],
    ["a payment Stripe holds an intent for", { stripePaymentIntentId: "pi_1" }],
    ["a payment with an additional card charge", { additionalPaymentIntentId: "pi_2" }],
    ["a payment that already has ledger rows", { transactions: [{ id: "t1" }] }],
    ["a $0 payment", { amountCents: 0 }],
  ] as const)("is null for %s", (_label, overrides) => {
    expect(unevidencedCardCaptureRow(payment(overrides as Partial<LoadedPayment>), OWN_BOOKING)).toBeNull();
  });

  // A joiner the organiser paid for by card: its mirror has no intent and no rows, but the organiser's payment holds the money.
  it("is null for a joiner's mirror of an organiser's card payment, or a payment with no booking", () => {
    expect(unevidencedCardCaptureRow(payment(), { organiserSettled: true, parentBookingId: "organiser-booking" })).toBeNull();
    expect(unevidencedCardCaptureRow(payment(), null)).toBeNull();
  });
});

describe("handBackHasNoCardRefund (#4097, #5290)", () => {
  const store = (stripePaymentIntentId: string | null, transactions: unknown[] = []) => ({
    payment: { findUnique: vi.fn().mockResolvedValue({ stripePaymentIntentId, transactions }) },
  }) as unknown as Parameters<typeof handBackHasNoCardRefund>[0];
  const editHandBack = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "edit-refund-hand-back:m1", paymentId: "payment-1" };

  it("is true for a card payment Stripe holds no record of, even with a ledger row that names no intent", async () => {
    expect(await handBackHasNoCardRefund(store(null), { ...editHandBack, payment: { source: "STRIPE" } })).toBe(true);
    const intentless = [{ source: "STRIPE", stripePaymentIntentId: null, status: "SUCCEEDED" }];
    expect(await handBackHasNoCardRefund(store(null, intentless), { ...editHandBack, payment: { source: "STRIPE" } })).toBe(true);
  });

  it("is false for a card payment Stripe can refund, whose refund posts from its refund row", async () => {
    expect(await handBackHasNoCardRefund(store("pi_1"), { ...editHandBack, payment: { source: "STRIPE" } })).toBe(false);
  });

  it("is true for a cancellation's card shortfall, without reading the payment", async () => {
    const reader = store("pi_1");
    const shortfall = { ...editHandBack, occurrenceKey: `${CANCEL_CARD_SHORTFALL_KEY_PREFIX}b1:bank`, payment: { source: "STRIPE" as const } };
    expect(await handBackHasNoCardRefund(reader, shortfall)).toBe(true);
    expect(reader.payment.findUnique).not.toHaveBeenCalled();
  });

  it("is false off a card payment, where the poster posts anyway", async () => {
    expect(await handBackHasNoCardRefund(store(null), { ...editHandBack, payment: { source: "INTERNET_BANKING" } })).toBe(false);
    expect(await handBackHasNoCardRefund(store(null), { ...editHandBack, paymentId: null, payment: null })).toBe(false);
  });
});
