import { BookingStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  canCreateImmediatePaymentIntent,
  getBookingPaymentMode,
  HOLD_PAID_NOW_WHERE,
  isHoldPaidNow,
  isOwnAmountDueNow,
  isUnpaidConfirmedWholeLodge,
  buildUnpaidConfirmedWholeLodgeWhere,
} from "@/lib/booking-payment-flow";

describe("getBookingPaymentMode", () => {
  it("saves a card only for a hold that still has a non-member", () => {
    expect(getBookingPaymentMode({ status: "PENDING", hasNonMembers: true })).toBe("setup");
    expect(getBookingPaymentMode({ status: "PENDING", hasNonMembers: false })).toBe("payment");
  });

  it.each(["PAYMENT_PENDING", "CONFIRMED", "DRAFT", "PAID"])("takes a payment for a %s booking, whoever is on it", (status) => {
    expect(getBookingPaymentMode({ status, hasNonMembers: true })).toBe("payment");
    expect(getBookingPaymentMode({ status, hasNonMembers: false })).toBe("payment");
  });
});

describe("isHoldPaidNow (INV-HOST-058)", () => {
  it.each([
    [{ status: "PENDING", hasNonMembers: false }, true],
    [{ status: "PENDING", hasNonMembers: true }, false],
    [{ status: "PENDING" }, false],
    [{ status: "PENDING", hasNonMembers: false, organiserSettled: true }, false],
    [{ status: "PAYMENT_PENDING", hasNonMembers: false }, false],
  ])("%o: %s", (booking, paidNow) => {
    expect(isHoldPaidNow(booking)).toBe(paidNow);
  });

  it("answers the same as its query form, whatever the status, party and settler", () => {
    for (const status of Object.values(BookingStatus)) {
      for (const hasNonMembers of [true, false]) {
        for (const organiserSettled of [true, false]) {
          const booking = { status, hasNonMembers, organiserSettled };
          const matched = Object.entries(HOLD_PAID_NOW_WHERE).every(([field, value]) => booking[field as keyof typeof booking] === value);
          expect(matched, JSON.stringify(booking)).toBe(isHoldPaidNow(booking));
        }
      }
    }
  });
});

describe("isOwnAmountDueNow (INV-PAY-119, INV-HOST-058)", () => {
  const hold = { status: "PENDING", hasNonMembers: false, organiserSettled: false, payment: null };

  it.each([
    ["a hold with only members left", hold, 20_000, true],
    ["the same hold with nothing to pay", hold, 0, false],
    ["a hold still waiting on a non-member", { ...hold, hasNonMembers: true }, 20_000, false],
    ["a hold its organiser pays for", { ...hold, organiserSettled: true }, 20_000, false],
    ["an ordinary unpaid booking", { ...hold, status: "PAYMENT_PENDING" }, 20_000, true],
    ["a paid booking", { ...hold, status: "PAID", payment: { status: "SUCCEEDED" } }, 20_000, false],
  ])("%s", (_name, booking, dueCents, due) => {
    expect(isOwnAmountDueNow(booking, dueCents)).toBe(due);
  });
});

describe("canCreateImmediatePaymentIntent", () => {
  it("allows a normal payment-pending booking", () => {
    expect(
      canCreateImmediatePaymentIntent({
        status: "PAYMENT_PENDING",
        hasNonMembers: false,
      })
    ).toBe(true);
  });

  it("blocks an organiser-settled booking so the joiner cannot self-pay", () => {
    // ORGANISER_PAYS: the organiser settles the group total, so the joiner who
    // owns this child booking must never get a self-pay flow even though the
    // status would otherwise be payable.
    expect(
      canCreateImmediatePaymentIntent({
        status: "PAYMENT_PENDING",
        hasNonMembers: false,
        organiserSettled: true,
      })
    ).toBe(false);
  });
});


describe("INV-PAY-140: an abandoned whole-lodge card attempt stays unpaid", () => {
  const transaction = { kind: "PRIMARY", source: "STRIPE", status: "PROCESSING", stripePaymentIntentId: "pi_attempt", xeroInvoiceId: null, refundedAmountCents: 0 } as const;
  const payment = { source: "STRIPE", status: "PROCESSING", stripePaymentIntentId: "pi_attempt", xeroInvoiceId: null, refundedAmountCents: 0, settledByTransactionId: null, manuallyMarkedPaidAt: null, transactions: [transaction] } as const;
  const booking = { status: "CONFIRMED", wholeLodgeHold: true, payment };

  it.each(["PENDING", "PROCESSING", "FAILED"] as const)("admits a proven %s card attempt", (status) => {
    expect(isUnpaidConfirmedWholeLodge({ ...booking, payment: { ...payment, status, transactions: [{ ...transaction, status }] } })).toBe(true);
  });
  it("admits absent payment but refuses missing transaction evidence", () => {
    expect(isUnpaidConfirmedWholeLodge({ ...booking, payment: null })).toBe(true);
    // #4019 review: a payment without its transaction rows no longer compiles;
    // a caller that casts past the type still fails closed at runtime.
    // @ts-expect-error -- `transactions` is required whenever a payment is passed
    isUnpaidConfirmedWholeLodge({ ...booking, payment: { ...payment, transactions: undefined } });
    // @ts-expect-error -- and omitting it outright is the same compile error
    isUnpaidConfirmedWholeLodge({ ...booking, payment: { status: "FAILED" } });
    expect(isUnpaidConfirmedWholeLodge({ ...booking, payment: { ...payment, transactions: undefined } } as unknown as Parameters<typeof isUnpaidConfirmedWholeLodge>[0])).toBe(false);
    expect(isUnpaidConfirmedWholeLodge({ ...booking, payment: { ...payment, transactions: [] } })).toBe(false);
  });
  it.each([
    { status: "SUCCEEDED" }, { status: "REFUNDED" }, { status: "PARTIALLY_REFUNDED" },
    { source: "INTERNET_BANKING" }, { xeroInvoiceId: "invoice" },
    { refundedAmountCents: 100 }, { settledByTransactionId: "settler" },
    { manuallyMarkedPaidAt: new Date("2026-06-01") }, { stripePaymentIntentId: null },
    { transactions: [{ ...transaction, status: "SUCCEEDED" }] },
    { transactions: [{ ...transaction, status: "REFUNDED" }] },
    { transactions: [{ ...transaction, xeroInvoiceId: "invoice" }] },
    { transactions: [{ ...transaction, refundedAmountCents: 100 }] },
    { transactions: [transaction, { ...transaction, kind: "ADDITIONAL" }] },
  ])("excludes received, invoiced or unverified money: %j", (overrides) => {
    expect(isUnpaidConfirmedWholeLodge({ ...booking, payment: { ...payment, ...overrides } } as Parameters<typeof isUnpaidConfirmedWholeLodge>[0])).toBe(false);
  });
  it("does not broaden ordinary confirmed bookings or stopped lifecycles", () => {
    expect(isUnpaidConfirmedWholeLodge({ ...booking, wholeLodgeHold: false })).toBe(false);
    expect(isUnpaidConfirmedWholeLodge({ ...booking, status: "PAID" })).toBe(false);
    expect(isUnpaidConfirmedWholeLodge({ ...booking, status: "CANCELLED" })).toBe(false);
  });
  it("runtime and query forms classify the same persisted facts", async () => {
    const { matchesWhere } = await import("./support/prisma-where");
    const variants = [null, payment, { ...payment, status: "SUCCEEDED" }, { ...payment, transactions: [] }, { ...payment, source: "INTERNET_BANKING" }, { ...payment, xeroInvoiceId: "invoice" }, { ...payment, transactions: [transaction, { ...transaction, kind: "ADDITIONAL", status: "REFUNDED" }] }];
    for (const variant of variants) {
      const row = { ...booking, payment: variant };
      expect(matchesWhere(row, buildUnpaidConfirmedWholeLodgeWhere())).toBe(isUnpaidConfirmedWholeLodge(row as Parameters<typeof isUnpaidConfirmedWholeLodge>[0]));
    }
  });
});
