/**
 * ALP-1035 (`INV-PAY-117`, `INV-PAY-150`): AN EDIT'S REFUNDABLE CASH NETS THE CARD REFUNDS STILL OWED.
 *
 * A card refund row not yet paid by Stripe (an appeal's, an earlier edit's, one Stripe failed later) has not moved
 * `refundedAmountCents`, so the payment still reads that cash as refundable. An edit's one cash basis
 * (`refundableCashForModification`), which its quote, its options and its settlement all read, nets the card plan's
 * merged hold-back (`readCardPlanHeldBack`): the superseded-capture hold-back it always netted, plus what open card
 * refund rows owe and refunds with no row have reserved. One reading, so a superseded capture's own refund row is
 * held once, not twice. Before the fix the edit offered, credited or handed back cash that row already owes, and its
 * card plan, frozen past that cash, came up short (ALP-1033's logged fallback).
 *
 * Against PostgreSQL: `edit-refundable-card-debt.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const supersededRead = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<{ byTransaction: Map<string, number>; totalCents: number }>>(async () => ({ byTransaction: new Map(), totalCents: 0 })));
vi.mock("@/lib/superseded-capture-hold-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-capture-hold-back")),
  readSupersededCaptureHeldBack: (...args: unknown[]) => supersededRead(...args),
}));
const policy = vi.hoisted(() => ({ loadCancellationPolicy: vi.fn() }));
vi.mock("@/lib/cancellation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/cancellation")),
  loadCancellationPolicy: policy.loadCancellationPolicy,
}));

import { noReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { calculateModificationSettlementOptions, refundableCashForModification } from "@/lib/booking-modify-settlement-options";
import { requireCalendarDate } from "@/lib/club-time";
import { GlobalLockNotHeldError } from "@/lib/global-lock-held";
import type { CardRefundOperationRow } from "@/lib/open-card-refund-owed";

const at = new Date(Date.UTC(2026, 5, 20));
const TODAY = requireCalendarDate("2026-07-01");
const FULL_REFUND = [{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0 }];
const PAID_CENTS = 40_000;
const OWED_CENTS = 30_000;

/** The booking's one card charge. */
const CHARGE = {
  id: "txn-card", paymentId: "pay-1", status: "SUCCEEDED" as const, stripePaymentIntentId: "pi_card", amountCents: PAID_CENTS,
  refundedAmountCents: 0, source: "STRIPE" as const, createdAt: at, insertionSeq: 1,
};

/** An open card refund row owing `cents` out of the card charge by its stored plan (an approved appeal's, Stripe not yet answered). */
function owingRow(overrides: Partial<CardRefundOperationRow> = {}): CardRefundOperationRow {
  return {
    id: "op-appeal", type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", idempotencyKey: "refund_request_refund_rr-1",
    amountCents: OWED_CENTS, allocationPlan: [{ paymentTransactionId: CHARGE.id, amountCents: OWED_CENTS }], paymentTransactionId: null,
    createdAt: at, succeededAt: null, ...overrides,
  };
}

/** $400.00 captured by card. */
function cardPayment(overrides: Record<string, unknown> = {}) {
  return {
    id: "pay-1", source: "STRIPE", status: "SUCCEEDED", amountCents: PAID_CENTS, refundedAmountCents: 0, changeFeeCents: 0,
    creditAppliedCents: 0, additionalAmountCents: 0, additionalPaymentStatus: null, xeroInvoiceId: null, ...overrides,
  };
}

/**
 * The database the edit's cash basis reads: no open hand-back, the payment's card refund rows and recorded refunds
 * (`readOpenCardRefundDebt`), its charges, no reservation, and whether this transaction holds lock(1).
 */
function store({ rows = [owingRow()], refundedAmountCents = 0, refunds = [] as unknown[], lockHeld = true } = {}) {
  return {
    $queryRaw: vi.fn(async () => [{ held: lockHeld }]),
    manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
    // The card the refund goes back to (`bookingHasCardToRefund`) is the same charge.
    payment: { findUnique: vi.fn(async () => ({ status: "SUCCEEDED", amountCents: PAID_CENTS, refundedAmountCents, dashboardRefundAnswers: [], recoveryOperations: rows, refunds, stripePaymentIntentId: CHARGE.stripePaymentIntentId, transactions: [{ ...CHARGE, refundedAmountCents }] })) },
    paymentTransaction: { findMany: vi.fn(async () => [{ ...CHARGE, refundedAmountCents }]) },
    paymentRecoveryOperation: { findMany: vi.fn(async () => []) },
    memberMoneyRefundReservation: { findMany: vi.fn(async () => []) },
    stripeDispute: { findMany: vi.fn(async () => []) },
  };
}

const reduction = (cents: number) => noReductionAgainstUnpaidAsk(-cents);

describe("an edit's refundable cash nets the card refunds still owed (ALP-1035)", () => {
  it("MUTATION: a $300.00 card refund still owed leaves $100.00 of $400.00 to return, at the door and in the quote", async () => {
    // MUTATION: net only the superseded hold-back (`superseded.totalCents`) and both read $400.00.
    expect(await refundableCashForModification(store() as never, cardPayment() as never, reduction(20_000))).toBe(10_000);
    expect(await refundableCashForModification(store() as never, cardPayment() as never, reduction(20_000), { advice: true })).toBe(10_000);
  });

  it("reads the same figure once Stripe has made that refund: the cash basis does not move when the row closes", async () => {
    const made = store({
      rows: [owingRow({ status: "SUCCEEDED", succeededAt: at })],
      refundedAmountCents: OWED_CENTS,
      refunds: [{ id: "rf-1", stripeRefundId: "re_1", idempotencyKey: "refund_request_refund_rr-1_txn-card", paymentTransactionId: CHARGE.id, amountCents: OWED_CENTS, status: "SUCCEEDED", createdAt: at }],
    });
    expect(await refundableCashForModification(made as never, cardPayment({ refundedAmountCents: OWED_CENTS }) as never, reduction(20_000))).toBe(10_000);
  });

  it("MUTATION: a refund recorded after the door loaded the payment, before the hold-back read, is not handed out again", async () => {
    // The door loaded the payment at $0.00 refunded; the webhook then recorded the owed $300.00 under the Payment row
    // alone, closing the row. MUTATION: size the cash on the door's stale `refundedAmountCents` and both read $400.00.
    const recorded = store({
      rows: [owingRow({ status: "SUCCEEDED", succeededAt: at })],
      refundedAmountCents: OWED_CENTS,
      refunds: [{ id: "rf-1", stripeRefundId: "re_1", idempotencyKey: "refund_request_refund_rr-1_txn-card", paymentTransactionId: CHARGE.id, amountCents: OWED_CENTS, status: "SUCCEEDED", createdAt: at }],
    });
    expect(await refundableCashForModification(recorded as never, cardPayment() as never, reduction(20_000))).toBe(10_000);
    expect(await refundableCashForModification(recorded as never, cardPayment() as never, reduction(20_000), { advice: true })).toBe(10_000);
  });

  it("holds a plan-less open row too, where the runner will plan it", async () => {
    const planless = store({ rows: [owingRow({ allocationPlan: null })] });
    expect(await refundableCashForModification(planless as never, cardPayment() as never, reduction(20_000))).toBe(10_000);
  });

  it("holds a superseded capture's own refund row once: the superseded hold-back already holds it", async () => {
    // The superseded refund row owes $65.00 on its capture, which the superseded hold-back also holds.
    const superseded = { byTransaction: new Map([[CHARGE.id, 6_500]]), totalCents: 6_500 };
    supersededRead.mockResolvedValueOnce(superseded);
    const row = owingRow({ id: "op-superseded", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_pi_old", amountCents: 6_500, allocationPlan: [{ paymentTransactionId: CHARGE.id, amountCents: 6_500 }] });
    expect(await refundableCashForModification(store({ rows: [row] }) as never, cardPayment() as never, reduction(20_000))).toBe(PAID_CENTS - 6_500);
  });

  it("is refused at a door that does not hold lock(1); the quote reads it lock-free, as advice", async () => {
    await expect(refundableCashForModification(store({ lockHeld: false }) as never, cardPayment() as never, reduction(20_000))).rejects.toBeInstanceOf(GlobalLockNotHeldError);
    expect(await refundableCashForModification(store({ lockHeld: false }) as never, cardPayment() as never, reduction(20_000), { advice: true })).toBe(10_000);
  });

  it("reads nothing more with no refundable cash", async () => {
    const db = store();
    expect(await refundableCashForModification(db as never, cardPayment({ refundedAmountCents: PAID_CENTS }) as never, reduction(20_000))).toBe(0);
    expect(db.payment.findUnique).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("sizes the options' basis, so neither arm offers the owed cash: card and credit both $100.00 of a $200.00 cut", async () => {
    policy.loadCancellationPolicy.mockResolvedValue(FULL_REFUND);
    const booking = { id: "booking-1", status: "PAID", lodgeId: "lodge-1", checkIn: new Date("2026-08-01T00:00:00.000Z"), payment: cardPayment(), organiserSettled: false, parentBookingId: null };
    for (const advice of [false, true]) {
      const options = await calculateModificationSettlementOptions({
        booking: booking as never, netChargeCents: -20_000, reduction: reduction(20_000), db: store() as never, todayAtClub: TODAY, ...(advice ? { advice: true } : {}),
      });
      expect(options).toMatchObject({ basisAmountCents: 10_000, cardRefundAmountCents: 10_000, accountCreditAmountCents: 10_000 });
    }
  });
});
