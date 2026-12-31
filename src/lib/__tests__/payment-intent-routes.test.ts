import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { expectDefaultInvalidJsonAnswer, MALFORMED_JSON_BODY } from "./helpers/invalid-json-body";

const mocks = vi.hoisted(() => ({
  queueSupersededPrimaryIntentCancellations: vi.fn().mockResolvedValue([]),
  markBookingPaymentSucceeded: vi.fn(),
  markBookingSetupIntentSucceeded: vi.fn(),
  logAudit: vi.fn(),
  upsertPaymentIntentTransaction: vi.fn(),
  // #1765 — null = no prior transaction row; the refunded-history
  // discriminator then falls back to the Payment aggregate status, which in
  // these fixtures is never REFUNDED/PARTIALLY_REFUNDED, so every existing
  // recovery expectation is unchanged.
  findPaymentTransactionByIntentId: vi.fn().mockResolvedValue(null),
  sendBookingConfirmedEmail: vi.fn(),
  queueXeroInvoiceForPaidBooking: vi.fn(),
  // F31 (#1888) — DRAFT preflight-capacity path dependencies.
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
  getDefaultLodgeId: vi.fn().mockResolvedValue("lodge-1"),
  reconcileBedAllocationsForBooking: vi.fn(),
  // #1976 — split-parent describe helper. Default null = non-split, so every
  // pre-existing fixture keeps its single-total (non-split) response shape.
  getProvisionalNonMemberChildSummary: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #2265 — the pay transaction takes the global booking/money lock(1) before
    // anything else, so the client double has to answer $executeRaw.
    $executeRaw: vi.fn().mockResolvedValue(1),
    booking: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    payment: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    memberCredit: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: 0 } }),
    },
    // #4300: the superseded-intent check every door asks before settling a
    // succeeded intent; by default no superseded-intent row owns it.
    paymentRecoveryOperation: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // ...and the intent's own ledger row, which names its payment; none here.
    paymentTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      // #5470: the clear of an officer's "do not notify" when the member takes an intent over.
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
  checkCapacityForGuestRanges: mocks.checkCapacityForGuestRanges,
}));

vi.mock("@/lib/lodges", () => ({
  getDefaultLodgeId: mocks.getDefaultLodgeId,
}));

vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithLodgeLockHeld:
    mocks.reconcileBedAllocationsForBooking,
}));

// The children's rule (`INV-HOST-058`): the real one, with the club's built-in choice and no split half.
vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: vi.fn(),
  createSetupIntent: vi.fn(),
  findOrCreateCustomer: vi.fn(),
  getPaymentIntent: vi.fn(),
  // #3266 — read by `setup-intent-card.ts`, which is deliberately NOT mocked
  // here so the "is the card still attached" decision runs for real over this
  // double.
  getPaymentMethod: vi.fn(),
  getSetupIntent: vi.fn(),
  cancelPaymentIntentIfCancellableWithResult: vi.fn(),
}));

vi.mock("@/lib/booking-payment-cleanup", () => ({
  queueSupersededPrimaryIntentCancellations:
    mocks.queueSupersededPrimaryIntentCancellations,
}));

vi.mock("@/lib/payment-reconciliation", () => ({
  markBookingPaymentSucceeded: mocks.markBookingPaymentSucceeded,
  markBookingSetupIntentSucceeded: mocks.markBookingSetupIntentSucceeded,
}));

vi.mock("@/lib/payment-transactions", () => ({
  upsertPaymentIntentTransaction: mocks.upsertPaymentIntentTransaction,
  findPaymentTransactionByIntentId: mocks.findPaymentTransactionByIntentId,
}));

vi.mock("@/lib/audit", () => ({
  logAudit: mocks.logAudit,
}));

vi.mock("@/lib/email", () => ({
  sendBookingConfirmedEmail: mocks.sendBookingConfirmedEmail,
}));

// #5433 PR 3: the route asks the settle for the confirmation's owed marker and
// delivers it through the owed notice (proved in paid-booking-confirmation-notice.test.ts).
const confirmation = vi.hoisted(() => ({
  deliver: vi.fn(), sendUnrecorded: vi.fn(),
  marker: { id: "booking-confirmed:booking-1:1782864000000", kind: "booking-confirmed", subjectId: "booking-1", eventAt: new Date("2026-07-01T00:00:00.000Z"), variant: null, payload: null },
}));
vi.mock("@/lib/paid-booking-confirmation-notice", () => ({ deliverPaidBookingConfirmation: confirmation.deliver, sendUnrecordedPaidBookingConfirmation: confirmation.sendUnrecorded }));

vi.mock("@/lib/xero-booking-invoice-queue", () => ({
  queueXeroInvoiceForPaidBooking: mocks.queueXeroInvoiceForPaidBooking,
}));

// #1641 — these fixtures apply no account credit, so the effective price equals
// finalPriceCents and every existing intent-amount assertion is unchanged.
vi.mock("@/lib/member-credit", () => ({
  deriveBookingAppliedCreditCents: vi.fn().mockResolvedValue(0),
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));

vi.mock("@/lib/booking-split-summary", () => ({
  getProvisionalNonMemberChildSummary:
    mocks.getProvisionalNonMemberChildSummary,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import logger from "@/lib/logger";
import {
  createPaymentIntent as stripeCreatePaymentIntent,
  createSetupIntent as stripeCreateSetupIntent,
  findOrCreateCustomer,
  getPaymentIntent,
  getPaymentMethod,
  getSetupIntent,
  cancelPaymentIntentIfCancellableWithResult,
} from "@/lib/stripe";
import { POST as createPaymentIntentRoute } from "@/app/api/payments/create-payment-intent/route";
import { POST as createSetupIntentRoute } from "@/app/api/payments/create-setup-intent/route";
import { POST as confirmPaymentRoute } from "@/app/api/bookings/[id]/confirm-payment/route";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";
import {
  BELOW_STRIPE_MINIMUM_MEMBER_BODY,
  BelowStripeMinimumError,
  STRIPE_MINIMUM_AMOUNT_CENTS,
  UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE,
} from "@/lib/stripe-charge-currency";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  HostingCoverageParticipantRetryError,
} from "@/lib/adult-member-hosting-queue-participants";
import {
  EARLIER_PAYMENT_GOING_BACK,
  EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
  PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY,
  REFUNDED_CARD_TRANSACTION_REPAYMENT_REQUIRED_BODY,
  PAYMENT_NO_BEDS_BODY,
  PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY,
  PAYMENT_PROCESSING_BODY,
  SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY,
  SUPERSEDED_PAYMENT_PROCESSING_BODY,
  SUPERSEDED_PAYMENT_PROCESSING_MESSAGE,
} from "@/lib/payment-recovery-contract";

const mockPrisma = prisma as unknown as {
  booking: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    // #2820 — the pay transaction's status-guarded DRAFT -> PAYMENT_PENDING
    // claim goes through updateMany, and the DRAFT-arm case at the foot of this
    // file asserts on it directly.
    updateMany: ReturnType<typeof vi.fn>;
  };
  payment: {
    findUnique: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
  };
  paymentRecoveryOperation: { findFirst: ReturnType<typeof vi.fn> };
  paymentTransaction: { updateMany: ReturnType<typeof vi.fn> };
  $transaction: ReturnType<typeof vi.fn>;
};

const mockAuth = auth as ReturnType<typeof vi.fn>;
const mockStripeCreatePaymentIntent = stripeCreatePaymentIntent as ReturnType<typeof vi.fn>;
const mockStripeCreateSetupIntent = stripeCreateSetupIntent as ReturnType<typeof vi.fn>;
const mockFindOrCreateCustomer = findOrCreateCustomer as ReturnType<typeof vi.fn>;
const mockGetPaymentIntent = getPaymentIntent as ReturnType<typeof vi.fn>;
const mockGetSetupIntent = getSetupIntent as ReturnType<typeof vi.fn>;
const mockGetPaymentMethod = getPaymentMethod as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
  // clearAllMocks resets call history but not implementations, so restore the
  // non-split default here — a split-case test's mockResolvedValue would
  // otherwise leak into every following test (#1976).
  mocks.getProvisionalNonMemberChildSummary.mockResolvedValue(null);
  mockAuth.mockResolvedValue({ user: { id: "member-1", role: "MEMBER", accessRoles: [{ role: "USER" }] } });
  mockFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" });
  // ALP-1378: the lodge has room, so a card payment may be offered.
  mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true });
  mocks.markBookingPaymentSucceeded.mockResolvedValue({
    outcome: "paid",
    bookingId: "booking-1",
    bumpedBookingIds: [],
  });
  mocks.sendBookingConfirmedEmail.mockResolvedValue(undefined);
  mocks.queueXeroInvoiceForPaidBooking.mockResolvedValue({
    queueOperationId: "xero-op-1",
    message: "queued",
  });
  // #3638: a fresh mint attaches its intent under lock(1), re-reading the
  // payment's source first. Delegates the write to the client mock so the
  // assertions on `prisma.payment.upsert` keep reading the same calls.
  mockPrisma.$transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(),
        payment: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: mockPrisma.payment.upsert,
        },
        // ...and the booking's status, which is still payable.
        booking: {
          findUnique: vi.fn().mockResolvedValue({ status: "PAYMENT_PENDING" }),
        },
      })
  );
});

describe("payment intent routes", () => {
  it("reuses an existing retryable payment intent instead of replacing it", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        stripePaymentIntentId: "pi_existing",
        status: "FAILED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_existing",
      client_secret: "cs_existing", currency: "nzd",
      status: "requires_payment_method",
      amount: 12500,
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.clientSecret).toBe("cs_existing");
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
    // #5470 case (b): the member completes this intent, so an officer's "do not notify" on it is cleared.
    expect(mockPrisma.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { stripePaymentIntentId: "pi_existing", paidConfirmationWithheld: true },
      data: { paidConfirmationWithheld: false },
    });
  });

  // #5470: an intent still processing needs nothing from the member, so an
  // officer's "do not notify" on it holds when it is handed back.
  it("#5470: handing back a processing intent leaves an officer's \"do not notify\" on it", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      finalPriceCents: 12500,
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      payment: { stripePaymentIntentId: "pi_existing", status: "PROCESSING" },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_existing", client_secret: "cs_existing", currency: "nzd", status: "processing", amount: 12500 });

    const res = await createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    }));

    expect(res.status).toBe(200);
    expect((await res.json()).clientSecret).toBe("cs_existing");
    expect(mockPrisma.paymentTransaction.updateMany).not.toHaveBeenCalled();
  });

  it("reuses a matching-amount intent and returns the split charge figures for a split parent (#1976)", async () => {
    // Reuse branch (route ~L271-285): an existing non-canceled intent whose
    // amount already equals effectivePriceCents is handed back as-is. The
    // response must still carry the split shape and the reused intent's own
    // amount as chargedAmountCents.
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12000,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: {
        stripePaymentIntentId: "pi_reuse",
        status: "FAILED",
      },
    });
    mocks.getProvisionalNonMemberChildSummary.mockResolvedValue({
      guestCount: 2,
      holdUntil: new Date("2026-08-01"),
      deferredAmountCents: 8000,
    });
    // Existing intent already priced at the member portion (12000c).
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_reuse",
      client_secret: "cs_reuse", currency: "nzd",
      status: "requires_payment_method",
      amount: 12000,
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.clientSecret).toBe("cs_reuse");
    // chargedAmountCents is the reused intent's own amount (server-authoritative).
    expect(data.chargedAmountCents).toBe(12000);
    expect(data.isSplit).toBe(true);
    expect(data.deferredGuestAmountCents).toBe(8000);
    // No fresh intent minted — the existing one is reused.
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("reuses a matching-amount intent with the unchanged non-split shape (#1976)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: {
        stripePaymentIntentId: "pi_reuse",
        status: "FAILED",
      },
    });
    // Default getProvisionalNonMemberChildSummary mock returns null → non-split.
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_reuse",
      client_secret: "cs_reuse", currency: "nzd",
      status: "requires_payment_method",
      amount: 12500,
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.clientSecret).toBe("cs_reuse");
    expect(data.chargedAmountCents).toBe(12500);
    expect(data.isSplit).toBe(false);
    expect(data.deferredGuestAmountCents).toBeNull();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("supersedes a stale-amount intent and mints a fresh one at the current price (#1161)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 15000,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        id: "pay-1",
        stripePaymentIntentId: "pi_stale",
        status: "PENDING",
      },
    });
    // Minted at $125 before the member edited the unpaid booking to $150.
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_stale",
      client_secret: "cs_stale", currency: "nzd",
      status: "requires_payment_method",
      amount: 12500,
    });
    mockFindOrCreateCustomer.mockResolvedValue({ id: "cus_1" });
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_fresh",
      client_secret: "cs_fresh", currency: "nzd",
      amount: 15000,
    });
    mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-1" });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    // The stale secret is never disclosed; the fresh intent carries the
    // current price and the stale one is queued for cancellation.
    expect(data.clientSecret).toBe("cs_fresh");
    expect(mocks.queueSupersededPrimaryIntentCancellations).toHaveBeenCalledWith(
      expect.anything(),
      {
        bookingId: "booking-1",
        paymentId: "pay-1",
        newFinalPriceCents: 15000,
      },
    );
    expect(mockStripeCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 15000 }),
    );
  });

  it("supersedes a same-amount intent minted in another currency and mints a fresh one (#3567)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        id: "pay-1",
        stripePaymentIntentId: "pi_aud",
        status: "PENDING",
      },
    });
    // The right amount, but minted in AUD before the club moved to NZD.
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      client_secret: "cs_aud", currency: "aud",
      status: "requires_payment_method",
      amount: 12500,
    });
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_nzd",
      client_secret: "cs_nzd", currency: "nzd",
      amount: 12500,
    });
    mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-1" });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.clientSecret).toBe("cs_nzd");
    expect(JSON.stringify(data)).not.toContain("cs_aud");
    expect(mocks.queueSupersededPrimaryIntentCancellations).toHaveBeenCalledWith(
      expect.anything(),
      {
        bookingId: "booking-1",
        paymentId: "pay-1",
        newFinalPriceCents: 12500,
        wrongCurrencyPaymentIntentId: "pi_aud",
      },
    );
    expect(mockStripeCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12500 }),
    );
  });

  it("answers 409 for an old-currency intent still processing, and neither supersedes it nor mints (#3567 final check)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 12500,
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      payment: { id: "pay-1", stripePaymentIntentId: "pi_aud", status: "PENDING" },
    });
    // A bank debit in AUD, submitted before the club moved to NZD, not yet settled.
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      client_secret: "cs_aud", currency: "aud",
      status: "processing",
      amount: 12500,
    });

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.error).toBe("This payment is being processed. Refresh the page in a minute to see it confirmed.");
    expect(data.code).toBe("PAYMENT_PROCESSING");
    expect(JSON.stringify(data)).not.toContain("cs_aud");
    expect(mocks.queueSupersededPrimaryIntentCancellations).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  describe("#4300 (INV-PAY-138): an intent an edit superseded is never handed out again", () => {
    // A queued once-answer a mutant never consumes must not leak into later cases.
    afterEach(() => {
      mockPrisma.paymentRecoveryOperation.findFirst.mockReset().mockResolvedValue(null);
    });
    function primeSupersededAtMatchingAmount(status: string) {
      mockPrisma.booking.findUnique.mockResolvedValue({
        id: "booking-1",
        memberId: "member-1",
        status: "PAYMENT_PENDING",
        finalPriceCents: 12500,
        member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
        payment: { id: "pay-1", stripePaymentIntentId: "pi_superseded", status: "PENDING" },
      });
      // The price moved away and came back: the amount matches again.
      mockGetPaymentIntent.mockResolvedValue({ id: "pi_superseded", client_secret: "cs_superseded", currency: "nzd", status, amount: 12500 });
      // ...but its cancel row is still live (Stripe was down for the edit's cancel).
      mockPrisma.paymentRecoveryOperation.findFirst.mockResolvedValueOnce({ id: "op-cancel" });
      mockStripeCreatePaymentIntent.mockResolvedValue({ id: "pi_fresh", client_secret: "cs_fresh", currency: "nzd", amount: 12500 });
      mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-1" });
    }
    const request = () =>
      createPaymentIntentRoute(
        new NextRequest("http://localhost/api/payments/create-payment-intent", {
          method: "POST",
          body: JSON.stringify({ bookingId: "booking-1" }),
          headers: { "Content-Type": "application/json" },
        }),
      );

    it("mints a fresh intent instead of reusing the superseded one's secret", async () => {
      primeSupersededAtMatchingAmount("requires_payment_method");
      const res = await request();
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.clientSecret).toBe("cs_fresh");
      expect(JSON.stringify(data)).not.toContain("cs_superseded");
      expect(mockStripeCreatePaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 12500 }));
    });

    it("answers PAYMENT_PROCESSING while the superseded intent is being paid, minting nothing beside it", async () => {
      primeSupersededAtMatchingAmount("processing");
      const res = await request();
      const data = await res.json();
      expect(res.status).toBe(409);
      expect(data.code).toBe("PAYMENT_PROCESSING");
      // Its own words: if it completes it goes back, it does not confirm the booking.
      expect(data.error).toBe(SUPERSEDED_PAYMENT_PROCESSING_MESSAGE);
      expect(JSON.stringify(data)).not.toContain("cs_superseded");
      expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
    });
  });

  it("refuses a club currency without two decimal places with a 409 before reading the booking (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE });
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
    expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("returns the member-portion charge and deferred guest portion for a split parent (#1976)", async () => {
    // Split parent: priced on the member subset only (12000c). Its non-member
    // guests live on a provisional child priced at 8000c, charged later.
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12000,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: null,
    });
    mocks.getProvisionalNonMemberChildSummary.mockResolvedValue({
      guestCount: 2,
      holdUntil: new Date("2026-08-01"),
      deferredAmountCents: 8000,
    });
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_split",
      client_secret: "cs_split", currency: "nzd",
      amount: 12000,
    });
    mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-split" });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    // The card is charged the member portion, and that is the figure returned.
    expect(mockStripeCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12000 }),
    );
    expect(data.chargedAmountCents).toBe(12000);
    expect(data.isSplit).toBe(true);
    expect(data.deferredGuestAmountCents).toBe(8000);
  });

  it("returns the full charge and no deferred portion for a non-split booking (#1976)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: null,
    });
    // Default mock returns null → non-split.
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_full",
      client_secret: "cs_full", currency: "nzd",
      amount: 12500,
    });
    mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-full" });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.chargedAmountCents).toBe(12500);
    expect(data.isSplit).toBe(false);
    expect(data.deferredGuestAmountCents).toBeNull();
  });

  describe("#99: an amount below the card minimum", () => {
    function payableBooking(finalPriceCents: number) {
      mockPrisma.booking.findUnique.mockResolvedValue({
        id: "booking-1",
        memberId: "member-1",
        status: "PAYMENT_PENDING",
        hasNonMembers: false,
        organiserSettled: false,
        finalPriceCents,
        member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
        guests: [{ id: "guest-1", isMember: true }],
        payment: null,
      });
    }
    const pay = () =>
      createPaymentIntentRoute(
        new NextRequest("http://localhost/api/payments/create-payment-intent", {
          method: "POST",
          body: JSON.stringify({ bookingId: "booking-1" }),
          headers: { "Content-Type": "application/json" },
        }),
      );

    it.each([1, STRIPE_MINIMUM_AMOUNT_CENTS - 1])(
      "refuses %ic with the member message and a 409, before any customer lookup, mint or payment row",
      async (cents) => {
        payableBooking(cents);
        const res = await pay();
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject(BELOW_STRIPE_MINIMUM_MEMBER_BODY);
        expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
        expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
        expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
      },
    );

    it("mints as before at exactly the minimum", async () => {
      payableBooking(STRIPE_MINIMUM_AMOUNT_CENTS);
      mockStripeCreatePaymentIntent.mockResolvedValue({
        id: "pi_min",
        client_secret: "cs_min", currency: "nzd",
        amount: STRIPE_MINIMUM_AMOUNT_CENTS,
      });
      mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-min" });
      const res = await pay();
      expect(res.status).toBe(200);
      expect(mockStripeCreatePaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: STRIPE_MINIMUM_AMOUNT_CENTS }),
      );
    });

    it("maps a below-minimum refusal thrown by the mint to the same 409, never the generic 500", async () => {
      payableBooking(STRIPE_MINIMUM_AMOUNT_CENTS);
      mockStripeCreatePaymentIntent.mockRejectedValue(new BelowStripeMinimumError("below"));
      const res = await pay();
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual(BELOW_STRIPE_MINIMUM_MEMBER_BODY);
    });
  });

  it("refuses, and never hands out the new intent, when the booking switched to Internet Banking during the mint (#3638)", async () => {
    // The interleave: the route's unlocked read saw a card booking, a switch to
    // Internet Banking committed while it minted, and the attach — under the
    // lock(1) the switch holds — now reads the switched payment.
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: null,
    });
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_orphan",
      client_secret: "cs_orphan",
      amount: 12500,
    });
    const txExecuteRaw = vi.fn();
    const txPaymentFindUnique = vi
      .fn()
      .mockResolvedValue({ source: "INTERNET_BANKING" });
    const txPaymentUpsert = vi.fn();
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: txExecuteRaw,
          payment: { findUnique: txPaymentFindUnique, upsert: txPaymentUpsert },
          booking: {
            findUnique: vi.fn().mockResolvedValue({ status: "PAYMENT_PENDING" }),
          },
        })
    );
    const cancel = vi.mocked(cancelPaymentIntentIfCancellableWithResult);
    cancel.mockResolvedValue({ paymentIntent: {}, canceled: true } as never);

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.code).toBe("SWITCHED_TO_INTERNET_BANKING");
    expect(data.clientSecret).toBeUndefined();
    // Read under the lock, and nothing attached.
    expect(txExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txPaymentFindUnique.mock.invocationCallOrder[0]
    );
    expect(txPaymentUpsert).not.toHaveBeenCalled();
    expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
    // The orphan is tidied away.
    expect(cancel).toHaveBeenCalledWith("pi_orphan");
  });

  it("attaches the new intent when the payment is still a card payment under the lock (#3638)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: null,
    });
    mockStripeCreatePaymentIntent.mockResolvedValue({
      id: "pi_card",
      client_secret: "cs_card",
      amount: 12500,
    });
    mockPrisma.payment.upsert.mockResolvedValue({ id: "pay-card" });
    // Capture the transaction handle so the writes can be pinned to it: a
    // transaction row written on the global client would commit outside the
    // lock the source check relies on (and, on a real database, block on the
    // payment row this transaction has just upserted).
    const txExecuteRaw = vi.fn();
    const txPaymentUpsert = vi.fn().mockResolvedValue({ id: "pay-card" });
    const txHandle = {
      $executeRaw: txExecuteRaw,
      payment: {
        findUnique: vi.fn().mockResolvedValue({ source: "STRIPE" }),
        upsert: txPaymentUpsert,
      },
      booking: {
        findUnique: vi.fn().mockResolvedValue({ status: "PAYMENT_PENDING" }),
      },
    };
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) => fn(txHandle)
    );

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.upsertPaymentIntentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay-card", paymentIntentId: "pi_card" })
    );
    // Both writes on the locked transaction's handle, after the lock.
    expect(mocks.upsertPaymentIntentTransaction.mock.calls[0][0].store).toBe(txHandle);
    expect(txPaymentUpsert).toHaveBeenCalled();
    expect(txExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txPaymentUpsert.mock.invocationCallOrder[0]
    );
    expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
    expect(cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
  });

  it("refuses, and cancels the new intent, when the booking was cancelled during the mint (#3638)", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: true }],
      payment: null,
    });
    // Cancelled as the card payment is made, after the check that offered it.
    let status = "PAYMENT_PENDING";
    mockStripeCreatePaymentIntent.mockImplementation(async () => {
      status = "CANCELLED";
      return { id: "pi_orphan", client_secret: "cs_orphan", amount: 12500 };
    });
    const txPaymentUpsert = vi.fn();
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(),
          payment: { findUnique: vi.fn().mockResolvedValue(null), upsert: txPaymentUpsert },
          booking: { findUnique: vi.fn(async () => ({ status, guests: [] })) },
        })
    );
    const cancel = vi.mocked(cancelPaymentIntentIfCancellableWithResult);
    cancel.mockResolvedValue({ paymentIntent: {}, canceled: true } as never);

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.clientSecret).toBeUndefined();
    expect(data.error).toContain("no longer payable");
    expect(txPaymentUpsert).not.toHaveBeenCalled();
    expect(mocks.upsertPaymentIntentTransaction).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith("pi_orphan");
  });

  it("does not disclose an existing payment intent client secret to a non-owner", async () => {
    mockAuth.mockResolvedValue({ user: { id: "member-2", role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        stripePaymentIntentId: "pi_existing",
        status: "FAILED",
      },
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: "Forbidden" });
    expect(mockGetPaymentIntent).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it.each([
    ["full", "cancelled_refunded", 12500],
    ["partial", "cancelled_refunded", 9000],
    ["empty", "cancelled_refund_failed", 0],
    ["failed", "cancelled_refund_failed", 9000],
  ] as const)("returns capacity-cancellation facts before asking for another card: %s (#4178)", async (_label, outcome, plannedRefundCents) => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1", memberId: "member-1", status: "CONFIRMED", finalPriceCents: 12500,
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      payment: { stripePaymentIntentId: "pi_existing", status: "PROCESSING" },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_existing", amount: 12500, payment_method: "pm_123", status: "succeeded" });
    const capacityRefund = { chargedAmountCents: 12500, plannedRefundCents };
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome, bookingId: "booking-1", bumpedBookingIds: [], capacityRefund, refundError: "private provider detail" });
    const response = await createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST", body: JSON.stringify({ bookingId: "booking-1" }), headers: { "Content-Type": "application/json" },
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Payment succeeded, but lodge capacity is no longer available for this booking.",
      status: "CANCELLED", refunded: outcome === "cancelled_refunded", capacityRefund,
    });
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
  });

  it("reconciles a succeeded Stripe payment before asking for another card", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        stripePaymentIntentId: "pi_existing",
        status: "PROCESSING",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_existing",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.alreadyPaid).toBe(true);
    expect(data).not.toHaveProperty("paymentIntentId");
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith({
      bookingId: "booking-1",
      paymentIntentId: "pi_existing",
      amountCents: 12500,
      paymentMethodId: "pm_123",
      format: CLUB_FORMAT_TEST,
      owesPaidConfirmation: true,
    });
    expect(mocks.queueXeroInvoiceForPaidBooking).toHaveBeenCalledWith({
      bookingId: "booking-1",
      createdByMemberId: "member-1",
    });
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  // #5433 (the card recovery doors): the recovery of a capture whose webhook was
  // missed owes the confirmation, as the webhook would have; the webhook arriving
  // later reads already_paid and sends nothing (proved for the webhook in
  // stripe-webhook-alerts.test.ts and with real PostgreSQL for the payment link).
  describe("#5433: the create-payment-intent recovery owes the booking confirmation", () => {
    function recover(paymentStatus = "PROCESSING") {
      mockPrisma.booking.findUnique.mockResolvedValue({
        id: "booking-1", memberId: "member-1", status: "CONFIRMED", finalPriceCents: 12500,
        member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
        payment: { stripePaymentIntentId: "pi_existing", status: paymentStatus },
      });
      mockGetPaymentIntent.mockResolvedValue({ id: "pi_existing", amount: 12500, payment_method: "pm_123", status: "succeeded" });
      return createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST", body: JSON.stringify({ bookingId: "booking-1" }), headers: { "Content-Type": "application/json" },
      }));
    }

    it("a fresh paid settle delivers its owed marker once, after the invoice is queued", async () => {
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: confirmation.marker });

      const res = await recover();

      expect(res.status).toBe(200);
      expect((await res.json()).alreadyPaid).toBe(true);
      expect(confirmation.deliver).toHaveBeenCalledTimes(1);
      expect(confirmation.deliver).toHaveBeenCalledWith(confirmation.marker, CLUB_FORMAT_TEST, "create-payment-intent");
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      expect(confirmation.deliver.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.queueXeroInvoiceForPaidBooking.mock.invocationCallOrder[0]!);
    });

    it("a fresh paid settle whose marker could not be keyed sends the confirmation unkeyed", async () => {
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: null });

      expect((await recover()).status).toBe(200);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).toHaveBeenCalledWith("booking-1", CLUB_FORMAT_TEST, "create-payment-intent");
    });

    it.each(["already_paid", "duplicate_capture_refunded", "duplicate_capture_kept"] as const)(
      "a settle another payment already made (%s) sends nothing; the invoice queue is unchanged",
      async (outcome) => {
        mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome, bookingId: "booking-1", bumpedBookingIds: [] });

        expect((await recover()).status).toBe(200);
        expect(mocks.queueXeroInvoiceForPaidBooking).toHaveBeenCalledTimes(1);
        expect(confirmation.deliver).not.toHaveBeenCalled();
        expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      },
    );

    it("a payment already recorded as succeeded settles nothing here and sends nothing", async () => {
      expect((await recover("SUCCEEDED")).status).toBe(200);
      expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
      expect(mocks.queueXeroInvoiceForPaidBooking).toHaveBeenCalledTimes(1);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    });

    it("a capacity-race cancellation sends no confirmation", async () => {
      mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "cancelled_refunded", bookingId: "booking-1", bumpedBookingIds: [], capacityRefund: { chargedAmountCents: 12500, plannedRefundCents: 12500 } });

      expect((await recover()).status).toBe(409);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    });
  });

  it("reports captured-card recovery when a succeeded intent hits participant contention", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        stripePaymentIntentId: "pi_captured_retry",
        status: "PROCESSING",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_captured_retry",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest(
        "http://localhost/api/payments/create-payment-intent",
        {
          method: "POST",
          body: JSON.stringify({ bookingId: "booking-1" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      paymentReceived: true,
      finalisationPending: true,
    });
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("suppresses repayment when refund history lookup fails after Stripe success is observed", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        stripePaymentIntentId: "pi_status_observed",
        status: "PROCESSING",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_status_observed",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.findPaymentTransactionByIntentId.mockRejectedValueOnce(
      new Error("private refund-ledger detail"),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(
      EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
    );
    expect(body).not.toHaveProperty("paymentReceived");
    expect(body).not.toHaveProperty("finalisationPending");
    expect(JSON.stringify(body)).not.toContain("private refund-ledger detail");
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("keeps a proven-refunded replacement failure on the ordinary initialization retry path", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        id: "payment-1",
        stripePaymentIntentId: "pi_refunded",
        status: "REFUNDED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_refunded",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({
      status: "REFUNDED",
    });
    mockFindOrCreateCustomer.mockRejectedValueOnce(
      new Error("replacement customer lookup unavailable"),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({ error: "Failed to create payment intent" });
    expect(body).not.toEqual(EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY);
    expect(mocks.queueSupersededPrimaryIntentCancellations).toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("keeps proven-refunded replacement contention on the fixed retryable 409 path", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        id: "payment-1",
        stripePaymentIntentId: "pi_refunded",
        status: "REFUNDED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_refunded",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({
      status: "REFUNDED",
    });
    mocks.queueSupersededPrimaryIntentCancellations.mockRejectedValueOnce(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
    });
    expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("returns privacy-safe status recovery when ordinary reconciliation fails after capture", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        stripePaymentIntentId: "pi_status_unknown",
        status: "PROCESSING",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_status_unknown",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new Error('constraint "Payment_secret_fkey" on postgres://private'),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
    expect(body).not.toHaveProperty("finalisationPending");
    expect(body).not.toHaveProperty("paymentIntentId");
    expect(JSON.stringify(body)).not.toContain("postgres://private");
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("keeps status unconfirmed when a post-reconciliation Xero queue step fails", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: {
        stripePaymentIntentId: "pi_xero_queue_unknown",
        status: "PROCESSING",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_xero_queue_unknown",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.queueXeroInvoiceForPaidBooking.mockRejectedValue(
      new Error("Xero queue storage unavailable"),
    );

    const response = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(
      PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY,
    );
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledTimes(1);
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("reuses an existing retryable setup intent", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PENDING",
      hasNonMembers: true,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        stripeSetupIntentId: "seti_existing",
      },
    });
    mockGetSetupIntent.mockResolvedValue({
      id: "seti_existing",
      client_secret: "seti_secret", currency: "nzd",
      status: "requires_payment_method",
    });

    const req = new NextRequest("http://localhost/api/payments/create-setup-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createSetupIntentRoute(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.clientSecret).toBe("seti_secret");
    expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
  });

  it("does not disclose an existing setup intent client secret to a non-owner", async () => {
    mockAuth.mockResolvedValue({ user: { id: "member-2", role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PENDING",
      hasNonMembers: true,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment: {
        stripeSetupIntentId: "seti_existing",
      },
    });

    const req = new NextRequest("http://localhost/api/payments/create-setup-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createSetupIntentRoute(req);

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: "Forbidden" });
    expect(mockGetSetupIntent).not.toHaveBeenCalled();
    expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
  });

  // #3266 — a replacement SetupIntent retires the previous card, and a retired
  // card is never re-adopted from a stale succeeded SetupIntent (INV-PAY-052).
  describe("create-setup-intent: replacement mint and stale succeeded intent (#3266)", () => {
    const savedCardBooking = (payment: Record<string, unknown> | null) => ({
      id: "booking-1",
      memberId: "member-1",
      status: "PENDING",
      hasNonMembers: true,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      payment,
    });

    const postSetupIntent = () =>
      createSetupIntentRoute(
        new NextRequest("http://localhost/api/payments/create-setup-intent", {
          method: "POST",
          body: JSON.stringify({ bookingId: "booking-1" }),
          headers: { "Content-Type": "application/json" },
        }),
      );

    const freshMint = { id: "seti_new", client_secret: "seti_new_secret" };

    beforeEach(() => {
      mockStripeCreateSetupIntent.mockResolvedValue(freshMint);
      mockPrisma.payment.upsert.mockResolvedValue({});
    });

    it("(a) minting a replacement clears the previous card from the row", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: "pm_old",
          stripeCustomerId: "cus_123",
        }),
      );
      // The stored intent is dead, so the route must mint afresh.
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "canceled",
        client_secret: null, currency: "nzd",
      });

      const res = await postSetupIntent();
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data).toEqual({ clientSecret: "seti_new_secret", setupIntentId: "seti_new" });
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "seti_booking-1_seti_old" }),
      );
      expect(mockPrisma.payment.upsert).toHaveBeenCalledTimes(1);
      const upsert = mockPrisma.payment.upsert.mock.calls[0][0];
      expect(upsert.update).toEqual({
        stripeSetupIntentId: "seti_new",
        stripeCustomerId: "cus_123",
        stripePaymentMethodId: null,
      });
      expect(upsert.create).toEqual(
        expect.objectContaining({
          stripeSetupIntentId: "seti_new",
          stripeCustomerId: "cus_123",
          stripePaymentMethodId: null,
        }),
      );
      expect(mockGetPaymentMethod).not.toHaveBeenCalled();
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
    });

    it("(b) succeeded intent whose OWN card is on the row: alreadySaved, and Stripe is not asked about the card", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: "pm_old",
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_old",
        customer: "cus_123",
      });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ alreadySaved: true, setupIntentId: "seti_old" });
      expect(mocks.markBookingSetupIntentSucceeded).toHaveBeenCalledWith({
        bookingId: "booking-1",
        setupIntentId: "seti_old",
        paymentMethodId: "pm_old",
      });
      expect(mockGetPaymentMethod).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
      expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
    });

    // (b2) — the fast path is ONLY "the row carries this intent's own card". A
    // row naming a DIFFERENT card says nothing about the intent's card, so it
    // goes through the provider check exactly like an empty row (fix round 1).
    it("(b2) succeeded intent, row carries a DIFFERENT card, intent's card still attached: Stripe is asked, then stamp and alreadySaved", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: "pm_other",
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_intent",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockResolvedValue({ id: "pm_intent", customer: "cus_123" });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ alreadySaved: true, setupIntentId: "seti_old" });
      expect(mockGetPaymentMethod).toHaveBeenCalledWith("pm_intent");
      // The stamp names the intent whose card it writes, so the guarded write
      // in markBookingSetupIntentSucceeded is satisfied by construction.
      expect(mocks.markBookingSetupIntentSucceeded).toHaveBeenCalledWith({
        bookingId: "booking-1",
        setupIntentId: "seti_old",
        paymentMethodId: "pm_intent",
      });
      expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
    });

    it("(b2) succeeded intent, row carries a DIFFERENT card, intent's card detached: fresh mint, nothing re-adopted", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: "pm_other",
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_intent",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockResolvedValue({ id: "pm_intent", customer: null });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        clientSecret: "seti_new_secret",
        setupIntentId: "seti_new",
      });
      expect(mockGetPaymentMethod).toHaveBeenCalledWith("pm_intent");
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "seti_booking-1_seti_old" }),
      );
      const upsert = mockPrisma.payment.upsert.mock.calls[0][0];
      expect(upsert.update.stripePaymentMethodId).toBeNull();
    });

    it("(c) succeeded intent, no card on the row, card still attached at Stripe (webhook race): stamp and alreadySaved", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_new",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockResolvedValue({ id: "pm_new", customer: "cus_123" });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ alreadySaved: true, setupIntentId: "seti_old" });
      expect(mockGetPaymentMethod).toHaveBeenCalledWith("pm_new");
      expect(mocks.markBookingSetupIntentSucceeded).toHaveBeenCalledWith({
        bookingId: "booking-1",
        setupIntentId: "seti_old",
        paymentMethodId: "pm_new",
      });
      expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
      expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
    });

    it("(d) succeeded intent, no card on the row, card detached at Stripe: mint a fresh intent and leave the card empty", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_dead",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockResolvedValue({ id: "pm_dead", customer: null });

      const res = await postSetupIntent();
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data).toEqual({ clientSecret: "seti_new_secret", setupIntentId: "seti_new" });
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "seti_booking-1_seti_old" }),
      );
      const upsert = mockPrisma.payment.upsert.mock.calls[0][0];
      expect(upsert.update).toEqual({
        stripeSetupIntentId: "seti_new",
        stripeCustomerId: "cus_123",
        stripePaymentMethodId: null,
      });
    });

    it("(d2) a card attached to a DIFFERENT customer is not this booking's card: mint afresh", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_other",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockResolvedValue({ id: "pm_other", customer: "cus_someone_else" });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        clientSecret: "seti_new_secret",
        setupIntentId: "seti_new",
      });
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledTimes(1);
    });

    it("(e) Stripe no longer has the payment method (resource_missing): mint a fresh intent", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_gone",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockRejectedValue(
        Object.assign(new Error("No such PaymentMethod: 'pm_gone'"), {
          type: "StripeInvalidRequestError",
          code: "resource_missing",
          statusCode: 404,
        }),
      );

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        clientSecret: "seti_new_secret",
        setupIntentId: "seti_new",
      });
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "seti_booking-1_seti_old" }),
      );
      const upsert = mockPrisma.payment.upsert.mock.calls[0][0];
      expect(upsert.update.stripePaymentMethodId).toBeNull();
    });

    it("(f) any OTHER Stripe failure while asking about the card is not a verdict: 500, no mint, no re-adopt", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: "pm_unknown",
        customer: "cus_123",
      });
      mockGetPaymentMethod.mockRejectedValue(
        Object.assign(new Error("Stripe is unavailable"), {
          type: "StripeAPIError",
          statusCode: 503,
        }),
      );

      const res = await postSetupIntent();

      expect(res.status).toBe(500);
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
      expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
    });

    it("(g) a succeeded intent that names no payment method cannot be re-adopted: mint afresh without asking Stripe", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(
        savedCardBooking({
          stripeSetupIntentId: "seti_old",
          stripePaymentMethodId: null,
          stripeCustomerId: "cus_123",
        }),
      );
      mockGetSetupIntent.mockResolvedValue({
        id: "seti_old",
        status: "succeeded",
        payment_method: null,
        customer: "cus_123",
      });

      const res = await postSetupIntent();

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        clientSecret: "seti_new_secret",
        setupIntentId: "seti_new",
      });
      expect(mockGetPaymentMethod).not.toHaveBeenCalled();
      expect(mocks.markBookingSetupIntentSucceeded).not.toHaveBeenCalled();
      expect(mockStripeCreateSetupIntent).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects immediate payment intents for pending non-member hold bookings", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PENDING",
      hasNonMembers: true,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [{ id: "guest-1", isMember: false }],
      payment: null,
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntentRoute(req);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error:
        "This booking must stay in the saved-card flow until the non-member hold window expires",
    });
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("confirms a successful payment immediately for the booking page", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_success",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_success",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });

    const req = new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
      method: "POST",
      body: JSON.stringify({ paymentIntentId: "pi_success" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await confirmPaymentRoute(req, {
      params: Promise.resolve({ id: "booking-1" }),
    });
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith({
      bookingId: "booking-1",
      paymentIntentId: "pi_success",
      amountCents: 12500,
      paymentMethodId: "pm_123",
      format: CLUB_FORMAT_TEST,
      owesPaidConfirmation: true,
    });
    expect(mocks.queueXeroInvoiceForPaidBooking).toHaveBeenCalledWith({
      bookingId: "booking-1",
      createdByMemberId: "member-1",
    });
    expect(mocks.logAudit).toHaveBeenCalled();
  });

  it("#4300: the pay step answers the superseded body (with its credit election) when the settle refuses the capture - never alreadyPaid, no invoice", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 12500,
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      payment: { id: "pay-1", stripePaymentIntentId: "pi_raced", status: "PROCESSING" },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_raced", amount: 12500, payment_method: "pm_123", status: "succeeded" });
    mocks.markBookingPaymentSucceeded.mockResolvedValueOnce({ outcome: "superseded_capture", bookingId: "booking-1", bumpedBookingIds: [] });

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data).toEqual({ ...SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY, creditElection: null });
    expect(data).not.toHaveProperty("alreadyPaid");
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
  });

  it("#4300: confirm with an intent the booking no longer points at, but its own and captured and superseded, answers the refunding body", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_fresh",
      status: "PENDING",
      booking: { memberId: "member-1", finalPriceCents: 12500, status: "PAYMENT_PENDING" },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_stale", amount: 12500, payment_method: "pm_123", status: "succeeded", metadata: { bookingId: "booking-1" } });
    mockPrisma.paymentRecoveryOperation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "op-superseded-refund" });
    const request = () =>
      confirmPaymentRoute(
        new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_stale" }),
          headers: { "Content-Type": "application/json" },
        }),
        { params: Promise.resolve({ id: "booking-1" }) },
      );

    const res = await request();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY);
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();

    // Another booking's intent is never looked into: a plain 400, as before -
    // even though a superseded row would claim it, so only the metadata guard
    // stands between this and the refunding body.
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_stale", amount: 12500, status: "succeeded", metadata: { bookingId: "booking-2" } });
    mockPrisma.paymentRecoveryOperation.findFirst.mockReset().mockResolvedValue({ id: "op-superseded-refund" });
    try {
      const other = await request();
      expect(other.status).toBe(400);
    } finally {
      mockPrisma.paymentRecoveryOperation.findFirst.mockReset().mockResolvedValue(null);
    }
  });

  it("#4300: answers the superseded body when the settle's own check (under lock(1)) refuses the capture", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_raced",
      status: "PROCESSING",
      booking: { memberId: "member-1", finalPriceCents: 12500, status: "PAYMENT_PENDING" },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_raced", amount: 12500, payment_method: "pm_123", status: "succeeded" });
    mocks.markBookingPaymentSucceeded.mockResolvedValueOnce({ outcome: "superseded_capture", bookingId: "booking-1", bumpedBookingIds: [] });

    const res = await confirmPaymentRoute(
      new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
        method: "POST",
        body: JSON.stringify({ paymentIntentId: "pi_raced" }),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY);
    expect(mocks.sendBookingConfirmedEmail).not.toHaveBeenCalled();
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`): an edit can park the booking while the card is
  // being charged. The member's own page records what was taken, as the webhook does.
  it.each([
    { adminReviewStatus: "PENDING", status: 200, recorded: 1 },
    { adminReviewStatus: "REJECTED", status: 400, recorded: 0 },
  ])("a payment taken on a booking parked with its review $adminReviewStatus answers $status", async ({ adminReviewStatus, status, recorded }) => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_parked",
      status: "PROCESSING",
      booking: { memberId: "member-1", finalPriceCents: 12500, status: "AWAITING_REVIEW", hasNonMembers: false, adminReviewStatus },
    });
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_parked", amount: 12500, payment_method: "pm_123", status: "succeeded" });

    const res = await confirmPaymentRoute(
      new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
        method: "POST",
        body: JSON.stringify({ paymentIntentId: "pi_parked" }),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(res.status).toBe(status);
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledTimes(recorded);
    expect(mockGetPaymentIntent).toHaveBeenCalledTimes(recorded);
  });

  it("#4300: refuses to settle with an intent the superseded machinery is refunding, and says so", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_superseded",
      status: "PROCESSING",
      booking: { memberId: "member-1", finalPriceCents: 12500, status: "PAYMENT_PENDING" },
    });
    // The price came back to the old intent's amount, so only the check stops it.
    mockGetPaymentIntent.mockResolvedValue({ id: "pi_superseded", amount: 12500, payment_method: "pm_123", status: "succeeded" });
    // Its cancel row already handed the capture off; its refund row still owns it.
    mockPrisma.paymentRecoveryOperation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "op-superseded-refund" });

    const res = await confirmPaymentRoute(
      new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
        method: "POST",
        body: JSON.stringify({ paymentIntentId: "pi_superseded" }),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY);
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });
});

// Issue #772: the synchronous confirm-payment route must send the booking
// confirmation email when the webhook never arrives, but only once across both
// paths. The send is gated on a fresh "paid" reconciliation outcome; an
// "already_paid" outcome means the other path already reconciled and emailed.
describe("confirm-payment route: booking confirmation email (issue #772)", () => {
  function setupConfirmPayment() {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_success",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
        hasNonMembers: false,
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_success",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    // Post-reconciliation lookup used to build the confirmation email.
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      checkIn: new Date("2026-08-15"),
      checkOut: new Date("2026-08-17"),
      finalPriceCents: 12500,
      discountCents: 0,
      promoAdjustmentCents: 0,
      member: { email: "member@example.com", firstName: "Test" },
      guests: [{ id: "g1" }, { id: "g2" }],
      promoRedemption: null,
    });
  }

  function makeRequest() {
    return new NextRequest(
      "http://localhost/api/bookings/booking-1/confirm-payment",
      {
        method: "POST",
        body: JSON.stringify({ paymentIntentId: "pi_success" }),
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  it.each([
    ["full", "cancelled_refunded", 12500],
    ["partial", "cancelled_refunded", 9000],
    ["empty", "cancelled_refund_failed", 0],
    ["failed", "cancelled_refund_failed", 9000],
  ] as const)("returns capacity-cancellation facts after confirmation: %s (#4178)", async (_label, outcome, plannedRefundCents) => {
    setupConfirmPayment();
    const capacityRefund = { chargedAmountCents: 12500, plannedRefundCents };
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome, bookingId: "booking-1", bumpedBookingIds: [], capacityRefund, refundError: "private provider detail" });
    const response = await confirmPaymentRoute(makeRequest(), { params: Promise.resolve({ id: "booking-1" }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Payment succeeded, but lodge capacity is no longer available for this booking.",
      status: "CANCELLED", refunded: outcome === "cancelled_refunded", capacityRefund,
    });
    expect(confirmation.deliver).not.toHaveBeenCalled();
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
  });

  // #5433 PR 3: a fresh "paid" settle hands back the owed marker it committed; the
  // route delivers it once, after it queues the invoice. What the email says is
  // the renderer's (paid-booking-confirmation-email.test.ts).
  it("sends exactly one confirmation email on a fresh paid outcome", async () => {
    setupConfirmPayment();
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
      paidConfirmation: confirmation.marker,
    });

    const res = await confirmPaymentRoute(makeRequest(), {
      params: Promise.resolve({ id: "booking-1" }),
    });

    expect(res.status).toBe(200);
    expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ owesPaidConfirmation: true }));
    expect(confirmation.deliver).toHaveBeenCalledTimes(1);
    expect(confirmation.deliver).toHaveBeenCalledWith(confirmation.marker, CLUB_FORMAT_TEST, "confirm-payment");
    expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    // #5433 round 1: the invoice is queued first, so a stop during the delivery never leaves a paid booking with no queued invoice.
    expect(confirmation.deliver.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.queueXeroInvoiceForPaidBooking.mock.invocationCallOrder[0]!);
  });

  it("#5433 PR 4, round 2: a fresh paid outcome whose marker could not be keyed sends the confirmation unkeyed, as before #5433", async () => {
    setupConfirmPayment();
    mocks.markBookingPaymentSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: null });

    const res = await confirmPaymentRoute(makeRequest(), { params: Promise.resolve({ id: "booking-1" }) });

    expect(res.status).toBe(200);
    expect(confirmation.deliver).not.toHaveBeenCalled();
    expect(confirmation.sendUnrecorded).toHaveBeenCalledWith("booking-1", CLUB_FORMAT_TEST, "confirm-payment");
  });

  it("does not send when the webhook already reconciled (already_paid)", async () => {
    setupConfirmPayment();
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "already_paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
    });

    const res = await confirmPaymentRoute(makeRequest(), {
      params: Promise.resolve({ id: "booking-1" }),
    });

    expect(res.status).toBe(200);
    expect(confirmation.deliver).not.toHaveBeenCalled();
  });

  it("sends exactly once when both paths run: the first wins, the second is a no-op", async () => {
    setupConfirmPayment();

    // First caller wins the advisory-locked transition and gets "paid", with the marker its settle committed.
    mocks.markBookingPaymentSucceeded.mockResolvedValueOnce({
      outcome: "paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
      paidConfirmation: confirmation.marker,
    });
    // Second caller (e.g. webhook arriving after the sync confirm) sees the
    // booking already PAID and gets "already_paid".
    mocks.markBookingPaymentSucceeded.mockResolvedValueOnce({
      outcome: "already_paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
    });

    await confirmPaymentRoute(makeRequest(), {
      params: Promise.resolve({ id: "booking-1" }),
    });
    await confirmPaymentRoute(makeRequest(), {
      params: Promise.resolve({ id: "booking-1" }),
    });

    expect(confirmation.deliver).toHaveBeenCalledTimes(1);
  });

  // #5433 round 1: the delivery never throws (a send that fails is logged inside it and
  // stays owed for the sweep), so the route answers success once it has handed it over.
  it("answers success once the confirmation is handed to its owed notice", async () => {
    setupConfirmPayment();
    mocks.markBookingPaymentSucceeded.mockResolvedValue({
      outcome: "paid",
      bookingId: "booking-1",
      bumpedBookingIds: [],
      paidConfirmation: confirmation.marker,
    });
    confirmation.deliver.mockResolvedValueOnce(undefined);

    const res = await confirmPaymentRoute(makeRequest(), {
      params: Promise.resolve({ id: "booking-1" }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true });
    expect(confirmation.deliver).toHaveBeenCalledWith(confirmation.marker, CLUB_FORMAT_TEST, "confirm-payment");
  });
});

// F31 (#1888): the generic fallback catch on money routes must never echo an
// unexpected error's message (Prisma constraint names, connection-string
// fragments, ...) back to the client. The raw error stays in the pino log
// only; intentional user-facing messages (typed/domain branches) are
// unchanged.
describe("generic-catch error-message leak (F31 #1888)", () => {
  it("confirm-payment returns a fixed recovery 409 after a succeeded Stripe payment hits participant contention", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_hosting_retry",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_hosting_retry",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await confirmPaymentRoute(
      new NextRequest(
        "http://localhost/api/bookings/booking-1/confirm-payment",
        {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_hosting_retry" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      paymentReceived: true,
      finalisationPending: true,
    });
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
  });

  it("confirm-payment does not invent payment receipt when participant contention occurs before Stripe success is observed", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_hosting_retry",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await confirmPaymentRoute(
      new NextRequest(
        "http://localhost/api/bookings/booking-1/confirm-payment",
        {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_hosting_retry" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
    });
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("confirm-payment returns fixed status-unconfirmed recovery after an unexpected post-capture reconciliation error", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_success",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_success",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(
      new Error(
        'insert or update on table "Payment" violates foreign key constraint "Payment_secret_col_fkey"'
      )
    );

    const req = new NextRequest(
      "http://localhost/api/bookings/booking-1/confirm-payment",
      {
        method: "POST",
        body: JSON.stringify({ paymentIntentId: "pi_success" }),
        headers: { "Content-Type": "application/json" },
      }
    );
    const res = await confirmPaymentRoute(req, {
      params: Promise.resolve({ id: "booking-1" }),
    });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
    expect(JSON.stringify(body)).not.toContain("secret_col");
    // The raw error is still logged for operators.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      "Failed to confirm primary booking payment"
    );
  });

  it.each(["REFUNDED", "PARTIALLY_REFUNDED"])(
    "confirm-payment reports a locally proven %s intent as refunded, not newly received",
    async (status) => {
      mockPrisma.payment.findUnique.mockResolvedValue({
        id: "payment-1",
        stripePaymentIntentId: "pi_refunded",
        status: "PROCESSING",
        booking: {
          memberId: "member-1",
          finalPriceCents: 12500,
          status: "CONFIRMED",
          hasNonMembers: false,
        },
      });
      mockGetPaymentIntent.mockResolvedValue({
        id: "pi_refunded",
        amount: 12500,
        payment_method: "pm_old",
        status: "succeeded",
      });
      mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({ status });

      const response = await confirmPaymentRoute(
        new NextRequest(
          "http://localhost/api/bookings/booking-1/confirm-payment",
          {
            method: "POST",
            body: JSON.stringify({ paymentIntentId: "pi_refunded" }),
            headers: { "Content-Type": "application/json" },
          },
        ),
        { params: Promise.resolve({ id: "booking-1" }) },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(
        REFUNDED_CARD_TRANSACTION_REPAYMENT_REQUIRED_BODY,
      );
      expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
      expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
    },
  );

  it("confirm-payment does not claim receipt when local refund classification fails", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_unknown",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
        hasNonMembers: false,
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_unknown",
      amount: 12500,
      payment_method: "pm_old",
      status: "succeeded",
    });
    mocks.findPaymentTransactionByIntentId.mockRejectedValueOnce(
      new Error("private ledger detail"),
    );

    const response = await confirmPaymentRoute(
      new NextRequest(
        "http://localhost/api/bookings/booking-1/confirm-payment",
        {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_unknown" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ id: "booking-1" }) },
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY);
    expect(body).not.toHaveProperty("paymentReceived");
    expect(JSON.stringify(body)).not.toContain("private ledger detail");
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("confirm-payment preserves the captured-payment fact when the booking amount drifted", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_amount_drift",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_amount_drift",
      amount: 12000,
      payment_method: "pm_private",
      status: "succeeded",
    });

    const response = await confirmPaymentRoute(
      new NextRequest(
        "http://localhost/api/bookings/booking-1/confirm-payment",
        {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_amount_drift" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ id: "booking-1" }) },
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
    expect(JSON.stringify(body)).not.toContain("pi_amount_drift");
    expect(JSON.stringify(body)).not.toContain("pm_private");
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
    expect(mocks.queueXeroInvoiceForPaidBooking).not.toHaveBeenCalled();
  });

  it("confirm-payment: an unexpected pre-capture provider error stays on the fixed generic response", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_unconfirmed",
      status: "PROCESSING",
      booking: {
        memberId: "member-1",
        finalPriceCents: 12500,
        status: "CONFIRMED",
      },
    });
    mockGetPaymentIntent.mockRejectedValue(
      new Error("Stripe provider detail must remain private"),
    );

    const response = await confirmPaymentRoute(
      new NextRequest(
        "http://localhost/api/bookings/booking-1/confirm-payment",
        {
          method: "POST",
          body: JSON.stringify({ paymentIntentId: "pi_unconfirmed" }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Failed to confirm payment",
    });
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("create-payment-intent: unexpected infrastructure error returns the fixed generic message, not the raw error", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: null,
    });
    mockFindOrCreateCustomer.mockRejectedValue(
      new Error(
        'connection to server at "10.1.2.3", port 5432 failed: password authentication failed for user "app_rw"'
      )
    );

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });
    const res = await createPaymentIntentRoute(req);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "Failed to create payment intent" });
    expect(JSON.stringify(body)).not.toContain("app_rw");
    expect(JSON.stringify(body)).not.toContain("10.1.2.3");
  });

  it("create-payment-intent: the intentional DRAFT capacity-race message still reaches the client at 409", async () => {
    // Outer route read: a DRAFT booking owned by the caller.
    mockPrisma.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      memberId: "member-1",
      status: "DRAFT",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      lodgeId: "lodge-1",
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: null,
    });
    // In-transaction re-read: still DRAFT, but the beds are gone.
    mockPrisma.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      status: "DRAFT",
      checkIn: new Date("2026-08-15"),
      checkOut: new Date("2026-08-17"),
      guests: [],
    });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => fn(mockPrisma)
    );
    mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: false });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });
    const res = await createPaymentIntentRoute(req);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      ...PAYMENT_NO_BEDS_BODY,
    });
  });

  // `INV-HOST-058`: the beds are free here, so the children's nights alone refuse it.
  it("create-payment-intent: a draft with a child's night and no adult is refused with the nights, before credit or Stripe", async () => {
    const draft = {
      id: "booking-1", memberId: "member-1", status: "DRAFT", hasNonMembers: false, organiserSettled: false, finalPriceCents: 12500,
      creditElectionCents: 1000, lodgeId: "lodge-1", parentBookingId: null, requiresAdminReview: false, adminReviewStatus: null,
      checkIn: new Date("2026-08-15"), checkOut: new Date("2026-08-17"), payment: null,
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      guests: [
        { id: "adult", firstName: "Dad", lastName: "Test", ageTier: "ADULT", consentStatus: null, stayStart: new Date("2026-08-15"), stayEnd: new Date("2026-08-16"), nights: [] },
        { id: "child", firstName: "Kid", lastName: "Test", ageTier: "CHILD", consentStatus: null, stayStart: new Date("2026-08-15"), stayEnd: new Date("2026-08-17"), nights: [] },
      ],
    };
    mockPrisma.booking.findUnique.mockResolvedValue(draft);
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => fn(mockPrisma));
    mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true });
    mockPrisma.booking.updateMany.mockClear();

    const res = await createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST", body: JSON.stringify({ bookingId: "booking-1" }), headers: { "Content-Type": "application/json" },
    }));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
      adultSupervision: { nights: ["2026-08-16"], children: [{ name: "Kid Test", nights: ["2026-08-16"] }] },
    });
    expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
    expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`): a booking whose review is still open takes no new money.
  describe("a booking left payable with its review open", () => {
    const REVIEW_MESSAGE = "An officer needs to look at this booking before it can be paid. No money was taken.";
    const REVIEW_REFUSAL = { code: "OPEN_REVIEW_BLOCKS_PAYMENT", error: REVIEW_MESSAGE };
    const underReview = (overrides: Record<string, unknown> = {}) => ({
      id: "booking-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      hasNonMembers: true,
      organiserSettled: false,
      finalPriceCents: 12500,
      lodgeId: "lodge-1",
      creditElectionCents: null,
      requiresAdminReview: true,
      adminReviewStatus: "PENDING",
      checkIn: new Date("2026-08-15"),
      checkOut: new Date("2026-08-17"),
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" },
      guests: [],
      payment: null,
      ...overrides,
    });
    const press = async () => {
      const res = await createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST", body: JSON.stringify({ bookingId: "booking-1" }), headers: { "Content-Type": "application/json" },
      }));
      return { status: res.status, body: await res.json() };
    };

    it("is refused before Stripe is asked for a customer or a card payment", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(underReview());
      expect(await press()).toEqual({ status: 409, body: { ...REVIEW_REFUSAL, creditElection: null } });
      expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
      expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
    });

    it.each([
      ["requires_payment_method", 12500, REVIEW_REFUSAL],
      ["requires_payment_method", 9900, REVIEW_REFUSAL],
      ["processing", 12500, PAYMENT_PROCESSING_BODY],
    ])("answers for its earlier card payment (%s, %i) without handing it out or replacing it", async (status, amount, answer) => {
      mockPrisma.booking.findUnique.mockResolvedValue(underReview({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: "PENDING" } }));
      mockGetPaymentIntent.mockResolvedValue({ id: "pi_old", client_secret: "cs_old", currency: "nzd", status, amount });
      expect(await press()).toEqual({ status: 409, body: { ...answer, creditElection: null } });
      expect(mockPrisma.paymentTransaction.updateMany).not.toHaveBeenCalled();
      expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
    });

    it("still records an earlier card payment that went through", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(underReview({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: "PENDING" } }));
      mockGetPaymentIntent.mockResolvedValue({ id: "pi_old", client_secret: "cs_old", currency: "nzd", status: "succeeded", amount: 12500, payment_method: null });
      expect(await press()).toMatchObject({ status: 200, body: { alreadyPaid: true } });
      expect(mocks.markBookingPaymentSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_old" }));
    });

    it.each([
      ["a draft", { status: "DRAFT", hasNonMembers: false }],
      ["a booking with stored credit still to spend", { creditElectionCents: 4000 }],
    ])("refuses %s on the read under the lock, before any write", async (_which, fields) => {
      mockPrisma.booking.findUnique
        .mockResolvedValueOnce(underReview({ ...fields, requiresAdminReview: false, adminReviewStatus: null }))
        .mockResolvedValueOnce(underReview(fields));
      mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => fn(mockPrisma));
      expect(await press()).toEqual({ status: 409, body: REVIEW_REFUSAL });
      expect(mocks.checkCapacityForGuestRanges).not.toHaveBeenCalled();
      expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
    });

    it("drops a card payment made while the review was being opened", async () => {
      mockPrisma.booking.findUnique.mockResolvedValue(underReview({ requiresAdminReview: false, adminReviewStatus: null }));
      // It opens as the card payment is made, after the check that offered it.
      let opened = false;
      mockStripeCreatePaymentIntent.mockImplementation(async () => {
        opened = true;
        return { id: "pi_new", client_secret: "cs_new", amount: 12500 };
      });
      mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(),
          payment: { findUnique: vi.fn().mockResolvedValue(null), upsert: mockPrisma.payment.upsert },
          booking: { findUnique: vi.fn(async () => (opened ? underReview() : underReview({ requiresAdminReview: false, adminReviewStatus: null }))) },
        }));
      const { status, body } = await press();
      expect(opened).toBe(true);
      expect(status).toBe(409);
      expect(body.clientSecret).toBeUndefined();
      expect(mockPrisma.payment.upsert).not.toHaveBeenCalled();
    });
  });

  // ALP-1378 (`INV-LOCKOUT-042`): the pay step offers a card payment only to a
  // booking the lodge has beds for. The same cases on real rows are in
  // held-booking-pays-when-overbooked.realdb.test.ts.
  describe("a card payment on a full lodge", () => {
    const SET = new Date("2026-06-01T00:00:00.000Z");
    const NO_BEDS = { status: 409, body: PAYMENT_NO_BEDS_BODY };
    const CONFLICT = { status: 409, body: { error: "This booking is no longer payable. Reload the booking and try again." } };
    const unpaid = (overrides: Record<string, unknown> = {}) => ({
      id: "booking-1", memberId: "member-1", status: "PAYMENT_PENDING", hasNonMembers: true, organiserSettled: false,
      finalPriceCents: 12500, lodgeId: "lodge-1", creditElectionCents: null, capacityOverriddenAt: null, adminCapacityHoldAt: null,
      originBookingRequest: null, checkIn: new Date("2026-08-15"), checkOut: new Date("2026-08-17"),
      member: { id: "member-1", email: "member@example.com", firstName: "Test", lastName: "Member" }, guests: [], payment: null,
      ...overrides,
    });
    /** What the check reads under the lock. */
    const underLock = vi.fn();
    let inTransaction = false;
    const withPayment = (status: string) => {
      mockPrisma.booking.findUnique.mockResolvedValue(unpaid({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: "PENDING" } }));
      mockGetPaymentIntent.mockResolvedValue({ id: "pi_old", client_secret: "cs_old", currency: "nzd", status, amount: 12500, payment_method: null });
    };
    /** Each way a card payment comes to be offered. */
    const OFFERS: Record<string, () => void> = {
      "a first payment": () => { mockPrisma.booking.findUnique.mockResolvedValue(unpaid()); },
      "one already started": () => withPayment("requires_payment_method"),
      "a new one after a refund": () => {
        withPayment("succeeded");
        mocks.findPaymentTransactionByIntentId.mockResolvedValueOnce({ status: "REFUNDED" });
      },
    };
    const press = async () => {
      const res = await createPaymentIntentRoute(new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST", body: JSON.stringify({ bookingId: "booking-1" }), headers: { "Content-Type": "application/json" },
      }));
      return { status: res.status, body: await res.json() };
    };
    const nothingOffered = () => {
      expect(mockFindOrCreateCustomer).not.toHaveBeenCalled();
      expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
      expect(cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
      expect(mockPrisma.paymentTransaction.updateMany).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      inTransaction = false;
      underLock.mockReset().mockResolvedValue(unpaid());
      mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: false, nightDetails: [] });
      const outside = <T,>(value: T) => async () => {
        expect(inTransaction).toBe(false);
        return value;
      };
      mockFindOrCreateCustomer.mockImplementation(outside({ id: "cus_123" }));
      mockStripeCreatePaymentIntent.mockImplementation(outside({ id: "pi_new", client_secret: "cs_new", amount: 12500 }));
      mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
        inTransaction = true;
        try {
          return await fn({ ...mockPrisma, booking: { ...mockPrisma.booking, findUnique: underLock }, payment: { ...mockPrisma.payment, findUnique: vi.fn().mockResolvedValue(null) } });
        } finally {
          inTransaction = false;
        }
      });
    });

    describe.each(Object.keys(OFFERS))("%s", (which) => {
      beforeEach(() => OFFERS[which]!());

      it("is refused when the booking holds no beds, and nothing is made, cancelled or written", async () => {
        expect(await press()).toEqual(NO_BEDS);
        nothingOffered();
      });

      it.each([
        ["cancelled", () => unpaid({ status: "CANCELLED" })],
        ["gone", () => null],
      ])("is refused when the booking read under the lock is %s", async (_what, booking) => {
        underLock.mockResolvedValue(booking());
        expect(await press()).toEqual(CONFLICT);
        nothingOffered();
      });

      it("is refused when a review opened just before", async () => {
        underLock.mockResolvedValue(unpaid({ requiresAdminReview: true, adminReviewStatus: "PENDING" }));
        expect(await press()).toMatchObject({ status: 409, body: { code: "OPEN_REVIEW_BLOCKS_PAYMENT" } });
        nothingOffered();
      });

      it.each([
        ["an officer holds its beds", { adminCapacityHoldAt: SET }],
        ["an officer let it in over capacity", { capacityOverriddenAt: SET }],
      ])("is offered when %s", async (_why, right) => {
        underLock.mockResolvedValue(unpaid(right));
        expect(await press()).toMatchObject({ status: 200, body: { clientSecret: which === "one already started" ? "cs_old" : "cs_new" } });
      });
    });

    it("says an earlier payment is going back as well, when a later change replaced it", async () => {
      withPayment("succeeded");
      // Its cancel row already handed the capture off; its refund row owns it.
      mockPrisma.paymentRecoveryOperation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "op-superseded-refund" });
      try {
        expect(await press()).toEqual({ status: 409, body: PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY });
        nothingOffered();
      } finally {
        mockPrisma.paymentRecoveryOperation.findFirst.mockReset().mockResolvedValue(null);
      }
    });

    describe("a hold with no non-members left, whose earlier payment a later change replaced (`INV-HOST-058`)", () => {
      const kid = { id: "child", firstName: "Kid", lastName: "Test", ageTier: "CHILD", consentStatus: null, stayStart: new Date("2026-08-15"), stayEnd: new Date("2026-08-17"), nights: [] };
      const hold = (overrides: Record<string, unknown> = {}) =>
        unpaid({ status: "PENDING", hasNonMembers: false, parentBookingId: null, requiresAdminReview: false, adminReviewStatus: null, guests: [kid], ...overrides });
      const pressHold = async (underTheLock: ReturnType<typeof unpaid>, goingBack: boolean) => {
        mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true, nightDetails: [] });
        if (goingBack) {
          withPayment("succeeded");
          mockPrisma.paymentRecoveryOperation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "op-superseded-refund" });
        }
        mockPrisma.booking.findUnique.mockResolvedValue(hold(goingBack ? { payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: "PENDING" } } : {}));
        underLock.mockResolvedValue(underTheLock);
        try {
          return await press();
        } finally {
          mockPrisma.paymentRecoveryOperation.findFirst.mockReset().mockResolvedValue(null);
        }
      };

      it("is asked about the nights, and told the payment is going back", async () => {
        const plain = await pressHold(hold(), false);
        expect(plain).toMatchObject({ status: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED" } });
        expect(plain.body).not.toHaveProperty("previousPaymentRefunding");
        const told = await pressHold(hold(), true);
        expect(told).toEqual({ status: 409, body: { ...plain.body, error: `${plain.body.error} ${EARLIER_PAYMENT_GOING_BACK}`, previousPaymentRefunding: true } });
        nothingOffered();
      });

      it.each(["PENDING", "PAYMENT_PENDING"])("with a review opened just before, says the payment is going back and never that no money was taken (%s)", async (status) => {
        const reviewed = hold({ status, requiresAdminReview: true, adminReviewStatus: "PENDING" });
        expect(await pressHold(reviewed, false)).toMatchObject({ status: 409, body: { code: "OPEN_REVIEW_BLOCKS_PAYMENT" } });
        expect(await pressHold(reviewed, true)).toEqual({ status: 409, body: SUPERSEDED_PAYMENT_PROCESSING_BODY });
        nothingOffered();
      });
    });

    it("tells a draft there are no beds without saying it is saved", async () => {
      const draft = unpaid({ status: "DRAFT", hasNonMembers: false });
      mockPrisma.booking.findUnique.mockResolvedValue(draft);
      underLock.mockResolvedValue(draft);
      const refused = await press();
      expect(refused).toEqual(NO_BEDS);
      expect(refused.body.error).not.toMatch(/saved|nothing was charged/i);
    });

    it("hands back a payment the bank is processing without counting beds", async () => {
      withPayment("processing");
      expect(await press()).toMatchObject({ status: 200, body: { paymentIntentId: "pi_old" } });
      expect(mocks.checkCapacityForGuestRanges).not.toHaveBeenCalled();
    });

    it("records a payment that went through without counting beds", async () => {
      withPayment("succeeded");
      expect(await press()).toMatchObject({ status: 200, body: { alreadyPaid: true } });
      expect(mocks.checkCapacityForGuestRanges).not.toHaveBeenCalled();
    });

    it("counts a draft's beds once, as it leaves draft", async () => {
      const draft = unpaid({ status: "DRAFT", hasNonMembers: false });
      mockPrisma.booking.findUnique.mockResolvedValue(draft);
      underLock.mockResolvedValueOnce(draft).mockResolvedValue(unpaid());
      mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true });
      expect(await press()).toMatchObject({ status: 200, body: { clientSecret: "cs_new" } });
      expect(mocks.checkCapacityForGuestRanges).toHaveBeenCalledTimes(1);
    });
  });

  // #2820 — the DRAFT arm's unconfigured-provider contract, pinned here because
  // an E2E now depends on it. `e2e/locked-out-pickup-and-pay.spec.ts` runs its
  // pay step in BOTH provider modes, and the required `Playwright E2E` check on
  // a FORK's pull request always runs without the repository's Stripe secrets —
  // so on every fork run that spec asserts exactly this pairing: a priced DRAFT
  // whose provider call fails answers 500 with the fixed generic body, AND the
  // status-guarded DRAFT -> PAYMENT_PENDING move has already COMMITTED, because
  // the pay transaction closes before the first Stripe call (the transaction at
  // route L209-393; `findOrCreateCustomer` at L663, one call before the mint at
  // L679). Mapping the unconfigured-provider error to a different status, or
  // reordering a provider call ahead of the pay transaction, must fail HERE
  // first — with a readable diagnosis — instead of turning fork CI red inside a
  // browser journey.
  it("create-payment-intent: an unconfigured provider fails a priced DRAFT generically, after the PAYMENT_PENDING transition has committed (#2820)", async () => {
    // Outer route read: a priced DRAFT owned by the caller, carrying no credit
    // election, no Payment row and no intent pointer — the shape of the
    // on-behalf draft the E2E's locked-out member picks up and pays.
    mockPrisma.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      memberId: "member-1",
      status: "DRAFT",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      creditElectionCents: null,
      lodgeId: "lodge-1",
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment: null,
    });
    // In-transaction re-read under the two-tier locks: still DRAFT, no pending
    // review, and the beds are there.
    mockPrisma.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      status: "DRAFT",
      checkIn: new Date("2026-08-15"),
      checkOut: new Date("2026-08-17"),
      finalPriceCents: 12500,
      requiresAdminReview: false,
      guests: [],
    });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => fn(mockPrisma)
    );
    mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true });
    // The real `getStripe()` throw when the credential store resolves no secret
    // key (src/lib/stripe.ts) — surfacing at the route's FIRST provider call,
    // the customer lookup that precedes the intent mint.
    mockFindOrCreateCustomer.mockRejectedValue(
      new Error("Stripe secret key is not configured"),
    );

    const res = await createPaymentIntentRoute(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "booking-1" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "Failed to create payment intent" });
    // The provider's own words never reach the client (#1888).
    expect(JSON.stringify(body)).not.toContain("Stripe secret key");

    // And the member WAS admitted before that failure: the status-guarded
    // transition ran, and it ran ahead of the provider call.
    expect(mockPrisma.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "booking-1", status: "DRAFT" }),
        data: expect.objectContaining({ status: "PAYMENT_PENDING" }),
      }),
    );
    expect(
      mockPrisma.booking.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(mockFindOrCreateCustomer.mock.invocationCallOrder[0]);
    // The mint is never reached — the customer lookup fails one call earlier.
    expect(mockStripeCreatePaymentIntent).not.toHaveBeenCalled();
  });
});

// INV-LOCK-006: a lock(1) transaction that runs out of its budget (P2028) or
// loses a write conflict (P2034) is a retryable 503 before any capture is seen,
// and never displaces the captured-payment recovery answer after one.
describe("lock(1) transaction contention (INV-LOCK-006)", () => {
  function contention(code: "P2028" | "P2034" | "P2002") {
    return new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "test" });
  }
  const CONTENDED_BODY = {
    error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
    code: TRANSACTION_CONTENDED_CODE,
  };
  function payableBooking(payment: { stripePaymentIntentId: string; status: string } | null) {
    return {
      id: "booking-1",
      memberId: "member-1",
      status: "CONFIRMED",
      hasNonMembers: false,
      organiserSettled: false,
      finalPriceCents: 12500,
      member: {
        id: "member-1",
        email: "member@example.com",
        firstName: "Test",
        lastName: "Member",
      },
      guests: [],
      payment,
    };
  }
  function createRequest() {
    return new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "booking-1" }),
      headers: { "Content-Type": "application/json" },
    });
  }
  function confirmRequest(paymentIntentId: string) {
    return new NextRequest("http://localhost/api/bookings/booking-1/confirm-payment", {
      method: "POST",
      body: JSON.stringify({ paymentIntentId }),
      headers: { "Content-Type": "application/json" },
    });
  }

  it.each(["P2028", "P2034"] as const)(
    "create-payment-intent maps %s before any capture to a retryable 503",
    async (code) => {
      mockPrisma.booking.findUnique.mockResolvedValue(payableBooking(null));
      mockStripeCreatePaymentIntent.mockResolvedValue({
        id: "pi_new",
        client_secret: "secret_new",
        amount: 12500,
        status: "requires_payment_method",
      });
      mockPrisma.$transaction.mockRejectedValue(contention(code));

      const response = await createPaymentIntentRoute(createRequest());

      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("2");
      await expect(response.json()).resolves.toEqual(CONTENDED_BODY);
    },
  );

  it("create-payment-intent keeps the generic 500 for an unrelated Prisma error", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue(payableBooking(null));
    mockFindOrCreateCustomer.mockRejectedValue(contention("P2002"));

    const response = await createPaymentIntentRoute(createRequest());

    expect(response.status).toBe(500);
    expect(response.headers.get("Retry-After")).toBeNull();
  });

  it("create-payment-intent keeps the payment-received recovery when settling a capture contends", async () => {
    mockPrisma.booking.findUnique.mockResolvedValue(
      payableBooking({ stripePaymentIntentId: "pi_captured", status: "PROCESSING" }),
    );
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_captured",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(contention("P2028"));

    const response = await createPaymentIntentRoute(createRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
  });

  // Every confirm-payment lock(1) write runs once Stripe reports success, so
  // its recovery answers win over the 503.
  it.each(["P2028", "P2034"] as const)(
    "confirm-payment keeps the unconfirmed-card recovery when %s hits the capture classification",
    async (code) => {
      mockPrisma.payment.findUnique.mockResolvedValue({
        id: "payment-1",
        stripePaymentIntentId: "pi_classifying",
        status: "PROCESSING",
        booking: { memberId: "member-1", finalPriceCents: 12500, status: "CONFIRMED" },
      });
      mockGetPaymentIntent.mockResolvedValue({
        id: "pi_classifying",
        amount: 12500,
        payment_method: "pm_123",
        status: "succeeded",
      });
      mocks.findPaymentTransactionByIntentId.mockRejectedValueOnce(contention(code));

      const response = await confirmPaymentRoute(confirmRequest("pi_classifying"), {
        params: Promise.resolve({ id: "booking-1" }),
      });

      expect(response.status).toBe(409);
      expect(response.headers.get("Retry-After")).toBeNull();
      await expect(response.json()).resolves.toEqual(
        EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
      );
    },
  );

  it("confirm-payment keeps the payment-received recovery when settling a capture contends", async () => {
    mockPrisma.payment.findUnique.mockResolvedValue({
      id: "payment-1",
      stripePaymentIntentId: "pi_captured",
      status: "PROCESSING",
      booking: { memberId: "member-1", finalPriceCents: 12500, status: "CONFIRMED" },
    });
    mockGetPaymentIntent.mockResolvedValue({
      id: "pi_captured",
      amount: 12500,
      payment_method: "pm_123",
      status: "succeeded",
    });
    mocks.markBookingPaymentSucceeded.mockRejectedValue(contention("P2034"));

    const response = await confirmPaymentRoute(confirmRequest("pi_captured"), {
      params: Promise.resolve({ id: "booking-1" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY);
  });
});

// #5407 item 26: create-setup-intent reads its body inside a catch-all that
// logs and answers 500, and confirm-payment reads it with no handling at all,
// so a malformed body used to be a 500 on both. It is now the shared
// invalid-JSON 400, before any booking read or Stripe call.
describe("malformed body on the card routes (#5407)", () => {
  function requestWithBody(path: string, body: string) {
    return new NextRequest(`http://localhost${path}`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("create-setup-intent answers the shared 400 and reads no booking", async () => {
    const res = await createSetupIntentRoute(
      requestWithBody("/api/payments/create-setup-intent", MALFORMED_JSON_BODY),
    );

    await expectDefaultInvalidJsonAnswer(res);
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
    expect(mockStripeCreateSetupIntent).not.toHaveBeenCalled();
  });

  it("create-setup-intent keeps the schema answer for a body of the wrong shape", async () => {
    const res = await createSetupIntentRoute(
      requestWithBody("/api/payments/create-setup-intent", JSON.stringify({ bookingId: 7 })),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Invalid input" });
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
  });

  it("confirm-payment answers the shared 400 and reads no payment", async () => {
    const res = await confirmPaymentRoute(
      requestWithBody("/api/bookings/booking-1/confirm-payment", MALFORMED_JSON_BODY),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    await expectDefaultInvalidJsonAnswer(res);
    expect(mockPrisma.payment.findUnique).not.toHaveBeenCalled();
    expect(mockGetPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.markBookingPaymentSucceeded).not.toHaveBeenCalled();
  });

  it("confirm-payment keeps the schema answer for a body of the wrong shape", async () => {
    const res = await confirmPaymentRoute(
      requestWithBody("/api/bookings/booking-1/confirm-payment", JSON.stringify({})),
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Invalid input" });
    expect(mockPrisma.payment.findUnique).not.toHaveBeenCalled();
  });
});
