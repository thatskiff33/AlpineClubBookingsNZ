/**
 * #5290: a card payment Stripe holds no record of (no intent, no captured row naming one) is paid back by hand. The
 * realdb proofs are in `modification-refund-prepersist.realdb.test.ts`; these pin the two rules they rest on: the
 * row shape the refund allocator may write for such a payment, and when a completed hand-back on a card payment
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
import { noCardRefundAtRaiseContext, readNoCardRefundAtRaise } from "@/lib/hand-back-no-card-refund-at-raise";

type LoadedPayment = Parameters<typeof unevidencedCardCaptureRow>[0];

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
    expect(unevidencedCardCaptureRow(payment({ refundedAmountCents: 5_000, status: PaymentStatus.PARTIALLY_REFUNDED }))).toEqual({
      paymentId: "payment-1", kind: "PRIMARY", source: "STRIPE", amountCents: 20_000, refundedAmountCents: 5_000,
      status: "PARTIALLY_REFUNDED", paymentMethodId: undefined, reason: UNEVIDENCED_CARD_CAPTURE_REASON,
    });
    expect(unevidencedCardCaptureRow(payment())).toMatchObject({ status: "SUCCEEDED", refundedAmountCents: 0 });
  });

  // Review of #5290: an unpaid ask's row (PENDING, with its own intent) is not money received; it must not stop the row.
  it("is still written beside rows that captured nothing", () => {
    const unpaidAsk = { id: "ask", kind: "ADDITIONAL", status: PaymentStatus.PENDING, stripePaymentIntentId: "pi_ask" };
    const failedAttempt = { id: "attempt", kind: "PRIMARY", status: PaymentStatus.FAILED, stripePaymentIntentId: null };
    expect(unevidencedCardCaptureRow(payment({ additionalPaymentIntentId: "pi_ask", transactions: [unpaidAsk, failedAttempt] } as never)))
      .toMatchObject({ amountCents: 20_000, status: "SUCCEEDED" });
  });

  // Each guard on its own: dropping any one of them lets the allocator invent a row it must not.
  it.each([
    ["a bank payment", { source: PaymentSource.INTERNET_BANKING }],
    ["a payment not taken", { status: PaymentStatus.PENDING }],
    ["a fully refunded payment", { status: PaymentStatus.REFUNDED }],
    ["a payment with a captured row", { transactions: [{ id: "t1", status: PaymentStatus.SUCCEEDED }] }],
    ["a $0 payment", { amountCents: 0 }],
  ] as const)("is null for %s", (_label, overrides) => {
    expect(unevidencedCardCaptureRow(payment(overrides as Partial<LoadedPayment>))).toBeNull();
  });
});

describe("handBackHasNoCardRefund (#4097, #5290)", () => {
  type Stored = { source?: string; stripePaymentIntentId?: string | null; transactions?: unknown[]; organiserSettled?: boolean; parentBookingId?: string | null };
  const store = ({ source = "STRIPE", stripePaymentIntentId = null, transactions = [], organiserSettled = false, parentBookingId = null }: Stored = {}) => ({
    payment: { findUnique: vi.fn().mockResolvedValue({
      id: "payment-1", source, stripePaymentIntentId, transactions, booking: { organiserSettled, parentBookingId },
    }) },
  }) as unknown as Parameters<typeof handBackHasNoCardRefund>[0];
  type Task = { kind: string; occurrenceKey: string | null; reviewContext: unknown };
  // Raised before #5290's review: nothing recorded, so the live rule answers.
  const cancellationHandBack: Task = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null, reviewContext: null };
  const editHandBack: Task = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "edit-refund-hand-back:m1", reviewContext: null };
  const recorded = (task: Task, noCardRefund: boolean) => ({ ...task, reviewContext: noCardRefundAtRaiseContext(noCardRefund) });

  it("is true for a card payment Stripe holds no record of, even with a ledger row that names no intent", async () => {
    expect(await handBackHasNoCardRefund(store(), cancellationHandBack, "payment-1")).toBe(true);
    const intentless = [{ source: "STRIPE", stripePaymentIntentId: null, status: "SUCCEEDED" }];
    expect(await handBackHasNoCardRefund(store({ transactions: intentless }), cancellationHandBack, "payment-1")).toBe(true);
  });

  it("is false for a card payment Stripe can refund, whose refund posts from its refund row", async () => {
    expect(await handBackHasNoCardRefund(store({ stripePaymentIntentId: "pi_1" }), cancellationHandBack, "payment-1")).toBe(false);
  });

  // Review of #5290 (INV-SSOT): the one rule, `bookingHasCardToRefund`, answers a joiner by the organiser's card payment.
  it("is false for a joiner the organiser paid for by card, whose own mirror names no intent", async () => {
    expect(await handBackHasNoCardRefund(store({ organiserSettled: true, parentBookingId: "organiser" }), cancellationHandBack, "payment-1")).toBe(false);
  });

  // Review of PR #5650 (N2): a later card capture gives the payment an intent, but a hand-back raised with no card
  // to refund still went by bank, edit or cancellation. MUTATION: answering from the live rule alone answers false here.
  it("is true for a hand-back raised with no card to refund, even once Stripe holds a record", async () => {
    for (const task of [editHandBack, cancellationHandBack]) {
      expect(await handBackHasNoCardRefund(store({ stripePaymentIntentId: "pi_later" }), recorded(task, true), "payment-1")).toBe(true);
    }
  });

  // Review of PR #5650 (N1): a dispute-held edit hand-back (#5151) had a card; it posts nothing, as on main.
  it("is false for a hand-back raised while a dispute held a card refund", async () => {
    for (const task of [editHandBack, cancellationHandBack]) {
      expect(await handBackHasNoCardRefund(store({ stripePaymentIntentId: "pi_1" }), recorded(task, false), "payment-1")).toBe(false);
    }
  });

  // A disputed edit hand-back raised before the record existed: the live rule finds the card the dispute is on.
  it("is false for an unrecorded edit hand-back on a card payment Stripe knows", async () => {
    expect(await handBackHasNoCardRefund(store({ stripePaymentIntentId: "pi_1" }), editHandBack, "payment-1")).toBe(false);
  });

  it("reads only a recorded true or false", () => {
    expect(readNoCardRefundAtRaise(noCardRefundAtRaiseContext(true))).toBe(true);
    expect(readNoCardRefundAtRaise(noCardRefundAtRaiseContext(false))).toBe(false);
    for (const context of [null, [], "x", {}, { noCardRefundAtRaise: "yes" }, { bankRefundVoidFollowUp: {} }]) {
      expect(readNoCardRefundAtRaise(context)).toBeNull();
    }
  });

  it("is true for a cancellation's card shortfall, without reading the payment", async () => {
    const reader = store({ stripePaymentIntentId: "pi_1" });
    const shortfall = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `${CANCEL_CARD_SHORTFALL_KEY_PREFIX}b1:bank`, reviewContext: null };
    expect(await handBackHasNoCardRefund(reader, shortfall, "payment-1")).toBe(true);
    expect(reader.payment.findUnique).not.toHaveBeenCalled();
  });

  it("is false off a card payment, where the poster posts anyway", async () => {
    expect(await handBackHasNoCardRefund(store({ source: "INTERNET_BANKING" }), recorded(editHandBack, true), "payment-1")).toBe(false);
    expect(await handBackHasNoCardRefund(store(), editHandBack, null)).toBe(false);
  });
});
