import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PaymentSource, PaymentStatus, Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  loadEffectiveModuleFlags: vi.fn(),
  findUnique: vi.fn(),
  txBookingFindUnique: vi.fn(),
  upsert: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingUpdateMany: vi.fn(),
  settingsFindUnique: vi.fn(),
  transaction: vi.fn(),
  txExecuteRaw: vi.fn(),
  recordInternetBankingPaymentTransaction: vi.fn(),
  cancelPaymentIntentIfCancellableWithResult: vi.fn(),
  getPaymentIntent: vi.fn(),
  findPaymentTransactionByIntentId: vi.fn(),
  supersededMachineryOwnsCapture: vi.fn(async () => false),
  txPaymentFindUnique: vi.fn(),
  enqueueXeroBookingInvoiceOperation: vi.fn(),
  enqueueXeroAppliedCreditAllocationOperation: vi.fn(),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(),
  isXeroConnected: vi.fn(),
  creditAggregate: vi.fn(),
  lockMemberCreditLedger: vi.fn(),
  applyCreditToBooking: vi.fn(),
  getMemberCreditBalance: vi.fn(),
  deriveBookingAppliedCreditCents: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
  postBindingCharge: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
// #4628: the binding R01 runs on PostgreSQL (`booking-ledger-pending-charge.realdb.test.ts`); here, that the switch calls it.
vi.mock("@/lib/member-money/doors", () => ({ resolveBookingMoneyPostingContext: vi.fn(async () => ({ journal: "context" })) }));
vi.mock("@/lib/booking-ledger-pending-charge", () => ({ postBindingCharge: mocks.postBindingCharge }));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));
vi.mock("@/lib/superseded-capture-ownership", () => ({ supersededMachineryOwnsCapture: mocks.supersededMachineryOwnsCapture }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    lodge: {
      findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }),
    },
    booking: { findUnique: mocks.findUnique, update: mocks.bookingUpdate },
    payment: { upsert: mocks.upsert },
    memberCredit: { aggregate: mocks.creditAggregate },
    internetBankingPaymentSettings: { findUnique: mocks.settingsFindUnique },
    $transaction: mocks.transaction,
  },
}));
// These run on the confirmed switch and need a real database; the switch on PostgreSQL is in held-booking-pays-when-overbooked.realdb.test.ts.
vi.mock("@/lib/bed-allocation-lifecycle", () => ({ reconcileBedAllocationsForBookingWithLodgeLockHeld: vi.fn() }));
vi.mock("@/lib/adult-member-hosting-review", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/adult-member-hosting-review")),
  enqueueOwnHostingCoverageReevaluation: vi.fn(),
}));
vi.mock("@/lib/payment-transactions", () => ({
  recordInternetBankingPaymentTransaction:
    mocks.recordInternetBankingPaymentTransaction,
  // #3638 / #1765: the refund-history lookup behind `isCardIntentRetired`.
  findPaymentTransactionByIntentId: mocks.findPaymentTransactionByIntentId,
}));
vi.mock("@/lib/stripe", () => ({
  cancelPaymentIntentIfCancellableWithResult:
    mocks.cancelPaymentIntentIfCancellableWithResult,
  getPaymentIntent: mocks.getPaymentIntent,
}));
// #4300: `isCardIntentRetired` also asks the doors' superseded check about a
// succeeded capture (its own suite pins that); nothing here is superseded.
vi.mock("@/lib/payment-recovery", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-recovery")),
  queueSupersededPaymentIntentRefundRecovery: async () => false,
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: mocks.enqueueXeroBookingInvoiceOperation,
  enqueueXeroAppliedCreditAllocationOperation:
    mocks.enqueueXeroAppliedCreditAllocationOperation,
  kickQueuedXeroOutboxOperationsIfConnected:
    mocks.kickQueuedXeroOutboxOperationsIfConnected,
}));
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: mocks.isXeroConnected }));
vi.mock("@/lib/member-credit", () => ({
  lockMemberCreditLedger: mocks.lockMemberCreditLedger,
  // #2265 — the switch now consumes a stored credit election, which drives the
  // shared ledger helpers.
  applyCreditToBooking: mocks.applyCreditToBooking,
  getMemberCreditBalance: mocks.getMemberCreditBalance,
  deriveBookingAppliedCreditCents: mocks.deriveBookingAppliedCreditCents,
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));
vi.mock("@/lib/capacity", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/capacity");
  return {
    ...actual,
    acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
    checkCapacityForGuestRanges: mocks.checkCapacityForGuestRanges,
  };
});
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

// Internet Banking module gate. Partial-mock so the module's other exports
// (used transitively) stay intact.
vi.mock("@/lib/module-settings", async () => {
  const actual = (await vi.importActual("@/lib/module-settings")) as typeof import("@/lib/module-settings");
  return { ...actual, loadEffectiveModuleFlags: mocks.loadEffectiveModuleFlags };
});

import { POST } from "@/app/api/payments/switch-to-internet-banking/route";
import { OPEN_REVIEW_BLOCKS_PAYMENT_BODY } from "@/lib/open-review-payment-refusal";
import { SUPERSEDED_PAYMENT_PROCESSING_BODY } from "@/lib/payment-recovery-contract";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

// buildInternetBankingPaymentReference uppercases the first 8 chars of the id.
const BOOKING_ID = "abcd1234-booking";
const REFERENCE = "BOOKING-ABCD1234";

function postRequest(body: unknown = { bookingId: BOOKING_ID }) {
  return new NextRequest(
    "http://localhost/api/payments/switch-to-internet-banking",
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }
  );
}

/** A payable Stripe (card) booking the owner can still switch. */
function stripeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    memberId: "member-1",
    status: "PAYMENT_PENDING",
    hasNonMembers: false,
    organiserSettled: false,
    checkIn: new Date("2026-08-01"),
    checkOut: new Date("2026-08-02"),
    totalPriceCents: 4500,
    finalPriceCents: 4500,
    discountCents: 0,
    promoAdjustmentCents: 0,
    guests: [
      {
        id: "guest-1",
        priceCents: 4500,
        stayStart: null,
        stayEnd: null,
        nights: [
          {
            id: "guest-1-night-1",
            stayDate: new Date("2026-08-01"),
            priceCents: 4500,
            priceSource: "SOLD",
          },
        ],
      },
    ],
    promoRedemption: null,
    nightAdjustments: [],
    payment: {
      source: PaymentSource.STRIPE,
      status: PaymentStatus.PENDING,
      stripePaymentIntentId: "pi_123",
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "member-1", role: "MEMBER", accessRoles: [{ role: "USER" }] } });
  mocks.requireActiveSessionUser.mockResolvedValue(null);
  mocks.loadEffectiveModuleFlags.mockResolvedValue({
    xeroIntegration: true,
    internetBankingPayments: true,
  });
  mocks.findUnique.mockResolvedValue(stripeBooking());
  // #1881 — the route re-reads the booking under the locks inside the tx before
  // switching; default it to the same complete payable snapshot.
  mocks.txBookingFindUnique.mockResolvedValue(stripeBooking());
  mocks.upsert.mockResolvedValue({ id: "payment-1" });
  mocks.bookingUpdate.mockResolvedValue({});
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  // Settings singleton: null → defaults (holdBedSlots false, no lead-time gate),
  // so the switch stays PAYMENT_PENDING without a capacity re-check.
  mocks.settingsFindUnique.mockResolvedValue(null);
  mocks.txExecuteRaw.mockResolvedValue(undefined);
  // The route now finalises the payment switch inside a Prisma transaction; run
  // the callback against a tx client that mirrors the production surface.
  mocks.transaction.mockImplementation(
    async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: mocks.txExecuteRaw,
        $queryRaw: vi.fn().mockResolvedValue([]),
        lodge: { findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }) },
        payment: { upsert: mocks.upsert, findUnique: mocks.txPaymentFindUnique },
        memberCredit: { aggregate: mocks.creditAggregate },
        booking: {
          findUnique: mocks.txBookingFindUnique,
          update: mocks.bookingUpdate,
          updateMany: mocks.bookingUpdateMany,
        },
      })
  );
  // #3638 — Stripe confirms the cancel by default; the refusal tests override.
  mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValue({
    paymentIntent: { id: "pi_123", status: "canceled" },
    canceled: true,
  });
  // Under the locks the payment still points at the intent that was cancelled.
  mocks.txPaymentFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_123" });
  mocks.enqueueXeroBookingInvoiceOperation.mockResolvedValue({
    queueOperationId: "queue-1",
  });
  mocks.enqueueXeroAppliedCreditAllocationOperation.mockResolvedValue({
    queueOperationId: null,
  });
  // Default booking has no applied credit → effective amount == finalPrice.
  mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
  mocks.lockMemberCreditLedger.mockResolvedValue(undefined);
  mocks.applyCreditToBooking.mockResolvedValue(undefined);
  mocks.getMemberCreditBalance.mockResolvedValue(0);
  mocks.deriveBookingAppliedCreditCents.mockResolvedValue(0);
  mocks.acquireLodgeCapacityLock.mockResolvedValue(undefined);
  mocks.kickQueuedXeroOutboxOperationsIfConnected.mockResolvedValue(undefined);
  mocks.isXeroConnected.mockResolvedValue(true);
});

describe("POST /api/payments/switch-to-internet-banking", () => {
  it("rejects an unauthenticated caller with 401", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const res = await POST(postRequest());
    expect(res.status).toBe(401);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("rejects an inactive session before touching the booking", async () => {
    mocks.requireActiveSessionUser.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "inactive" }), { status: 403 })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(403);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`).
  it.each([
    ["it was never paid", "requires_payment_method", PaymentStatus.PENDING, OPEN_REVIEW_BLOCKS_PAYMENT_BODY],
    ["it was paid and refunded", "succeeded", PaymentStatus.REFUNDED, OPEN_REVIEW_BLOCKS_PAYMENT_BODY],
    ["it is still going through", "processing", PaymentStatus.PENDING, { code: "PAYMENT_PROCESSING", error: expect.any(String) }],
    ["it has just gone through", "succeeded", PaymentStatus.PENDING, { code: "PAYMENT_PROCESSING", error: expect.any(String) }],
  ])("refuses a booking under review and leaves its card payment alone when %s", async (_name, intentStatus, status, body) => {
    const booking = stripeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
    mocks.findUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, status } });
    mocks.getPaymentIntent.mockResolvedValue({ id: "pi_123", status: intentStatus });
    mocks.findPaymentTransactionByIntentId.mockResolvedValue(null);
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(body);
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("says a booking under review has an earlier payment going back, when an edit superseded it", async () => {
    mocks.findUnique.mockResolvedValue(stripeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" }));
    mocks.getPaymentIntent.mockResolvedValue({ id: "pi_123", status: "succeeded" });
    mocks.findPaymentTransactionByIntentId.mockResolvedValue(null);
    mocks.supersededMachineryOwnsCapture.mockResolvedValueOnce(true);
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(SUPERSEDED_PAYMENT_PROCESSING_BODY);
  });

  it("does not say no money was taken on a booking recorded as paid", async () => {
    const booking = stripeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
    mocks.findUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, stripePaymentIntentId: null, status: PaymentStatus.SUCCEEDED } });
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "This booking cannot switch to Internet Banking." });
  });

  it("does not say no money was taken when Stripe cannot say", async () => {
    mocks.findUnique.mockResolvedValue(stripeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" }));
    mocks.getPaymentIntent.mockRejectedValue(new Error("connection reset"));
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CARD_PAYMENT_CANCEL_UNCONFIRMED" });
  });

  it("refuses on the read under the locks when the review opened just before", async () => {
    mocks.txBookingFindUnique.mockResolvedValue(stripeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" }));
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects with 400 when the Internet Banking module is off", async () => {
    mocks.loadEffectiveModuleFlags.mockResolvedValueOnce({
      xeroIntegration: false,
      internetBankingPayments: false,
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Internet Banking payments are not available.",
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid body", async () => {
    const res = await POST(postRequest({ nope: true }));
    expect(res.status).toBe(400);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 when the booking does not exist", async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    const res = await POST(postRequest());
    expect(res.status).toBe(404);
  });

  it("returns 403 when the caller is neither the owner nor an admin", async () => {
    mocks.auth.mockResolvedValueOnce({
      user: { id: "someone-else", role: "MEMBER", accessRoles: [{ role: "USER" }] },
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(403);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("lets an admin switch on behalf of the booking owner", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "admin-9", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalled();
    // #4628: the switch binds the charge inside its locked transaction, with the context read before it.
    expect(mocks.postBindingCharge).toHaveBeenCalledTimes(1);
    expect(mocks.postBindingCharge.mock.calls[0]![1]).toEqual({ journal: "context" });
  });

  it("rejects an organiser-settled booking with 400", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ organiserSettled: true })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it.each(["PAYMENT_PENDING", "CONFIRMED"])("is idempotent when the %s booking is already Internet Banking", async (status) => {
    const holdUntil = new Date("2026-07-20T12:00:00.000Z");
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({
        status,
        payment: {
          source: PaymentSource.INTERNET_BANKING,
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: null,
          reference: "PERSISTED-REFERENCE",
          internetBankingHoldSlots: true,
          internetBankingHoldUntil: holdUntil,
          internetBankingHoldReleasedAt: null,
        },
      })
    );
    // An invoice already queued or linked needs no outbox write or provider kick.
    mocks.enqueueXeroBookingInvoiceOperation.mockResolvedValueOnce({ queueOperationId: null });
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      reference: "PERSISTED-REFERENCE", holdBedSlots: true, holdUntil: holdUntil.toISOString(),
    });
    // No re-conversion work: no transaction, no payment write.
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyCreditToBooking).not.toHaveBeenCalled();
    expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
    expect(mocks.isXeroConnected).not.toHaveBeenCalled();
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
    // #4019 review: the idempotent invoice enqueue re-runs for a live booking,
    // so a first switch whose post-commit enqueue failed is healed by a retry.
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledWith(BOOKING_ID, {
      createdByMemberId: "member-1",
      invoiceEmailDelivery: null,
    });
  });

  it("heals a first switch whose post-commit invoice enqueue failed (#4019 review)", async () => {
    // First request: the switch commits, the enqueue throws and is only logged.
    mocks.enqueueXeroBookingInvoiceOperation.mockRejectedValueOnce(new Error("outbox down"));
    const first = await POST(postRequest());
    expect(first.status).toBe(200);
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledTimes(1);
    // The retry reads the booking already on Internet Banking and queues the invoice.
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ payment: { source: PaymentSource.INTERNET_BANKING, status: PaymentStatus.PENDING, stripePaymentIntentId: null, reference: REFERENCE } })
    );
    const retry = await POST(postRequest());
    expect(retry.status).toBe(200);
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledTimes(2);
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["cancelled", { status: "CANCELLED" }],
    ["soft-deleted", { deletedAt: new Date("2026-06-30T12:00:00.000Z") }],
    ["paid", { status: "PAID" }],
  ])("refuses an initially %s IB booking without payment instructions or side effects (#4365)", async (_label, lifecycle) => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ ...lifecycle, payment: {
        source: PaymentSource.INTERNET_BANKING, status: PaymentStatus.PENDING,
        stripePaymentIntentId: null, reference: "STALE-BANK-REFERENCE",
        internetBankingHoldSlots: true,
        internetBankingHoldUntil: new Date("2026-07-20T12:00:00.000Z"),
        internetBankingHoldReleasedAt: null,
      } })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error: "This booking can no longer switch to Internet Banking.",
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyCreditToBooking).not.toHaveBeenCalled();
    expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroAppliedCreditAllocationOperation).not.toHaveBeenCalled();
    expect(mocks.isXeroConnected).not.toHaveBeenCalled();
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
  });

  it("does not offer a released hold on the already-switched answer (#4019 review)", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ payment: {
        source: PaymentSource.INTERNET_BANKING, status: PaymentStatus.PENDING, stripePaymentIntentId: null,
        reference: REFERENCE, internetBankingHoldSlots: true,
        internetBankingHoldUntil: new Date("2026-07-20T12:00:00.000Z"),
        internetBankingHoldReleasedAt: new Date("2026-06-30T12:00:00.000Z"),
      } })
    );
    const res = await POST(postRequest());
    await expect(res.json()).resolves.toEqual({ reference: REFERENCE, holdBedSlots: false, holdUntil: null });
  });

  it.each(["PAYMENT_PENDING", "CONFIRMED"])("replays a concurrent switch from the locked %s source without switch effects", async (status) => {
    mocks.txBookingFindUnique.mockResolvedValue(stripeBooking({ status }));
    const persistedHoldUntil = new Date("2026-08-04T12:00:00.000Z");
    mocks.txPaymentFindUnique.mockResolvedValue({
      source: PaymentSource.INTERNET_BANKING, reference: "PERSISTED-REFERENCE",
      stripePaymentIntentId: null, internetBankingHoldSlots: true,
      internetBankingHoldUntil: persistedHoldUntil, internetBankingHoldReleasedAt: null,
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ reference: "PERSISTED-REFERENCE", holdBedSlots: true, holdUntil: persistedHoldUntil.toISOString() });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    expect(mocks.lockMemberCreditLedger).not.toHaveBeenCalled();
    expect(mocks.creditAggregate).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    // #4019 review: live under the locks, so the idempotent enqueue re-runs.
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroAppliedCreditAllocationOperation).toHaveBeenCalledTimes(1);
  });

  it("409s and writes nothing when a concurrent cancel moved the booking out of PAYMENT_PENDING under the locks (#1881)", async () => {
    // The pre-transaction read still sees PAYMENT_PENDING, but the under-lock
    // re-read sees a booking a concurrent cancel already moved to CANCELLED.
    mocks.txBookingFindUnique.mockResolvedValue({
      ...stripeBooking({ status: "CANCELLED" }),
      guests: [],
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    // No payment switch, no invoice work — the claim was refused.
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
  });

  it("rejects a booking that is not immediately payable (wrong status)", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ status: "CONFIRMED" })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects a saved-card hold (non-member) booking that cannot charge now", async () => {
    // A non-member hold sits at PENDING and uses a saved card, not an
    // immediate charge — so it must not be switchable to Internet Banking.
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ status: "PENDING", hasNonMembers: true })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects a zero-dollar booking with nothing to pay", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({ finalPriceCents: 0 })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects a booking whose payment already succeeded", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({
        payment: {
          source: PaymentSource.STRIPE,
          status: PaymentStatus.SUCCEEDED,
          stripePaymentIntentId: "pi_123",
        },
      })
    );
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("spends a stored credit election so the invoice asks only for the rest", async () => {
    // #2265 — a booking an admin released from review can still be carrying the
    // member's election when they choose Internet Banking. The switch used to
    // walk straight past it: the invoice was raised for the full price and the
    // credit was stranded on a booking that could never consume it.
    const withElection = { ...stripeBooking(), creditElectionCents: 2_000 };
    mocks.findUnique.mockResolvedValue(withElection);
    mocks.txBookingFindUnique.mockResolvedValue(withElection);
    mocks.getMemberCreditBalance.mockResolvedValue(5_000);
    // The route re-reads the ledger AFTER the consumption, so the aggregate
    // reports the newly written BOOKING_APPLIED row.
    mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: -2_000 } });

    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      reference: REFERENCE,
      creditElection: { requestedCents: 2_000, appliedCents: 2_000 },
    });

    expect(mocks.applyCreditToBooking).toHaveBeenCalledWith(
      "member-1",
      2_000,
      BOOKING_ID,
      expect.anything(),
      CLUB_FORMAT_TEST,
      expect.objectContaining({
        description: expect.stringContaining("price source STORED"),
      }),
    );
    // The invoice is raised for the post-election remainder, and the mirror
    // keeps amountCents + creditAppliedCents = finalPriceCents.
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          amountCents: 2_500,
          creditAppliedCents: 2_000,
        }),
      }),
    );
  });

  it("refuses the switch when credit covers the booking, leaving the election intact", async () => {
    const withElection = { ...stripeBooking(), creditElectionCents: 4_500 };
    mocks.findUnique.mockResolvedValue(withElection);
    mocks.txBookingFindUnique.mockResolvedValue({ ...withElection, guests: [] });
    mocks.getMemberCreditBalance.mockResolvedValue(5_000);
    mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: -4_500 } });

    const res = await POST(postRequest());

    // There is no $0 invoice to raise, and settling belongs to the pay step.
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CREDIT_COVERS_BOOKING",
    });
    // Nothing was written: the transaction rolled back, so the election is
    // still on the booking for the pay step to spend.
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
  });

  it("converts a Stripe booking to Internet Banking and raises the invoice", async () => {
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    // Default settings hold no beds, so the response reports the reference plus
    // the (empty) hold policy.
    await expect(res.json()).resolves.toEqual({
      reference: REFERENCE,
      holdBedSlots: false,
      holdUntil: null,
      // #2265 — null because this booking carried no stored credit election.
      creditElection: null,
    });

    // Voids the open Stripe intent.
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledWith("pi_123");

    // Flips the payment to Internet Banking, clearing the Stripe intent. With no
    // applied credit the effective amount is the full price and the mirror is 0.
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookingId: BOOKING_ID },
        update: expect.objectContaining({
          amountCents: 4500,
          creditAppliedCents: 0,
          source: PaymentSource.INTERNET_BANKING,
          reference: REFERENCE,
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: null,
        }),
      })
    );

    // Records the IB transaction and queues the emailed Xero invoice.
    expect(mocks.recordInternetBankingPaymentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ reference: REFERENCE })
    );
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledWith(
      BOOKING_ID,
      expect.objectContaining({ createdByMemberId: "member-1" })
    );
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalled();
  });

  // ALP-1288: the club holds beds for a bank transfer, and the lodge is full.
  it.each([
    ["refuses a booking holding no beds", {}, 409],
    ["switches a booking an officer let in over capacity", { capacityOverriddenAt: new Date("2026-06-01") }, 200],
    ["switches a booking whose beds an officer is holding", { adminCapacityHoldAt: new Date("2026-06-01") }, 200],
  ])("%s", async (_what, keepsBeds, status) => {
    mocks.settingsFindUnique.mockResolvedValue({ holdBedSlots: true, holdDays: 3, minimumDaysBeforeCheckIn: 0 });
    mocks.txBookingFindUnique.mockResolvedValue(stripeBooking(keepsBeds));
    mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] });

    const res = await POST(postRequest());

    expect(res.status).toBe(status);
    expect(mocks.upsert).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  // #4019: an approved member whole-lodge booking is CONFIRMED
  // and held, owes its whole price, and carries no Payment row because the
  // approval left the method to the member. It takes the same switch — and
  // takes it WITHOUT an Internet Banking bed hold, because its capacity is held
  // by the whole-lodge hold and must never enter the hold-expiry sweep.
  describe("an approved whole-lodge booking (CONFIRMED, held, no receivable)", () => {
    function wholeLodgeBooking(overrides: Record<string, unknown> = {}) {
      return stripeBooking({
        status: "CONFIRMED",
        wholeLodgeHold: true,
        hasNonMembers: true,
        payment: null,
        ...overrides,
      });
    }

    beforeEach(() => {
      mocks.findUnique.mockResolvedValue(wholeLodgeBooking());
      mocks.txBookingFindUnique.mockResolvedValue(wholeLodgeBooking());
      // No card intent exists: nothing to cancel, nothing to fence on.
      mocks.txPaymentFindUnique.mockResolvedValue(null);
      // The club holds beds for ordinary Internet Banking bookings — the
      // whole-lodge booking must ignore that setting.
      mocks.settingsFindUnique.mockResolvedValue({
        holdBedSlots: true,
        holdDays: 3,
        minimumDaysBeforeCheckIn: 0,
      });
    });

    it("mints the receivable with NO bed-hold clock and leaves the status alone", async () => {
      const res = await POST(postRequest());
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        reference: REFERENCE,
        holdBedSlots: false,
        holdUntil: null,
        creditElection: null,
      });

      // Created, not updated: there was no row. No hold fields, so the
      // hold-expiry cron (`internetBankingHoldSlots: true`) never selects it.
      expect(mocks.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { bookingId: BOOKING_ID },
          create: expect.objectContaining({
            amountCents: 4500,
            source: PaymentSource.INTERNET_BANKING,
            reference: REFERENCE,
            status: PaymentStatus.PENDING,
            internetBankingHoldSlots: false,
            internetBankingHoldUntil: null,
          }),
        }),
      );
      // No PAYMENT_PENDING -> CONFIRMED claim: it is already CONFIRMED.
      expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
      // No Stripe call: there was no intent.
      expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
      // The invoice is raised here, exactly as for a card booking.
      expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalledWith(
        BOOKING_ID,
        expect.objectContaining({ createdByMemberId: "member-1" }),
      );
    });

    it("switches at the credit-reduced amount when the approval applied the member's credit", async () => {
      // The approval applied $12.00 of the member's credit (BOOKING_APPLIED
      // ledger sum = -1200) against this $45.00 booking.
      mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: -1200 } });

      const res = await POST(postRequest());
      expect(res.status).toBe(200);
      expect(mocks.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            amountCents: 3300,
            creditAppliedCents: 1200,
          }),
        }),
      );
      expect(mocks.enqueueXeroAppliedCreditAllocationOperation).toHaveBeenCalledWith(
        BOOKING_ID,
        expect.objectContaining({ createdByMemberId: "member-1" }),
      );
    });

    it("409s and writes nothing when the hold was cleared under the locks", async () => {
      mocks.txBookingFindUnique.mockResolvedValue(
        wholeLodgeBooking({ wholeLodgeHold: false }),
      );
      const res = await POST(postRequest());
      expect(res.status).toBe(409);
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
    });

    it("still refuses a CONFIRMED booking with no whole-lodge hold", async () => {
      mocks.findUnique.mockResolvedValue(wholeLodgeBooking({ wholeLodgeHold: false }));
      const res = await POST(postRequest());
      expect(res.status).toBe(400);
      expect(mocks.upsert).not.toHaveBeenCalled();
    });
  });

  it("switches at the credit-reduced effective amount and queues the allocation (#1620)", async () => {
    // Member applied NZ$15.00 credit to this $45.00 booking (BOOKING_APPLIED
    // ledger sum = -1500; the card-origin payment mirror was 0).
    mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: -1500 } });
    mocks.enqueueXeroAppliedCreditAllocationOperation.mockResolvedValue({
      queueOperationId: "queue-alloc-1",
    });

    const res = await POST(postRequest());
    expect(res.status).toBe(200);

    // §3 mirror: amountCents = finalPrice − applied; creditAppliedCents = applied.
    // (amount + credit = finalPrice preserved.)
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          amountCents: 3000,
          creditAppliedCents: 1500,
        }),
        update: expect.objectContaining({
          amountCents: 3000,
          creditAppliedCents: 1500,
        }),
      })
    );

    // The invoice is reduced to effective by the allocation op.
    expect(
      mocks.enqueueXeroAppliedCreditAllocationOperation
    ).toHaveBeenCalledWith(
      BOOKING_ID,
      expect.objectContaining({ createdByMemberId: "member-1" })
    );
    expect(mocks.recordInternetBankingPaymentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 3000 })
    );
  });

  it("uses the repriced booking and credit ledger under global -> lodge -> member locks (#1881)", async () => {
    // The unlocked request snapshot was $45 with no credit. While it waited for
    // lock(1), a valid reprice raised the booking to $60 and the member applied
    // $20 credit. The persisted IB mirror must use the locked pair: 4000+2000.
    mocks.txBookingFindUnique.mockResolvedValue({
      ...stripeBooking({ finalPriceCents: 6000 }),
      guests: [],
    });
    mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: -2000 } });

    const res = await POST(postRequest());

    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          amountCents: 4000,
          creditAppliedCents: 2000,
        }),
      })
    );
    expect(mocks.recordInternetBankingPaymentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 4000 })
    );
    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith(
      "member-1",
      expect.objectContaining({ memberCredit: expect.any(Object) })
    );
    expect(mocks.txExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]
    );
    expect(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.lockMemberCreditLedger.mock.invocationCallOrder[0]
    );
    expect(mocks.lockMemberCreditLedger.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.creditAggregate.mock.invocationCallOrder[0]
    );
  });

  it("does not kick the outbox when Xero is disconnected", async () => {
    mocks.isXeroConnected.mockResolvedValueOnce(false);
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalled();
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
  });

});

/**
 * #3638 — the switch refuses unless the card payment is really cancelled. It
 * used to ignore the cancel's answer, so a card payment that had already gone
 * through survived the switch and the member was invoiced for the same price.
 * Every refusal happens before the locked transaction: no lock, no payment
 * write, no invoice.
 */
describe("POST /api/payments/switch-to-internet-banking — the card payment must be dead (#3638)", () => {
  function expectNothingWritten() {
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
  }

  // The mocks below return only what the real
  // `cancelPaymentIntentIfCancellableWithResult` can: it CANCELS every status
  // in its cancellable set (processing and requires_capture included), so
  // `canceled: false` on a live intent only ever means `succeeded`.
  it("refuses with 409 and raises no invoice when the card payment has succeeded", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "succeeded" },
      canceled: false,
    });
    // A live capture: its transaction carries no refund history.
    mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({
      status: PaymentStatus.SUCCEEDED,
    });

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_NOT_CANCELLABLE",
      error: expect.stringContaining("already gone through"),
    });
    expectNothingWritten();
  });

  it("refuses with 409 when a succeeded intent has no local row and the payment carries no refund", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "succeeded" },
      canceled: false,
    });
    mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce(null);

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    expectNothingWritten();
  });

  it("switches after Stripe cancels a held authorisation (requires_capture releases it)", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "canceled" },
      canceled: true,
    });

    const res = await POST(postRequest());

    expect(res.status).toBe(200);
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalled();
  });

  it("refuses as unconfirmed when a processing intent's cancel throws", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockRejectedValueOnce(
      Object.assign(new Error("This PaymentIntent's status is processing"), {
        code: "payment_intent_unexpected_state",
      }),
    );

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_CANCEL_UNCONFIRMED",
    });
    expectNothingWritten();
  });

  // #3638 review (correctness F1): #1765's repay-after-refund booking is
  // PAYMENT_PENDING with its payment pointing at the refunded intent, which
  // Stripe still reports `succeeded`. That intent can never charge again, so
  // the switch must go through; before this it was refused as "already gone
  // through", a false statement the member could not get past.
  for (const refundStatus of [
    PaymentStatus.REFUNDED,
    PaymentStatus.PARTIALLY_REFUNDED,
  ] as const) {
    it(`switches a repay-after-refund booking whose succeeded intent's transaction is ${refundStatus} (#1765)`, async () => {
      mocks.findUnique.mockResolvedValueOnce(
        stripeBooking({
          payment: {
            source: PaymentSource.STRIPE,
            status: refundStatus,
            stripePaymentIntentId: "pi_123",
          },
        })
      );
      mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
        paymentIntent: { id: "pi_123", status: "succeeded" },
        canceled: false,
      });
      mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({
        status: refundStatus,
      });

      const res = await POST(postRequest());

      expect(res.status).toBe(200);
      expect(mocks.findPaymentTransactionByIntentId).toHaveBeenCalledWith({
        paymentIntentId: "pi_123",
      });
      expect(mocks.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            source: PaymentSource.INTERNET_BANKING,
            stripePaymentIntentId: null,
          }),
        })
      );
      expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalled();
    });
  }

  it("falls back to the payment's own refund status when the refunded intent has no local row (#1765)", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({
        payment: {
          source: PaymentSource.STRIPE,
          status: PaymentStatus.REFUNDED,
          stripePaymentIntentId: "pi_123",
        },
      })
    );
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "succeeded" },
      canceled: false,
    });
    mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce(null);

    const res = await POST(postRequest());

    expect(res.status).toBe(200);
  });

  it("refuses as unconfirmed when the refund-history lookup fails", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "succeeded" },
      canceled: false,
    });
    mocks.findPaymentTransactionByIntentId.mockRejectedValueOnce(new Error("db down"));

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_CANCEL_UNCONFIRMED",
    });
    expectNothingWritten();
  });

  it("refuses with 409 and raises no invoice when the cancel throws (a failed cancel proves nothing)", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockRejectedValueOnce(
      new Error("stripe down")
    );

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_CANCEL_UNCONFIRMED",
      error: expect.stringContaining("couldn't confirm"),
    });
    expectNothingWritten();
  });

  it("switches when the intent was already cancelled before the request", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { id: "pi_123", status: "canceled" },
      canceled: false,
    });

    const res = await POST(postRequest());

    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).toHaveBeenCalled();
  });

  // The E2E stack (prisma/demo-seed.ts, `e2e-ib-pending`) runs with no Stripe
  // keys. Its switchable booking is a card booking whose card payment was never
  // started — no stored intent — and switches without a Stripe call (next
  // test). A booking that DOES store an intent cannot be verified dead without
  // Stripe, so it is refused, whatever the environment.
  it("refuses as unconfirmed when a stored intent cannot be checked because Stripe is not configured", async () => {
    mocks.cancelPaymentIntentIfCancellableWithResult.mockRejectedValueOnce(
      new Error("Stripe secret key is not configured"),
    );

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_CANCEL_UNCONFIRMED",
    });
    expectNothingWritten();
  });

  it("does not call Stripe at all when the booking has no card intent", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({
        payment: {
          source: PaymentSource.STRIPE,
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: null,
        },
      })
    );
    mocks.txPaymentFindUnique.mockResolvedValueOnce({ stripePaymentIntentId: null });

    const res = await POST(postRequest());

    expect(res.status).toBe(200);
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
  });

  it("409s and writes nothing when a different card intent appeared while it waited for the locks", async () => {
    // The member opened the pay page in another tab: a fresh, chargeable intent
    // replaced the one this request cancelled. Forgetting it would re-open the
    // double collection.
    mocks.txPaymentFindUnique.mockResolvedValueOnce({ stripePaymentIntentId: "pi_new" });

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    // A retry would cancel that intent first, so this is not the permanent
    // "can no longer switch" refusal.
    await expect(res.json()).resolves.toMatchObject({
      code: "CARD_PAYMENT_STARTED",
      error: expect.stringContaining("another window"),
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
  });

  it("409s when an intent appeared under the locks for a booking that had none", async () => {
    mocks.findUnique.mockResolvedValueOnce(
      stripeBooking({
        payment: {
          source: PaymentSource.STRIPE,
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: null,
        },
      })
    );
    mocks.txPaymentFindUnique.mockResolvedValueOnce({ stripePaymentIntentId: "pi_new" });

    const res = await POST(postRequest());

    expect(res.status).toBe(409);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

// INV-LOCK-006: the card intent is retired before the lock(1) switch, so a
// contended switch asks the member to check the status before retrying.
describe("POST /api/payments/switch-to-internet-banking — lock(1) contention (INV-LOCK-006)", () => {
  it.each(["P2028", "P2034"] as const)(
    "maps %s to a retryable 503 with the status-check wording and raises no invoice",
    async (code) => {
      mocks.transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "test" }),
      );

      const res = await POST(postRequest());

      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("2");
      await expect(res.json()).resolves.toEqual({
        error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
        code: TRANSACTION_CONTENDED_CODE,
      });
      expect(mocks.enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
    },
  );

  it("still propagates an unrelated transaction error", async () => {
    mocks.transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("x", { code: "P2002", clientVersion: "test" }),
    );

    await expect(POST(postRequest())).rejects.toMatchObject({ code: "P2002" });
  });
});
