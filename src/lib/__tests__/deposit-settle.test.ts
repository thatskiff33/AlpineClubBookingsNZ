/**
 * #5008 child A (`INV-ADDPAY-053`): the deposit settle's own parts, on a mocked client.
 * The settle through the one settlement body is pinned in `manual-booking-payment.test.ts`
 * (mocked) and `deposit-settle.realdb.test.ts` (PostgreSQL). Today is the frozen test day,
 * 2026-07-01; the stay checks in on 2026-08-01.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAuditLog: vi.fn(async () => undefined),
  recordBookingEvent: vi.fn(async () => undefined),
}));

vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));
vi.mock("@/lib/booking-events", () => ({ recordBookingEvent: mocks.recordBookingEvent }));
// Nothing here reaches the server's client; every read goes through the `tx` double below.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { requireCalendarDate } from "@/lib/club-time";
import { DEPOSIT_BALANCE_ASK_REASON } from "@/lib/credit-release-ask-keys";
import {
  isDepositSettledPayment,
  prepareDepositSplit,
  raiseDepositBalanceRequest,
  recordDepositPaidEvent,
  recordDepositSettleAudit,
} from "@/lib/deposit-settle";
import { DEPOSIT_SETTLE_RECEIPT_REASON } from "@/lib/manual-settlement-reversal-event";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import type { DepositSettlementSource } from "@/lib/payment-reconciliation-sources";

const count = vi.fn<(args: unknown) => Promise<number>>();
const create = vi.fn<(args: unknown) => Promise<{ id: string }>>();
const tx = { paymentTransaction: { count, create } } as unknown as Prisma.TransactionClient;

const booking = { checkIn: new Date("2026-08-01T00:00:00.000Z") };
const unpaid = { id: "payment-1", additionalAmountCents: 0, additionalPaymentStatus: null as string | null };

function source(overrides: Partial<DepositSettlementSource> = {}): DepositSettlementSource {
  return {
    kind: "deposit",
    actingAdminMemberId: "admin-1",
    note: null,
    depositCents: 4000,
    balanceDueOn: requireCalendarDate("2026-07-20"),
    today: requireCalendarDate("2026-07-01"),
    expectedWorthCents: 12000,
    ...overrides,
  };
}

function split(
  settlement: Partial<DepositSettlementSource> = {},
  payment: typeof unpaid | null = unpaid,
) {
  return prepareDepositSplit(tx, booking, source(settlement), { payment, effectiveAmountCents: 10000, creditAppliedCents: 2000 });
}

beforeEach(() => {
  vi.clearAllMocks();
  count.mockResolvedValue(0);
  create.mockResolvedValue({ id: "txn-balance" });
});

describe("prepareDepositSplit (#5008, INV-ADDPAY-053)", () => {
  it("splits the amount owing into the deposit received and the balance still owed", async () => {
    await expect(split()).resolves.toEqual({
      amountOwingCents: 10000,
      settlementAmountCents: 4000,
      creditAppliedCents: 2000,
      paymentId: "payment-1",
      outstandingAdditionalCents: 0,
      additionalSettlementCents: 0,
      uncollectedAdditionalCents: 6000,
      previousAdditionalPaymentStatus: null,
      additionalPaymentIntentId: null,
    });
    // The open-request read: live, unwithdrawn, uncaptured ADDITIONAL rows on this payment.
    expect(count).toHaveBeenCalledWith({
      where: {
        paymentId: "payment-1",
        kind: "ADDITIONAL",
        withdrawnAt: null,
        status: { notIn: [...CAPTURED_TRANSACTION_STATUS_LIST] },
      },
    });
  });

  it("splits a booking with no payment row yet without reading for an open request", async () => {
    await expect(split({}, null)).resolves.toMatchObject({ paymentId: null, uncollectedAdditionalCents: 6000 });
    expect(count).not.toHaveBeenCalled();
  });

  it("accepts the smallest and largest deposits, and a due date of today or of check-in", async () => {
    await expect(split({ depositCents: 1 })).resolves.toMatchObject({ settlementAmountCents: 1, uncollectedAdditionalCents: 9999 });
    await expect(split({ depositCents: 9999 })).resolves.toMatchObject({ settlementAmountCents: 9999, uncollectedAdditionalCents: 1 });
    await expect(split({ balanceDueOn: requireCalendarDate("2026-07-01") })).resolves.toMatchObject({ uncollectedAdditionalCents: 6000 });
    await expect(split({ balanceDueOn: requireCalendarDate("2026-08-01") })).resolves.toMatchObject({ uncollectedAdditionalCents: 6000 });
  });

  it("refuses when a request row is open on the payment", async () => {
    count.mockResolvedValue(1);
    await expect(split()).rejects.toThrow(
      new ManualBookingPaymentError(
        "This booking already has a payment request open, so it cannot be settled by a deposit. Settle or withdraw that request first.",
        409,
      ),
    );
  });

  it("refuses when the payment's columns say an extra is still uncollected, even with no open row", async () => {
    await expect(split({}, { ...unpaid, additionalAmountCents: 500, additionalPaymentStatus: "PENDING" })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/already has a payment request open/),
    });
    // A collected extra is not open.
    await expect(split({}, { ...unpaid, additionalAmountCents: 500, additionalPaymentStatus: "SUCCEEDED" })).resolves.toMatchObject({
      previousAdditionalPaymentStatus: "SUCCEEDED",
    });
  });

  it.each([
    ["nothing", 0],
    ["a negative amount", -1],
    ["the whole amount owing", 10000],
    ["more than the amount owing", 10001],
    ["a fraction of a cent", 4000.5],
    ["not a number", Number.NaN],
    ["an unsafe integer", Number.MAX_SAFE_INTEGER + 1],
  ])("refuses a deposit of %s", async (_label, depositCents) => {
    await expect(split({ depositCents })).rejects.toThrow(
      new ManualBookingPaymentError(
        "A deposit must be more than nothing and less than the amount owing. Record the whole amount as a manual payment instead.",
        409,
      ),
    );
  });

  it("refuses a due date before today", async () => {
    await expect(split({ balanceDueOn: requireCalendarDate("2026-06-30") })).rejects.toThrow(
      new ManualBookingPaymentError("The balance's due date is in the past. Choose today or a later date.", 409),
    );
  });

  it("refuses a due date after check-in", async () => {
    await expect(split({ balanceDueOn: requireCalendarDate("2026-08-02") })).rejects.toThrow(
      new ManualBookingPaymentError("The balance's due date is after check-in. Choose a date on or before check-in.", 409),
    );
  });
});

describe("raiseDepositBalanceRequest (#5008)", () => {
  it("writes one PENDING request with cause balance, its due date as a date-only instant, and no card", async () => {
    await expect(
      raiseDepositBalanceRequest(tx, { paymentId: "payment-1", balanceCents: 6000, balanceDueOn: requireCalendarDate("2026-07-20") }),
    ).resolves.toBe("txn-balance");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: {
        paymentId: "payment-1",
        kind: "ADDITIONAL",
        source: "INTERNET_BANKING",
        stripePaymentIntentId: null,
        amountCents: 6000,
        status: "PENDING",
        reason: DEPOSIT_BALANCE_ASK_REASON,
        balanceDueOn: new Date("2026-07-20T00:00:00.000Z"),
      },
      select: { id: true },
    });
  });
});

describe("isDepositSettledPayment (#5008)", () => {
  it("reads the payment's PRIMARY cash rows for the deposit receipt", async () => {
    count.mockResolvedValue(1);
    await expect(isDepositSettledPayment(tx, "payment-1")).resolves.toBe(true);
    expect(count).toHaveBeenCalledWith({
      where: { paymentId: "payment-1", kind: "PRIMARY", reason: DEPOSIT_SETTLE_RECEIPT_REASON },
    });
  });

  it("is false for a payment with no deposit receipt", async () => {
    count.mockResolvedValue(0);
    await expect(isDepositSettledPayment(tx, "payment-1")).resolves.toBe(false);
  });
});

describe("recordDepositSettleAudit (#5008)", () => {
  it("writes the important payment audit row in the settle's transaction", async () => {
    await recordDepositSettleAudit(tx, {
      bookingId: "booking-1",
      subjectMemberId: "member-1",
      previousStatus: "PAYMENT_PENDING",
      paymentId: "payment-1",
      actingAdminMemberId: "admin-1",
      note: "deposit by bank transfer",
      depositCents: 4000,
      creditAppliedCents: 2000,
      balanceCents: 6000,
      balanceDueOn: requireCalendarDate("2026-07-20"),
      cancelledIntentIds: ["pi_1"],
      adoptedIntentIds: [],
      clearedCreditElectionCents: null,
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.deposit.settle",
        memberId: "admin-1",
        actorMemberId: "admin-1",
        subjectMemberId: "member-1",
        targetId: "booking-1",
        entityType: "Payment",
        entityId: "payment-1",
        category: "payment",
        severity: "important",
        outcome: "success",
        details: "deposit by bank transfer",
        metadata: expect.objectContaining({
          bookingId: "booking-1",
          paymentId: "payment-1",
          depositCents: 4000,
          creditAppliedCents: 2000,
          balanceCents: 6000,
          balanceDueOn: "2026-07-20",
          previousStatus: "PAYMENT_PENDING",
          clearedCreditElectionCents: null,
        }),
      }),
      tx,
    );
  });
});

describe("recordDepositPaidEvent (#5008)", () => {
  const entry = {
    bookingId: "booking-1",
    actingAdminMemberId: "admin-1",
    note: null,
    depositCents: 4000,
    balanceCents: 6000,
    balanceDueOn: requireCalendarDate("2026-07-20"),
  };

  it("records MEMBER_PAID for the deposit received, by the officer", async () => {
    await recordDepositPaidEvent({ ...entry, isGuestBooking: false });
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith({
      bookingId: "booking-1",
      type: "MEMBER_PAID",
      actorMemberId: "admin-1",
      amountCents: 4000,
      reason: DEPOSIT_SETTLE_RECEIPT_REASON,
      snapshot: {
        kind: DEPOSIT_SETTLE_RECEIPT_REASON,
        actingAdminMemberId: "admin-1",
        note: null,
        depositCents: 4000,
        balanceCents: 6000,
        balanceDueOn: "2026-07-20",
      },
    });
  });

  it("records NON_MEMBER_CONFIRMED for a guest's booking", async () => {
    await recordDepositPaidEvent({ ...entry, isGuestBooking: true });
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "NON_MEMBER_CONFIRMED", amountCents: 4000 }));
  });
});
