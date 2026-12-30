import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";
import { mintedSavedCardChargeKey } from "@/lib/saved-card-charge-key";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  bookingFindUnique: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingUpdateMany: vi.fn(),
  paymentUpsert: vi.fn(),
  transaction: vi.fn(),
  executeRaw: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacity: vi.fn(),
  chargePaymentMethod: vi.fn(),
  // #3267: the attempt contract retrieves a replayed intent and cancels a
  // superseded attempt's intent through the with-result variant.
  getPaymentIntent: vi.fn(),
  cancelPaymentIntentIfCancellableWithResult: vi.fn(),
  // #3267: the attempt row is minted inside the claim tx and settled after.
  paymentTransactionFindMany: vi.fn(),
  paymentTransactionCreate: vi.fn(),
  paymentTransactionUpdate: vi.fn(),
  paymentTransactionUpdateMany: vi.fn(),
  // #5240: the "captured, not yet settled" flag the attempt's settle writes.
  alertCooldownCreateMany: vi.fn(),
  paymentTransactionFindUnique: vi.fn(),
  paymentTransactionDeleteMany: vi.fn(),
  reconcilePaymentAggregates: vi.fn(),
  markBookingPaymentSucceeded: vi.fn(),
  reconcile: vi.fn(),
  enqueueHosting: vi.fn(),
  settleHosting: vi.fn(),
  enqueueXero: vi.fn(),
  kickXero: vi.fn(),
  sendConfirmedEmail: vi.fn(),
  // #5470: the charged path's confirmation goes through the shared card-door sequence.
  deliverPaidConfirmation: vi.fn(),
  sendPaymentFailureAlert: vi.fn(),
  upsertPaymentIntentTransaction: vi.fn(),
  createStructuredAuditLog: vi.fn(),
  createAuditLog: vi.fn(),
  getAuditRequestContext: vi.fn(),
  // #2576: no hosting policy row, so the rule resolves off and the coverage
  // machinery is a no-op. Present because the production path reads them.
  adultMemberHostingPolicyFindMany: vi.fn().mockResolvedValue([]),
  hostingCoverageReevaluationCreate: vi.fn().mockResolvedValue({ id: "hcr_1" }),
  hostingCoverageReevaluationFindMany: vi.fn().mockResolvedValue([]),
}));

// #4300 (`INV-PAY-138`): step (b) asks whether the superseded machinery owns a
// captured row, and where its refund stands; nothing here is superseded unless
// a case says so (`supersededDoor.owned`, no refund started).
const supersededDoor = vi.hoisted(() => ({ owned: new Set<string>(), handOff: vi.fn() }));
vi.mock("@/lib/require-recent-auth", () => ({
  requireRecentAuth: async () => ({ ok: true }),
}));
vi.mock("@/lib/superseded-capture-ownership", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-capture-ownership")),
  readSupersededOwnership: async () => ({
    holdsForMember: new Set<string>(),
    owns: async (intent: string) => supersededDoor.owned.has(intent),
    refundState: () => "not_started",
  }),
}));
vi.mock("@/lib/superseded-paid-intent", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/superseded-paid-intent")),
  handOffSupersededCaptureAfterRefusal: supersededDoor.handOff,
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
// #5470: the shared after-commit sequence, its invoice queue run for real so the
// Xero assertions below still see it; its delivery is the double.
vi.mock("@/lib/paid-booking-confirmation-after-commit", () => ({
  queueInvoiceAndDeliverPaidConfirmation: async (result: unknown, options: { queueInvoice: () => Promise<unknown> }) => {
    await options.queueInvoice();
    await mocks.deliverPaidConfirmation(result, options);
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: {
      findUnique: mocks.bookingFindUnique,
      update: mocks.bookingUpdate,
      updateMany: mocks.bookingUpdateMany,
    },
    memberMoneyEvent: { findUnique: vi.fn(async () => null) },
    payment: { findUnique: vi.fn(async () => ({ bookingId: "b1" })), upsert: mocks.paymentUpsert },
    // #3267: settle and a definite-failure FAILED mark run on the base client.
    paymentTransaction: {
      findMany: mocks.paymentTransactionFindMany,
      create: mocks.paymentTransactionCreate,
      update: mocks.paymentTransactionUpdate,
      updateMany: mocks.paymentTransactionUpdateMany,
      findUnique: mocks.paymentTransactionFindUnique,
      deleteMany: mocks.paymentTransactionDeleteMany,
    },
    // #2576 §8: the post-commit drain reads this and finds nothing.
    hostingCoverageReevaluation: {
      findMany: mocks.hostingCoverageReevaluationFindMany,
    },
    $transaction: mocks.transaction,
    // #4217: the root client, so a settle without a caller's transaction opens its own.
    $connect: vi.fn(),
  },
}));

vi.mock("@/lib/capacity", () => ({
  // #172/#1881 — the capacity-claiming branches take the per-lodge lock (under
  // the global lock(1)) so the re-check serialises against per-lodge creators.
  acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
  checkCapacityForGuestRanges: mocks.checkCapacity,
}));
vi.mock("@/lib/stripe", () => ({
  chargePaymentMethod: async (...args: unknown[]) => ({ created: Math.floor(new Date().getTime() / 1000), ...await mocks.chargePaymentMethod(...args) }),
  getPaymentIntent: mocks.getPaymentIntent,
  cancelPaymentIntentIfCancellableWithResult:
    mocks.cancelPaymentIntentIfCancellableWithResult,
}));
vi.mock("@/lib/payment-reconciliation", () => ({
  markBookingPaymentSucceeded: mocks.markBookingPaymentSucceeded,
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBooking: mocks.reconcile,
  reconcileBedAllocationsForBookingWithGlobalLockHeld: mocks.reconcile,
  reconcileBedAllocationsForBookingWithLodgeLockHeld: mocks.reconcile,
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: mocks.enqueueHosting,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHosting,
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: mocks.enqueueXero,
  kickQueuedXeroOutboxOperationsIfConnected: mocks.kickXero,
}));
vi.mock("@/lib/email", () => ({
  sendBookingConfirmedEmail: mocks.sendConfirmedEmail,
  sendAdminPaymentFailureAlert: mocks.sendPaymentFailureAlert,
}));
// #3267: the route records its charge through the attempt module, exercised for
// real here; that module reads `isCapturedTransactionStatus` from this module
// and re-derives the aggregate through `reconcilePaymentAggregates`, the one
// export replaced (the real one needs a Payment row to read).
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  upsertPaymentIntentTransaction: mocks.upsertPaymentIntentTransaction,
  reconcilePaymentAggregates: mocks.reconcilePaymentAggregates,
}));
vi.mock("@/lib/audit", () => ({
  createStructuredAuditLog: mocks.createStructuredAuditLog,
  createAuditLog: mocks.createAuditLog,
  getAuditRequestContext: mocks.getAuditRequestContext,
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
// #3567: the club's format is resolved through this double so a test can make
// the club's currency one no card can be charged in. Its default (beforeEach)
// is the house fixture, so every other case reads the format it always did.
const clubFormatMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/club-format-server", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-server")),
  clubFormatValues: (...a: unknown[]) => clubFormatMock(...a),
}));

import { POST } from "@/app/api/admin/bookings/[id]/confirm-pending-guests/route";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { openReviewDoesNotBlockNewPaymentFilter } from "@/lib/booking-review";
import { UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE } from "@/lib/stripe-charge-currency";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  HostingCoverageParticipantRetryError,
} from "@/lib/adult-member-hosting-queue-participants";

const params = Promise.resolve({ id: "b1" });
/** #3267: the id the attempt row is minted with; the Stripe key is built from it. */
const ATTEMPT_ROW_ID = "txn_attempt_1";
const ATTEMPT_KEY = `pending_charge_b1_${ATTEMPT_ROW_ID}_v2`;

// Transaction client the route receives inside prisma.$transaction. Reuses the
// same underlying mocks so assertions on booking.updateMany / payment.upsert
// see the calls made inside the advisory-locked transaction too.
const txClient = {
  $executeRaw: mocks.executeRaw,
  booking: {
    findUnique: mocks.bookingFindUnique,
    update: mocks.bookingUpdate,
    updateMany: mocks.bookingUpdateMany,
  },
  memberMoneyEvent: { findUnique: vi.fn(async () => null) },
  payment: { findUnique: vi.fn(async () => ({ bookingId: "b1" })), upsert: mocks.paymentUpsert },
  // #3267: the claim mints the attempt row inside this transaction, after the
  // CONFIRMED claim and the Payment upsert.
  paymentTransaction: {
    findMany: mocks.paymentTransactionFindMany,
    create: mocks.paymentTransactionCreate,
    update: mocks.paymentTransactionUpdate,
    updateMany: mocks.paymentTransactionUpdateMany,
    findUnique: mocks.paymentTransactionFindUnique,
    deleteMany: mocks.paymentTransactionDeleteMany,
  },
  alertCooldown: { createMany: mocks.alertCooldownCreateMany },
  // #2576 §9: the officer's confirmation records the bounded same-owner hosting
  // re-evaluation inside this transaction. No policy row, so the rule resolves off
  // and the enqueue is a no-op — which is what every expectation here assumes.
  adultMemberHostingPolicy: { findMany: mocks.adultMemberHostingPolicyFindMany },
  hostingCoverageReevaluation: {
    create: mocks.hostingCoverageReevaluationCreate,
  },
};

function makeRequest(body?: Record<string, unknown>) {
  return new NextRequest(
    "https://example.test/api/admin/bookings/b1/confirm-pending-guests",
    {
      method: "POST",
      ...(body
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    }
  );
}

function makeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: "b1",
    memberId: "m1",
    lodgeId: "lodge-1",
    status: "PENDING",
    hasNonMembers: true,
    nonMemberHoldUntil: new Date("2026-07-08"),
    checkIn: new Date("2026-07-15"),
    checkOut: new Date("2026-07-17"),
    finalPriceCents: 10000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    member: { email: "m@example.com", firstName: "Pat", lastName: "Lee" },
    guests: [{ id: "g1" }, { id: "g2" }],
    // #3269: a saved card is customer + pm + the SetupIntent that saved it.
    payment: {
      stripePaymentMethodId: "pm_1",
      stripeCustomerId: "cus_1",
      stripeSetupIntentId: "seti_1",
    },
    parentBooking: null,
    promoRedemption: null,
    ...overrides,
  };
}

/**
 * The pre-lock and locked reads answer with `booking`; the release's
 * status-only re-read (#3267: the release re-reads the claim under its locks
 * and hands back only a booking still CONFIRMED) answers `releaseStatus` once
 * a claim has been made, because the mock store is not stateful.
 */
function primeBooking(
  booking: ReturnType<typeof makeBooking>,
  releaseStatus: string | null = "CONFIRMED"
) {
  // `null`: the booking is gone by the release's status re-read.
  mocks.bookingFindUnique.mockImplementation(
    async ({ select }: { select?: { status?: boolean } }) =>
      select?.status &&
      Object.keys(select).length === 1 &&
      mocks.bookingUpdateMany.mock.calls.some(
        ([call]) => call?.where?.status === "PENDING" && call?.data?.status === "CONFIRMED"
      )
        ? releaseStatus === null ? null : { status: releaseStatus }
        : booking
  );
}
/** The settle write for `paymentIntentId`, if the route made one (#3267: a status-guarded updateMany). */
function settleCall(paymentIntentId: string) {
  return mocks.paymentTransactionUpdateMany.mock.calls.find(
    ([call]) => call?.data?.stripePaymentIntentId === paymentIntentId
  );
}
/** The CONFIRMED -> PENDING revert, if the route made one. */
function releaseCall() {
  return mocks.bookingUpdateMany.mock.calls.find(
    ([call]) => call?.where?.status === "CONFIRMED" && call?.data?.status === "PENDING"
  );
}
function orderOf(mock: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }, call: unknown[]) {
  return mock.mock.invocationCallOrder[mock.mock.calls.indexOf(call)]!;
}

const AVAILABLE = { available: true, minAvailable: 5, nightDetails: [] };
const FULL = {
  available: false,
  minAvailable: -1,
  nightDetails: [
    {
      date: new Date("2026-07-15T00:00:00.000Z"),
      occupiedBeds: 25,
      availableBeds: -1,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
  mocks.requireAdmin.mockResolvedValue({
    ok: true,
    session: { user: { id: "admin1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } },
  });
  mocks.getAuditRequestContext.mockReturnValue({});
  mocks.createStructuredAuditLog.mockResolvedValue(undefined);
  mocks.reconcile.mockResolvedValue({ enabled: false, deletedCount: 0, createdCount: 0 });
  mocks.enqueueHosting.mockResolvedValue(undefined);
  mocks.settleHosting.mockResolvedValue(undefined);
  mocks.bookingUpdate.mockResolvedValue({});
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  mocks.paymentUpsert.mockResolvedValue({ id: "pay1" });
  mocks.sendPaymentFailureAlert.mockResolvedValue(undefined);
  mocks.upsertPaymentIntentTransaction.mockResolvedValue(undefined);
  // #3267: no earlier attempt on the ledger; a fresh row is minted and settled
  // in place.
  mocks.paymentTransactionFindMany.mockResolvedValue([]);
  mocks.paymentTransactionCreate.mockResolvedValue({ id: ATTEMPT_ROW_ID });
  mocks.paymentTransactionUpdate.mockImplementation(
    async ({ where }: { where: { id: string } }) => ({ id: where.id, paymentId: "pay1" })
  );
  mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
  mocks.paymentTransactionFindUnique.mockResolvedValue(null);
  mocks.paymentTransactionDeleteMany.mockResolvedValue({ count: 0 });
  mocks.reconcilePaymentAggregates.mockResolvedValue(null);
  mocks.getPaymentIntent.mockResolvedValue(null);
  mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValue({
    canceled: true,
    paymentIntent: { status: "canceled" },
  });
  mocks.executeRaw.mockResolvedValue(1);
  mocks.acquireLodgeCapacityLock.mockResolvedValue(undefined);
  // Default: capacity is available. Each test that needs a full lodge overrides.
  mocks.checkCapacity.mockResolvedValue(AVAILABLE);
  mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn(txClient)
  );
  mocks.enqueueXero.mockResolvedValue({ queueOperationId: null });
  mocks.kickXero.mockResolvedValue({});
  mocks.sendConfirmedEmail.mockResolvedValue(undefined);
});

// #4738: a $0 confirmation's lines and R01 are proved against PostgreSQL
// (zero-price-confirmation.realdb.test.ts); here only the call is observed.
const confirmationLedger = vi.hoisted(() => ({
  postStoredBookingConfirmationLedgerLines: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/booking-ledger-confirmation-sync", () => confirmationLedger);
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ journal: "context" })),
}));

describe("POST /api/admin/bookings/[id]/confirm-pending-guests", () => {
  it("returns the fixed 409 before charging when the participant fence contends", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.enqueueHosting.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await POST(makeRequest(), { params });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
    });
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mocks.sendPaymentFailureAlert).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`): the review is decided on the Approvals tab first.
  it.each([
    ["a saved card to charge", {}],
    ["nothing to charge", { finalPriceCents: 0 }],
    ["no saved card", { payment: null }],
  ])("confirms nothing while the review is open: %s", async (_which, fields) => {
    primeBooking(makeBooking({ ...fields, requiresAdminReview: true, adminReviewStatus: "PENDING" }));

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "An officer needs to look at this booking before it can be paid. No money was taken.",
    });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  it("charges the saved card and confirms to PAID, clearing the hold", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, status: "PAID", charged: true });
    // #1881 two-tier protocol (on top of #172's per-lodge lock): the
    // capacity-claiming charge branch takes BOTH locks — the global
    // pg_advisory_xact_lock(1) FIRST, then the per-lodge capacity lock (keyed
    // on the booking's lodgeId, on the same tx client the capacity re-check
    // uses) — so the claim serialises against both status/money transitions
    // and per-lodge creators.
    expect(mocks.executeRaw).toHaveBeenCalled();
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(txClient, "lodge-1");
    // Lock order: the global lock(1) is taken BEFORE the per-lodge lock, which
    // is taken BEFORE the capacity re-check, all inside the same tx.
    expect(
      mocks.executeRaw.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]);
    expect(
      mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.checkCapacity.mock.invocationCallOrder[0]);
    // The pre-charge capacity re-check runs under those locks.
    expect(mocks.checkCapacity).toHaveBeenCalledWith(
      "lodge-1",
      expect.any(Date),
      expect.any(Date),
      expect.any(Array),
      "b1",
      txClient
    );
    // #3267 (INV-PAY-055): the charge is keyed by the attempt row minted inside
    // the claim, and carries the same metadata as every other path — no
    // `source`, which is what made Stripe refuse the shared key.
    expect(mocks.chargePaymentMethod).toHaveBeenCalledWith({
      amountCents: 10000,
      // #3567 D1: no `currency` argument; the charge currency is worked out
      // from `format` inside stripe.ts, so a caller cannot pass a second answer.
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      metadata: { bookingId: "b1", memberId: "m1", savedCardAttemptId: ATTEMPT_ROW_ID },
      idempotencyKey: ATTEMPT_KEY,
      format: CLUB_FORMAT_TEST,
    });
    // Claim-first (#1418): capacity is claimed as CONFIRMED (hold cleared)
    // BEFORE Stripe is touched, mirroring the cron.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "PENDING" },
      data: { status: "CONFIRMED", nonMemberHoldUntil: null, savedCardClaimAt: expect.any(Date) },
    });
    expect(
      mocks.bookingUpdateMany.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.chargePaymentMethod.mock.invocationCallOrder[0]);
    // The attempt row is minted inside the claim transaction — after the
    // CONFIRMED claim and the Payment upsert, before Stripe — on the tx client.
    expect(mocks.paymentTransactionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: "pay1",
        kind: "PRIMARY",
        source: "STRIPE",
        amountCents: 10000,
        status: "PENDING",
        paymentMethodId: "pm_1",
        reason: "admin_confirm_pending_guests_charge",
      }),
      select: { id: true },
    });
    expect(mocks.paymentTransactionCreate.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.paymentUpsert.mock.invocationCallOrder[0]
    );
    expect(mocks.paymentTransactionCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.chargePaymentMethod.mock.invocationCallOrder[0]
    );
    // The captured charge is durably recorded on that row before reconciliation,
    // forward only (a capture is written over anything but refund history).
    const settle = settleCall("pi_1");
    expect(settle?.[0]).toEqual({
      where: { id: ATTEMPT_ROW_ID, status: { notIn: ["REFUNDED", "PARTIALLY_REFUNDED"] } },
      data: {
        stripePaymentIntentId: "pi_1",
        status: "SUCCEEDED",
        amountCents: 10000,
        paymentMethodId: "pm_1",
      },
    });
    expect(orderOf(mocks.paymentTransactionUpdateMany, settle!)).toBeLessThan(
      mocks.markBookingPaymentSucceeded.mock.invocationCallOrder[0]
    );
    // #5240: the same write flags the capture "not yet settled", after the row and before the booking's settle.
    expect(mocks.alertCooldownCreateMany).toHaveBeenCalledTimes(1);
    expect(mocks.alertCooldownCreateMany).toHaveBeenCalledWith({
      data: [{ key: "saved-card-capture-unsettled:pi_1", lastAlertedAt: expect.any(Date) }],
      skipDuplicates: true,
    });
    expect(mocks.alertCooldownCreateMany.mock.invocationCallOrder[0]).toBeGreaterThan(orderOf(mocks.paymentTransactionUpdateMany, settle!));
    expect(mocks.alertCooldownCreateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.markBookingPaymentSucceeded.mock.invocationCallOrder[0]);
    expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_1" }));
    expect(mocks.createStructuredAuditLog).toHaveBeenCalled();
    // The booking's OWN saved card is charged; the claim writes only the
    // customer onto its row (#3269 — a pm write-back would race the
    // setup-intent route's replacement mint and resurrect a cleared card).
    expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: "cus_1", paymentMethodId: "pm_1" })
    );
    const ownUpsertArgs = mocks.paymentUpsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(ownUpsertArgs.create).toMatchObject({ stripeCustomerId: "cus_1" });
    expect(ownUpsertArgs.update).toMatchObject({ stripeCustomerId: "cus_1" });
    expect(Object.keys(ownUpsertArgs.create)).not.toContain("stripePaymentMethodId");
    expect(Object.keys(ownUpsertArgs.update)).not.toContain("stripePaymentMethodId");
  });

  // #3269 / INV-PAY-053: the route asks the same question the cron asks — "may
  // this card be charged off-session?" — and answers it by SetupIntent
  // provenance, on the child's own row first and then the split parent's.
  describe("saved-card provenance (#3269)", () => {
    const ONE_OFF_CHECKOUT_CARD = {
      stripeCustomerId: "cus_oneoff",
      stripePaymentMethodId: "pm_oneoff",
      stripeSetupIntentId: null,
    };
    const PARENT_SETUP_INTENT_CARD = {
      stripeCustomerId: "cus_parent",
      stripePaymentMethodId: "pm_parent",
      stripeSetupIntentId: "seti_parent",
    };

    it("moves a booking whose only card came from a one-off checkout to payment-owed instead of charging it", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({ payment: ONE_OFF_CHECKOUT_CARD })
      );

      const res = await POST(makeRequest(), { params });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ status: "PAYMENT_PENDING", charged: false });
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    });

    it("charges a split child on its parent's SetupIntent-saved card without copying that card onto the child's row", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({
          payment: null,
          parentBooking: { id: "parent-1", payment: PARENT_SETUP_INTENT_CARD },
        })
      );
      mocks.chargePaymentMethod.mockResolvedValue({
        id: "pi_parent_card",
        status: "succeeded",
        amount: 10000,
        payment_method: "pm_parent",
      });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

      const res = await POST(makeRequest(), { params });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ success: true, status: "PAID", charged: true });
      // The route can only answer for a split child if it LOADS the parent's
      // payment row — the mock above returns it regardless, so pin the query.
      expect(mocks.bookingFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            payment: true,
            parentBooking: { include: { payment: true } },
          }),
        })
      );
      expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: "cus_parent",
          paymentMethodId: "pm_parent",
          idempotencyKey: ATTEMPT_KEY,
        })
      );
      // The claim writes the customer the child is charged under, and NOT the
      // parent's pm: the key is absent from both arms of the upsert.
      const upsertArgs = mocks.paymentUpsert.mock.calls[0][0] as {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      };
      expect(upsertArgs.create).toMatchObject({ stripeCustomerId: "cus_parent" });
      expect(upsertArgs.update).toMatchObject({ stripeCustomerId: "cus_parent" });
      expect(Object.keys(upsertArgs.create)).not.toContain("stripePaymentMethodId");
      expect(Object.keys(upsertArgs.update)).not.toContain("stripePaymentMethodId");
      // #3267: the attempt row minted inside the claim carries the card that is
      // about to be charged — the parent's — on the CHILD's payment. A later
      // reconcile may mirror it onto the child's row, which INV-PAY-055 states
      // is expected and harmless: the row has no SetupIntent beside it, so the
      // provenance predicate never offers the copy for reuse (INV-PAY-053).
      expect(mocks.paymentTransactionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          paymentId: "pay1",
          paymentMethodId: "pm_parent",
          reason: "admin_confirm_pending_guests_charge",
        }),
        select: { id: true },
      });
      expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
    });

    it("does not borrow a parent's one-off checkout card: payment-owed, never a charge Stripe would refuse", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({
          payment: null,
          parentBooking: { id: "parent-1", payment: ONE_OFF_CHECKOUT_CARD },
        })
      );

      const res = await POST(makeRequest(), { params });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ status: "PAYMENT_PENDING", charged: false });
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    });

    it("prefers the child's own SetupIntent card over the parent's", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({
          parentBooking: { id: "parent-1", payment: PARENT_SETUP_INTENT_CARD },
        })
      );
      mocks.chargePaymentMethod.mockResolvedValue({
        id: "pi_own",
        status: "succeeded",
        amount: 10000,
        payment_method: "pm_1",
      });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

      const res = await POST(makeRequest(), { params });

      expect(res.status).toBe(200);
      expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: "cus_1", paymentMethodId: "pm_1" })
      );
    });
  });

  it("does not charge when capacity is full, returning 409 CAPACITY_EXCEEDED", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.checkCapacity.mockResolvedValue(FULL);

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      error: "CAPACITY_EXCEEDED",
      overbookDates: ["2026-07-15"],
    });
    // Gated before Stripe: the card is never touched on a full lodge.
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("charges past a full lodge when allowOverbook is set", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.checkCapacity.mockResolvedValue(FULL);
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

    const res = await POST(makeRequest({ allowOverbook: true }), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: "PAID", charged: true });
    expect(mocks.chargePaymentMethod).toHaveBeenCalled();
    // #1771: claiming CONFIRMED over the ceiling stamps the persisted override
    // with the acting admin, so the later markBookingPaymentSucceeded re-check
    // never cancels the deliberately-admitted booking.
    const confirmClaim = mocks.bookingUpdateMany.mock.calls.find(
      (c) => (c[0] as { data: { status: string } }).data.status === "CONFIRMED"
    );
    const confirmData = (confirmClaim?.[0] as { data: Record<string, unknown> }).data;
    expect(confirmData.capacityOverriddenAt).toBeInstanceOf(Date);
    expect(confirmData.capacityOverriddenByMemberId).toBe("admin1");
  });

  // ADR-001 decision 5 (issue #118): an exclusive whole-lodge hold on the target
  // nights is NOT bypassable — even with allowOverbook the confirm is refused,
  // before any CONFIRMED claim, Stripe charge, or $0 PAID advance.
  const HELD = {
    available: false,
    minAvailable: 0,
    nightDetails: [
      {
        date: new Date("2026-07-15T00:00:00.000Z"),
        occupiedBeds: 4,
        // Pinned to 0 (never negative) so it never appears in overbookDates.
        availableBeds: 0,
        wholeLodgeHeld: true,
      },
    ],
  };

  it("refuses the charge branch with 409 WHOLE_LODGE_HOLD_BLOCKED even with allowOverbook, never charging or claiming", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.checkCapacity.mockResolvedValue(HELD);

    const res = await POST(makeRequest({ allowOverbook: true }), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toBe("WHOLE_LODGE_HOLD_BLOCKED");
    expect(body.code).toBe("WHOLE_LODGE_HOLD_BLOCKED");
    expect(body.blockedNights).toEqual(["2026-07-15"]);
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("refuses the $0 branch with 409 WHOLE_LODGE_HOLD_BLOCKED even with allowOverbook, never advancing to PAID", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents: 0 }));
    mocks.checkCapacity.mockResolvedValue(HELD);

    const res = await POST(makeRequest({ allowOverbook: true }), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toBe("WHOLE_LODGE_HOLD_BLOCKED");
    expect(body.blockedNights).toEqual(["2026-07-15"]);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  // #1418: charge captured, then reconciliation throws (e.g. transient DB
  // failure or a concurrent status change). The captured money must never go
  // silent: the transaction row is already durably recorded (webhook can
  // finish the promotion), the claim keeps holding the beds, and admins are
  // alerted.
  it("alerts and leaves the booking claimed when reconciliation fails after a captured charge (#1418)", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new Error("Booking is not payable from status CANCELLED")
    );

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toMatchObject({
      paymentReceived: true,
      finalisationPending: true,
    });
    expect(body).not.toHaveProperty("paymentIntentId");
    expect(body.error).toContain("charge succeeded");
    // The captured charge was durably recorded on the attempt row BEFORE
    // reconciliation ran (#3267).
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: ATTEMPT_ROW_ID }),
        data: expect.objectContaining({ stripePaymentIntentId: "pi_1", status: "SUCCEEDED" }),
      })
    );
    // Admins are alerted with the intent id.
    expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentIntentId: "pi_1",
        amountCents: 10000,
        errorMessage: expect.stringContaining("captured"),
      }),
      CLUB_FORMAT_TEST,
    );
    // The claim is NOT released — CONFIRMED keeps holding the paid-for beds.
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
    // No confirmation email for an unfinalised booking.
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
  });

  it("keeps captured-payment recovery intact and returns the fixed participant 409", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_hosting_retry",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await POST(makeRequest(), { params });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      paymentReceived: true,
      finalisationPending: true,
    });
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: ATTEMPT_ROW_ID }),
        data: expect.objectContaining({
          stripePaymentIntentId: "pi_hosting_retry",
          status: "SUCCEEDED",
        }),
      }),
    );
    expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_hosting_retry" }),
      CLUB_FORMAT_TEST,
    );
    expect(mocks.createStructuredAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          outcome: "charged_finalisation_pending",
        }),
      }),
    );
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
  });

  it("reports an already paid booking, not a failed charge, when the charge throws without an answer but the webhook won the release race", async () => {
    // A dropped connection may have captured; the webhook then settled it.
    primeBooking(makeBooking(), "PAID");
    mocks.chargePaymentMethod.mockRejectedValue(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));

    const response = await POST(makeRequest(), { params });

    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe("The card charge returned an error, but the booking is already paid; admins have been alerted.");
    expect(releaseCall()).toBeUndefined();
  });

  it("releases the claim and alerts when the Stripe charge itself fails (#1418)", async () => {
    primeBooking(makeBooking());
    mocks.chargePaymentMethod.mockRejectedValue(new Error("card_declined"));

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toBe(
      "The card charge failed; the booking was returned to pending and admins have been alerted."
    );
    // Claim released: CONFIRMED -> PENDING with the original hold restored.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "CONFIRMED" },
      data: {
        status: "PENDING",
        nonMemberHoldUntil: new Date("2026-07-08"),
        savedCardClaimAt: null,
      },
    });
    // #172: BOTH transactions on this path — the claim and the release —
    // serialise on the per-lodge capacity lock keyed on the booking's lodgeId,
    // on the same tx client. The release must re-lock, not run unserialised.
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledTimes(2);
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenNthCalledWith(1, txClient, "lodge-1");
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenNthCalledWith(2, txClient, "lodge-1");
    // The release-tx lock is acquired before the CONFIRMED -> PENDING revert.
    const releaseRevertOrder = mocks.bookingUpdateMany.mock.calls.findIndex(
      (c) => (c[0] as { where: { status?: string } }).where.status === "CONFIRMED"
    );
    expect(
      mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[1]
    ).toBeLessThan(
      mocks.bookingUpdateMany.mock.invocationCallOrder[releaseRevertOrder]
    );
    expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 10000,
        errorMessage: "card_declined",
      }),
      CLUB_FORMAT_TEST,
    );
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
  });

  it("a release that fails twice on contention leaves the marker for recovery and writes the critical release-failed audit row (#4993)", async () => {
    primeBooking(makeBooking());
    mocks.chargePaymentMethod.mockRejectedValue(new Error("card_declined"));
    const contention = Object.assign(new Error("Transaction API error"), { code: "P2034" });
    mocks.transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown, options?: { maxWait?: number }) => {
        // The release is the only transaction run with the compensating budget.
        if (options?.maxWait === 5_000) throw contention;
        return fn(txClient);
      },
    );

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toBe(
      "The card charge failed and admins have been alerted. The booking could not be returned to pending just now. The next scheduled pending-booking run, within a few hours, checks the payment and may charge the saved card again, so the booking may then be paid rather than pending — check it again then.",
    );
    const releaseBudgets = mocks.transaction.mock.calls.filter(
      ([, options]) => (options as { maxWait?: number } | undefined)?.maxWait === 5_000,
    );
    expect(releaseBudgets).toHaveLength(2);
    expect(releaseBudgets[0]![1]).toEqual({ maxWait: 5_000, timeout: 10_000 });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "CONFIRMED" }) }),
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking.saved_card_claim_release_failed",
        entityId: "b1",
        category: "payment",
        severity: "critical",
        outcome: "failure",
        metadata: { lodgeId: "lodge-1", errorCode: "P2034" },
      }),
    );
  });

  it("#4357: charges the booking's worth - its price plus a change fee recorded on its payment - as the cron does", async () => {
    const booking = makeBooking();
    mocks.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, changeFeeCents: 2500 } });
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 12500, payment_method: "pm_1" });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 12500 }));
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ amountCents: 12500 }),
        update: expect.objectContaining({ amountCents: 12500 }),
      }),
    );
    expect(mocks.paymentTransactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amountCents: 12500 }) }),
    );
  });

  it("#4357: a declined charge's alert names the worth it asked for", async () => {
    const booking = makeBooking();
    mocks.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, changeFeeCents: 2500 } });
    mocks.chargePaymentMethod.mockRejectedValue(new Error("card_declined"));

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(502);
    expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12500, errorMessage: "card_declined" }),
      CLUB_FORMAT_TEST,
    );
  });

  it("alerts with the amount that was CHARGED, not the pre-lock snapshot's: a price that moved between the two reads (#3267 fix round 2)", async () => {
    // The charge already used the claim's post-lock amount; the failure alert
    // used the pre-lock one, so an operator could be told about a figure
    // nobody was ever asked for.
    mocks.bookingFindUnique.mockImplementation(
      async ({ select, include }: { select?: { status?: boolean }; include?: Record<string, unknown> }) => {
        if (select?.status && Object.keys(select).length === 1) return { status: "CONFIRMED" };
        return include && !("member" in include)
          ? makeBooking({ finalPriceCents: 19900 })
          : makeBooking();
      }
    );
    mocks.chargePaymentMethod.mockRejectedValue(new Error("card_declined"));

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(502);
    expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 19900 }));
    expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 19900, errorMessage: "card_declined" }),
      CLUB_FORMAT_TEST,
    );
  });

  it("releases the claim without alerting when the card needs further authorisation (#1418), recording the answer INSIDE the locked release, forward only, before the status re-read (#3267)", async () => {
    primeBooking(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "requires_action",
      amount: 10000,
      payment_method: "pm_1",
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    // The officer's sentence, as text (#5346): comparing against the function
    // that words it would pass whatever it said.
    expect(body).toMatchObject({
      paymentStatus: "requires_action",
      error:
        "The saved card needs the cardholder to complete authentication (3D Secure), which cannot be done automatically; the booking stays pending until they do, or until the member saves a different card.",
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "CONFIRMED" },
      data: {
        status: "PENDING",
        nonMemberHoldUntil: new Date("2026-07-08"),
        savedCardClaimAt: null,
      },
    });
    // The answer is recorded on the attempt row through the transaction
    // client, after the release's locks, before the fence re-read and the
    // revert — the same shape as the cron and charge-saved-method.
    const settle = settleCall("pi_1");
    expect(settle?.[0]).toEqual({
      where: { id: ATTEMPT_ROW_ID, status: { in: ["PENDING", "PROCESSING"] } },
      data: { stripePaymentIntentId: "pi_1", status: "PROCESSING", amountCents: 10000, paymentMethodId: "pm_1" },
    });
    const settleOrder = orderOf(mocks.paymentTransactionUpdateMany, settle!);
    expect(settleOrder).toBeGreaterThan(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[1]!);
    const statusReRead = mocks.bookingFindUnique.mock.calls.findIndex(
      ([call]) => call?.select?.status && Object.keys(call.select).length === 1
    );
    expect(statusReRead).toBeGreaterThanOrEqual(0);
    expect(settleOrder).toBeLessThan(mocks.bookingFindUnique.mock.invocationCallOrder[statusReRead]!);
    expect(settleOrder).toBeLessThan(orderOf(mocks.bookingUpdateMany, releaseCall()!));
    expect(mocks.reconcilePaymentAggregates).toHaveBeenCalledWith({ paymentId: "pay1", store: txClient });
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mocks.sendPaymentFailureAlert).not.toHaveBeenCalled();
  });

  it("an uncaptured answer whose release loses both attempts does not say the booking stays pending (#5279)", async () => {
    primeBooking(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "requires_action", amount: 10000, payment_method: "pm_1" });
    const contention = Object.assign(new Error("Transaction API error"), { code: "P2034" });
    mocks.transaction.mockImplementation(
      async (fn: (tx: unknown) => unknown, options?: { maxWait?: number }) => {
        if (options?.maxWait === 5_000) throw contention;
        return fn(txClient);
      },
    );

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(releaseCall()).toBeUndefined();
    expect(body.paymentStatus).toBe("requires_action");
    expect(body.error).toBe(
      'Stripe reported the payment as "requires_action". The booking could not be returned to pending just now. The next scheduled pending-booking run, within a few hours, checks the payment and may charge the saved card again, so the booking may then be paid rather than pending — check it again then.',
    );
  });

  it("does NOT release a claim the webhook has already settled: the retrieve said processing, the booking reads PAID under the release's locks — the stale answer is refused by the row's own guard and the booking is left alone (#3267)", async () => {
    primeBooking(makeBooking(), "PAID");
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_race", status: "processing", amount: 10000, payment_method: "pm_1" });
    mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 0 });
    mocks.paymentTransactionFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { status: "SUCCEEDED" } : null
    );

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Stripe reported the payment as "processing". The booking was already paid.');
    expect(settleCall("pi_race")?.[0].where).toEqual({ id: ATTEMPT_ROW_ID, status: { in: ["PENDING", "PROCESSING"] } });
    expect(mocks.reconcilePaymentAggregates).not.toHaveBeenCalled();
    expect(releaseCall()).toBeUndefined();
    // Only the claim's bed reconcile ran; nothing was handed back.
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("a claim lost to an actor other than the settling webhook is an ANOMALY: a booking reading CANCELLED at the release is logged at error level, not warned about (#3267 fix round 2)", async () => {
    // The fence itself is right — a status-guarded release would match nothing
    // — but before this round every non-CONFIRMED status was warned about
    // identically, so a booking cancelled by another admin mid-charge passed
    // silently. PAID is expected; CANCELLED is not.
    const logger = (await import("@/lib/logger")).default;
    primeBooking(makeBooking(), "CANCELLED");
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_race", status: "processing", amount: 10000, payment_method: "pm_1" });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Stripe reported the payment as "processing". The booking was left as it is: its status is "Cancelled".');
    expect(releaseCall()).toBeUndefined();
    const said = (calls: unknown[][], needle: string) =>
      calls.some((call) => typeof call[1] === "string" && call[1].includes(needle));
    expect(said(vi.mocked(logger.error).mock.calls, "lost its CONFIRMED claim to another actor")).toBe(true);
    expect(said(vi.mocked(logger.warn).mock.calls, "already PAID at release")).toBe(false);
  });

  it("says the booking could not be found when it is gone by the release (#5346)", async () => {
    primeBooking(makeBooking(), null);
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_gone", status: "requires_action", amount: 10000, payment_method: "pm_1" });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Stripe reported the payment as "requires_action". The booking could not be found.');
    expect(releaseCall()).toBeUndefined();
  });

  describe("the card is read under the locks (#3267 fix round)", () => {
    const PARENT_ORIGINAL = { stripeCustomerId: "cus_parent", stripePaymentMethodId: "pm_parent_old", stripeSetupIntentId: "seti_parent_old" };
    const PARENT_REPLACED = { stripeCustomerId: "cus_parent", stripePaymentMethodId: "pm_parent_new", stripeSetupIntentId: "seti_parent_new" };

    /** Pre-lock read answers `preLock`; the locked read (it includes the parent's payment) answers `locked`. */
    function primeTwoReads(preLock: ReturnType<typeof makeBooking>, locked: ReturnType<typeof makeBooking>) {
      mocks.bookingFindUnique.mockImplementation(
        async ({ select, include }: { select?: { status?: boolean }; include?: Record<string, unknown> }) => {
          if (select?.status && Object.keys(select).length === 1) return { status: "CONFIRMED" };
          return include && !("member" in include) ? locked : preLock;
        }
      );
    }

    it("a split child's borrowed parent card replaced between the pre-lock read and the locks is charged as the LOCKED card, and the attempt row records that card", async () => {
      primeTwoReads(
        makeBooking({ payment: null, parentBooking: { id: "parent-1", payment: PARENT_ORIGINAL } }),
        makeBooking({ payment: null, parentBooking: { id: "parent-1", payment: PARENT_REPLACED } })
      );
      mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 10000, payment_method: "pm_parent_new" });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

      const res = await POST(makeRequest(), { params });

      expect(res.status).toBe(200);
      // The locked read carries the card columns, own row and parent's.
      expect(mocks.bookingFindUnique).toHaveBeenCalledWith({
        where: { id: "b1" },
        include: {
          guests: { include: { nights: true } },
          payment: true,
          parentBooking: { include: { payment: true } },
          originBookingRequest: { select: { id: true } },
        },
      });
      expect(mocks.paymentTransactionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ paymentMethodId: "pm_parent_new" }),
        select: { id: true },
      });
      expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: "cus_parent", paymentMethodId: "pm_parent_new" })
      );
    });

    it("answers 409 and claims nothing when the card is gone by the time the locks are held", async () => {
      primeTwoReads(
        makeBooking(),
        makeBooking({ payment: { stripeCustomerId: "cus_1", stripePaymentMethodId: null, stripeSetupIntentId: "seti_replacing" } })
      );

      const res = await POST(makeRequest(), { params });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "The saved card is no longer available for this booking" });
      expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    });
  });

  it("reports the auto-refund accurately when the final capacity claim fails (#1418)", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "cancelled_refunded",
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toContain("refunded in full");
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueXero).not.toHaveBeenCalled();
  });

  it("reports durable refund recovery after a capacity-failed charge cancels the booking (#1418)", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "cancelled_refund_failed",
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      status: "CANCELLED",
      refunded: false,
      refundRecoveryPending: true,
      paymentReceived: true,
    });
    expect(body.error).toContain("automatic refund recovery is pending");
    expect(body).not.toHaveProperty("finalisationPending");
    expect(body).not.toHaveProperty("paymentIntentId");
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
  });

  // #1992 — this route's charge can lose the settlement race to a different
  // capture (e.g. the member paid an in-flight /pay link intent in the same
  // window): the reconciler auto-refunds THIS route's duplicate charge while
  // the booking stays settled by the other capture. That is a finalised
  // booking, not a failure — a 500 "could not be finalised" here was
  // inaccurate.
  it("reports a duplicate charge accurately: booking settled by the other capture, this charge auto-refunded — not a 500 (#1992)", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_dup",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "duplicate_capture_refunded",
      bookingId: "b1",
      bumpedBookingIds: [],
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "PAID",
      charged: false,
      duplicateChargeRefunded: true,
    });
    expect(body.message).toContain("automatically refunded");
    // The settling capture's path already sent the confirmation email and
    // queued the Xero invoice — the duplicate outcome repeats neither.
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueXero).not.toHaveBeenCalled();
    expect(mocks.createStructuredAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          outcome: "charged_duplicate_capture_refunded",
        }),
      })
    );
  });

  it("reports the queued-refund variant accurately when the duplicate's inline refund failed (#1992)", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_dup",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "duplicate_capture_refund_failed",
      bookingId: "b1",
      bumpedBookingIds: [],
      refundError: "Stripe is unavailable (503)",
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "PAID",
      charged: false,
      duplicateChargeRefunded: false,
    });
    expect(body.message).toContain("queued");
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueXero).not.toHaveBeenCalled();
  });

  it("#4211: reports a charge KEPT for an admin accurately, with no second confirmation or invoice", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({
      id: "pi_dup",
      status: "succeeded",
      amount: 10000,
      payment_method: "pm_1",
    });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "duplicate_capture_kept",
      bookingId: "b1",
      bumpedBookingIds: [],
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, status: "PAID", charged: true, duplicateChargeRefunded: false });
    expect(body.message).toContain("nothing was refunded");
    expect(body.message).not.toContain("#4211");
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueXero).not.toHaveBeenCalled();
    expect(mocks.createStructuredAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ outcome: "charged_duplicate_capture_kept" }) }),
    );
  });

  it("#4300: a charge the settle refuses as superseded is reported as not paid, with no confirmation or invoice", async () => {
    // The claim's fence re-read sees it still CONFIRMED, so the release lands.
    mocks.bookingFindUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) =>
      args?.select?.status && Object.keys(args.select).length === 1 ? { status: "CONFIRMED" } : makeBooking(),
    );
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_superseded", status: "succeeded", amount: 10000, payment_method: "pm_1" });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "superseded_capture", bookingId: "b1", bumpedBookingIds: [] });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({ code: "SUPERSEDED_CHARGE_NOT_SETTLED", chargeReturning: true });
    expect(body).not.toHaveProperty("paymentReceived");
    expect(body.error).toMatch(/not paid/);
    // The money is going back, so the claim is released.
    expect(releaseCall()).toBeDefined();
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.enqueueXero).not.toHaveBeenCalled();
    expect(mocks.createStructuredAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ outcome: "charged_superseded_capture" }) }),
    );
  });

  it("#4300: a superseded capture with no refund started refuses, charges nothing, and is handed off after the rollback", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { id: "txn_superseded", status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0, paymentMethodId: "pm_1", stripePaymentIntentId: "pi_superseded", reference: null, reason: null, createdAt: new Date(), updatedAt: new Date() },
    ]);
    supersededDoor.owned.add("pi_superseded");
    try {
      const res = await POST(makeRequest(), { params });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/refund has not started yet/);
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      expect(supersededDoor.handOff).toHaveBeenCalledWith(expect.objectContaining({ why: "superseded_capture_returning", paymentIntentId: "pi_superseded", supersededIntentsToHandOff: ["pi_superseded"] }));
      expect(mocks.createStructuredAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ outcome: "charge_refused_superseded_capture_returning" }) }),
      );
    } finally {
      supersededDoor.owned.clear();
    }
  });

  it("#4357: a refused charge's alert names the booking's worth, change fee included", async () => {
    const booking = makeBooking();
    mocks.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, changeFeeCents: 2500 } });
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { id: "txn_superseded", status: "SUCCEEDED", amountCents: 12500, refundedAmountCents: 0, paymentMethodId: "pm_1", stripePaymentIntentId: "pi_superseded", reference: null, reason: null, createdAt: new Date(), updatedAt: new Date() },
    ]);
    supersededDoor.owned.add("pi_superseded");
    try {
      const res = await POST(makeRequest(), { params });
      expect(res.status).toBe(409);
      expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 12500, paymentIntentId: "pi_superseded" }),
        CLUB_FORMAT_TEST,
      );
    } finally {
      supersededDoor.owned.clear();
    }
  });

  // #5470: the confirmation after a charge is the owed, keyed one every card door
  // sends, rendered from the booking as it stands (so it quotes the worth the
  // settle recorded), never a second unkeyed send by this route.
  it("#5470: a charge asks the settle to owe the confirmation and hands its result to the shared card-door sequence", async () => {
    const booking = makeBooking();
    mocks.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, changeFeeCents: 2500 } });
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 12500, payment_method: "pm_1" });
    const settled = { outcome: "paid", paidConfirmation: { id: "booking-confirmed:b1:1" } };
    mocks.markBookingPaymentSucceeded.mockResolvedValue(settled);

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    // "Notify" is a guarded clear: it never stamps the flag (PR #5649 review).
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith({ where: { id: ATTEMPT_ROW_ID, paidConfirmationWithheld: true }, data: { paidConfirmationWithheld: false } });
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paidConfirmationWithheld: expect.anything() }) }));
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 12500, owesPaidConfirmation: true }));
    expect(mocks.deliverPaidConfirmation).toHaveBeenCalledTimes(1);
    expect(mocks.deliverPaidConfirmation).toHaveBeenCalledWith(settled, expect.objectContaining({ bookingId: "b1", format: CLUB_FORMAT_TEST, job: "admin-confirm-pending-guests" }));
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
  });

  // PR #5649 review: a replayed row is a charge this click did not start (here
  // the member's own /pay intent on the same card), so "do not notify" is never
  // stamped on it and the route's own settle lets that row's flag decide, as the
  // webhook's does; "notify" may still clear it.
  describe("#5470: an officer's click that replays an earlier charge", () => {
    const memberRow = { id: "txn_member", status: "PROCESSING", amountCents: 10000, refundedAmountCents: 0, paymentMethodId: "pm_1", stripePaymentIntentId: "pi_member", reference: null, reason: null, createdAt: new Date(), updatedAt: new Date() };
    const replayed = () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.paymentTransactionFindMany.mockResolvedValue([memberRow]);
      mocks.getPaymentIntent.mockResolvedValue({ id: "pi_member", status: "succeeded", amount: 10000, payment_method: "pm_1" });
      const settled = { outcome: "paid", paidConfirmation: { id: "booking-confirmed:b1:1" } };
      mocks.markBookingPaymentSucceeded.mockResolvedValue(settled);
      return settled;
    };
    const choiceWrites = () => [...mocks.paymentTransactionUpdate.mock.calls, ...mocks.paymentTransactionUpdateMany.mock.calls].filter(([args]) => args?.data?.paidConfirmationWithheld !== undefined);

    it("with \"do not notify\" writes no choice, and the settle is asked to owe the confirmation so the row's flag decides", async () => {
      const settled = replayed();
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(res.status).toBe(200);
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      expect(choiceWrites()).toEqual([]);
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_member", owesPaidConfirmation: true }));
      expect(mocks.deliverPaidConfirmation).toHaveBeenCalledWith(settled, expect.objectContaining({ bookingId: "b1", job: "admin-confirm-pending-guests" }));
    });

    it("with \"notify\" clears the replayed row's flag, never sets it", async () => {
      replayed();
      const res = await POST(makeRequest({ notifyMember: true }), { params });
      expect(res.status).toBe(200);
      expect(choiceWrites()).toEqual([[{ where: { id: "txn_member", paidConfirmationWithheld: true }, data: { paidConfirmationWithheld: false } }]]);
      expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
    });

    // Item B: the response and the audit say whether "do not notify" governed.
    const chargedAudit = () => mocks.createStructuredAuditLog.mock.calls.find((call) => call[0].metadata?.outcome === "paid_charged")?.[0].metadata;

    it("after \"do not notify\" on someone else's charge, says the choice did not hold and records no suppression", async () => {
      replayed();
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(await res.json()).toEqual({ success: true, status: "PAID", charged: true, notifyChoiceHeld: false });
      expect(chargedAudit()).not.toHaveProperty("notifyMember");
    });

    it("after \"do not notify\" on a replayed charge whose row carries the choice (an officer's earlier processing charge), says it held and records it", async () => {
      replayed();
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", paidConfirmation: "withheld" });
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(await res.json()).toEqual({ success: true, status: "PAID", charged: true, notifyChoiceHeld: true });
      expect(chargedAudit()).toMatchObject({ notifyMember: false });
      expect(mocks.deliverPaidConfirmation).toHaveBeenCalledTimes(1); // handed over; the sequence sends nothing for "withheld"
    });

    it("after the webhook settled first, tells the officer what the row it read carried", async () => {
      replayed();
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "already_paid" });
      mocks.paymentTransactionFindUnique.mockImplementation(async (args: { where: { stripePaymentIntentId?: string }; select?: { paidConfirmationWithheld?: boolean } }) =>
        args.select?.paidConfirmationWithheld && args.where.stripePaymentIntentId === "pi_member" ? { paidConfirmationWithheld: true } : null);
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(await res.json()).toMatchObject({ notifyChoiceHeld: true });
    });
  });

  // PR #5649 review, item A: a fresh click whose claim ended an earlier attempt
  // (the card was replaced) and whose charge step then adopted that attempt's
  // already-captured intent settles a charge this click did not start: the
  // route asks for the confirmation and the earlier row's flag decides, as for
  // the webhook. Item D: "notify" clears that earlier row's flag too, in the
  // claim transaction before Stripe is called.
  describe("#5470: a fresh click that adopts an earlier attempt's captured intent", () => {
    const earlier = { id: "txn_earlier", status: "PROCESSING", amountCents: 10000, refundedAmountCents: 0, paymentMethodId: "pm_old", stripePaymentIntentId: "pi_earlier", reference: mintedSavedCardChargeKey("b1", "txn_earlier"), reason: "pending_hold_auto_charge", createdAt: new Date(), updatedAt: new Date() };
    const adopted = () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.paymentTransactionFindMany.mockResolvedValue([earlier]);
      mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValue({ canceled: false, paymentIntent: { id: "pi_earlier", status: "succeeded", amount: 10000, payment_method: "pm_old" } });
      const settled = { outcome: "paid", paidConfirmation: { id: "booking-confirmed:b1:1" } };
      mocks.markBookingPaymentSucceeded.mockResolvedValue(settled);
      return settled;
    };

    // MUTATION: drop the `staleIntentIdsToCancel` line from `officerWithholdsConfirmation` and this fails (the route asks for none).
    it("with \"do not notify\" stamps its own fresh row, then asks the settle for the confirmation and says the choice did not hold", async () => {
      const settled = adopted();
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(res.status).toBe(200);
      expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      expect(mocks.paymentTransactionUpdate).toHaveBeenCalledWith({ where: { id: ATTEMPT_ROW_ID }, data: { paidConfirmationWithheld: true } });
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_earlier", owesPaidConfirmation: true }));
      expect(mocks.deliverPaidConfirmation).toHaveBeenCalledWith(settled, expect.anything());
      expect(await res.json()).toMatchObject({ notifyChoiceHeld: false });
    });

    // MUTATION: clear only the attempt row in `recordPaidConfirmationChoice` and this fails (no clear of the earlier row).
    it("with \"notify\" clears the earlier row's flag by its intent, before Stripe is called", async () => {
      adopted();
      const res = await POST(makeRequest({ notifyMember: true }), { params });
      expect(res.status).toBe(200);
      const clearEarlier = { where: { stripePaymentIntentId: "pi_earlier", paidConfirmationWithheld: true }, data: { paidConfirmationWithheld: false } };
      expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(clearEarlier);
      const at = mocks.paymentTransactionUpdateMany.mock.calls.findIndex(([args]) => JSON.stringify(args) === JSON.stringify(clearEarlier));
      expect(mocks.paymentTransactionUpdateMany.mock.invocationCallOrder[at]).toBeLessThan(mocks.cancelPaymentIntentIfCancellableWithResult.mock.invocationCallOrder[0]!);
    });
  });

  // PR #5649 review, item C: a replay of an attempt that had no intent yet (its
  // first call timed out) whose pre-record of Stripe's answer fails leaves the
  // settle a new row without the flag, so the officer's own choice decides.
  // MUTATION: drop the `!settle.preRecorded` exception from
  // `officerWithholdsConfirmation` and the failed case fails (the route asks).
  describe("#5470: a replay of an attempt with no intent yet", () => {
    const timedOut = { id: "txn_timeout", status: "PENDING", amountCents: 10000, refundedAmountCents: 0, paymentMethodId: "pm_1", stripePaymentIntentId: null, reference: mintedSavedCardChargeKey("b1", "txn_timeout"), reason: "admin_confirm_pending_guests_charge", createdAt: new Date(), updatedAt: new Date() };
    const replayedKey = () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.paymentTransactionFindMany.mockResolvedValue([timedOut]);
      mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 10000, payment_method: "pm_1" });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", paidConfirmation: { id: "booking-confirmed:b1:1" } });
    };

    it("with \"do not notify\" and a failed pre-record, falls back to the officer's choice: no confirmation is asked for", async () => {
      replayedKey();
      mocks.reconcilePaymentAggregates.mockRejectedValueOnce(new Error("transient database error"));
      const res = await POST(makeRequest({ notifyMember: false }), { params });
      expect(res.status).toBe(200);
      expect(mocks.chargePaymentMethod).toHaveBeenCalledTimes(1);
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_1", owesPaidConfirmation: false }));
      expect(mocks.deliverPaidConfirmation).not.toHaveBeenCalled();
      expect(await res.json()).toMatchObject({ notifyChoiceHeld: true });
    });

    it("with \"do not notify\" and the pre-record landed, the replayed row's flag decides as usual", async () => {
      replayedKey();
      await POST(makeRequest({ notifyMember: false }), { params });
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_1", owesPaidConfirmation: true }));
    });
  });

  // #5681: after "do not notify", the answers that only report say whether the
  // member is, or will be, emailed, read from the row that decides it.
  describe("#5681: the reporting answers after \"do not notify\"", () => {
    /** The rows' `paidConfirmationWithheld` by intent; an intent not listed has no row. */
    const withheldRows = (rows: Record<string, boolean>) =>
      mocks.paymentTransactionFindUnique.mockImplementation(async (args: { where: { stripePaymentIntentId?: string }; select?: { paidConfirmationWithheld?: boolean } }) => {
        if (!args.select?.paidConfirmationWithheld) return null;
        const id = args.where.stripePaymentIntentId;
        return id !== undefined && id in rows ? { paidConfirmationWithheld: rows[id] } : null;
      });
    const choiceReads = () =>
      mocks.paymentTransactionFindUnique.mock.calls.filter(([args]) => args?.select?.paidConfirmationWithheld).map(([args]) => args.where.stripePaymentIntentId);
    const outcomeAudit = (outcome: string) => mocks.createStructuredAuditLog.mock.calls.find((call) => call[0].metadata?.outcome === outcome)?.[0];

    describe("settled by another payment", () => {
      const settledByAnother = (settledByPaymentIntentId: string | null) => {
        mocks.bookingFindUnique.mockResolvedValue(makeBooking());
        mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_dup", status: "succeeded", amount: 10000, payment_method: "pm_1" });
        mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "duplicate_capture_refunded", bookingId: "b1", bumpedBookingIds: [], settledByPaymentIntentId });
      };

      it.each([true, false])("reads the settling payment's row, never the officer's duplicate (withheld %s)", async (withheld) => {
        settledByAnother("pi_member_link");
        withheldRows({ pi_member_link: withheld, pi_dup: !withheld });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, duplicateChargeRefunded: true, message: expect.stringContaining("automatically refunded"), notifyChoiceHeld: withheld });
        expect(choiceReads()).toEqual(["pi_member_link"]);
      });

      it("leaves the field out when the settler is not a card payment the route can name", async () => {
        settledByAnother(null);
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("after \"notify\" reads nothing and leaves the field out", async () => {
        settledByAnother("pi_member_link");
        withheldRows({ pi_member_link: true });
        const res = await POST(makeRequest({ notifyMember: true }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("a read that throws gives the same answer and audit, with no field", async () => {
        settledByAnother("pi_member_link");
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        const { notifyChoiceHeld, ...expected } = await res.json();
        expect(notifyChoiceHeld).toBe(false);
        const expectedAudit = outcomeAudit("charged_duplicate_capture_refunded");
        vi.clearAllMocks();
        settledByAnother("pi_member_link");
        mocks.paymentTransactionFindUnique.mockImplementation(async (args: { select?: { paidConfirmationWithheld?: boolean } }) => {
          if (args.select?.paidConfirmationWithheld) throw new Error("connection reset");
          return null;
        });
        const thrown = await POST(makeRequest({ notifyMember: false }), { params });
        expect(thrown.status).toBe(200);
        expect(await thrown.json()).toEqual(expected);
        expect(outcomeAudit("charged_duplicate_capture_refunded")).toEqual(expectedAudit);
      });
    });

    describe("an uncaptured charge", () => {
      const uncaptured = (status: string, releaseStatus: string | null = "CONFIRMED") => {
        primeBooking(makeBooking(), releaseStatus);
        mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status, amount: 10000, payment_method: "pm_1" });
      };

      it.each([true, false])("processing: says what the charge's row will decide when it completes (withheld %s)", async (withheld) => {
        uncaptured("processing");
        withheldRows({ pi_1: withheld });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: "The charge is still being processed by the card network; Stripe will report the outcome, and the booking stays pending until it does.",
          paymentStatus: "processing",
          notifyChoiceHeld: withheld,
        });
      });

      it("processing on a booking no longer this claim's (already paid): reads nothing", async () => {
        uncaptured("processing", "PAID");
        withheldRows({ pi_1: true });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(409);
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("processing whose release was deferred reads nothing: the answer was never stamped on the attempt row", async () => {
        uncaptured("processing");
        withheldRows({ pi_1: false });
        const contention = Object.assign(new Error("Transaction API error"), { code: "P2034" });
        mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown, options?: { maxWait?: number }) => {
          if (options?.maxWait === 5_000) throw contention;
          return fn(txClient);
        });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(409);
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("processing after \"notify\": reads nothing", async () => {
        uncaptured("processing");
        withheldRows({ pi_1: true });
        const res = await POST(makeRequest({ notifyMember: true }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("3-D Secure, handed back: the member gets their usual confirmation once they complete it", async () => {
        uncaptured("requires_action");
        withheldRows({ pi_1: false });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ paymentStatus: "requires_action", notifyChoiceHeld: false });
      });

      it("3-D Secure whose row still reads withheld: no promise either way, since the member's pay door clears it", async () => {
        uncaptured("requires_action");
        withheldRows({ pi_1: true });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
      });

      it("3-D Secure whose release was not ours: reads nothing", async () => {
        uncaptured("requires_action", "CANCELLED");
        withheldRows({ pi_1: false });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it("3-D Secure whose release was deferred: reads nothing", async () => {
        uncaptured("requires_action");
        withheldRows({ pi_1: false });
        const contention = Object.assign(new Error("Transaction API error"), { code: "P2034" });
        mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown, options?: { maxWait?: number }) => {
          if (options?.maxWait === 5_000) throw contention;
          return fn(txClient);
        });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });

      it.each(["canceled", "requires_payment_method"])("%s: confirms nothing from this charge, so reads nothing", async (status) => {
        uncaptured(status);
        withheldRows({ pi_1: false });
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });
    });

    describe("charged but not finalised", () => {
      const notFinalised = (err: Error) => {
        mocks.bookingFindUnique.mockResolvedValue(makeBooking());
        mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 10000, payment_method: "pm_1" });
        mocks.markBookingPaymentSucceeded.mockRejectedValue(err);
        withheldRows({ pi_1: true });
      };

      it("the 500 says what the pre-recorded row tells the webhook's settle", async () => {
        notFinalised(new Error("transient"));
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ paymentReceived: true, finalisationPending: true, notifyChoiceHeld: true });
      });

      it("the hosting-retry 409 carries the same reading", async () => {
        notFinalised(new HostingCoverageParticipantRetryError());
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: HOSTING_COVERAGE_RETRY_MESSAGE, code: HOSTING_COVERAGE_RETRY_CODE, paymentReceived: true, finalisationPending: true, notifyChoiceHeld: true });
      });

      it("with the pre-record failed, reads nothing: the webhook writes a row without the flag", async () => {
        notFinalised(new Error("transient"));
        mocks.reconcilePaymentAggregates.mockRejectedValueOnce(new Error("transient database error"));
        const res = await POST(makeRequest({ notifyMember: false }), { params });
        expect(res.status).toBe(500);
        expect(await res.json()).not.toHaveProperty("notifyChoiceHeld");
        expect(choiceReads()).toEqual([]);
      });
    });
  });

  // #5470: the webhook settled this charge first. Before, the route sent its own
  // confirmation on "already paid" too, a second email.
  it("#5470: an already-paid settle (the webhook won the race) is handed to the sequence, which sends nothing; the route sends nothing itself", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 10000, payment_method: "pm_1" });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "already_paid" });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "PAID", charged: true });
    expect(mocks.deliverPaidConfirmation).toHaveBeenCalledWith({ outcome: "already_paid" }, expect.anything());
    expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
  });

  it("#4357: a $0 price carrying a recorded change fee charges the fee, never confirms at no charge", async () => {
    const booking = makeBooking({ finalPriceCents: 0 });
    mocks.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, changeFeeCents: 2500 } });
    mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 2500, payment_method: "pm_1" });
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "PAID", charged: true });
    expect(mocks.chargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2500 }));
  });

  it("#4357: the $0 branch re-checks worth under its locks, and refuses a fee recorded since the first read", async () => {
    const before = makeBooking({ finalPriceCents: 0 });
    mocks.bookingFindUnique.mockImplementation(
      async ({ include }: { include?: Record<string, unknown> }) =>
        include && !("member" in include)
          ? { ...before, payment: { ...before.payment, changeFeeCents: 2500 } }
          : before,
    );

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/amount changed/);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  // ALP-1255: moving it would release the beds its approval holds.
  it.each([
    ["with no card", { payment: null }],
    ["whose only card came from a one-off checkout", { payment: { stripePaymentMethodId: "pm_1", stripeCustomerId: "cus_1", stripeSetupIntentId: null } }],
  ])("refuses an unpaid approved request booking %s, writing nothing", async (_card, card) => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ originBookingRequest: { id: "request_1" }, ...card }));

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This booking's beds are already held until it is paid, expires or is cancelled." });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.createStructuredAuditLog).not.toHaveBeenCalled();
  });

  it("still confirms an approved request booking with nothing owing", async () => {
    mocks.bookingFindUnique.mockResolvedValue(
      makeBooking({ originBookingRequest: { id: "request_1" }, finalPriceCents: 0, payment: null }),
    );

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "PAID", charged: false });
  });

  it("moves a no-card booking to payment-owed without charging or capacity gate", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ payment: null }));

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: "PAYMENT_PENDING", charged: false });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "PENDING", ...openReviewDoesNotBlockNewPaymentFilter() },
      data: { status: "PAYMENT_PENDING", nonMemberHoldUntil: null },
    });
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    // PAYMENT_PENDING is not capacity-holding, so no capacity re-check runs.
    expect(mocks.checkCapacity).not.toHaveBeenCalled();
  });

  it("confirms a $0 booking to PAID without charging when capacity is available", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents: 0 }));
    // #4399: record whether the Payment row is written while the claim's
    // transaction callback is still running (the tx and root clients share a mock).
    let inTransaction = false;
    const upsertInTransaction: boolean[] = [];
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      inTransaction = true;
      try {
        return await fn(txClient);
      } finally {
        inTransaction = false;
      }
    });
    mocks.paymentUpsert.mockImplementation(async () => {
      upsertInTransaction.push(inTransaction);
      return {};
    });

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: "PAID", charged: false });
    // #4738: the PAID is the booking's confirmation, posted once on the claim's transaction.
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines).toHaveBeenCalledTimes(1);
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines.mock.calls[0]!.slice(1)).toEqual(["b1", { journal: "context" }]);
    // #172: the $0 promote transaction serialises on the per-lodge capacity
    // lock keyed on the booking's lodgeId, on the same tx client.
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(txClient, "lodge-1");
    expect(
      mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.checkCapacity.mock.invocationCallOrder[0]);
    expect(mocks.checkCapacity).toHaveBeenCalledWith(
      "lodge-1",
      expect.any(Date),
      expect.any(Date),
      expect.any(Array),
      "b1",
      txClient
    );
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "PENDING" },
      data: { status: "PAID", nonMemberHoldUntil: null },
    });
    expect(mocks.reconcile).toHaveBeenCalledWith({
      bookingId: "b1",
      db: txClient,
      previousRange: expect.objectContaining({
        checkIn: expect.any(Date),
        checkOut: expect.any(Date),
      }),
    });
    expect(mocks.enqueueHosting).toHaveBeenCalledWith("b1", txClient, {
      cause: "SYSTEM_CHANGE",
      actorMemberId: "admin1",
    });
    expect(mocks.settleHosting).toHaveBeenCalledWith({ bookingId: "b1" });
    expect(mocks.reconcile.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueHosting.mock.invocationCallOrder[0],
    );
    expect(mocks.enqueueHosting.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settleHosting.mock.invocationCallOrder[0],
    );
    expect(mocks.paymentUpsert).toHaveBeenCalledWith({
      where: { bookingId: "b1" },
      create: { bookingId: "b1", amountCents: 0, status: "SUCCEEDED" },
      update: { amountCents: 0, status: "SUCCEEDED" },
    });
    // #4399: the Payment row is written inside the claim's transaction, not
    // after it commits.
    expect(upsertInTransaction).toEqual([true]);
    expect(mocks.paymentUpsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settleHosting.mock.invocationCallOrder[0],
    );
    expect(mocks.paymentUpsert.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.bookingUpdateMany.mock.invocationCallOrder[0],
    );
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  it("refuses a card charge in a club currency without two decimal places with a 409 before the claim (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });
    mocks.bookingFindUnique.mockResolvedValue(makeBooking());

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  it("still confirms a $0 booking to PAID in a club currency without two decimal places (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents: 0 }));

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "PAID", charged: false });
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  // ALP-1288: an approved request already holds its beds, so nothing is let in
  // here. No overbook question, no refusal for a later whole-lodge hold, and no
  // over-capacity stamp.
  it.each([["full", FULL], ["held whole by another booking", HELD]])(
    "confirms an approved request without asking when the lodge is %s, by card or with nothing owing",
    async (_how, capacity) => {
      mocks.checkCapacity.mockResolvedValue(capacity);
      mocks.chargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 10000, payment_method: "pm_1" });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });
      for (const [finalPriceCents, claimed] of [[0, "PAID"], [10000, "CONFIRMED"]] as const) {
        mocks.bookingUpdateMany.mockClear();
        mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents, originBookingRequest: { id: "request-1" } }));

        const res = await POST(makeRequest(), { params });

        expect(res.status).toBe(200);
        const claim = mocks.bookingUpdateMany.mock.calls.map(([call]) => call.data).find((data) => data.status === claimed);
        expect(claim).toBeDefined();
        expect(claim).not.toHaveProperty("capacityOverriddenAt");
      }
    },
  );

  it("blocks a $0 promote at full capacity with 409 CAPACITY_EXCEEDED and does not flip to PAID", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents: 0 }));
    mocks.checkCapacity.mockResolvedValue(FULL);

    const res = await POST(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      error: "CAPACITY_EXCEEDED",
      overbookDates: ["2026-07-15"],
    });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  it("promotes a $0 booking at full capacity when allowOverbook is set", async () => {
    mocks.bookingFindUnique.mockResolvedValue(makeBooking({ finalPriceCents: 0 }));
    mocks.checkCapacity.mockResolvedValue(FULL);

    const res = await POST(makeRequest({ allowOverbook: true }), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: "PAID", charged: false });
    // #1771: claiming a $0 booking PAID over the ceiling stamps the persisted
    // override with the acting admin.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "b1", status: "PENDING" },
      data: {
        status: "PAID",
        nonMemberHoldUntil: null,
        capacityOverriddenAt: expect.any(Date),
        capacityOverriddenByMemberId: "admin1",
      },
    });
  });

  it("rejects a booking with no pending non-member guests", async () => {
    mocks.bookingFindUnique.mockResolvedValue(
      makeBooking({ status: "PAID", nonMemberHoldUntil: null })
    );

    const res = await POST(makeRequest(), { params });
    expect(res.status).toBe(409);
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
  });

  it("returns 404 when the booking is missing", async () => {
    mocks.bookingFindUnique.mockResolvedValue(null);

    const res = await POST(makeRequest(), { params });
    expect(res.status).toBe(404);
  });

  it("rejects a non-admin via the requireAdmin guard", async () => {
    mocks.requireAdmin.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 403 }),
    });

    const res = await POST(makeRequest(), { params });

    expect(res.status).toBe(403);
    expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
    expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  // #1769b (#1705 semantics): the admin's per-action member-email choice. The
  // confirmation email only sends on the two paths that become PAID — the
  // zero-amount (paid_zero) and charged-card (paid_charged) outcomes — so the
  // audit records `notifyMember: false` only there. The payment-owed and
  // failure outcomes send no email and record no notify field.
  describe("member-email notify choice (#1769b)", () => {
    it("emails and records no notify field by default on the $0 path", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({ finalPriceCents: 0 })
      );

      const res = await POST(makeRequest(), { params });

      expect(res.status).toBe(200);
      expect(mocks.sendConfirmedEmail).toHaveBeenCalledTimes(1);
      const metadata = mocks.createStructuredAuditLog.mock.calls[0][0].metadata;
      expect(metadata).toMatchObject({ outcome: "paid_zero" });
      expect(metadata).not.toHaveProperty("notifyMember");
    });

    it("suppresses the email and records notifyMember:false on the $0 path", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({ finalPriceCents: 0 })
      );

      const res = await POST(makeRequest({ notifyMember: false }), { params });

      expect(res.status).toBe(200);
      expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
      const metadata = mocks.createStructuredAuditLog.mock.calls[0][0].metadata;
      expect(metadata).toMatchObject({
        outcome: "paid_zero",
        notifyMember: false,
      });
    });

    it("emails and records no notify field when notifyMember is true on the $0 path", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({ finalPriceCents: 0 })
      );

      const res = await POST(makeRequest({ notifyMember: true }), { params });

      expect(res.status).toBe(200);
      expect(mocks.sendConfirmedEmail).toHaveBeenCalledTimes(1);
      const metadata = mocks.createStructuredAuditLog.mock.calls[0][0].metadata;
      expect(metadata).not.toHaveProperty("notifyMember");
    });

    it("suppresses the email and records notifyMember:false on the charged-card path", async () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.chargePaymentMethod.mockResolvedValue({
        id: "pi_1",
        status: "succeeded",
        amount: 10000,
        payment_method: "pm_1",
      });
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid" });

      const res = await POST(makeRequest({ notifyMember: false }), { params });

      expect(res.status).toBe(200);
      expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
      // #5470: the choice is on the attempt before the charge, so the webhook's
      // settle reads it too; this route's settle is not asked to owe one, and
      // the invoice is still queued.
      expect(mocks.paymentTransactionUpdate).toHaveBeenCalledWith({ where: { id: ATTEMPT_ROW_ID }, data: { paidConfirmationWithheld: true } });
      const choiceCall = mocks.paymentTransactionUpdate.mock.calls.findIndex(([args]) => args?.data?.paidConfirmationWithheld === true);
      expect(mocks.paymentTransactionUpdate.mock.invocationCallOrder[choiceCall]).toBeLessThan(mocks.chargePaymentMethod.mock.invocationCallOrder[0]!);
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ owesPaidConfirmation: false }));
      expect(mocks.deliverPaidConfirmation).not.toHaveBeenCalled();
      expect(mocks.enqueueXero).toHaveBeenCalledTimes(1);
      const chargedCall = mocks.createStructuredAuditLog.mock.calls.find(
        (call) => call[0].metadata?.outcome === "paid_charged"
      );
      expect(chargedCall?.[0].metadata).toMatchObject({
        outcome: "paid_charged",
        notifyMember: false,
      });
    });

    it("records NO notify field on the payment-owed path even when notifyMember:false", async () => {
      // Priced booking with no saved card moves to payment-owed and emails no
      // one, so a suppression there is not real — no field is recorded.
      mocks.bookingFindUnique.mockResolvedValue(makeBooking({ payment: null }));

      const res = await POST(makeRequest({ notifyMember: false }), { params });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ status: "PAYMENT_PENDING", charged: false });
      expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
      const metadata = mocks.createStructuredAuditLog.mock.calls[0][0].metadata;
      expect(metadata).toMatchObject({ outcome: "payment_owed" });
      expect(metadata).not.toHaveProperty("notifyMember");
    });

    it("rejects a non-boolean notifyMember with 400 and no side effects", async () => {
      mocks.bookingFindUnique.mockResolvedValue(
        makeBooking({ finalPriceCents: 0 })
      );

      const res = await POST(makeRequest({ notifyMember: "false" }), { params });

      expect(res.status).toBe(400);
      expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
      expect(mocks.sendConfirmedEmail).not.toHaveBeenCalled();
      expect(mocks.createStructuredAuditLog).not.toHaveBeenCalled();
    });
  });

  // INV-LOCK-006: a spent lock(1) budget before any charge saved nothing; after
  // a capture the captured-payment recovery answer wins; after the no-card move
  // committed the admin is asked to check the status.
  describe("lock(1) budget contention", () => {
    const contention = (code: string) =>
      new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "test" });

    it.each(["P2028", "P2034"])(
      "answers %s on the claim with a retryable 503 and charges nothing",
      async (code) => {
        mocks.bookingFindUnique.mockResolvedValue(makeBooking());
        mocks.transaction.mockRejectedValue(contention(code));

        const res = await POST(makeRequest(), { params });

        expect(res.status).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("2");
        await expect(res.json()).resolves.toEqual({
          error: TRANSACTION_CONTENDED_MESSAGE,
          code: TRANSACTION_CONTENDED_CODE,
        });
        expect(mocks.chargePaymentMethod).not.toHaveBeenCalled();
      },
    );

    it("keeps an unrelated claim failure on the generic 500", async () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.transaction.mockRejectedValue(new Error("boom"));

      const res = await POST(makeRequest(), { params });

      expect(res.status).toBe(500);
      expect(res.headers.get("Retry-After")).toBeNull();
      await expect(res.json()).resolves.toEqual({
        error: "Failed to confirm pending guests",
      });
    });

    it("keeps the captured-payment answer when the settle contends after the capture", async () => {
      mocks.bookingFindUnique.mockResolvedValue(makeBooking());
      mocks.chargePaymentMethod.mockResolvedValue({
        id: "pi_contended",
        status: "succeeded",
        amount: 10000,
        payment_method: "pm_1",
      });
      mocks.markBookingPaymentSucceeded.mockRejectedValue(contention("P2028"));

      const res = await POST(makeRequest(), { params });
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(res.headers.get("Retry-After")).toBeNull();
      expect(body).toMatchObject({ paymentReceived: true, finalisationPending: true });
      expect(body.code).not.toBe(TRANSACTION_CONTENDED_CODE);
      expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: "pi_contended" }),
        CLUB_FORMAT_TEST,
      );
    });

    it.each(["P2028", "P2034"])(
      "asks the admin to check the status when the no-card bed reconcile hits %s after the move committed",
      async (code) => {
        mocks.bookingFindUnique.mockResolvedValue(makeBooking({ payment: null }));
        mocks.reconcile.mockRejectedValueOnce(contention(code));

        const res = await POST(makeRequest(), { params });

        expect(res.status).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("2");
        await expect(res.json()).resolves.toEqual({
          error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
          code: TRANSACTION_CONTENDED_CODE,
        });
        expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
          where: { id: "b1", status: "PENDING", ...openReviewDoesNotBlockNewPaymentFilter() },
          data: { status: "PAYMENT_PENDING", nonMemberHoldUntil: null },
        });
      },
    );
  });
});
