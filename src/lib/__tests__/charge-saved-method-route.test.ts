import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { stripeSdkError } from "./support/stripe-sdk-error";
import { expectDefaultInvalidJsonAnswer, MALFORMED_JSON_BODY } from "./helpers/invalid-json-body";

const {
  mockAuth,
  mockRequireActiveSessionUser,
  mockChargePaymentMethod,
  mockGetPaymentIntent,
  mockCancelPaymentIntentIfCancellableWithResult,
  mockEnqueueXeroBookingInvoiceOperation,
  mockKickQueuedXeroOutboxOperationsIfConnected,
  mockSendAdminPaymentFailureAlert,
  mockLogAudit,
  mockCreateAuditLog,
  mockBookingFindUnique,
  mockBookingUpdateMany,
  mockBookingUpdate,
  mockPaymentUpdate,
  mockPrismaTransaction,
  mockExecuteRaw,
  mockAcquireLodgeCapacityLock,
  mockMarkBookingPaymentSucceeded,
  mockCheckCapacityForGuestRanges,
  mockUpsertPaymentIntentTransaction,
  mockReconcilePaymentAggregates,
  mockPaymentTransactionFindMany,
  mockPaymentTransactionCreate,
  mockPaymentTransactionUpdate,
  mockPaymentTransactionUpdateMany,
  mockPaymentTransactionFindUnique,
  mockPaymentTransactionDeleteMany,
  mockAlertCooldownCreateMany,
  mockReconcileBeds,
  mockEnqueueHosting,
  mockSettleHosting,
  mockIsValidCronSecret,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireActiveSessionUser: vi.fn().mockResolvedValue(null),
  mockChargePaymentMethod: vi.fn(),
  mockGetPaymentIntent: vi.fn(),
  mockCancelPaymentIntentIfCancellableWithResult: vi.fn(),
  mockEnqueueXeroBookingInvoiceOperation: vi.fn().mockResolvedValue({
    queueOperationId: "op_1",
    message: "queued",
  }),
  mockKickQueuedXeroOutboxOperationsIfConnected: vi.fn().mockResolvedValue({
    found: 1,
    processed: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
  }),
  mockSendAdminPaymentFailureAlert: vi.fn().mockResolvedValue(undefined),
  mockLogAudit: vi.fn(),
  mockCreateAuditLog: vi.fn().mockResolvedValue(undefined),
  mockBookingFindUnique: vi.fn(),
  mockBookingUpdateMany: vi.fn(),
  mockBookingUpdate: vi.fn(),
  mockPaymentUpdate: vi.fn(),
  mockPrismaTransaction: vi.fn(),
  mockExecuteRaw: vi.fn(),
  mockAcquireLodgeCapacityLock: vi.fn(),
  mockMarkBookingPaymentSucceeded: vi.fn(),
  mockCheckCapacityForGuestRanges: vi.fn(),
  mockUpsertPaymentIntentTransaction: vi.fn().mockResolvedValue(undefined),
  mockReconcilePaymentAggregates: vi.fn(),
  mockPaymentTransactionFindMany: vi.fn(),
  mockPaymentTransactionCreate: vi.fn(),
  mockPaymentTransactionUpdate: vi.fn(),
  mockPaymentTransactionUpdateMany: vi.fn(),
  mockPaymentTransactionFindUnique: vi.fn(),
  mockPaymentTransactionDeleteMany: vi.fn(),
  // #5240: the "captured, not yet settled" flag the attempt's settle writes.
  mockAlertCooldownCreateMany: vi.fn(),
  mockReconcileBeds: vi.fn(),
  mockEnqueueHosting: vi.fn(),
  mockSettleHosting: vi.fn(),
  mockIsValidCronSecret: vi.fn().mockReturnValue(false),
}));

// #4300 (`INV-PAY-138`): step (b) asks whether the superseded machinery owns a
// captured row, and where its refund stands; nothing here is superseded unless
// a case says so (`supersededDoor.owned`, no refund started).
const supersededDoor = vi.hoisted(() => ({ owned: new Set<string>(), handOff: vi.fn() }));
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

// The children's rule (`INV-HOST-058`): the real one, with the club's built-in choice and no split half.
vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
vi.mock("@/lib/auth", () => ({
  auth: mockAuth,
}));

vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: mockRequireActiveSessionUser,
}));

// #3267: a replayed attempt that already names its intent is RETRIEVED, and a
// superseded attempt's intent is cancelled through the with-result variant.
vi.mock("@/lib/stripe", () => ({
  chargePaymentMethod: async (...args: unknown[]) => ({ created: Math.floor(new Date().getTime() / 1000), ...await mockChargePaymentMethod(...args) }),
  getPaymentIntent: (...args: unknown[]) => mockGetPaymentIntent(...args),
  cancelPaymentIntentIfCancellableWithResult: (...args: unknown[]) =>
    mockCancelPaymentIntentIfCancellableWithResult(...args),
}));

vi.mock("@/lib/cron-auth", () => ({
  isValidCronSecret: (...args: unknown[]) => mockIsValidCronSecret(...args),
}));

vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: (...args: unknown[]) =>
    mockEnqueueXeroBookingInvoiceOperation(...args),
  kickQueuedXeroOutboxOperationsIfConnected: (...args: unknown[]) =>
    mockKickQueuedXeroOutboxOperationsIfConnected(...args),
}));

vi.mock("@/lib/email", () => ({
  sendAdminPaymentFailureAlert: (...args: unknown[]) => mockSendAdminPaymentFailureAlert(...args),
}));

vi.mock("@/lib/audit", () => ({
  logAudit: (...args: unknown[]) => mockLogAudit(...args),
  createAuditLog: (...args: unknown[]) => mockCreateAuditLog(...args),
}));

vi.mock("@/lib/payment-reconciliation", () => ({
  markBookingPaymentSucceeded: (...args: unknown[]) =>
    mockMarkBookingPaymentSucceeded(...args),
}));

// #5433: the route asks the settle for the confirmation's owed marker and
// delivers it through the owed notice (proved in paid-booking-confirmation-notice.test.ts).
const confirmation = vi.hoisted(() => ({
  deliver: vi.fn(), sendUnrecorded: vi.fn(),
  marker: { id: "booking-confirmed:booking-1:1782864000000", kind: "booking-confirmed", subjectId: "booking-1", eventAt: new Date("2026-07-01T00:00:00.000Z"), variant: null, payload: null },
}));
vi.mock("@/lib/paid-booking-confirmation-notice", () => ({ deliverPaidBookingConfirmation: confirmation.deliver, sendUnrecordedPaidBookingConfirmation: confirmation.sendUnrecorded }));

// #3267: the route records its charge through the attempt module, exercised for
// real here; that module reads `isCapturedTransactionStatus` from this module
// and re-derives the aggregate through `reconcilePaymentAggregates`, the one
// export replaced (the real one needs a Payment row to read).
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  upsertPaymentIntentTransaction: (...args: unknown[]) =>
    mockUpsertPaymentIntentTransaction(...args),
  reconcilePaymentAggregates: (...args: unknown[]) =>
    mockReconcilePaymentAggregates(...args),
}));

vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: (...args: unknown[]) => mockAcquireLodgeCapacityLock(...args),
  checkCapacityForGuestRanges: (...args: unknown[]) =>
    mockCheckCapacityForGuestRanges(...args),
}));

// #3267: the claim reconciles beds under the lodge lock and records the #2576
// hosting seam, exactly as the cron and the admin confirm-pending-guests route do.
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithGlobalLockHeld: (...args: unknown[]) =>
    mockReconcileBeds(...args),
  reconcileBedAllocationsForBookingWithLodgeLockHeld: (...args: unknown[]) =>
    mockReconcileBeds(...args),
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: (...args: unknown[]) => mockEnqueueHosting(...args),
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: (...args: unknown[]) => mockSettleHosting(...args),
}));
vi.mock("@/lib/lodges", () => ({
  getDefaultLodgeId: vi.fn().mockResolvedValue("lodge-1"),
}));

vi.mock("@/lib/logger", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// #3567: the club's format is resolved through this double so a test can make
// the club's currency one no card can be charged in. Its default (beforeEach)
// is the house fixture, so every other case reads the format it always did.
const clubFormatMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/club-format-server", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-server")),
  clubFormatValues: (...a: unknown[]) => clubFormatMock(...a),
}));

// The transaction client the route receives inside prisma.$transaction, reusing
// the same underlying mocks so assertions on booking.updateMany and the ledger
// see the calls made inside the advisory-locked transactions too. Built by a
// function (not a top-level const) because the hoisted prisma factory below
// needs the same ledger surface on the base client.
function paymentTransactionMocks() {
  return {
    findMany: (...args: unknown[]) => mockPaymentTransactionFindMany(...args),
    create: (...args: unknown[]) => mockPaymentTransactionCreate(...args),
    update: (...args: unknown[]) => mockPaymentTransactionUpdate(...args),
    updateMany: (...args: unknown[]) => mockPaymentTransactionUpdateMany(...args),
    findUnique: (...args: unknown[]) => mockPaymentTransactionFindUnique(...args),
    deleteMany: (...args: unknown[]) => mockPaymentTransactionDeleteMany(...args),
  };
}
const txClient = {
  memberMoneyEvent: { findUnique: vi.fn(async () => null) },
  payment: { findUnique: vi.fn(async () => ({ bookingId: "booking-1" })) },
  $executeRaw: (...args: unknown[]) => mockExecuteRaw(...args),
  booking: {
    findUnique: (...args: unknown[]) => mockBookingFindUnique(...args),
    updateMany: (...args: unknown[]) => mockBookingUpdateMany(...args),
    update: (...args: unknown[]) => mockBookingUpdate(...args),
  },
  paymentTransaction: paymentTransactionMocks(),
  alertCooldown: { createMany: (...args: unknown[]) => mockAlertCooldownCreateMany(...args) },
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    lodge: {
      findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }),
    },
    booking: {
      findUnique: (...args: unknown[]) => mockBookingFindUnique(...args),
      updateMany: (...args: unknown[]) => mockBookingUpdateMany(...args),
      update: (...args: unknown[]) => mockBookingUpdate(...args),
    },
    memberMoneyEvent: { findUnique: vi.fn(async () => null) },
    payment: {
      findUnique: vi.fn(async () => ({ bookingId: "booking-1" })),
      update: (...args: unknown[]) => mockPaymentUpdate(...args),
    },
    paymentTransaction: {
      findMany: (...args: unknown[]) => mockPaymentTransactionFindMany(...args),
      create: (...args: unknown[]) => mockPaymentTransactionCreate(...args),
      update: (...args: unknown[]) => mockPaymentTransactionUpdate(...args),
      updateMany: (...args: unknown[]) => mockPaymentTransactionUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockPaymentTransactionFindUnique(...args),
      deleteMany: (...args: unknown[]) => mockPaymentTransactionDeleteMany(...args),
    },
    $transaction: (...args: unknown[]) => mockPrismaTransaction(...args),
    // #4217: the root client, so a settle without a caller's transaction opens its own.
    $connect: vi.fn(),
  },
}));

import { POST } from "@/app/api/payments/charge-saved-method/route";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  HostingCoverageParticipantRetryError,
} from "@/lib/adult-member-hosting-queue-participants";
import { PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY } from "@/lib/payment-recovery-contract";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";
import { BELOW_STRIPE_MINIMUM_ADMIN_BODY, BelowStripeMinimumError, UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE } from "@/lib/stripe-charge-currency";

/** #3267: the id the attempt row is minted with; the Stripe key is built from it. */
const ATTEMPT_ROW_ID = "txn_attempt_1";
const ATTEMPT_KEY = `pending_charge_booking-1_${ATTEMPT_ROW_ID}_v2`;
const HOLD_UNTIL = new Date("2026-07-08T00:00:00.000Z");

function makeRequest(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/payments/charge-saved-method", {
    method: "POST",
    body: JSON.stringify({ bookingId: "booking-1" }),
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: "booking-1",
    memberId: "member-1",
    lodgeId: null,
    status: "PENDING",
    finalPriceCents: 12500,
    nonMemberHoldUntil: HOLD_UNTIL,
    capacityOverriddenAt: null,
    checkIn: new Date("2026-07-10"),
    checkOut: new Date("2026-07-12"),
    guests: [
      {
        id: "guest-1",
        stayStart: new Date("2026-07-10"),
        stayEnd: new Date("2026-07-11"),
      },
      {
        id: "guest-2",
        stayStart: new Date("2026-07-11"),
        stayEnd: new Date("2026-07-12"),
      },
    ],
    payment: {
      id: "payment-1",
      stripePaymentMethodId: "pm_123",
      stripeCustomerId: "cus_123",
      // #3269: saved through a SetupIntent, so reusable off-session.
      stripeSetupIntentId: "seti_123",
    },
    member: {
      firstName: "Alice",
      lastName: "Example",
    },
    ...overrides,
  };
}

/** The CONFIRMED -> PENDING revert, if the route made one. */
function releaseCall() {
  return mockBookingUpdateMany.mock.calls.find(
    ([call]) => call?.where?.status === "CONFIRMED" && call?.data?.status === "PENDING",
  );
}
/** The PENDING -> CONFIRMED claim, if the route made one. */
function claimCall() {
  return mockBookingUpdateMany.mock.calls.find(
    ([call]) => call?.where?.status === "PENDING" && call?.data?.status === "CONFIRMED",
  );
}
/**
 * The pre-lock and locked reads answer with `booking`; the release's
 * status-only re-read (#3267: the release re-reads the claim under its locks
 * and hands back only a booking still CONFIRMED) answers CONFIRMED once a claim
 * has been made, because the mock store is not stateful. Pass `releaseStatus`
 * to model a webhook that settled the booking in between.
 */
function primeBooking(
  booking: ReturnType<typeof makeBooking>,
  releaseStatus: string | null = "CONFIRMED",
) {
  // `null`: the booking is gone by the release's status re-read.
  mockBookingFindUnique.mockImplementation(
    async ({ select }: { select?: { status?: boolean } }) =>
      select?.status && Object.keys(select).length === 1 && claimCall()
        ? releaseStatus === null ? null : { status: releaseStatus }
        : booking,
  );
}
/** The settle write for `paymentIntentId`, if the route made one (#3267: a status-guarded updateMany). */
function settleCall(paymentIntentId: string) {
  return mockPaymentTransactionUpdateMany.mock.calls.find(
    ([call]) => call?.data?.stripePaymentIntentId === paymentIntentId,
  );
}
function orderOf(mock: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }, call: unknown[]) {
  return mock.mock.invocationCallOrder[mock.mock.calls.indexOf(call)]!;
}

describe("POST /api/payments/charge-saved-method", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
    mockIsValidCronSecret.mockReturnValue(false);
    primeBooking(makeBooking());
    mockBookingUpdateMany.mockResolvedValue({ count: 1 });
    mockPaymentUpdate.mockResolvedValue({});
    mockCheckCapacityForGuestRanges.mockResolvedValue({
      available: true,
      minAvailable: 0,
      nightDetails: [],
    });
    mockBookingUpdate.mockResolvedValue({});
    mockExecuteRaw.mockResolvedValue(1);
    mockAcquireLodgeCapacityLock.mockResolvedValue(undefined);
    mockReconcileBeds.mockResolvedValue({ enabled: false, deletedCount: 0, createdCount: 0 });
    mockEnqueueHosting.mockResolvedValue(null);
    mockSettleHosting.mockResolvedValue(undefined);
    mockPrismaTransaction.mockImplementation(async (arg: unknown) => {
      if (typeof arg === "function") {
        return arg(txClient);
      }
      return Promise.all(arg as Promise<unknown>[]);
    });
    // #3267: no earlier attempt on the ledger; a fresh row is minted and
    // settled in place.
    mockPaymentTransactionFindMany.mockResolvedValue([]);
    mockPaymentTransactionCreate.mockResolvedValue({ id: ATTEMPT_ROW_ID });
    mockPaymentTransactionUpdate.mockImplementation(
      async ({ where }: { where: { id: string } }) => ({ id: where.id, paymentId: "payment-1" }),
    );
    mockPaymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
    mockPaymentTransactionFindUnique.mockResolvedValue(null);
    mockPaymentTransactionDeleteMany.mockResolvedValue({ count: 0 });
    mockReconcilePaymentAggregates.mockResolvedValue(null);
    mockGetPaymentIntent.mockResolvedValue(null);
    mockCancelPaymentIntentIfCancellableWithResult.mockResolvedValue({
      canceled: true,
      paymentIntent: { status: "canceled" },
    });
    mockMarkBookingPaymentSucceeded.mockResolvedValue({
      outcome: "paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
    });
  });

  it("marks the booking PAID immediately when the off-session charge succeeds", async () => {
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_success_1",
      status: "succeeded",
      amount: 12500,
    });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      paymentIntentId: "pi_success_1",
      status: "succeeded",
    });

    expect(mockMarkBookingPaymentSucceeded).toHaveBeenCalledWith({
      capturedAt: expect.any(Date),
      bookingId: "booking-1",
      paymentIntentId: "pi_success_1",
      amountCents: 12500,
      paymentMethodId: null,
      format: CLUB_FORMAT_TEST,
      owesPaidConfirmation: true,
    });
    // The capacity re-check consumes the post-lock snapshot on the tx client.
    expect(mockCheckCapacityForGuestRanges).toHaveBeenCalledWith(
      "lodge-1",
      new Date("2026-07-10"),
      new Date("2026-07-12"),
      expect.arrayContaining([
        expect.objectContaining({
          stayStart: new Date("2026-07-10"),
          stayEnd: new Date("2026-07-11"),
        }),
        expect.objectContaining({
          stayStart: new Date("2026-07-11"),
          stayEnd: new Date("2026-07-12"),
        }),
      ]),
      "booking-1",
      txClient,
    );
    // A captured charge never releases the claim.
    expect(releaseCall()).toBeUndefined();
  });

  // ALP-1276 (`INV-MOD-013`).
  it("charges nothing while an officer still has to decide the booking's review", async () => {
    primeBooking(makeBooking({ requiresAdminReview: true, adminReviewStatus: "PENDING" }));

    const response = await POST(makeRequest());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "An officer needs to look at this booking before it can be paid. No money was taken.",
    });
    expect(claimCall()).toBeUndefined();
    expect(mockChargePaymentMethod).not.toHaveBeenCalled();
  });

  // #5433: this route confirms the booking by itself, so it owes the member's
  // confirmation; the webhook for the same intent, arriving later, reads
  // already_paid and sends nothing (stripe-webhook-alerts.test.ts).
  describe("#5433: the charge owes the booking confirmation", () => {
    beforeEach(() => {
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_success_1", status: "succeeded", amount: 12500 });
    });

    it("a fresh paid settle delivers its owed marker once, after the invoice is queued", async () => {
      mockMarkBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: confirmation.marker });

      expect((await POST(makeRequest())).status).toBe(200);
      expect(confirmation.deliver).toHaveBeenCalledTimes(1);
      expect(confirmation.deliver).toHaveBeenCalledWith(confirmation.marker, CLUB_FORMAT_TEST, "charge-saved-method");
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      expect(confirmation.deliver.mock.invocationCallOrder[0]).toBeGreaterThan(mockEnqueueXeroBookingInvoiceOperation.mock.invocationCallOrder[0]!);
    });

    it("a fresh paid settle whose marker could not be keyed sends the confirmation unkeyed", async () => {
      mockMarkBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: null });

      expect((await POST(makeRequest())).status).toBe(200);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).toHaveBeenCalledWith("booking-1", CLUB_FORMAT_TEST, "charge-saved-method");
    });

    it.each(["already_paid", "duplicate_capture_refunded", "duplicate_capture_kept"] as const)(
      "a settle another payment already made (%s) sends nothing; the invoice queue is unchanged",
      async (outcome) => {
        mockMarkBookingPaymentSucceeded.mockResolvedValue({ outcome, bookingId: "booking-1", bumpedBookingIds: [] });

        expect((await POST(makeRequest())).status).toBe(200);
        expect(mockEnqueueXeroBookingInvoiceOperation).toHaveBeenCalledTimes(1);
        expect(confirmation.deliver).not.toHaveBeenCalled();
        expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      },
    );

    it("an invoice queue that fails still delivers the confirmation, as the other doors do", async () => {
      mockMarkBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: confirmation.marker });
      mockEnqueueXeroBookingInvoiceOperation.mockRejectedValueOnce(new Error("outbox down"));

      expect((await POST(makeRequest())).status).toBe(200);
      expect(confirmation.deliver).toHaveBeenCalledTimes(1);
    });

    it("a capacity-race cancellation sends no confirmation", async () => {
      mockMarkBookingPaymentSucceeded.mockResolvedValue({ outcome: "cancelled_refunded", bookingId: "booking-1", bumpedBookingIds: [] });

      expect((await POST(makeRequest())).status).toBe(409);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    });
  });

  it("#5399: records the address the proxy saw, not the caller's first claim", async () => {
    mockChargePaymentMethod.mockResolvedValue({ id: "pi_success_1", status: "succeeded", amount: 12500 });

    const response = await POST(makeRequest({ "x-forwarded-for": "203.0.113.250, 198.51.100.42" }));

    expect(response.status).toBe(200);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: "198.51.100.42" }));
    expect(mockLogAudit).not.toHaveBeenCalledWith(expect.objectContaining({ ipAddress: "203.0.113.250" }));
  });

  it("#4357: charges the booking's worth - its price plus a change fee recorded on its payment - as the cron does", async () => {
    primeBooking(makeBooking({ payment: { ...makeBooking().payment, changeFeeCents: 2500 } }));
    mockChargePaymentMethod.mockResolvedValue({ id: "pi_worth_1", status: "succeeded", amount: 15000 });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockChargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 15000 }));
    expect(mockPaymentTransactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amountCents: 15000 }) }),
    );
    expect(mockMarkBookingPaymentSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_worth_1", amountCents: 15000 }),
    );
  });

  it("#4399: a booking worth $0 is refused under the locks before any claim, attempt row or Stripe call", async () => {
    primeBooking(makeBooking({ finalPriceCents: 0 }));

    const response = await POST(makeRequest());

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/nothing to charge/);
    expect(mockBookingUpdateMany).not.toHaveBeenCalled();
    expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
    expect(mockChargePaymentMethod).not.toHaveBeenCalled();
    expect(mockSendAdminPaymentFailureAlert).not.toHaveBeenCalled();
  });

  it("#4399: a $0 price still owing a recorded change fee is charged the fee, not refused", async () => {
    primeBooking(makeBooking({ finalPriceCents: 0, payment: { ...makeBooking().payment, changeFeeCents: 2500 } }));
    mockChargePaymentMethod.mockResolvedValue({ id: "pi_fee_1", status: "succeeded", amount: 2500 });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockChargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2500 }));
  });

  it("#4300: a charge the settle refuses as superseded answers not paid, queues no invoice and releases the claim", async () => {
    mockChargePaymentMethod.mockResolvedValue({ id: "pi_superseded", status: "succeeded", amount: 12500 });
    mockMarkBookingPaymentSucceeded.mockResolvedValueOnce({ outcome: "superseded_capture", bookingId: "booking-1", bumpedBookingIds: [] });

    const response = await POST(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ success: false, paymentIntentId: "pi_superseded", code: "SUPERSEDED_CHARGE_NOT_SETTLED", chargeReturning: true });
    // Never "money arrived, do not charge again": this money is going back.
    expect(body).not.toHaveProperty("paymentReceived");
    expect(mockLogAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "booking.payment.confirmed" }));
    expect(mockEnqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
    // The money is going back, so the claim is released: PENDING, hold restored, for the next charge.
    expect(releaseCall()).toBeDefined();
  });

  it("refuses a club currency without two decimal places with a 409 before the claim (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });

    const response = await POST(makeRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE });
    expect(mockPrismaTransaction).not.toHaveBeenCalled();
    expect(claimCall()).toBeUndefined();
    expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
    expect(mockChargePaymentMethod).not.toHaveBeenCalled();
  });

  describe("#101: an amount below the card minimum", () => {
    it.each([1, 49])("refuses %i under the locks before any claim, attempt row, Stripe call or alert", async (cents) => {
      primeBooking(makeBooking({ finalPriceCents: cents }));

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(BELOW_STRIPE_MINIMUM_ADMIN_BODY);
      expect(mockExecuteRaw).toHaveBeenCalled(); // decided on the post-lock figure
      expect(claimCall()).toBeUndefined();
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(mockSendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("charges exactly the minimum as before", async () => {
      primeBooking(makeBooking({ finalPriceCents: 50 }));
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_min_1", status: "succeeded", amount: 50 });

      const response = await POST(makeRequest());

      expect(response.status).toBe(200);
      expect(mockChargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 50 }));
    });

    it("maps a minimum refusal thrown by the charge to the same 409, releases the claim and sends no alert", async () => {
      mockChargePaymentMethod.mockRejectedValue(new BelowStripeMinimumError("Amount is below the Stripe minimum"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(BELOW_STRIPE_MINIMUM_ADMIN_BODY);
      expect(releaseCall()).toBeDefined();
      expect(mockSendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });
  });

  // `INV-HOST-058`.
  describe("a child's night with no adult", () => {
    const childAlone = (over = {}) => makeBooking({ guests: [{ ...makeBooking().guests[0]!, firstName: "Kid", lastName: "Example", ageTier: "CHILD" }], ...over });
    const request = (body: Record<string, unknown>) =>
      new NextRequest("http://localhost/api/payments/charge-saved-method", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bookingId: "booking-1", ...body }),
      });

    it("asks an officer for a reason, then records it with the claim and charges", async () => {
      primeBooking(childAlone());
      const asked = await POST(request({}));
      expect(asked.status).toBe(409);
      expect(await asked.json()).toMatchObject({ code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: ["2026-07-10"] } });
      expect(mockBookingUpdateMany).not.toHaveBeenCalled();

      mockChargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 12500, payment_method: "pm_123" });
      expect((await POST(request({ adultSupervisionReason: "Their aunt is next door.", adultSupervisionShown: [{ name: "Kid Example", nights: ["2026-07-10"] }] }))).status).toBe(200);
      expect(mockBookingUpdateMany).toHaveBeenCalledWith({
        where: { id: "booking-1", deletedAt: null },
        data: expect.objectContaining({ adminReviewStatus: "APPROVED", adminReviewNotes: "Their aunt is next door.", adminReviewedById: "admin-1" }),
      });
      expect(mockChargePaymentMethod).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a new gap", {}],
      ["a review already open", { requiresAdminReview: true, adminReviewStatus: "PENDING" }],
    ])("tells an outside job it waits, for %s: nothing written, charged or alerted", async (_, review) => {
      mockIsValidCronSecret.mockReturnValue(true);
      primeBooking(childAlone(review));

      const response = await POST(request({ adultSupervisionReason: "A job cannot approve this." }));

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "WAITS_FOR_OFFICER" });
      expect(mockBookingUpdateMany).not.toHaveBeenCalled();
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(mockSendAdminPaymentFailureAlert).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });
  });

  describe("the claim (#3267, the shape the cron and confirm-pending-guests already take)", () => {
    it("claims PENDING -> CONFIRMED under lock(1) then the lodge lock, re-checks capacity and mints the attempt row inside that transaction, all BEFORE Stripe is asked anything", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_1",
        status: "succeeded",
        amount: 12500,
        payment_method: "pm_123",
      });

      const response = await POST(makeRequest());
      expect(response.status).toBe(200);

      // Order inside the claim: global lock(1) -> lodge lock -> capacity
      // re-check -> status-guarded claim -> attempt row -> only then Stripe.
      expect(mockExecuteRaw).toHaveBeenCalled();
      expect(mockAcquireLodgeCapacityLock).toHaveBeenCalledWith(txClient, "lodge-1");
      const claim = claimCall();
      expect(claim?.[0]).toEqual({
        where: { id: "booking-1", status: "PENDING" },
        data: { status: "CONFIRMED", nonMemberHoldUntil: null, savedCardClaimAt: expect.any(Date) },
      });
      const order = [
        mockExecuteRaw.mock.invocationCallOrder[0]!,
        mockAcquireLodgeCapacityLock.mock.invocationCallOrder[0]!,
        mockCheckCapacityForGuestRanges.mock.invocationCallOrder[0]!,
        mockBookingUpdateMany.mock.invocationCallOrder[mockBookingUpdateMany.mock.calls.indexOf(claim!)]!,
        mockReconcileBeds.mock.invocationCallOrder[0]!,
        mockEnqueueHosting.mock.invocationCallOrder[0]!,
        mockPaymentTransactionCreate.mock.invocationCallOrder[0]!,
        mockChargePaymentMethod.mock.invocationCallOrder[0]!,
      ];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // The attempt row: PENDING, this card, this path's reason, on the row the
      // route read; its key is built from its own id.
      expect(mockPaymentTransactionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          paymentId: "payment-1",
          kind: "PRIMARY",
          source: "STRIPE",
          amountCents: 12500,
          status: "PENDING",
          paymentMethodId: "pm_123",
          reason: "pending_saved_method_charge",
        }),
        select: { id: true },
      });
      expect(mockPaymentTransactionUpdate).toHaveBeenCalledWith({
        where: { id: ATTEMPT_ROW_ID },
        data: { reference: ATTEMPT_KEY },
      });
      // #2576 §9: the seam is recorded with the claim and drained after commit.
      expect(mockEnqueueHosting).toHaveBeenCalledWith(
        "booking-1",
        txClient,
        expect.objectContaining({ cause: "SYSTEM_CHANGE", actorMemberId: "admin-1" }),
      );
      expect(mockSettleHosting).toHaveBeenCalledWith({ bookingId: "booking-1" });
      expect(mockSettleHosting.mock.invocationCallOrder[0]!).toBeLessThan(
        mockChargePaymentMethod.mock.invocationCallOrder[0]!,
      );
    });

    it("charges under the attempt row's own key with the shared { bookingId, memberId } metadata, and records the capture on that row before reconciling", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_1",
        status: "succeeded",
        amount: 12500,
        payment_method: "pm_123",
      });

      await POST(makeRequest());

      expect(mockChargePaymentMethod).toHaveBeenCalledWith({
        amountCents: 12500,
        // #3567 D1: no `currency` argument; the charge currency is worked out
        // from `format` inside stripe.ts, so a caller cannot pass a second answer.
        customerId: "cus_123",
        paymentMethodId: "pm_123",
        metadata: { bookingId: "booking-1", memberId: "member-1", savedCardAttemptId: ATTEMPT_ROW_ID },
        idempotencyKey: ATTEMPT_KEY,
        format: CLUB_FORMAT_TEST,
      });
      expect(mockUpsertPaymentIntentTransaction).not.toHaveBeenCalled();
      // Forward only: a capture is written over anything but refund history.
      const settle = settleCall("pi_1");
      expect(settle?.[0]).toEqual({
        where: { id: ATTEMPT_ROW_ID, status: { notIn: ["REFUNDED", "PARTIALLY_REFUNDED"] } },
        data: {
          stripePaymentIntentId: "pi_1",
          status: "SUCCEEDED",
          amountCents: 12500,
          paymentMethodId: "pm_123",
        },
      });
      expect(orderOf(mockPaymentTransactionUpdateMany, settle!)).toBeLessThan(
        mockMarkBookingPaymentSucceeded.mock.invocationCallOrder[0]!,
      );
      // #5240: the same write flags the capture "not yet settled", after the row and before the booking's settle.
      expect(mockAlertCooldownCreateMany).toHaveBeenCalledTimes(1);
      expect(mockAlertCooldownCreateMany).toHaveBeenCalledWith({
        data: [{ key: "saved-card-capture-unsettled:pi_1", lastAlertedAt: expect.any(Date) }],
        skipDuplicates: true,
      });
      expect(mockAlertCooldownCreateMany.mock.invocationCallOrder[0]!).toBeGreaterThan(orderOf(mockPaymentTransactionUpdateMany, settle!));
      expect(mockAlertCooldownCreateMany.mock.invocationCallOrder[0]!).toBeLessThan(mockMarkBookingPaymentSucceeded.mock.invocationCallOrder[0]!);
      expect(mockReconcilePaymentAggregates).toHaveBeenCalledWith({ paymentId: "payment-1", store: expect.anything() });
    });

    it("charges the card on the row UNDER THE LOCKS, not the pre-lock snapshot: a card replaced between the two reads is the one charged and the one the attempt row records", async () => {
      const preLock = makeBooking();
      const locked = makeBooking({
        payment: { id: "payment-1", stripePaymentMethodId: "pm_replaced", stripeCustomerId: "cus_123", stripeSetupIntentId: "seti_replaced" },
      });
      mockBookingFindUnique.mockImplementation(async ({ select, include }: { select?: { status?: boolean }; include?: Record<string, unknown> }) => {
        if (select?.status && Object.keys(select).length === 1) return { status: "CONFIRMED" };
        // The locked read is the one that asks for the payment row; the pre-lock
        // read asks for member + payment + guests.
        return include && !("member" in include) ? locked : preLock;
      });
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_1", status: "succeeded", amount: 12500, payment_method: "pm_replaced" });

      const response = await POST(makeRequest());

      expect(response.status).toBe(200);
      // The locked read carries the card columns.
      expect(mockBookingFindUnique).toHaveBeenCalledWith({
        where: { id: "booking-1" },
        include: { guests: { include: { nights: true, member: { select: { ageTier: true } } } }, payment: true, originBookingRequest: { select: { id: true } } },
      });
      expect(mockPaymentTransactionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ paymentMethodId: "pm_replaced" }),
        select: { id: true },
      });
      expect(mockChargePaymentMethod).toHaveBeenCalledWith(
        expect.objectContaining({ paymentMethodId: "pm_replaced" }),
      );
    });

    it("answers 409 and charges nothing when the card is gone by the time the locks are held (retired or mid-replacement)", async () => {
      const preLock = makeBooking();
      const locked = makeBooking({
        payment: { id: "payment-1", stripePaymentMethodId: null, stripeCustomerId: "cus_123", stripeSetupIntentId: "seti_replacing" },
      });
      mockBookingFindUnique.mockImplementation(async ({ include }: { include?: Record<string, unknown> }) =>
        include && !("member" in include) ? locked : preLock,
      );

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "No saved payment method found for this booking" });
      expect(claimCall()).toBeUndefined();
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
    });

    it("returns 409 without claiming or charging when the post-lock capacity re-check fails", async () => {
      mockCheckCapacityForGuestRanges.mockResolvedValue({
        available: false,
        minAvailable: -1,
        nightDetails: [],
      });

      const response = await POST(makeRequest());
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toContain("capacity");
      expect(claimCall()).toBeUndefined();
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
    });

    it("returns 409 when the booking is no longer PENDING under the lock, or when the status-guarded claim loses", async () => {
      mockBookingFindUnique
        .mockResolvedValueOnce(makeBooking())
        .mockResolvedValueOnce(makeBooking({ status: "CANCELLED" }));
      let response = await POST(makeRequest());
      expect(response.status).toBe(409);
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();

      vi.clearAllMocks();
      mockBookingFindUnique.mockResolvedValue(makeBooking());
      mockPrismaTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(txClient));
      mockBookingUpdateMany.mockResolvedValue({ count: 0 });
      response = await POST(makeRequest());
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "Booking is no longer pending" });
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
    });

    it("releases the claim (CONFIRMED -> PENDING, hold restored, beds reconciled) and alerts admins in Stripe's words when the charge THROWS; a definite refusal has ended the attempt row", async () => {
      mockChargePaymentMethod.mockRejectedValue(
        stripeSdkError({ type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." }),
      );

      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to charge saved payment method" });
      expect(releaseCall()?.[0]).toEqual({
        where: { id: "booking-1", status: "CONFIRMED" },
        data: { status: "PENDING", nonMemberHoldUntil: HOLD_UNTIL, savedCardClaimAt: null },
      });
      // Both transactions on this path — the claim and the release — take both
      // locks; the release re-locks rather than running unserialised.
      expect(mockExecuteRaw).toHaveBeenCalledTimes(2);
      expect(mockAcquireLodgeCapacityLock).toHaveBeenCalledTimes(2);
      expect(mockReconcileBeds).toHaveBeenCalledTimes(2);
      // The attempt row is FAILED (status-guarded) BEFORE the claim is handed back.
      const failedMark = mockPaymentTransactionUpdateMany.mock.calls.find(
        ([call]) => call?.data?.status === "FAILED",
      );
      expect(failedMark?.[0]).toEqual({
        where: { id: ATTEMPT_ROW_ID, status: { in: ["PENDING", "PROCESSING"] } },
        data: { status: "FAILED" },
      });
      expect(
        mockPaymentTransactionUpdateMany.mock.invocationCallOrder[
          mockPaymentTransactionUpdateMany.mock.calls.indexOf(failedMark!)
        ]!,
      ).toBeLessThan(
        mockBookingUpdateMany.mock.invocationCallOrder[mockBookingUpdateMany.mock.calls.indexOf(releaseCall()!)]!,
      );
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 12500,
          errorMessage: "Your card has insufficient funds.",
        }),
        CLUB_FORMAT_TEST,
      );
      expect(mockLogAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking.payment.failed" }),
      );
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
    });

    it("an ambiguous failure (api_error) leaves the attempt row PENDING for the next attempt to ask about, and still releases the claim", async () => {
      mockChargePaymentMethod.mockRejectedValue(stripeSdkError({ type: "api_error", message: "Stripe is having a moment" }));

      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(releaseCall()).toBeDefined();
      expect(
        mockPaymentTransactionUpdateMany.mock.calls.find(([call]) => call?.data?.status === "FAILED"),
      ).toBeUndefined();
    });

    it("a release that fails twice on contention leaves the marker for recovery and writes the critical release-failed audit row (#4993)", async () => {
      mockChargePaymentMethod.mockRejectedValue(
        stripeSdkError({ type: "card_error", code: "card_declined", decline_code: "lost_card", message: "Your card was declined." }),
      );
      const contention = Object.assign(new Error("Transaction API error"), { code: "P2028" });
      mockPrismaTransaction.mockImplementation(async (arg: unknown, options?: { maxWait?: number }) => {
        // The release is the only transaction run with the compensating budget.
        if (options?.maxWait === 5_000) throw contention;
        return (arg as (tx: unknown) => unknown)(txClient);
      });

      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      const releaseBudgets = mockPrismaTransaction.mock.calls.filter(([, options]) => options?.maxWait === 5_000);
      expect(releaseBudgets).toHaveLength(2);
      expect(releaseBudgets[0]![1]).toEqual({ maxWait: 5_000, timeout: 10_000 });
      expect(releaseCall()).toBeUndefined();
      expect(mockCreateAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "booking.saved_card_claim_release_failed",
          entityId: "booking-1",
          category: "payment",
          severity: "critical",
          outcome: "failure",
          metadata: expect.objectContaining({ errorCode: "P2028" }),
        }),
      );
    });

    it("a non-captured answer (3DS outstanding) records the intent on the attempt row inside the locked release, hands the claim back, alerts, and answers 409 saying what happened — not success", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_3ds",
        status: "requires_action",
        amount: 12500,
        payment_method: "pm_123",
      });

      const response = await POST(makeRequest());
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body).toMatchObject({ success: false, paymentIntentId: "pi_3ds", status: "requires_action" });
      expect(body.error).toContain("3D Secure");
      expect(releaseCall()?.[0]).toEqual({
        where: { id: "booking-1", status: "CONFIRMED" },
        data: { status: "PENDING", nonMemberHoldUntil: HOLD_UNTIL, savedCardClaimAt: null },
      });
      const settle = settleCall("pi_3ds");
      // Forward only: a non-capture is written only over an unresolved row.
      expect(settle?.[0]).toEqual({
        where: { id: ATTEMPT_ROW_ID, status: { in: ["PENDING", "PROCESSING"] } },
        data: { stripePaymentIntentId: "pi_3ds", status: "PROCESSING", amountCents: 12500, paymentMethodId: "pm_123" },
      });
      // Recorded inside the release transaction: after its locks, before the
      // status re-read that fences the release, before the revert.
      const settleOrder = orderOf(mockPaymentTransactionUpdateMany, settle!);
      expect(settleOrder).toBeGreaterThan(mockAcquireLodgeCapacityLock.mock.invocationCallOrder[1]!);
      const statusReRead = mockBookingFindUnique.mock.calls.findIndex(
        ([call]) => call?.select?.status && Object.keys(call.select).length === 1,
      );
      expect(statusReRead).toBeGreaterThanOrEqual(0);
      expect(settleOrder).toBeLessThan(mockBookingFindUnique.mock.invocationCallOrder[statusReRead]!);
      expect(settleOrder).toBeLessThan(
        mockBookingUpdateMany.mock.invocationCallOrder[mockBookingUpdateMany.mock.calls.indexOf(releaseCall()!)]!,
      );
      expect(mockReconcilePaymentAggregates).toHaveBeenCalledWith({ paymentId: "payment-1", store: txClient });
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: "pi_3ds", errorMessage: expect.stringContaining("3D Secure") }),
        CLUB_FORMAT_TEST,
      );
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking.payment.failed" }),
      );
    });

    it("does NOT release a claim the webhook has already settled: the retrieve said processing, the succeeded webhook moved the booking to PAID before the release took its locks — the answer is recorded forward-only and the booking is left alone", async () => {
      // The booking reads PAID at the release's status re-read.
      primeBooking(makeBooking(), "PAID");
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_race", status: "processing", amount: 12500, payment_method: "pm_123" });
      // The webhook adopted the row and settled it: the forward-only guard
      // refuses our stale PROCESSING write (count 0), and the row reads
      // SUCCEEDED when re-read.
      mockPaymentTransactionUpdateMany.mockResolvedValue({ count: 0 });
      mockPaymentTransactionFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
        where.id ? { status: "SUCCEEDED" } : null,
      );

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('Stripe reported the payment as "processing". The booking was already paid.');
      // The settle was attempted under the release's locks, with the unresolved guard...
      expect(settleCall("pi_race")?.[0].where).toEqual({ id: ATTEMPT_ROW_ID, status: { in: ["PENDING", "PROCESSING"] } });
      // ...and refused, so no reconcile ran and the claim was NOT handed back
      // (a CONFIRMED -> PENDING write here would have matched nothing anyway,
      // but the point is that the route knows it and says so instead of
      // pretending to release).
      expect(mockReconcilePaymentAggregates).not.toHaveBeenCalled();
      expect(releaseCall()).toBeUndefined();
      expect(mockReconcileBeds).toHaveBeenCalledTimes(1);
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
    });

    it("a claim lost to an actor other than the settling webhook is an ANOMALY: a booking reading CANCELLED at the release is logged at error level, not warned about (#3267 fix round 2)", async () => {
      // The fence is right either way — a status-guarded release would match
      // nothing — but before this round every non-CONFIRMED status was warned
      // about identically, so a booking cancelled mid-charge passed silently.
      const logger = (await import("@/lib/logger")).default;
      primeBooking(makeBooking(), "CANCELLED");
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_race", status: "processing", amount: 12500, payment_method: "pm_123" });

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('Stripe reported the payment as "processing". The booking was left as it is: its status is "Cancelled".');
      expect(releaseCall()).toBeUndefined();
      const said = (calls: unknown[][], needle: string) =>
        calls.some((call) => typeof call[1] === "string" && call[1].includes(needle));
      expect(said(vi.mocked(logger.error).mock.calls, "lost its CONFIRMED claim to another actor")).toBe(true);
      expect(said(vi.mocked(logger.warn).mock.calls, "already PAID at release")).toBe(false);
    });

    it("says the booking could not be found when it is gone by the release (#5346)", async () => {
      primeBooking(makeBooking(), null);
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_gone", status: "requires_action", amount: 12500, payment_method: "pm_123" });

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('Stripe reported the payment as "requires_action". The booking could not be found.');
      expect(releaseCall()).toBeUndefined();
    });

    it("alerts with the amount that was CHARGED, not the pre-lock snapshot's: a price that moved between the two reads (#3267 fix round 2)", async () => {
      // The charge already used the post-lock `finalPriceCents`; the operator
      // alert used the pre-lock one, so an alert could name a figure nobody was
      // ever asked for.
      const preLock = makeBooking();
      const locked = makeBooking({ finalPriceCents: 19900 });
      mockBookingFindUnique.mockImplementation(async ({ select, include }: { select?: { status?: boolean }; include?: Record<string, unknown> }) => {
        if (select?.status && Object.keys(select).length === 1) return { status: "CONFIRMED" };
        return include && !("member" in include) ? locked : preLock;
      });
      mockChargePaymentMethod.mockResolvedValue({ id: "pi_3ds", status: "requires_action", amount: 19900, payment_method: "pm_123" });

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect(mockChargePaymentMethod).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 19900 }));
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: "pi_3ds", amountCents: 19900 }),
        CLUB_FORMAT_TEST,
      );
    });

    it("the thrown-charge alert also names the CHARGED amount, not the pre-lock snapshot's (#3267 fix round 2)", async () => {
      // The outer catch's alert reads its own context, captured next to the
      // claim; it has to carry the same post-lock figure as the branch above.
      const preLock = makeBooking();
      const locked = makeBooking({ finalPriceCents: 19900 });
      mockBookingFindUnique.mockImplementation(async ({ select, include }: { select?: { status?: boolean }; include?: Record<string, unknown> }) => {
        if (select?.status && Object.keys(select).length === 1) return { status: "CONFIRMED" };
        return include && !("member" in include) ? locked : preLock;
      });
      mockChargePaymentMethod.mockRejectedValue(stripeSdkError({ type: "api_error", message: "Stripe is having a moment" }));

      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 19900, errorMessage: "Stripe is having a moment" }),
        CLUB_FORMAT_TEST,
      );
    });

    it("REPLAYS the cron's unresolved attempt on the same card: Stripe is asked about that intent, no second charge is made, and its outcome settles the same row", async () => {
      mockPaymentTransactionFindMany.mockResolvedValue([
        {
          id: "txn_cron",
          status: "PROCESSING",
          amountCents: 12500,
          refundedAmountCents: 0,
          paymentMethodId: "pm_123",
          stripePaymentIntentId: "pi_cron",
          reference: "pending_charge_booking-1_txn_cron",
          reason: "pending_hold_auto_charge",
        },
      ]);
      mockGetPaymentIntent.mockResolvedValue({
        id: "pi_cron",
        status: "succeeded",
        amount: 12500,
        payment_method: "pm_123",
      });

      const response = await POST(makeRequest());

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, paymentIntentId: "pi_cron" });
      expect(mockGetPaymentIntent).toHaveBeenCalledWith("pi_cron");
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockPaymentTransactionUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "txn_cron" }),
          data: expect.objectContaining({ status: "SUCCEEDED" }),
        }),
      );
      expect(mockMarkBookingPaymentSucceeded).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: "pi_cron" }),
      );
    });

    it("refuses (409) and alerts when a captured charge is already recorded on the still-pending booking, charging nothing", async () => {
      mockPaymentTransactionFindMany.mockResolvedValue([
        {
          id: "txn_paid",
          status: "SUCCEEDED",
          amountCents: 12500,
          refundedAmountCents: 0,
          paymentMethodId: "pm_123",
          stripePaymentIntentId: "pi_paid",
          reference: null,
          reason: null,
        },
      ]);

      const response = await POST(makeRequest());
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body).toMatchObject({ paymentIntentId: "pi_paid" });
      expect(body.error).toContain("already recorded");
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(mockPaymentTransactionCreate).not.toHaveBeenCalled();
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: "pi_paid" }),
        CLUB_FORMAT_TEST,
      );
      // The transaction threw, so nothing it wrote is committed; no release runs.
      expect(releaseCall()).toBeUndefined();
    });
  });

  it("#4300: a superseded capture with no refund started refuses, charges nothing, and is handed off after the rollback", async () => {
    mockPaymentTransactionFindMany.mockResolvedValue([
      { id: "txn_superseded", status: "SUCCEEDED", amountCents: 12500, refundedAmountCents: 0, paymentMethodId: "pm_123", stripePaymentIntentId: "pi_superseded", reference: null, reason: null },
    ]);
    supersededDoor.owned.add("pi_superseded");
    try {
      const response = await POST(makeRequest());
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body).toMatchObject({ paymentIntentId: "pi_superseded" });
      expect(body.error).toMatch(/refund has not started yet/);
      expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      expect(supersededDoor.handOff).toHaveBeenCalledWith(expect.objectContaining({ why: "superseded_capture_returning", paymentIntentId: "pi_superseded", supersededIntentsToHandOff: ["pi_superseded"] }));
    } finally {
      supersededDoor.owned.clear();
    }
  });

  it("#4357: a refused charge's alert names the booking's worth, change fee included", async () => {
    primeBooking(makeBooking({ payment: { ...makeBooking().payment, changeFeeCents: 2500 } }));
    mockPaymentTransactionFindMany.mockResolvedValue([
      { id: "txn_superseded", status: "SUCCEEDED", amountCents: 15000, refundedAmountCents: 0, paymentMethodId: "pm_123", stripePaymentIntentId: "pi_superseded", reference: null, reason: null },
    ]);
    supersededDoor.owned.add("pi_superseded");
    try {
      const response = await POST(makeRequest());
      expect(response.status).toBe(409);
      expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 15000, paymentIntentId: "pi_superseded" }),
        CLUB_FORMAT_TEST,
      );
    } finally {
      supersededDoor.owned.clear();
    }
  });

  it("refuses (400) a card written by a one-off checkout — no SetupIntent — and never calls Stripe (#3269)", async () => {
    mockBookingFindUnique.mockResolvedValue(
      makeBooking({
        guests: [],
        // Customer + pm alone used to pass this route's guard. Stripe refuses to
        // charge a payment method it captured without customer attachment, so
        // the route must refuse first.
        payment: {
          id: "payment-1",
          stripePaymentMethodId: "pm_oneoff",
          stripeCustomerId: "cus_123",
          stripeSetupIntentId: null,
        },
      }),
    );

    const response = await POST(makeRequest());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "No saved payment method found for this booking",
    });
    expect(mockPrismaTransaction).not.toHaveBeenCalled();
    expect(mockChargePaymentMethod).not.toHaveBeenCalled();
    expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("charges the row's own SetupIntent-saved card (#3269)", async () => {
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_own",
      status: "succeeded",
      amount: 12500,
    });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockChargePaymentMethod).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: "cus_123", paymentMethodId: "pm_123" })
    );
  });

  // #1771, ALP-1288 — a booking an officer let in over capacity, or an approved
  // request still holding its beds, is charged on a full lodge, not refused.
  it.each([
    ["an officer let in over capacity", { capacityOverriddenAt: new Date("2026-06-01"), capacityOverriddenByMemberId: "admin-1" }],
    ["holding its beds as an approved request", { originBookingRequest: { id: "request-1" } }],
  ])("charges a booking on a full lodge when it is one %s", async (_which, keepsBeds) => {
    mockBookingFindUnique.mockResolvedValue(
      makeBooking({
        ...keepsBeds,
        guests: [{ id: "guest-1", stayStart: new Date("2026-07-10"), stayEnd: new Date("2026-07-12") }],
      }),
    );
    mockCheckCapacityForGuestRanges.mockResolvedValue({
      available: false,
      minAvailable: -1,
      nightDetails: [],
    });
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_override",
      status: "succeeded",
      amount: 12500,
    });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockChargePaymentMethod).toHaveBeenCalled();
    expect(mockMarkBookingPaymentSucceeded).toHaveBeenCalled();
  });

  it("returns privacy-safe status recovery without reverting after a successful charge", async () => {
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_success_2",
      status: "succeeded",
      amount: 12500,
    });
    mockMarkBookingPaymentSucceeded.mockRejectedValue(
      new Error('Payment update failed: constraint "Payment_secret_fkey"'),
    );

    const response = await POST(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
    expect(body).not.toHaveProperty("finalisationPending");
    expect(body).not.toHaveProperty("paymentIntentId");
    expect(JSON.stringify(body)).not.toContain("Payment_secret_fkey");
    // Money is captured: the CONFIRMED claim keeps the beds; it is never reverted.
    expect(releaseCall()).toBeUndefined();
    expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_success_2" }),
      CLUB_FORMAT_TEST,
    );
  });

  it("returns the fixed recovery 409 to an admin after a captured charge hits participant contention", async () => {
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_hosting_retry",
      status: "succeeded",
      amount: 12500,
    });
    mockMarkBookingPaymentSucceeded.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await POST(makeRequest());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      paymentReceived: true,
      finalisationPending: true,
    });
    // The capture was recorded on the attempt row before reconciliation, so the
    // webhook can finish the promotion.
    expect(mockPaymentTransactionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: ATTEMPT_ROW_ID }),
        data: expect.objectContaining({ stripePaymentIntentId: "pi_hosting_retry", status: "SUCCEEDED" }),
      }),
    );
    expect(releaseCall()).toBeUndefined();
    expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_hosting_retry" }),
      CLUB_FORMAT_TEST,
    );
    expect(mockLogAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking.payment.failed" }),
    );
  });

  it("rethrows participant contention for the cron caller after preserving the captured charge", async () => {
    mockIsValidCronSecret.mockReturnValue(true);
    mockAuth.mockResolvedValue(null);
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_cron_hosting_retry",
      status: "succeeded",
      amount: 12500,
    });
    mockMarkBookingPaymentSucceeded.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    await expect(
      POST(makeRequest({ "x-cron-secret": "test" })),
    ).rejects.toMatchObject({ code: HOSTING_COVERAGE_RETRY_CODE });
    expect(mockPaymentTransactionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ stripePaymentIntentId: "pi_cron_hosting_retry", status: "SUCCEEDED" }),
      }),
    );
    expect(releaseCall()).toBeUndefined();
    expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalled();
  });

  it("returns status-unconfirmed recovery for an ordinary cron failure after capture", async () => {
    mockIsValidCronSecret.mockReturnValue(true);
    mockAuth.mockResolvedValue(null);
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_cron_status_unknown",
      status: "succeeded",
      amount: 12500,
    });
    mockMarkBookingPaymentSucceeded.mockRejectedValue(
      new Error("local persistence unavailable"),
    );

    const response = await POST(makeRequest({ "x-cron-secret": "test" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(
      PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY,
    );
    expect(mockSendAdminPaymentFailureAlert).toHaveBeenCalled();
  });

  it("still succeeds when Xero invoice queueing fails after a successful charge", async () => {
    mockChargePaymentMethod.mockResolvedValue({
      id: "pi_success_3",
      status: "succeeded",
      amount: 12500,
    });
    mockEnqueueXeroBookingInvoiceOperation.mockRejectedValue(new Error("Xero down"));

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockEnqueueXeroBookingInvoiceOperation).toHaveBeenCalledWith("booking-1", {
      createdByMemberId: "admin-1",
      // #2929: no creation-time email choice on this path.
      invoiceEmailDelivery: null,
    });
  });

  // INV-LOCK-006: a contended lock(1) transaction answers a retryable 503, but
  // never after a capture, where the payment-received recovery wins.
  describe("lock(1) transaction contention (INV-LOCK-006)", () => {
    function contention(code: "P2028" | "P2034" | "P2002") {
      return new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "test" });
    }

    it.each(["P2028", "P2034"] as const)(
      "a contended claim (%s) saved nothing: 503 with the default wording, and no charge",
      async (code) => {
        mockPrismaTransaction.mockRejectedValueOnce(contention(code));

        const response = await POST(makeRequest());

        expect(response.status).toBe(503);
        expect(response.headers.get("Retry-After")).toBe("2");
        expect(await response.json()).toEqual({
          error: TRANSACTION_CONTENDED_MESSAGE,
          code: TRANSACTION_CONTENDED_CODE,
        });
        expect(mockChargePaymentMethod).not.toHaveBeenCalled();
      },
    );

    // #5129: the release is `runSavedCardClaimRelease`, an INV-LOCK-006
    // exception (5 s / 10 s, two attempts) that never throws. Its contention
    // therefore never reaches the 503 below: once the card was tried the route
    // says what Stripe answered, and never "try again".
    it("a contended release after a non-captured charge is retried on its own budget and answers what happened, not a retryable 503", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_3ds_contended",
        status: "requires_action",
        amount: 12500,
        payment_method: "pm_123",
      });
      mockPrismaTransaction
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(txClient))
        .mockRejectedValueOnce(contention("P2028"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect(response.headers.get("Retry-After")).toBeNull();
      // The retry landed, so the booking IS pending and today's wording stands
      // (#5279). Pinned as text (#5346): comparing against the function that
      // words it would pass whatever it said.
      expect(await response.json()).toMatchObject({
        success: false,
        paymentIntentId: "pi_3ds_contended",
        error:
          "The saved card needs the cardholder to complete authentication (3D Secure), which cannot be done automatically; the booking stays pending until they do, or until the member saves a different card.",
      });
      const releases = mockPrismaTransaction.mock.calls.slice(1);
      expect(releases).toHaveLength(2);
      for (const [, options] of releases) expect(options).toEqual({ maxWait: 5_000, timeout: 10_000 });
      expect(releaseCall()).toBeDefined();
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
    });

    it("a release contended on both attempts still never answers 'try again' after the card was tried; the marker is left for recovery", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_3ds_contended_twice",
        status: "requires_action",
        amount: 12500,
        payment_method: "pm_123",
      });
      mockPrismaTransaction
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(txClient))
        .mockRejectedValueOnce(contention("P2028"))
        .mockRejectedValueOnce(contention("P2034"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect(response.headers.get("Retry-After")).toBeNull();
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain(TRANSACTION_CONTENDED_CODE);
      expect(body.error).toBe(
        'Stripe reported the payment as "requires_action". The booking could not be returned to pending just now. The next scheduled pending-booking run, within a few hours, checks the payment and may charge the saved card again, so the booking may then be paid rather than pending — check it again then.',
      );
      expect(mockPrismaTransaction).toHaveBeenCalledTimes(3);
      expect(releaseCall()).toBeUndefined();
      expect(mockCreateAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking.saved_card_claim_release_failed", severity: "critical" }),
      );
    });

    it("contention after the charge was attempted, outside the release, asks for a status check", async () => {
      mockChargePaymentMethod.mockRejectedValue(contention("P2028"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("2");
      expect(await response.json()).toEqual({
        error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
        code: TRANSACTION_CONTENDED_CODE,
      });
      expect(mockMarkBookingPaymentSucceeded).not.toHaveBeenCalled();
    });

    it("keeps the payment-received recovery when settling a capture contends", async () => {
      mockChargePaymentMethod.mockResolvedValue({
        id: "pi_captured_contended",
        status: "succeeded",
        amount: 12500,
      });
      mockMarkBookingPaymentSucceeded.mockRejectedValue(contention("P2034"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(409);
      expect(response.headers.get("Retry-After")).toBeNull();
      expect(await response.json()).toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
      expect(releaseCall()).toBeUndefined();
    });

    it("keeps the generic 500 for an unrelated Prisma error in the claim", async () => {
      mockPrismaTransaction.mockRejectedValueOnce(contention("P2002"));

      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(response.headers.get("Retry-After")).toBeNull();
    });
  });
});

// #5407 item 26: the body is read inside the outer catch-all, before any
// claim, lock, attempt row or Stripe call. A malformed body used to throw into
// that catch-all and answer 500; it is now the shared invalid-JSON 400, and the
// catch-all has nothing to release or alert on.
describe("POST /api/payments/charge-saved-method: malformed body (#5407)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
    mockIsValidCronSecret.mockReturnValue(false);
  });

  function requestWithBody(body: string) {
    return new NextRequest("http://localhost/api/payments/charge-saved-method", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
  }

  it("answers the shared invalid-JSON 400 and reads, claims and charges nothing", async () => {
    const response = await POST(requestWithBody(MALFORMED_JSON_BODY));

    await expectDefaultInvalidJsonAnswer(response);
    expect(mockBookingFindUnique).not.toHaveBeenCalled();
    expect(mockPrismaTransaction).not.toHaveBeenCalled();
    expect(mockChargePaymentMethod).not.toHaveBeenCalled();
    expect(mockSendAdminPaymentFailureAlert).not.toHaveBeenCalled();
  });

  it("still refuses an unauthorised caller before the body is read", async () => {
    mockAuth.mockResolvedValue(null);

    const response = await POST(requestWithBody(MALFORMED_JSON_BODY));

    expect(response.status).toBe(401);
  });

  it("keeps the schema answer for a well-formed body of the wrong shape", async () => {
    const response = await POST(requestWithBody(JSON.stringify({ bookingId: 7 })));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Invalid input" });
    expect(mockBookingFindUnique).not.toHaveBeenCalled();
  });
});
