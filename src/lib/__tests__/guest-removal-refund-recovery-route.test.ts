import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPlanStripeRefundAllocation = vi.hoisted(() => vi.fn());

import type { EmailSendOutcome } from "@/lib/email/core";
import { NO_ADDITIONAL_ASK } from "@/lib/additional-payment-ask";
import { NextRequest } from "next/server";

// Issue #818 (wave 2): a Stripe refund failure after guest removal leaves a
// durable, admin-visible REFUND_BOOKING_MODIFICATION recovery operation owed
// instead of only logging "manual reconciliation required". #4992: the removal's
// transaction wrote that row before it committed (`ownCardRefund`), so the DELETE
// handler sends its frozen plan, closes the row when the refund is made, and
// never queues one after commit.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  transaction: vi.fn(),
  memberFindUnique: vi.fn(),
  removeBookingGuestInTransaction: vi.fn(),
  refundPaymentTransactions: vi.fn(),
  enqueueBookingModificationRefundRecovery: vi.fn(),
  markBookingModificationRefundRecoverySucceeded: vi.fn(),
  recoveryUpdateMany: vi.fn(),
  logAudit: vi.fn(),
  sendBookingModifiedEmail: vi.fn(),
  sendPaymentRequest: vi.fn(),
  queueXeroBookingEditSettlement: vi.fn(),
  recoveryFindUnique: vi.fn(),
  runPaymentRecoveryOperationNow: vi.fn(),
  alertPaymentRecoveryOfficers: vi.fn(),
  processWaitlistForDates: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    member: { findUnique: mocks.memberFindUnique },
    // #4057: the organiser child refund's debt, looked up and re-read after commit.
    // #4992: the own-card row's re-plan after a refusal or a partial failure.
    paymentRecoveryOperation: { findUnique: mocks.recoveryFindUnique, updateMany: mocks.recoveryUpdateMany },
  },
}));
vi.mock("@/lib/booking-guest-removal-service", () => ({
  removeBookingGuestInTransaction: mocks.removeBookingGuestInTransaction,
  BookingGuestRemovalError: class BookingGuestRemovalError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.status = status;
    }
  },
}));
vi.mock("@/lib/payment-transactions", () => ({
  PartialRefundError: class PartialRefundError extends Error {
    completedRefundCents = 0;
  },
  // #4872: the refund's plan is frozen under the Payment row before Stripe is asked.
  lockPaymentForRefundedTotal: vi.fn(async () => undefined),
  planStripeRefundAllocation: mockPlanStripeRefundAllocation,
  refundPaymentTransactions: mocks.refundPaymentTransactions,
}));
vi.mock("@/lib/payment-recovery", () => ({
  enqueueAdditionalPaymentIntentRecovery: vi.fn().mockResolvedValue({ id: "recovery_additional" }),
  enqueueBookingModificationRefundRecovery:
    mocks.enqueueBookingModificationRefundRecovery,
  markBookingModificationRefundRecoverySucceeded: mocks.markBookingModificationRefundRecoverySucceeded,
  runPaymentRecoveryOperationNow: mocks.runPaymentRecoveryOperationNow,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.logAudit }));
vi.mock("@/lib/payment-recovery-alert", () => ({ alertPaymentRecoveryOfficers: mocks.alertPaymentRecoveryOfficers }));
vi.mock("@/lib/email", () => ({ sendBookingModifiedEmail: mocks.sendBookingModifiedEmail }));
vi.mock("@/lib/email/booking-change-invoice", () => ({ sendBookingChangePaymentRequestEmail: mocks.sendPaymentRequest }));
vi.mock("@/lib/xero-booking-edit-settlement", () => ({
  queueXeroBookingEditSettlement: mocks.queueXeroBookingEditSettlement,
}));
vi.mock("@/lib/waitlist", () => ({ processWaitlistForDates: mocks.processWaitlistForDates }));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { DELETE } from "@/app/api/bookings/[id]/guests/[guestId]/route";
import { ORGANISER_REFUND_DEBT_STATES, primeOrganiserRefundDebt } from "./support/organiser-refund-debt-reread";
import {
  expectPrePersistedEditRefund,
  frozenOwnCardRefund,
  ownCardRefundPlan,
  OWN_CARD_REFUND_STATES,
  primeOwnCardRefund,
} from "./support/own-card-refund-outcome";

const params = Promise.resolve({ id: "b1", guestId: "g1" });

function makeRequest(body?: Record<string, unknown>) {
  return new NextRequest("https://example.test/api/bookings/b1/guests/g1", {
    method: "DELETE",
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

function makeResult(overrides: Record<string, unknown> = {}) {
  return {
    booking: {
      id: "b1",
      memberId: "m1",
      checkIn: new Date("2026-07-15"),
      checkOut: new Date("2026-07-17"),
      finalPriceCents: 8000,
      guests: [{ id: "g2" }],
    },
    removedGuest: { id: "g1", firstName: "Sam", lastName: "Lee" },
    otherHalvesBlocked: [],
    priceDiffCents: -2000,
    refundAmountCents: 2000,
    accountCreditAmountCents: 0,
    // Only the Stripe-refundable slice drives the refund + recovery path.
    pendingRefundAmountCents: 2000,
    additionalAmountCents: 0,
    // #3371: the minter's own parameter. A removal asks for nothing, and a zero
    // ask never mints - so it can retire nothing and carries nothing.
    additionalAsk: NO_ADDITIONAL_ASK,
    // #3954: this booking carries no unpaid ask, so the reduction retired none.
    unpaidAskOffsetCents: 0,
    retiredAdditionalAsks: [],
    settlementMethod: "card",
    policyRetainedAmountCents: 0,
    xeroRefundAmountCents: 0,
    hasSucceededPayment: true,
    hasIssuedXeroInvoice: false,
    paymentStatus: "PAID",
    paymentId: "pay_1",
    paymentCustomerId: null,
    memberId: "m1",
    memberEmail: "m@example.com",
    memberName: "Sam Lee",
    promoRemoved: false,
    choreWarnings: [],
    oldGuestCount: 2,
    bookingModificationId: "mod_1",
    zeroDollarAutoPaid: false,
    freeHold: { outcome: "not-free" },
    supersededPrimaryPaymentIntents: [],
    // #4992: the plan the removal's transaction froze on its pre-persisted row.
    ownCardRefund: { plan: [{ paymentTransactionId: "txn_refund", amountCents: 2000 }] },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPlanStripeRefundAllocation.mockImplementation(ownCardRefundPlan);
  mocks.auth.mockResolvedValue({ user: { id: "m1", role: "MEMBER", accessRoles: [{ role: "USER" }] } });
  mocks.requireActiveSessionUser.mockResolvedValue(null);
  mocks.transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb({
    $executeRaw: vi.fn(async () => 1),
    paymentRecoveryOperation: { findMany: vi.fn(async () => []), findUnique: mocks.recoveryFindUnique },
    payment: { findUnique: vi.fn(async () => null) },
    paymentTransaction: { findMany: vi.fn(async () => []) },
  }));
  mocks.memberFindUnique.mockResolvedValue({
    id: "m1",
    email: "m@example.com",
    firstName: "Pat",
  });
  mocks.queueXeroBookingEditSettlement.mockResolvedValue(undefined);
  mocks.sendBookingModifiedEmail.mockResolvedValue(undefined);
  mocks.enqueueBookingModificationRefundRecovery.mockResolvedValue(undefined);
  mocks.markBookingModificationRefundRecoverySucceeded.mockResolvedValue({ count: 1 });
  mocks.recoveryFindUnique.mockResolvedValue(null);
  mocks.recoveryUpdateMany.mockResolvedValue({ count: 1 });
});

describe("DELETE /api/bookings/[id]/guests/[guestId] refund recovery", () => {
  it("leaves the pre-persisted refund recovery owed when the Stripe refund fails", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult());
    mocks.refundPaymentTransactions.mockRejectedValue(new Error("stripe down"));

    const res = await DELETE(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.stripeRefundId).toBeNull();
    // The frozen plan, under the route's exact Stripe key prefix (#1152).
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_1",
        amountCents: 2000,
        allocation: [{ paymentTransactionId: "txn_refund", amountCents: 2000 }],
        idempotencyKeyPrefix: "guest_remove_refund_b1_mod_1",
      }),
    );
    expect(mocks.enqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.markBookingModificationRefundRecoverySucceeded).not.toHaveBeenCalled();
  });

  it("closes the pre-persisted row when the Stripe refund succeeds", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult());
    mocks.refundPaymentTransactions.mockResolvedValue({
      refunds: [{ refundId: "re_1", status: "succeeded" }],
    });

    const res = await DELETE(makeRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.stripeRefundId).toBe("re_1");
    expect(mocks.enqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.markBookingModificationRefundRecoverySucceeded).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: "payment_recovery_modification_refund_mod_1",
      sentPlan: [{ paymentTransactionId: "txn_refund", amountCents: 2000 }],
      // ALP-1006: Stripe's answers ride with the close, which marks each slice with the refund that made it.
      madeBy: [{ refundId: "re_1", status: "succeeded" }],
      store: expect.anything(),
    });
  });

  it("still returns success when the close also fails", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult());
    mocks.refundPaymentTransactions.mockResolvedValue({ refunds: [{ refundId: "re_1", status: "succeeded" }] });
    mocks.markBookingModificationRefundRecoverySucceeded.mockRejectedValue(new Error("db down"));

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.markBookingModificationRefundRecoverySucceeded).toHaveBeenCalled();
  });

  /** A removal that released a promotion, so the price rose $20, billed on the primary invoice raised now (#5288). */
  const releasedPromotion = () =>
    makeResult({
      booking: { ...makeResult().booking, payment: { source: "INTERNET_BANKING", reference: "REF-5288" } },
      priceDiffCents: 2000, refundAmountCents: 0, pendingRefundAmountCents: 0, additionalAmountCents: 2000,
      hasSucceededPayment: false, settlementMethod: null, primaryInvoiceBillsIncrease: true,
    });

  it("MUTATION (#5288): a released promotion billed on the new primary invoice asks the amount now due, with the payment reference", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(releasedPromotion());

    await DELETE(makeRequest(), { params });

    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        additionalAmountCents: 2000, additionalPaymentMethod: "INTERNET_BANKING", asksAmountNowDue: true, paymentReference: "REF-5288",
      }),
      expect.anything(),
    );
    expect(mocks.sendPaymentRequest).not.toHaveBeenCalled();
  });

  it("MUTATION (ALP-1069): an officer who removes that guest without emailing still has the member asked, once, for the amount now due", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "officer", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
    mocks.sendPaymentRequest.mockResolvedValue({ status: "queued", emailLogId: "log-1" } satisfies EmailSendOutcome);
    mocks.removeBookingGuestInTransaction.mockResolvedValue(releasedPromotion());

    expect((await DELETE(makeRequest({ notifyMember: false }), { params })).status).toBe(200);

    expect(mocks.sendBookingModifiedEmail).not.toHaveBeenCalled();
    expect(mocks.sendPaymentRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bookingId: "b1", amountCents: 2000, paymentReference: "REF-5288", idempotencyKey: "mod_1:2000", email: "m@example.com" }),
      expect.anything(),
    );
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(expect.objectContaining({ primaryInvoiceBillsIncrease: true }));
  });

  // ALP-1442: the owner has the email about the cancellation, and there is no changed booking to describe.
  it("MUTATION: sends no \"booking changed\" email, nor asks for a payment, when the removal cancelled the booking", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue({ ...makeResult(), pendingRefundAmountCents: 0, freeHold: { outcome: "cancelled", owed: [] } });
    expect((await DELETE(makeRequest(), { params })).status).toBe(200);
    expect(mocks.sendBookingModifiedEmail).not.toHaveBeenCalled();
  });

  it("does not refund or enqueue recovery when there is nothing to refund", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(
      makeResult({
        refundAmountCents: 0,
        pendingRefundAmountCents: 0,
        priceDiffCents: 0,
      }),
    );

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.enqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
  });
});

describe("DELETE guest removal answers each caller with what they may see (INV-LOCKOUT-066)", () => {
  const removedBy = async (id: string, role: string) => {
    mocks.auth.mockResolvedValue({ user: { id, role, accessRoles: [{ role }] } });
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult({ booking: { ...makeResult().booking, status: "PAID" } }));
    mocks.refundPaymentTransactions.mockResolvedValue({ refunds: [{ refundId: "re_1", status: "succeeded" }] });
    const res = await DELETE(makeRequest(), { params });
    expect(res.status).toBe(200);
    return res.json();
  };

  it.each([
    ["a guest who takes themself off", "guest-member", "USER"],
    ["a Booking Officer who is not a Full Admin", "officer-1", "ADMIN_BOOKINGS"],
  ])("MUTATION: tells %s which booking it was, and nothing else", async (_label, id, role) => {
    expect(await removedBy(id, role)).toEqual({ booking: { id: "b1", status: "PAID" } });
  });

  it.each([
    ["the owner", "m1", "USER"],
    ["a Full Admin acting for the owner", "admin-1", "ADMIN"],
  ])("tells %s what the removal did to the money", async (_label, id, role) => {
    expect(await removedBy(id, role)).toMatchObject({
      booking: { id: "b1", status: "PAID" },
      priceDiffCents: -2000,
      refundAmountCents: 2000,
      accountCreditAmountCents: 0,
      policyRetainedAmountCents: 0,
      settlementMethod: "card",
      stripeRefundId: "re_1",
      additionalAmountCents: 0,
      additionalPaymentClientSecret: null,
      promoRemoved: false,
      choreWarnings: [],
    });
  });
});

describe("DELETE guest removal offers the freed bed to the waitlist (ALP-1219)", () => {
  const freedNights = { checkIn: new Date("2026-07-15"), checkOut: new Date("2026-07-17"), lodgeId: "lodge-1" };
  const removal = () => makeResult({ freedNights, pendingRefundAmountCents: 0 });

  it("MUTATION: starts one pass for the freed nights, after the removal's transaction has closed", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(removal());
    const runTransaction = mocks.transaction.getMockImplementation()!;
    let committed = false;
    mocks.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => {
      const result = await runTransaction(cb);
      committed = true;
      return result;
    });
    // Read here, not asserted here: the route swallows a throw from the pass.
    let committedAtPass: boolean | undefined;
    mocks.processWaitlistForDates.mockImplementation(async () => {
      committedAtPass = committed;
    });

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.processWaitlistForDates).toHaveBeenCalledExactlyOnceWith(freedNights, expect.anything());
    expect(committedAtPass).toBe(true);
  });

  it("MUTATION: a pass that fails, or never finishes, leaves the removal saved", async () => {
    for (const pass of [async () => Promise.reject(new Error("waitlist down")), () => new Promise(() => {})]) {
      mocks.removeBookingGuestInTransaction.mockResolvedValue(removal());
      mocks.processWaitlistForDates.mockImplementation(pass);
      expect((await DELETE(makeRequest(), { params })).status).toBe(200);
    }
  });

  it("MUTATION: the pass starts after the removal's payment steps", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult({ freedNights }));
    mocks.refundPaymentTransactions.mockResolvedValue({ refunds: [{ refundId: "re_1", status: "succeeded" }] });
    expect((await DELETE(makeRequest(), { params })).status).toBe(200);
    expect(mocks.processWaitlistForDates.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.markBookingModificationRefundRecoverySucceeded.mock.invocationCallOrder[0]!,
    );
  });

  it("MUTATION: a later step that throws does not lose the pass", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(removal());
    mocks.logAudit.mockImplementationOnce(() => { throw new Error("audit down"); });
    expect((await DELETE(makeRequest(), { params })).status).toBe(400);
    expect(mocks.processWaitlistForDates).toHaveBeenCalledExactlyOnceWith(freedNights, expect.anything());
  });

  it("starts none when the removal is refused", async () => {
    const { BookingGuestRemovalError } = await import("@/lib/booking-guest-removal-service");
    mocks.removeBookingGuestInTransaction.mockRejectedValue(new BookingGuestRemovalError("Not found", 404));
    expect((await DELETE(makeRequest(), { params })).status).toBe(404);
    expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
  });
});

/*
  #4057: a joiner's booking the group organiser paid for by card refunds the
  removal to the ORGANISER's card through its debt. The email says the refund was
  made only when the debt, re-read after the run, says so; otherwise it is on its
  way. The real `executeBookingModificationRefund` runs here.
*/
describe("DELETE guest removal on an organiser-paid child: the email's refund destination (#4057)", () => {
  const organiserChild = () => makeResult({ organiserChildRefund: { amountCents: 2000 } });

  it.each(ORGANISER_REFUND_DEBT_STATES)("debt $label -> $destination", async ({ lookupThrows, reread, runs, destination }) => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(organiserChild());
    mocks.runPaymentRecoveryOperationNow.mockResolvedValue("succeeded");
    primeOrganiserRefundDebt(mocks.recoveryFindUnique, { bookingModificationId: "mod_1", debtId: "op_child", lookupThrows, reread });

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    // A lookup that throws leaves nothing to run; the debt stays owed.
    if (runs) expect(mocks.runPaymentRecoveryOperationNow).toHaveBeenCalledWith("op_child", expect.anything());
    else expect(mocks.runPaymentRecoveryOperationNow).not.toHaveBeenCalledWith("op_child", expect.anything());
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2000, refundDestination: destination }),
      expect.anything(),
    );
  });

  it("a debt missing after commit is still owed, so on its way - never made", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(organiserChild());
    mocks.recoveryFindUnique.mockResolvedValue(null);

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.runPaymentRecoveryOperationNow).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundDestination: "organiser_card_pending" }),
      expect.anything(),
    );
  });

  it("a refund the helper could not run here (no payment to refund from) is still owed, so on its way", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(
      makeResult({ organiserChildRefund: { amountCents: 2000 }, paymentId: null }),
    );

    await DELETE(makeRequest(), { params });

    expect(mocks.runPaymentRecoveryOperationNow).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundDestination: "organiser_card_pending" }),
      expect.anything(),
    );
  });

  it("the member's own card refund stays the member's own", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult());
    mocks.refundPaymentTransactions.mockResolvedValue({ refunds: [{ refundId: "re_1" }] });

    await DELETE(makeRequest(), { params });

    expect(mocks.recoveryFindUnique).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundDestination: "own" }),
      expect.anything(),
    );
  });
});

/*
  #4070: the member's own card. The email says the refund was made only when
  Stripe made it; a refund the Stripe call could not make stays owed on the
  row the removal wrote before it committed (#4992), and is on its way. The real `executeBookingModificationRefund`
  runs here.
*/
describe("DELETE guest removal on the member's own card: the email's refund destination (#4070)", () => {
  it.each(OWN_CARD_REFUND_STATES)("$label -> $destination", async ({ answer, destination }) => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult({ ownCardRefund: frozenOwnCardRefund(answer, 2000) }));
    primeOwnCardRefund(mocks.refundPaymentTransactions, answer, mockPlanStripeRefundAllocation);

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay_1", amountCents: 2000 }));
    expectPrePersistedEditRefund(
      {
        refund: mocks.refundPaymentTransactions,
        enqueue: mocks.enqueueBookingModificationRefundRecovery,
        close: mocks.markBookingModificationRefundRecoverySucceeded,
      },
      { answer, destination, pendingCents: 2000, bookingModificationId: "mod_1", reservedInTransaction: false },
    );
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2000, refundDestination: destination, refundByBankTransfer: null }),
      expect.anything(),
    );
  });

  // #4083 review, #4992: the officers hear of a refusal once, when it first
  // re-plans the removal's pre-persisted row - not when another writer already did.
  it.each([
    [1, 1],
    [0, 0],
  ])("a refused refund alerts the officers when it re-plans the row (%i moved -> %i alert)", async (count, alerts) => {
    const slice = { paymentTransactionId: "txn_primary", amountCents: 2000 };
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult({ ownCardRefund: { plan: [slice] } }));
    mocks.refundPaymentTransactions.mockResolvedValue({
      refunds: [{ refundId: "re_refused", paymentIntentId: "pi_original", amountCents: 2000, status: "failed", slice }],
    });
    mocks.recoveryUpdateMany.mockResolvedValue({ count });

    await DELETE(makeRequest(), { params });

    expect(mocks.enqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.markBookingModificationRefundRecoverySucceeded).not.toHaveBeenCalled();
    expect(mocks.alertPaymentRecoveryOfficers).toHaveBeenCalledTimes(alerts);
    if (alerts) {
      expect(mocks.alertPaymentRecoveryOfficers).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 2000,
          paymentIntentId: "pi_original",
          errorMessage: "Stripe refused $20.00 of this card refund (failed or cancelled), so that $20.00 did not go back and is still owed; it will be retried automatically.",
        }),
        expect.anything(),
      );
    }
  });

  it("a refused refund whose re-plan fails is still owed on the row the removal wrote (#4992)", async () => {
    const slice = { paymentTransactionId: "txn_primary", amountCents: 2000 };
    mocks.removeBookingGuestInTransaction.mockResolvedValue(makeResult({ ownCardRefund: { plan: [slice] } }));
    mocks.refundPaymentTransactions.mockResolvedValue({
      refunds: [{ refundId: "re_refused", paymentIntentId: "pi_original", amountCents: 2000, status: "failed", slice }],
    });
    mocks.recoveryUpdateMany.mockRejectedValue(new Error("database down"));

    const res = await DELETE(makeRequest(), { params });

    expect(res.status).toBe(200);
    expect(mocks.enqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.markBookingModificationRefundRecoverySucceeded).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundDestination: "own_card_pending" }),
      expect.anything(),
    );
  });

  it("a bank-transfer refund runs no Stripe refund and keeps the member's own wording", async () => {
    mocks.removeBookingGuestInTransaction.mockResolvedValue(
      makeResult({ pendingRefundAmountCents: 0, hasSucceededPayment: false }),
    );

    await DELETE(makeRequest(), { params });

    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2000, refundDestination: "own", refundByBankTransfer: "member" }),
      expect.anything(),
    );
  });
});
