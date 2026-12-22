import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #3836 with #3827 (`INV-PAY-117`): a $50 card + $150 credit booking whose
 * mirror the old inbound sync clipped to the $50 card amount, and $20 an
 * earlier edit promised back by hand. The preview tiers the ledger's $150 (as
 * `cancelTieredAppliedCreditCents` makes the cancel) AND nets the $20 out of
 * the refundable cash (as the cancel's `openNonCancellationHandBackCents`), so
 * it quotes exactly what `paidCancellationMoney` - the cancel's one call - pays.
 * The real-PostgreSQL proof runs the real cancel beside the real route
 * (`credit-only-card-allocation.realdb.test.ts`).
 */

const LEDGER_APPLIED_CENTS = 15_000;
const OPEN_HAND_BACK_CENTS = 2_000;

const mocks = vi.hoisted(() => ({
  bookingFindUnique: vi.fn(),
  policy: [] as unknown[],
  /** #4866: what a live superseded capture's refund still owns on this payment. */
  supersededHeldBackCents: 0,
}));

// #4911: no capture here is disputed; the hold's own read is proved in
// `stripe-dispute-hold.test.ts` and `stripe-dispute-cancel.realdb.test.ts`.
vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  paymentDisputedCaptureCents: async () => ({ cents: 0, disputes: [] }),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1" } }) }));
vi.mock("@/lib/session-guards", () => ({ requireActiveSessionUser: async () => null }));
// #4866: a live superseded capture's refund, none unless a case sets one (`superseded-capture-hold-back.test.ts`).
vi.mock("@/lib/superseded-capture-hold-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-capture-hold-back")),
  readSupersededCaptureHeldBack: vi.fn(async () => ({ byTransaction: new Map(), totalCents: mocks.supersededHeldBackCents })),
}));

// ALP-1048: the preview's card plan, the superseded hold-back above and nothing owed (`cancel-preview-card-plan-double.ts`).
vi.mock("@/lib/cancel-card-refund-shortfall-preview", async (importOriginal) =>
  (await import("@/lib/__tests__/support/cancel-preview-card-plan-double")).supersededOnlyCancelPreviewCardPlan(await importOriginal()));
vi.mock("@/lib/superseded-intent-ownership", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-intent-ownership")),
  readSupersededCaptureOwnership: vi.fn(async () => ({ owning: [], owedAgainByIntent: new Map() })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.bookingFindUnique },
    clubTimeSettings: {
      findUnique: async () => ({ timeZone: "Pacific/Auckland", updatedByMemberId: null, updatedAt: new Date("2026-01-01T00:00:00.000Z") }),
    },
    // The applied rows hold $150; no edit ran through #3809's give-back, so no cap.
    memberCredit: { aggregate: async () => ({ _sum: { amountCents: -LEDGER_APPLIED_CENTS } }) },
    bookingModification: { findMany: async () => [], findFirst: async () => null },
    // #4119: the card plan the preview sizes, in its read-only snapshot - the $50.00 card charge, so the card carries the refund.
    $transaction: async (run: (tx: unknown) => unknown) => run({
      $executeRaw: async () => 0,
      payment: {
        findUnique: async () => ({
          status: "SUCCEEDED", amountCents: 5_000, refundedAmountCents: 0, stripePaymentIntentId: null, additionalPaymentIntentId: null,
          transactions: [{ id: "txn-1", source: "STRIPE", stripePaymentIntentId: "pi_1", status: "SUCCEEDED", amountCents: 5_000, refundedAmountCents: 0, createdAt: new Date("2026-06-01T00:00:00.000Z") }],
          // ALP-1033: no open card refund row owes the charge.
          recoveryOperations: [], refunds: [],
        }),
      },
      // ALP-1054: no card refund is reserved and unrecorded on the charge.
      memberMoneyRefundReservation: { findMany: async () => [] },
    }),
  },
}));
vi.mock("@/lib/cancellation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/cancellation")),
  loadCancellationPolicy: async () => mocks.policy,
}));
vi.mock("@/lib/paid-cancel-capture-evidence", () => ({
  paymentEligibleForPaidCancelPath: async () => true,
  queryPaymentCaptureEvidence: async () => true,
}));
vi.mock("@/lib/internet-banking-part-payment-at-cancel", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/internet-banking-part-payment-at-cancel")),
  readPartPaymentAtCancel: async () => null,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/rate-limit")),
  checkRateLimit: async () => ({ success: true, limit: 60, remaining: 59, resetAt: 0 }),
}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { GET } from "@/app/api/bookings/[id]/cancel-preview/route";
import { cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { paidCancellationMoney } from "@/lib/paid-cancellation-money";

// Half back, less a $10 fee, at least 14 days out; the frozen clock is 1 July, check-in 1 August.
const HALF_LESS_TEN = [{ daysBeforeStay: 14, refundPercentage: 50, fixedFeeCents: 1_000, creditRefundPercentage: 50, creditFixedFeeCents: 1_000 }];
// The shape `credit-only-card-allocation.realdb.test.ts` cancels for real: all back.
const FULL_REFUND = [{ daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0, creditRefundPercentage: 100, creditFixedFeeCents: 0 }];

const PAYMENT = { amountCents: 5_000, refundedAmountCents: 0, changeFeeCents: 0, creditAppliedCents: 5_000 };

beforeEach(() => {
  mocks.supersededHeldBackCents = 0;
  mocks.bookingFindUnique.mockResolvedValue({
    id: "booking-1",
    memberId: "member-1",
    lodgeId: "lodge-1",
    status: "PAID",
    finalPriceCents: 20_000,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    payment: {
      id: "payment-1",
      bookingId: "booking-1",
      source: "STRIPE",
      status: "SUCCEEDED",
      manuallyMarkedPaidAt: null,
      ...PAYMENT,
      manualRefundTasks: [{ amountCents: OPEN_HAND_BACK_CENTS }],
    },
  });
});

async function preview() {
  const response = await GET(new Request("http://localhost/api/bookings/booking-1/cancel-preview") as never, {
    params: Promise.resolve({ id: "booking-1" }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { refundAmountCents: number; creditRefundAmountCents: number; creditRestoredCents: number; totalPaidCents: number };
}

describe("the cancel preview of a clipped mirror with an open edit hand-back (#3836, #3827)", () => {
  it.each([
    // $30 refundable at 50% less the $10 fee card-first: $5 back; the $150 credit at 50%: $75.
    { shape: "half less $10, to the card", policy: HALF_LESS_TEN, refundMethod: "card" as const, refundCents: 500, creditRestoredCents: 7_500 },
    // The real-PostgreSQL cancel of this shape refunds $30 to account credit and restores $150.
    { shape: "all back, to account credit", policy: FULL_REFUND, refundMethod: "credit" as const, refundCents: 3_000, creditRestoredCents: 15_000 },
  ])("quotes what the cancel's own money call pays ($shape): the ledger's credit tiered, the promised $20 netted out", async ({ policy, refundMethod, refundCents, creditRestoredCents }) => {
    mocks.policy = policy;
    const quoted = await preview();
    const cancel = paidCancellationMoney({
      payment: { ...PAYMENT, creditAppliedCents: cancelTieredAppliedCreditCents(PAYMENT, LEDGER_APPLIED_CENTS) },
      openNonCancellationHandBackCents: OPEN_HAND_BACK_CENTS,
      finalPriceCents: 20_000,
      appliedCreditCents: LEDGER_APPLIED_CENTS,
      restoresToMemberLedger: true,
      days: 31,
      policy,
      refundMethod,
      capAppliedCredit: false,
    });
    const quotedRefund = refundMethod === "credit" ? quoted.creditRefundAmountCents : quoted.refundAmountCents;
    expect(quotedRefund).toBe(cancel.refundAmountCents);
    expect(quoted.creditRestoredCents).toBe(cancel.creditRestoredCents);
    expect(quoted.totalPaidCents).toBe(cancel.paidAmountCents);
    expect({ quotedRefund, creditRestoredCents: quoted.creditRestoredCents, totalPaidCents: quoted.totalPaidCents }).toEqual({
      quotedRefund: refundCents,
      creditRestoredCents,
      totalPaidCents: 3_000,
    });
  });

  it("#4866: nets a live superseded capture's refund out as the cancel does, beside the hand-back", async () => {
    mocks.policy = FULL_REFUND;
    mocks.supersededHeldBackCents = 1_000;
    const quoted = await preview();
    // $50 paid, $20 promised back by hand, $10 a superseded capture's own refund still returns: $20 is the booking's.
    expect(quoted.totalPaidCents).toBe(2_000);
    expect(quoted.creditRefundAmountCents).toBe(2_000);
  });
});
