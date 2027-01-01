import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectDefaultInvalidJsonAnswer, MALFORMED_JSON_BODY } from "./helpers/invalid-json-body";
import {
  contentAdminSession,
  readOnlyAdminSession,
} from "./helpers/admin-area-gate-sessions";
import {
  formatClubInstantDate,
  requireClubTimeZone,
  requireInstant,
} from "@/lib/club-time";

const mocks = vi.hoisted(() => ({
  enqueueRefundRequestRefundRecovery: vi.fn(),
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  refundRequestFindUnique: vi.fn(),
  refundRequestUpdateMany: vi.fn(),
  // #3956 review: the approval's re-read of the request's status under lock(1).
  lockedRefundRequestFindUnique: vi.fn(),
  paymentFindUnique: vi.fn(),
  paymentUpdate: vi.fn(),
  executeRaw: vi.fn(),
  // ALP-1024: the card plan's hold-back asks whether lock(1) is held, then reads the payment's charges.
  queryRaw: vi.fn(),
  paymentTransactionFindMany: vi.fn(),
  // #4124 review F2: the Payment row, after lock(1) and before the cap's reads.
  lockPaymentForRefundedTotal: vi.fn(),
  manualRefundTaskAggregate: vi.fn(),
  manualRefundTaskCreateMany: vi.fn(),
  manualRefundTaskDeleteMany: vi.fn(),
  manualRefundTaskFindUniqueOrThrow: vi.fn(async () => ({ id: "hand-back-1", amountCents: 0 })),
  manualRefundTaskFindFirst: vi.fn(async () => null),
  memberCreditAggregate: vi.fn(),
  transaction: vi.fn(),
  processRefund: vi.fn(),
  refundPaymentTransactions: vi.fn(),
  planStripeRefundAllocation: vi.fn(),
  readSupersededCaptureHeldBack: vi.fn<(...args: unknown[]) => Promise<{ byTransaction: Map<string, number>; totalCents: number }>>(async () => ({ byTransaction: new Map(), totalCents: 0 })),
  isXeroConnected: vi.fn(),
  enqueueXeroRefundCreditNoteOperation: vi.fn(),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(),
  sendEmail: vi.fn(),
  refundRequestApprovedTemplate: vi.fn(),
  refundRequestDeclinedTemplate: vi.fn(),
  createAuditLog: vi.fn(),
  loggerError: vi.fn(),
  alertPaymentRecoveryOfficers: vi.fn(),
  settleRefundRequestCardRefundRow: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
}));

const heldMocks = vi.hoisted(() => ({ declineHeldRefund: vi.fn(), emailHeldRefundAnswer: vi.fn() }));
// ALP-1230: no credit note to check here; `bank-refund-beside-its-note.realdb.test.ts` proves those.
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noUncountedNoteRefunds());
vi.mock("@/lib/held-refund-review", () => heldMocks);
vi.mock("@/lib/require-recent-auth", () => ({
  requireRecentAuth: async () => ({ ok: true }),
}));
// #4516 (M4c): R05 posts on PostgreSQL (`member-money-refunds.realdb.test.ts`), not on this fake store.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postRefundObligation: vi.fn(async () => null),
  withdrawRefundObligation: vi.fn(async () => false),
  // #4516 (M4d): the bank part's hand-back R05, likewise.
  postHandBackObligation: vi.fn(async () => null),
}));

vi.mock("@/lib/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    refundRequest: {
      findUnique: mocks.refundRequestFindUnique,
      updateMany: mocks.refundRequestUpdateMany,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/audit", () => ({
  createAuditLog: mocks.createAuditLog,
}));

vi.mock("@/lib/stripe", () => ({
  processRefund: mocks.processRefund,
}));

vi.mock("@/lib/xero-token-store", () => ({
  isXeroConnected: mocks.isXeroConnected,
}));

vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroRefundCreditNoteOperation: mocks.enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected:
    mocks.kickQueuedXeroOutboxOperationsIfConnected,
}));

vi.mock("@/lib/email", () => ({
  sendEmail: mocks.sendEmail,
}));

vi.mock("@/lib/email-templates/refunds", () => ({
  // #2321: one function per outcome — no boolean can route approval wording to
  // a declined member.
  refundRequestApprovedTemplate: mocks.refundRequestApprovedTemplate,
  refundRequestDeclinedTemplate: mocks.refundRequestDeclinedTemplate,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: mocks.loggerError,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("@/lib/payment-recovery", () => ({
  enqueueAdditionalPaymentIntentRecovery: vi.fn().mockResolvedValue({ id: "recovery_additional" }),
  enqueueRefundRequestRefundRecovery: (...args: unknown[]) =>
    mocks.enqueueRefundRequestRefundRecovery(...args),
}));

vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: (...args: unknown[]) => mocks.readSupersededCaptureHeldBack(...args),
}));

vi.mock("@/lib/payment-transactions", () => ({
  lockPaymentForRefundedTotal: mocks.lockPaymentForRefundedTotal,
  refundPaymentTransactions: mocks.refundPaymentTransactions,
  planStripeRefundAllocation: mocks.planStripeRefundAllocation,
  // The real class's shape: what the route reads off a partial failure.
  PartialRefundError: class PartialRefundError extends Error {
    completedRefundCents: number;
    refunds: unknown[];
    refusedSlices: unknown[];
    constructor(input: { completedRefundCents: number; refunds: unknown[]; refusedSlices?: unknown[] }) {
      super("partial refund");
      this.completedRefundCents = input.completedRefundCents;
      this.refunds = input.refunds;
      this.refusedSlices = input.refusedSlices ?? [];
    }
  },
}));

// ALP-921: the settle of the row after the inline attempt runs on PostgreSQL
// (`appeal-card-refund-in-flight-cap.realdb.test.ts`), not on this fake store.
vi.mock("@/lib/refund-request-card-refund", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refund-request-card-refund")),
  settleRefundRequestCardRefundRow: (...args: unknown[]) => mocks.settleRefundRequestCardRefundRow(...args),
}));

// #4102: the officers' alert for a refusal (`alertRefusedCardRefund`'s sender).
vi.mock("@/lib/payment-recovery-alert", () => ({
  alertPaymentRecoveryOfficers: mocks.alertPaymentRecoveryOfficers,
}));

import { PUT } from "@/app/api/admin/refund-requests/[id]/route";
import { withdrawRefundObligation } from "@/lib/member-money/doors";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

describe("PUT /api/admin/refund-requests/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueRefundRequestRefundRecovery.mockResolvedValue({ created: true, paymentIntentId: "pi_1" });
    mocks.readSupersededCaptureHeldBack.mockResolvedValue({ byTransaction: new Map(), totalCents: 0 });

    mocks.auth.mockResolvedValue({
      user: { id: "admin_1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] },
    });
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.processRefund.mockResolvedValue({ id: "re_1" });
    mocks.refundPaymentTransactions.mockResolvedValue({
      refunds: [{ refundId: "re_1", paymentIntentId: "pi_1", amountCents: 2500 }],
    });
    // #1510: the route freezes the allocation before the inline refund and
    // passes the same slices to both the refund and the recovery enqueue.
    mocks.planStripeRefundAllocation.mockResolvedValue({
      slices: [{ paymentTransactionId: "txn_1", amountCents: 2500 }],
      plannedAmountCents: 2500,
      totalRefundableCents: 10000,
    });
    mocks.isXeroConnected.mockResolvedValue(true);
    mocks.enqueueXeroRefundCreditNoteOperation.mockResolvedValue({
      queueOperationId: "op_credit_note_1",
      message: "queued",
    });
    mocks.kickQueuedXeroOutboxOperationsIfConnected.mockResolvedValue({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    mocks.sendEmail.mockResolvedValue(undefined);
    mocks.refundRequestApprovedTemplate.mockReturnValue("<p>approved</p>");
    mocks.refundRequestDeclinedTemplate.mockReturnValue("<p>declined</p>");
    mocks.refundRequestUpdateMany.mockResolvedValue({ count: 1 });
    // #3827: the approval re-reads the payment under lock(1) for its cap.
    mocks.paymentFindUnique.mockResolvedValue({
      dashboardRefundAnswers: [],
      recoveryOperations: [],
      refunds: [],
      id: "payment_1",
      bookingId: "booking_1",
      source: "STRIPE",
      status: "SUCCEEDED",
      amountCents: 10000,
      refundedAmountCents: 0,
    });
    mocks.executeRaw.mockResolvedValue(1);
    mocks.queryRaw.mockResolvedValue([{ held: true }]);
    mocks.paymentTransactionFindMany.mockResolvedValue([]);
    mocks.lockedRefundRequestFindUnique.mockResolvedValue({ status: "PENDING" });
    mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    mocks.manualRefundTaskCreateMany.mockResolvedValue({ count: 1 });
    mocks.manualRefundTaskDeleteMany.mockResolvedValue({ count: 1 });
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: mocks.executeRaw,
        $queryRaw: mocks.queryRaw,
        paymentTransaction: { findMany: mocks.paymentTransactionFindMany },
        manualRefundTask: {
          aggregate: mocks.manualRefundTaskAggregate,
          createMany: mocks.manualRefundTaskCreateMany,
          deleteMany: mocks.manualRefundTaskDeleteMany,
          // #4516 (M4d): the bank part's task, read for its R05, and the open one a release withdraws.
          findUniqueOrThrow: mocks.manualRefundTaskFindUniqueOrThrow,
          findFirst: mocks.manualRefundTaskFindFirst,
        },
        refundRequest: {
          findUnique: mocks.lockedRefundRequestFindUnique, aggregate: async () => ({ _sum: { requestedAmountCents: null } }),
          updateMany: mocks.refundRequestUpdateMany,
        },
        memberCredit: { aggregate: mocks.memberCreditAggregate },
        // #5290 (PR #5650 review): the bank part's raise records whether no card could carry it.
        booking: { findUniqueOrThrow: vi.fn(async () => ({ organiserSettled: false, parentBookingId: null, payment: { id: "payment_1", source: "INTERNET_BANKING", stripePaymentIntentId: null } })) },
        payment: {
          findUnique: mocks.paymentFindUnique,
          update: mocks.paymentUpdate,
        },
      })
    );
  });

  it("queues a refund credit note after approving a refund appeal", async () => {
    const initialRefundRequest = {
      id: "refund_1",
      status: "PENDING",
      booking: {
        id: "booking_1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-03"),
        payment: {
          id: "payment_1",
          stripePaymentIntentId: "pi_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
        member: {
          email: "member@example.com",
        },
      },
      member: {
        id: "member_1",
        firstName: "Alice",
        lastName: "Example",
        email: "member@example.com",
      },
    };
    const updatedRefundRequest = {
      ...initialRefundRequest,
      status: "APPROVED",
      approvedAmountCents: 2500,
    };

    mocks.refundRequestFindUnique
      .mockResolvedValueOnce(initialRefundRequest)
      .mockResolvedValueOnce(updatedRefundRequest);

    const request = new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "127.0.0.1",
      },
      body: JSON.stringify({
        status: "APPROVED",
        approvedAmountCents: 2500,
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "refund_1" }),
    });

    expect(response.status).toBe(200);
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith({
      paymentId: "payment_1",
      amountCents: 2500,
      // #1510: the inline refund executes the frozen slices.
      allocation: [{ paymentTransactionId: "txn_1", amountCents: 2500 }],
      metadata: {
        bookingId: "booking_1",
        reason: "refund_appeal_approved",
        refundRequestId: "refund_1",
      },
      idempotencyKeyPrefix: "refund_request_refund_1",
      format: CLUB_FORMAT_TEST,
      obligation: { scope: "refund-request", id: "refund_1" }, // #4516: the debt its slices reserve against
    });
    // #4516 (M4c): the claim posted the card part's concession and R05, under the booking row, before Stripe.
    const { postRefundObligation } = await import("@/lib/member-money/doors");
    expect(vi.mocked(postRefundObligation)).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      bookingId: "booking_1", scope: "refund-request", id: "refund_1", amountCents: 2500, origin: "OFFICER", debtorRead: "booking-row", concession: true }));
    expect(vi.mocked(postRefundObligation).mock.invocationCallOrder[0]).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]!);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "payment_1",
      2500,
      {
        createdByMemberId: "admin_1",
      }
    );
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({
      limit: 1,
    });
  });

  function approvedRefundRequest() {
    return {
      id: "refund_1",
      status: "PENDING",
      booking: {
        id: "booking_1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-03"),
        payment: {
          id: "payment_1",
          stripePaymentIntentId: "pi_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
        member: { email: "member@example.com" },
      },
      member: {
        id: "member_1",
        firstName: "Alice",
        lastName: "Example",
        email: "member@example.com",
      },
    };
  }

  function approveRequest() {
    return new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "127.0.0.1",
      },
      body: JSON.stringify({ status: "APPROVED", approvedAmountCents: 2500 }),
    });
  }

  // Issue #818: the refund must be claimed before any Stripe money movement, so
  // a concurrent approval that loses the claim never issues a refund.
  it("does not issue a Stripe refund when the claim is lost to a concurrent approval", async () => {
    mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
    mocks.refundRequestUpdateMany.mockResolvedValue({ count: 0 });

    const response = await PUT(approveRequest(), {
      params: Promise.resolve({ id: "refund_1" }),
    });

    expect(response.status).toBe(409);
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  // #3827 (`INV-PAY-117`): paid 200, an edit lowered it to 150 by internet
  // banking (a 50 refund task still OPEN), the cancel then handed back 75. The
  // gross remainder is 125, but 50 of it is already promised back by the edit's
  // own task, so an appeal can be approved for 75 at most - approving 125 would
  // queue a credit note for the same 50 twice.
  describe("caps at the cash net of open edit refunds (#3827)", () => {
    function lockedPaymentAfterEditAndCancel() {
      // The route's pre-lock read (approvedRefundRequest) still says nothing
      // was refunded: the cap must come from the re-read under the lock.
      mocks.paymentFindUnique.mockResolvedValue({
        dashboardRefundAnswers: [],
        recoveryOperations: [],
        refunds: [],
        id: "payment_1",
        bookingId: "booking_1",
        source: "STRIPE",
        status: "PARTIALLY_REFUNDED",
        amountCents: 20000,
        refundedAmountCents: 7500,
      });
      mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: 5000 } });
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
    }

    function approveFor(approvedAmountCents: number) {
      return new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ status: "APPROVED", approvedAmountCents }),
      });
    }

    it("refuses an approval that would re-promise an open edit refund, before any claim or money", async () => {
      lockedPaymentAfterEditAndCancel();

      const response = await PUT(approveFor(12500), {
        params: Promise.resolve({ id: "refund_1" }),
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Amount exceeds maximum refundable of $75.00",
      });
      expect(mocks.manualRefundTaskAggregate).toHaveBeenCalledWith({
        // `INV-PAY-118`: EVERY open hand-back on the payment, any key - an
        // edit's, an earlier appeal's, and a cancellation's own.
        where: {
          paymentId: "payment_1",
          status: "OPEN",
          kind: "CANCELLED_BOOKING_HAND_BACK",
        },
        _sum: { amountCents: true },
      });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("nets a live superseded capture out of the cap, and refuses when only that money would pay the appeal (#4872)", async () => {
      mocks.readSupersededCaptureHeldBack.mockResolvedValueOnce({
        byTransaction: new Map([["txn_superseded", 10_000]]),
        totalCents: 10_000,
      });

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Amount exceeds maximum refundable of $0.00",
      });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
    });

    it("passes the superseded-capture hold-back into the frozen card plan (#4872)", async () => {
      const held = new Map([["txn_superseded", 4_000]]);
      mocks.readSupersededCaptureHeldBack.mockResolvedValue({ byTransaction: held, totalCents: 4_000 });

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(200);
      // Read twice under the locks: once for the cap, once by the card plan's own reader (`readCardPlanHeldBack`, ALP-1024).
      expect(mocks.readSupersededCaptureHeldBack).toHaveBeenCalledTimes(2);
      expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "payment_1",
          amountCents: 2500,
          store: expect.anything(),
          heldBackByTransaction: held,
        }),
      );
    });

    it("#4124: also nets a card refund still owed on the payment, so an appeal cannot promise it twice", async () => {
      lockedPaymentAfterEditAndCancel();
      const locked = await mocks.paymentFindUnique();
      mocks.paymentFindUnique.mockResolvedValue({
        ...locked,
        dashboardRefundAnswers: [],
        recoveryOperations: [
          {
            id: "op_refused",
            type: "REFUND_BOOKING_MODIFICATION",
            status: "FAILED",
            idempotencyKey: "refund_request_refund_rr0",
            amountCents: 2500,
            allocationPlan: [{ paymentTransactionId: "txn_1", amountCents: 2500, stripeKeySuffix: "refused1" }],
            paymentTransactionId: null,
            createdAt: new Date("2026-06-20T00:00:00.000Z"),
            succeededAt: null,
          },
        ],
      });

      const response = await PUT(approveFor(7500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Amount exceeds maximum refundable of $50.00" });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    });

    it("approves up to that net figure, reading it and claiming under lock(1)", async () => {
      lockedPaymentAfterEditAndCancel();

      const response = await PUT(approveFor(7500), {
        params: Promise.resolve({ id: "refund_1" }),
      });

      expect(response.status).toBe(200);
      const lockSql = (mocks.executeRaw.mock.calls[0]?.[0] as TemplateStringsArray).join("?");
      expect(lockSql).toContain("pg_advisory_xact_lock(1)");
      const lockedAt = mocks.executeRaw.mock.invocationCallOrder[0]!;
      // #4124 review F2 (`INV-LOCK-002`): lock(1), then the Payment row, then
      // every read the cap makes - the hand-back and credit sums, the card
      // refund debts and the payment - so no writer holding either lands
      // between them.
      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(expect.anything(), "payment_1");
      const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!;
      expect(lockedAt).toBeLessThan(paymentRowAt);
      // MUTATION (#4516 review F1): the booking row next, before the Payment row and the claim, as the edit doors
      // order them, so the R05's owner read never waits on a member merge holding it while that merge waits on
      // the request this approval claimed.
      const bookingSql = (mocks.executeRaw.mock.calls[1]?.[0] as TemplateStringsArray).join("?");
      expect(bookingSql).toContain('FROM "Booking"');
      expect(bookingSql).toContain("FOR NO KEY UPDATE");
      expect(mocks.executeRaw.mock.calls[1]?.[1]).toBe("booking_1");
      expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeLessThan(paymentRowAt);
      const reads = [
        ...mocks.manualRefundTaskAggregate.mock.invocationCallOrder,
        ...mocks.memberCreditAggregate.mock.invocationCallOrder,
        ...mocks.paymentFindUnique.mock.invocationCallOrder,
        ...mocks.paymentTransactionFindMany.mock.invocationCallOrder,
      ];
      // The two sums, the card-debt read and the payment; then (ALP-1024) the card plan's own reads: the open rows
      // (`readOpenCardRefundDebt`) and the charges, after its lock(1) check.
      expect(reads).toHaveLength(6);
      for (const readAt of reads) expect(paymentRowAt).toBeLessThan(readAt);
      // MUTATION (concurrency R2, `INV-LOCK-003`): the check comes before every read the reader makes - its superseded
      // hold-back read (the second; the cap made the first), its open rows read (the last payment read) and the charges.
      const lockCheckedAt = mocks.queryRaw.mock.invocationCallOrder[0]!;
      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
      expect(mocks.readSupersededCaptureHeldBack).toHaveBeenCalledTimes(2);
      expect(lockCheckedAt).toBeLessThan(mocks.readSupersededCaptureHeldBack.mock.invocationCallOrder[1]!);
      expect(lockCheckedAt).toBeLessThan(mocks.paymentFindUnique.mock.invocationCallOrder.at(-1)!);
      expect(lockCheckedAt).toBeLessThan(mocks.paymentTransactionFindMany.mock.invocationCallOrder[0]!);
      expect(mocks.manualRefundTaskAggregate.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.paymentFindUnique.mock.invocationCallOrder[0]!,
      );
      expect(mocks.manualRefundTaskAggregate.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.refundRequestUpdateMany.mock.invocationCallOrder[0],
      );
      // The claim ran inside the locked transaction, before the provider call.
      expect(mocks.refundRequestUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.planStripeRefundAllocation.mock.invocationCallOrder[0],
      );
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
    });
  });

  // #3827 (owner decision D-3813-7, `INV-PAY-118`): what no card refund can
  // carry goes back by bank transfer, as ONE officer task raised inside the
  // approval's locked transaction, and the member is told so.
  describe("an approval the card cannot carry raises a bank-transfer task (D-3813-7)", () => {
    function approveFor(approvedAmountCents: number) {
      return new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ status: "APPROVED", approvedAmountCents }),
      });
    }
    function stripePlans(plannedAmountCents: number) {
      mocks.planStripeRefundAllocation.mockResolvedValue({
        slices: plannedAmountCents > 0 ? [{ paymentTransactionId: "txn_1", amountCents: plannedAmountCents }] : [],
        plannedAmountCents,
        totalRefundableCents: plannedAmountCents,
      });
    }
    function sentTemplateData() {
      const [args] = mocks.sendEmail.mock.calls[0] as [{ templateData: Record<string, string> }];
      return args.templateData;
    }
    function paidBy(source: "INTERNET_BANKING" | "STRIPE") {
      mocks.paymentFindUnique.mockResolvedValue({
        dashboardRefundAnswers: [],
        recoveryOperations: [],
        refunds: [],
        id: "payment_1",
        bookingId: "booking_1",
        source,
        status: "SUCCEEDED",
        amountCents: 10000,
        refundedAmountCents: 0,
      });
    }

    describe("a refund the app held (ALP-1230, INV-PAY-196)", () => {
      const HELD_ID = "held_booking_1_1";
      const answer = (body: object) => PUT(
        new NextRequest(`http://localhost/api/admin/refund-requests/${HELD_ID}`, { method: "PUT", headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" }, body: JSON.stringify(body) }),
        { params: Promise.resolve({ id: HELD_ID }) },
      );
      beforeEach(() => {
        vi.mocked(heldMocks.emailHeldRefundAnswer).mockReset();
        mocks.refundRequestFindUnique.mockResolvedValue({ ...approvedRefundRequest(), id: HELD_ID, requestedAmountCents: 2500 });
        mocks.lockedRefundRequestFindUnique.mockResolvedValue({ status: "PENDING", requestedAmountCents: 2500 });
        paidBy("INTERNET_BANKING");
      });

      it("MUTATION: approved, all of it goes on the refund list and none to a card the payment also holds, and none of it is a concession: the club owed it", async () => {
        stripePlans(1000);
        mocks.manualRefundTaskFindUniqueOrThrow.mockResolvedValueOnce({ id: "hand-back-1", amountCents: 2500 });
        expect((await answer({ status: "APPROVED", approvedAmountCents: 2500 })).status).toBe(200);
        expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
        expect(mocks.manualRefundTaskCreateMany.mock.calls[0]![0].data[0]).toMatchObject({ amountCents: 2500 });
        const { postHandBackObligation } = await import("@/lib/member-money/doors");
        expect(vi.mocked(postHandBackObligation)).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ concession: false }));
        expect(heldMocks.emailHeldRefundAnswer).toHaveBeenCalledWith(expect.objectContaining({ cents: 2500, answer: "still_owed" }), expect.anything());
        expect(mocks.sendEmail).not.toHaveBeenCalled();
      });

      it("MUTATION: any amount but the one held is refused before the claim", async () => {
        expect((await answer({ status: "APPROVED", approvedAmountCents: 1000 })).status).toBe(409);
        expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      });

      it("MUTATION: once another refund has left only $20 of it, $20 is what can be approved, and the whole is refused with that amount", async () => {
        paidBy("INTERNET_BANKING");
        mocks.paymentFindUnique.mockResolvedValue({ id: "payment_1", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 10000, refundedAmountCents: 8000, recoveryOperations: [], refunds: [], dashboardRefundAnswers: [] });
        const whole = await answer({ status: "APPROVED", approvedAmountCents: 2500 });
        expect(whole.status).toBe(409);
        expect((await whole.json()).error).toContain("The amount on hold is now $20.00");
        expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
        mocks.manualRefundTaskFindUniqueOrThrow.mockResolvedValueOnce({ id: "hand-back-1", amountCents: 2000 });
        expect((await answer({ status: "APPROVED", approvedAmountCents: 2000 })).status).toBe(200);
        expect(heldMocks.emailHeldRefundAnswer).toHaveBeenCalledWith(expect.objectContaining({ cents: 2000, answer: "still_owed" }), expect.anything());
      });

      it("MUTATION: a member's own appeal is still never approved at $0", async () => {
        mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
        const appeal = await PUT(
          new NextRequest("http://localhost/api/admin/refund-requests/refund_request_1", { method: "PUT", headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" }, body: JSON.stringify({ status: "APPROVED", approvedAmountCents: 0 }) }),
          { params: Promise.resolve({ id: "refund_request_1" }) },
        );
        expect(appeal.status).toBe(400);
        expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      });

      it("MUTATION: closes at $0 as the same refund where nothing is left of it: no task, and the member is told none is paid", async () => {
        // $0 is not the amount while any of it can still be paid, and no answer without an amount is taken.
        expect((await answer({ status: "APPROVED", approvedAmountCents: 0 })).status).toBe(409);
        expect((await answer({ status: "APPROVED" })).status).toBe(400);
        expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
        mocks.paymentFindUnique.mockResolvedValue({ id: "payment_1", source: "INTERNET_BANKING", status: "REFUNDED", amountCents: 10000, refundedAmountCents: 10000, recoveryOperations: [], refunds: [], dashboardRefundAnswers: [] });
        expect((await answer({ status: "APPROVED", approvedAmountCents: 0 })).status).toBe(200);
        expect(mocks.refundRequestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "APPROVED", approvedAmountCents: 0 }) }));
        expect(mocks.manualRefundTaskCreateMany).not.toHaveBeenCalled();
        expect(heldMocks.emailHeldRefundAnswer).toHaveBeenCalledWith(expect.objectContaining({ cents: 2500, answer: "nothing_left" }), expect.anything());
      });

      it("MUTATION: declined for the amount the officer was shown, which the member is told", async () => {
        heldMocks.declineHeldRefund.mockResolvedValue({ count: 1, declinedCents: 2500 });
        expect((await answer({ status: "REJECTED", heldAmountCents: 2500 })).status).toBe(200);
        expect(heldMocks.declineHeldRefund).toHaveBeenCalledWith({ refundRequestId: HELD_ID, bookingId: "booking_1", paymentId: "payment_1", answeredCents: 2500 }, expect.any(Function));
        expect(heldMocks.emailHeldRefundAnswer).toHaveBeenCalledWith(expect.objectContaining({ cents: 2500, answer: "already_refunded" }), expect.anything());
      });

      it("MUTATION: a decline of an amount raised since is refused, and nobody is emailed", async () => {
        heldMocks.declineHeldRefund.mockResolvedValue({ movedToCents: 4000 });
        const response = await answer({ status: "REJECTED", heldAmountCents: 2500 });
        expect(response.status).toBe(409);
        expect((await response.json()).error).toContain("The amount on hold is now $40.00");
        expect(heldMocks.emailHeldRefundAnswer).not.toHaveBeenCalled();
      });

      it("declined twice, the second is told it was already reviewed", async () => {
        heldMocks.declineHeldRefund.mockResolvedValue({ count: 0, declinedCents: 2500 });
        expect((await answer({ status: "REJECTED", heldAmountCents: 2500 })).status).toBe(409);
        expect(heldMocks.emailHeldRefundAnswer).not.toHaveBeenCalled();
      });
    });

    it("internet banking: the whole amount becomes one task, under the lock, after the claim", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      paidBy("INTERNET_BANKING");
      stripePlans(0);
      mocks.manualRefundTaskFindUniqueOrThrow.mockResolvedValueOnce({ id: "hand-back-1", amountCents: 2500 });

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(200);
      // #4516 (M4d review A): MUTATION - the bank part's R05 posts in the approval's transaction, as a concession
      // like the card part's (Dr goodwill), so the member's receivable is left at zero once it is paid.
      const { postHandBackObligation } = await import("@/lib/member-money/doors");
      expect(vi.mocked(postHandBackObligation)).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.objectContaining({
        bookingId: "booking_1", taskId: "hand-back-1", amountCents: 2500, concession: true, debtorRead: "booking-row", actorMemberId: "admin_1" }));
      expect(mocks.manualRefundTaskCreateMany).toHaveBeenCalledTimes(1);
      expect(mocks.manualRefundTaskCreateMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            bookingId: "booking_1",
            paymentId: "payment_1",
            amountCents: 2500,
            raisedAmountCents: 2500,
            kind: "CANCELLED_BOOKING_HAND_BACK",
            occurrenceKey: "refund-request-hand-back:refund_1",
          }),
        ],
        skipDuplicates: true,
      });
      // Inside the one locked transaction, after the claim and the plan.
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "payment_1", amountCents: 2500, store: expect.anything() }),
      );
      expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.manualRefundTaskCreateMany.mock.invocationCallOrder[0],
      );
      expect(mocks.refundRequestUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.manualRefundTaskCreateMany.mock.invocationCallOrder[0],
      );
      // Nothing for the card to do: no card refund row, no Stripe call, and the payment mirror is not touched here.
      expect(mocks.enqueueRefundRequestRefundRecovery).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      // D-3813-8: NO note at approval for the bank-transfer part - the
      // request's own note is queued when its task is marked paid back.
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.refundRequestApprovedTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 2500, bankTransferCents: 2500 }),
        expect.anything(),
      );
      expect(sentTemplateData().refundSentence).toBe(
        "The club will refund $25.00 to you by bank transfer.",
      );
      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ approvedAmountCents: 2500, bankTransferCents: 2500 }),
        }),
        expect.anything(), // #5877 review M2: in the claim's transaction
      );
    });

    it("a payment partly by card: the card takes its part, the task the rest", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      paidBy("INTERNET_BANKING");
      stripePlans(1000);

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(200);
      expect(mocks.manualRefundTaskCreateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ amountCents: 1500, occurrenceKey: "refund-request-hand-back:refund_1" })],
        }),
      );
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 1000 }),
      );
      // The card part's note only; the bank-transfer part's comes at payout.
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
        "payment_1",
        1000,
        expect.anything(),
      );
      expect(sentTemplateData().refundSentence).toBe(
        "A refund of $10.00 will be processed to your original payment method, and the club will refund the remaining $15.00 to you by bank transfer.",
      );
    });

    it("a card payment the card fully carries raises no task and keeps its wording", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      stripePlans(2500);

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(200);
      expect(mocks.manualRefundTaskCreateMany).not.toHaveBeenCalled();
      expect(sentTemplateData().refundSentence).toBe(
        "A refund of $25.00 will be processed to your original payment method.",
      );
      expect(sentTemplateData().amount).toBe("$25.00");
    });

    it("a second appeal is capped by the first one's open task", async () => {
      // $200 by internet banking; the cancel credited back $100; the first
      // appeal's $100 task is still OPEN. Nothing is left to approve.
      mocks.paymentFindUnique.mockResolvedValue({
        dashboardRefundAnswers: [],
        recoveryOperations: [],
        refunds: [],
        id: "payment_1",
        bookingId: "booking_1",
        source: "INTERNET_BANKING",
        status: "PARTIALLY_REFUNDED",
        amountCents: 20000,
        refundedAmountCents: 10000,
      });
      mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: 10000 } });
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(approveFor(10000), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Amount exceeds maximum refundable of $0.00",
      });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskCreateMany).not.toHaveBeenCalled();
    });

    // L3: a CARD payment whose ledger plans short of the approved amount is
    // ledger drift, never a bank transfer nobody decided on.
    it("a card payment planned short raises no task: the drift is logged and the card refunds what it can", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      paidBy("STRIPE");
      stripePlans(1000);

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(200);
      expect(mocks.manualRefundTaskCreateMany).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 1000 }),
      );
      // A card payment keeps today's behaviour: the whole approval's note.
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
        "payment_1",
        2500,
        expect.anything(),
      );
      expect(mocks.loggerError).toHaveBeenCalledWith(
        expect.objectContaining({ approvedAmountCents: 2500, plannedAmountCents: 1000 }),
        "Approved refund appeal plan covers less than the approved amount; refunding what the payment ledger shows Stripe-refundable",
      );
      expect(sentTemplateData().refundSentence).toBe(
        "A refund of $25.00 will be processed to your original payment method.",
      );
      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ bankTransferCents: 0 }) }),
        expect.anything(),
      );
    });

    // L4: a task this request's key already holds means nobody would be asked
    // to send the money - refuse, rolling the claim back, rather than promise it.
    it("refuses, rolling the claim back, when no bank-transfer task could be raised", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      paidBy("INTERNET_BANKING");
      stripePlans(0);
      mocks.manualRefundTaskCreateMany.mockResolvedValue({ count: 0 });
      let transactionRejected = false;
      mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          $executeRaw: mocks.executeRaw,
          $queryRaw: mocks.queryRaw,
          paymentTransaction: { findMany: mocks.paymentTransactionFindMany },
          manualRefundTask: {
            aggregate: mocks.manualRefundTaskAggregate,
            createMany: mocks.manualRefundTaskCreateMany,
            deleteMany: mocks.manualRefundTaskDeleteMany,
            // #4516 (M4d): a skipped insert means the row already stands; its R05 read finds it.
            findUniqueOrThrow: mocks.manualRefundTaskFindUniqueOrThrow,
          },
          refundRequest: { findUnique: mocks.lockedRefundRequestFindUnique, aggregate: async () => ({ _sum: { requestedAmountCents: null } }), updateMany: mocks.refundRequestUpdateMany },
          memberCredit: { aggregate: mocks.memberCreditAggregate },
          // #5290 (PR #5650 review): the bank part's raise records whether no card could carry it.
          booking: { findUniqueOrThrow: vi.fn(async () => ({ organiserSettled: false, parentBookingId: null, payment: { id: "payment_1", source: "INTERNET_BANKING", stripePaymentIntentId: null } })) },
          payment: { findUnique: mocks.paymentFindUnique, update: mocks.paymentUpdate },
        }).catch((err: unknown) => {
          transactionRejected = true;
          throw err;
        }),
      );

      const response = await PUT(approveFor(2500), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(409);
      // The callback threw, so Postgres rolls the claim back with it.
      expect(transactionRejected).toBe(true);
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });
  });

  // L2: an appeal exists only on a cancelled booking, so the cash-settled
  // refusal must not tell the officer to cancel it.
  it("refuses a cash-settled booking without telling the officer to cancel it again", async () => {
    const request = approvedRefundRequest();
    mocks.refundRequestFindUnique.mockResolvedValue({
      ...request,
      booking: {
        ...request.booking,
        payment: { ...request.booking.payment, manuallyMarkedPaidAt: new Date("2026-06-01T00:00:00.000Z") },
      },
    });

    const response = await PUT(approveRequest(), { params: Promise.resolve({ id: "refund_1" }) });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe(
      "This booking was paid in cash or by an off-Xero bank transfer, so there is no card payment to refund and this appeal cannot be approved here. Its cancellation already raised a refund task on the payments board for the money the cancellation policy returns; settle any further refund with the treasurer.",
    );
    expect(body.error).not.toMatch(/cancel the booking/i);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  // M1 (`INV-PAY-118`): an appeal's cap also subtracts money already returned
  // through the two channels that never move `refundedAmountCents`.
  describe("the appeal cap nets money already returned another way (#3827)", () => {
    function approveFor(approvedAmountCents: number) {
      return new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ status: "APPROVED", approvedAmountCents }),
      });
    }

    it("late cash on a cancelled member booking: the credit already minted is not approved again", async () => {
      // $100 arrived by bank transfer after the cancel and became $100 of
      // account credit; the payment still reads $100 refundable.
      mocks.paymentFindUnique.mockResolvedValue({
        dashboardRefundAnswers: [],
        recoveryOperations: [],
        refunds: [],
        id: "payment_1",
        bookingId: "booking_1",
        source: "INTERNET_BANKING",
        status: "SUCCEEDED",
        amountCents: 10000,
        refundedAmountCents: 0,
      });
      mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: 6000 } });
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(approveFor(5000), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Amount exceeds maximum refundable of $40.00",
      });
      expect(mocks.memberCreditAggregate).toHaveBeenCalledWith({
        where: {
          sourceBookingId: { in: ["booking_1"] },
          type: "CANCELLATION_REFUND",
          description: { startsWith: "Internet Banking payment credit for " },
        },
        _sum: { amountCents: true },
      });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskCreateMany).not.toHaveBeenCalled();
    });

    it("late cash on an organisation booking: its open cancellation hand-back is netted", async () => {
      mocks.paymentFindUnique.mockResolvedValue({
        dashboardRefundAnswers: [],
        recoveryOperations: [],
        refunds: [],
        id: "payment_1",
        bookingId: "booking_1",
        source: "INTERNET_BANKING",
        status: "SUCCEEDED",
        amountCents: 10000,
        refundedAmountCents: 0,
      });
      // The #3369 organisation hand-back: no occurrence key, any amount.
      mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: 10000 } });
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(approveFor(100), { params: Promise.resolve({ id: "refund_1" }) });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Amount exceeds maximum refundable of $0.00",
      });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
    });
  });

  // #1039 item 1 (PR #846 residual): a failed Stripe refund no longer bounces
  // the claim back to PENDING — the approval stands and a durable payment
  // recovery operation completes the refund without an operator.
  it("keeps the approval and enqueues durable refund recovery when the Stripe refund fails", async () => {
    mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
    mocks.refundRequestUpdateMany.mockResolvedValue({ count: 1 });
    mocks.refundPaymentTransactions.mockRejectedValue(new Error("stripe down"));
    mocks.enqueueRefundRequestRefundRecovery.mockResolvedValue({ id: "op_1" });

    const response = await PUT(approveRequest(), {
      params: Promise.resolve({ id: "refund_1" }),
    });

    expect(response.status).toBe(200);
    // Only the claiming updateMany runs; the claim is never reverted.
    expect(mocks.refundRequestUpdateMany).toHaveBeenCalledTimes(1);
    // #1510: the recovery row carries the frozen plan (the exact slices the
    // inline attempt executed), not a remainder, so the cron replays byte-
    // identical keys.
    expect(mocks.enqueueRefundRequestRefundRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        refundRequestId: "refund_1",
        amountCents: 2500,
        allocationPlan: [{ paymentTransactionId: "txn_1", amountCents: 2500 }],
      })
    );
    // The Xero credit note still queues: the refund will complete durably.
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalled();
  });

  // #1510: one frozen plan drives BOTH the inline refund and the durable
  // recovery, so a multi-transaction partial-progress replay re-requests the
  // identical `refund_request_<id>_<txn>_<amount>` Stripe keys instead of a
  // re-derived, shifted allocation that would mint new refunds.
  it("passes the identical frozen slices to both the inline refund and the recovery enqueue on failure", async () => {
    mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
    mocks.refundRequestUpdateMany.mockResolvedValue({ count: 1 });
    const frozenPlan = [
      { paymentTransactionId: "txn_new", amountCents: 1500 },
      { paymentTransactionId: "txn_old", amountCents: 1000 },
    ];
    mocks.planStripeRefundAllocation.mockResolvedValue({
      slices: frozenPlan,
      plannedAmountCents: 2500,
      totalRefundableCents: 8000,
    });
    mocks.refundPaymentTransactions.mockRejectedValue(new Error("stripe down"));
    mocks.enqueueRefundRequestRefundRecovery.mockResolvedValue({ id: "op_1" });

    const response = await PUT(approveRequest(), {
      params: Promise.resolve({ id: "refund_1" }),
    });

    expect(response.status).toBe(200);
    const [inlineArgs] = mocks.refundPaymentTransactions.mock.calls[0] as [
      { allocation: unknown; amountCents: number; idempotencyKeyPrefix: string },
    ];
    expect(inlineArgs.allocation).toEqual(frozenPlan);
    expect(inlineArgs.amountCents).toBe(2500);
    expect(inlineArgs.idempotencyKeyPrefix).toBe("refund_request_refund_1");
    const [enqueueArgs] = mocks.enqueueRefundRequestRefundRecovery.mock
      .calls[0] as [{ allocationPlan: unknown; amountCents: number }];
    expect(enqueueArgs.allocationPlan).toEqual(frozenPlan);
    expect(enqueueArgs.amountCents).toBe(2500);
    // Literally one frozen plan object, shared by both paths.
    expect(enqueueArgs.allocationPlan).toBe(inlineArgs.allocation);
  });

  // ALP-921 (`INV-PAY-130`, `INV-PAY-118`): the approval is a pre-persisted
  // door. Its claim writes the card refund's recovery row with the frozen plan,
  // inside the locked transaction and before Stripe is asked, so the cash cap
  // counts the refund from the claim's commit. The inline attempt then settles
  // that row (`settleRefundRequestCardRefundRow`: closed when made, re-planned
  // when refused), which the shared pre-persisted suites and
  // `appeal-card-refund-in-flight-cap.realdb.test.ts` prove on the row itself.
  describe("the card refund's row is written with the claim (ALP-921)", () => {
    type Slice = { paymentTransactionId: string; amountCents: number };
    const answer = (slice: Slice, status: string) => ({
      paymentIntentId: `pi_${slice.paymentTransactionId}`,
      refundId: `re_${slice.paymentTransactionId}`,
      amountCents: slice.amountCents,
      status,
      slice,
    });
    const s1 = { paymentTransactionId: "txn_new", amountCents: 1500 };
    const s2 = { paymentTransactionId: "txn_old", amountCents: 1000 };

    async function approveOver(slices: Slice[]) {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      mocks.planStripeRefundAllocation.mockResolvedValue({
        slices,
        plannedAmountCents: slices.reduce((sum, slice) => sum + slice.amountCents, 0),
        totalRefundableCents: 10000,
      });
      const response = await PUT(approveRequest(), { params: Promise.resolve({ id: "refund_1" }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }

    it("the row is written in the claim's transaction, after the claim and before Stripe, with the frozen plan", async () => {
      const { status } = await approveOver([s1, s2]);

      expect(status).toBe(200);
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueRefundRequestRefundRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        bookingId: "booking_1", paymentId: "payment_1", refundRequestId: "refund_1", amountCents: 2500, allocationPlan: [s1, s2],
        notesEachRefund: false, store: expect.anything(),
      }));
      // MUTATION (19 Dec 2026, then undone): moving the enqueue after the inline attempt, as before ALP-921, fails
      // these orders - and `appeal-card-refund-in-flight-cap.realdb.test.ts` then approves a second appeal over it.
      const enqueued = mocks.enqueueRefundRequestRefundRecovery.mock.invocationCallOrder[0]!;
      expect(mocks.refundRequestUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(enqueued);
      expect(enqueued).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]!);
      // The inline attempt is then settled on that row, over the plan it sent.
      expect(mocks.settleRefundRequestCardRefundRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        bookingId: "booking_1", refundRequestId: "refund_1", plan: [s1, s2],
        attempt: expect.objectContaining({ refunds: expect.any(Array) }),
      }));
    });

    it("a plan with nothing to refund by card writes no row and asks Stripe nothing", async () => {
      const { status } = await approveOver([]);

      expect(status).toBe(200);
      expect(mocks.enqueueRefundRequestRefundRecovery).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.settleRefundRequestCardRefundRow).not.toHaveBeenCalled();
    });

    it("a row that cannot be written rolls the whole claim back: 500, Stripe never asked, nothing to release", async () => {
      mocks.enqueueRefundRequestRefundRecovery.mockRejectedValue(new Error("db unavailable"));

      const { status, body } = await approveOver([s1]);

      expect(status).toBe(500);
      expect(body.error).toBe("The card refund could not be recorded, so this appeal was not approved and nothing was refunded. Try again.");
      // The throw left the claim's transaction, so the claim, its R05 and any bank part roll back with it.
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.refundRequestUpdateMany).toHaveBeenCalledTimes(1);
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("Stripe throws: the approval stands on its row, and the attempt's error is handed to the row's settle", async () => {
      const err = new Error("stripe down");
      mocks.refundPaymentTransactions.mockRejectedValue(err);

      const { status, body } = await approveOver([s1, s2]);

      expect(status).toBe(200);
      expect(mocks.settleRefundRequestCardRefundRow).toHaveBeenCalledWith(expect.objectContaining({ plan: [s1, s2], attempt: { error: err } }));
      expect(body).toMatchObject({ cardRefundOwedCents: 2500, cardRefundQueued: true, cardRefundRefusedCents: 0, cardRefundUnansweredCents: 2500 });
      expect(mocks.refundRequestUpdateMany).toHaveBeenCalledTimes(1);
    });

    // #4102, #4117: what the attempt left unmade, told apart on the response and the audit row.
    it.each([
      { label: "every slice made", answers: () => [answer(s1, "succeeded"), answer(s2, "pending")], owed: 0, refused: 0, unanswered: 0 },
      { label: "one made, one refused", answers: () => [answer(s1, "succeeded"), answer(s2, "failed")], owed: 1000, refused: 1000, unanswered: 0 },
      { label: "every slice refused", answers: () => [answer(s1, "canceled"), answer(s2, "failed")], owed: 2500, refused: 2500, unanswered: 0 },
    ])("$label: the answer says what is still owed on the row", async ({ answers, owed, refused, unanswered }) => {
      mocks.refundPaymentTransactions.mockResolvedValue({ refunds: answers() });

      const { status, body } = await approveOver([s1, s2]);

      expect(status).toBe(200);
      const told = { cardRefundOwedCents: owed, cardRefundQueued: true, cardRefundRefusedCents: refused, cardRefundUnansweredCents: unanswered };
      expect(body).toMatchObject(told);
      // #5877 review M2: the audit row is the claim's, written before Stripe is asked: it records the card part
      // planned, and what Stripe then made or left unmade is the row's to record.
      expect(mocks.createAuditLog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ metadata: expect.objectContaining({ cardRefundPlannedCents: 2500, bankTransferCents: 0 }) }),
        expect.anything(),
      );
      expect(mocks.createAuditLog.mock.invocationCallOrder[0]).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]!);
      expect(JSON.stringify(mocks.createAuditLog.mock.calls)).not.toContain("cardRefundOwedCents");
      expect(JSON.stringify(mocks.createAuditLog.mock.calls)).not.toContain("cardRefundUnqueued");
      // The refund is owed on the row and will be made, so the card part's note queues whole, as before.
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment_1", 2500, expect.anything());
    });

    // #4117: what was not made is told to the officers and the audit row, never
    // to the member: the request's admin notes reach the member's booking page.
    it("the member-facing record carries only the officer's own notes when the refund was refused", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
      mocks.planStripeRefundAllocation.mockResolvedValue({ slices: [s1], plannedAmountCents: 1500, totalRefundableCents: 10000 });
      mocks.refundPaymentTransactions.mockResolvedValue({ refunds: [answer(s1, "failed")] });

      const response = await PUT(
        new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
          method: "PUT",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
          body: JSON.stringify({ status: "APPROVED", approvedAmountCents: 1500, adminNotes: "Approved: storm closure" }),
        }),
        { params: Promise.resolve({ id: "refund_1" }) },
      );

      expect(response.status).toBe(200);
      const notes = mocks.refundRequestUpdateMany.mock.calls.flatMap(([args]) => {
        const data = (args as { data: Record<string, unknown> }).data;
        return "adminNotes" in data ? [data.adminNotes] : [];
      });
      expect(notes).toEqual(["Approved: storm closure"]);
    });
  });

  /*
    CT-4 (#2870), epic #2988 — the lodge nights this email prints are CALENDAR
    DAYS, so no timezone touches them.

    `Booking.checkIn` / `checkOut` are `@db.Date`. They used to reach the member
    through `formatNZDate`, which is an INSTANT formatter: it takes the column's
    UTC-midnight encoding and asks what civil day that moment falls on in a
    zone. For New Zealand that is midday on the same date, so the answer was
    right and stayed right. Anywhere behind UTC it is the evening BEFORE, and the
    member is told their stay starts a day earlier than it does — on the email
    confirming a refund decision about that stay.

    WHAT THIS PROVES, AND WHAT IT CANNOT. It proves the two dates in the email
    are the stored days, read with no zone at all. It says NOTHING about which
    zone AUTHORITY the route obeys, because a correct calendar-day read consults
    none: `src/app/api/admin/refund-requests/[id]/route.ts` contains no
    `clubTime()` / `clubTimeZone()` call, and an earlier version of this test
    persisted `America/Denver` into a Prisma mock the route never reads — 0
    delegate calls, measured — behind a comment claiming the two zones had to
    differ so a zoned read could be told from a zone-free one. They did not, and
    it could not. The premise below is the thing that actually keeps the
    assertion honest: it checks that the INSTANT formatter would answer
    differently, so the fixture can still catch a regression to it.
  */
  it("prints the stored lodge nights in the outcome email, with no zone applied", async () => {
    // The defect, spelled out on this very fixture: read 1 July's `@db.Date`
    // encoding as a moment in a zone behind UTC and the member is told 30 June.
    expect(
      formatClubInstantDate(
        requireInstant(new Date("2026-07-01T00:00:00.000Z")),
        requireClubTimeZone("America/Denver"),
        CLUB_FORMAT_TEST,
      ),
      "This fixture no longer distinguishes a calendar-day read from an instant " +
        "one, so the assertion below cannot fail for the right reason.",
    ).toBe("30 Jun 2026");

    mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());
    mocks.refundRequestUpdateMany.mockResolvedValue({ count: 1 });

    const response = await PUT(approveRequest(), {
      params: Promise.resolve({ id: "refund_1" }),
    });

    expect(response.status).toBe(200);
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        templateData: expect.objectContaining({
          // The house medium shape, unchanged from what `formatNZDate` produced
          // in New Zealand — and the stay's real dates, which the instant
          // formatter would not give anywhere behind UTC.
          checkIn: "1 Jul 2026",
          checkOut: "3 Jul 2026",
        }),
      }),
    );
  });

  // #1792: admin per-action member-email choice. `notifyMember` gates ONLY the
  // outcome notice — the refund decision, ledger/aggregate math, and Stripe/Xero
  // work are byte-identical regardless of the choice, and the suppression is
  // recorded honestly (only when there was an email to suppress).
  describe("notifyMember email choice (#1792)", () => {
    function putRequest(body: Record<string, unknown>) {
      return new NextRequest(
        "http://localhost/api/admin/refund-requests/refund_1",
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "127.0.0.1",
          },
          body: JSON.stringify(body),
        }
      );
    }

    // The exact refund the approve path always issues; asserted identical for
    // both the default (notify) and the suppress (notifyMember:false) cases so a
    // suppressed notice can never change what money moves.
    const EXPECTED_REFUND = {
      paymentId: "payment_1",
      amountCents: 2500,
      allocation: [{ paymentTransactionId: "txn_1", amountCents: 2500 }],
      metadata: {
        bookingId: "booking_1",
        reason: "refund_appeal_approved",
        refundRequestId: "refund_1",
      },
      idempotencyKeyPrefix: "refund_request_refund_1",
      format: CLUB_FORMAT_TEST,
      obligation: { scope: "refund-request", id: "refund_1" }, // #4516
    };

    function auditMetadata(action: string) {
      return mocks.createAuditLog.mock.calls.find(
        (c) => (c[0] as { action?: string } | undefined)?.action === action
      )?.[0]?.metadata as Record<string, unknown> | undefined;
    }

    it("approve without the flag emails the member and records no notify field", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({ status: "APPROVED", approvedAmountCents: 2500 }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(200);
      expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
      // #2321: the approve arm must send the APPROVED-outcome template —
      // renaming either key in the route goes red here, not in a member's
      // inbox. BOTH halves are pinned: `templateName` selects the club's saved
      // override, but `html` is the body a club with NO override actually
      // receives, so swapping only the HTML builders would otherwise post
      // decline wording to an approved member unnoticed.
      expect(mocks.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: "refund-request-approved" })
      );
      expect(mocks.refundRequestApprovedTemplate).toHaveBeenCalledTimes(1);
      expect(mocks.refundRequestDeclinedTemplate).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(EXPECTED_REFUND);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalled();
      expect(auditMetadata("refund-request.approve")).not.toHaveProperty(
        "notifyMember"
      );
    });

    it("approve with notifyMember:false suppresses the email, audits the choice, and moves money identically", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({
          status: "APPROVED",
          approvedAmountCents: 2500,
          notifyMember: false,
        }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(200);
      // No outcome notice went out...
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      // ...but the refund and credit note are byte-identical to the default case.
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(EXPECTED_REFUND);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
        "payment_1",
        2500,
        { createdByMemberId: "admin_1" }
      );
      expect(auditMetadata("refund-request.approve")).toMatchObject({
        bookingId: "booking_1",
        approvedAmountCents: 2500,
        notifyMember: false,
      });
    });

    it("approve with notifyMember:true emails the member and records no notify field", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({
          status: "APPROVED",
          approvedAmountCents: 2500,
          notifyMember: true,
        }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(200);
      expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
      // #2321: outcome-template pinning (see the default-notify approve case).
      expect(mocks.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: "refund-request-approved" })
      );
      expect(mocks.refundRequestApprovedTemplate).toHaveBeenCalledTimes(1);
      expect(mocks.refundRequestDeclinedTemplate).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(EXPECTED_REFUND);
      expect(auditMetadata("refund-request.approve")).not.toHaveProperty(
        "notifyMember"
      );
    });

    it("rejects a non-boolean notifyMember on approve with 400 and touches no money", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({
          status: "APPROVED",
          approvedAmountCents: 2500,
          notifyMember: "false",
        }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(400);
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it("reject without the flag emails the member and records no notify field", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(putRequest({ status: "REJECTED" }), {
        params: Promise.resolve({ id: "refund_1" }),
      });

      expect(response.status).toBe(200);
      expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
      // #2321: the reject arm must send the DECLINED-outcome template — the
      // exact wiring whose absence let a declined member be told "approved".
      // Both halves pinned (see the approve case): the HTML builder is the
      // body a club with no saved override actually receives.
      expect(mocks.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: "refund-request-declined" })
      );
      expect(mocks.refundRequestDeclinedTemplate).toHaveBeenCalledTimes(1);
      expect(mocks.refundRequestApprovedTemplate).not.toHaveBeenCalled();
      // Reject never refunds; only the claiming updateMany runs.
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.refundRequestUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "refund_1", status: "PENDING" },
          data: expect.objectContaining({
            status: "REJECTED",
            approvedAmountCents: 0,
          }),
        })
      );
      expect(auditMetadata("refund-request.reject")).not.toHaveProperty(
        "notifyMember"
      );
    });

    it("reject with notifyMember:false suppresses the email, audits the choice, and applies the decision identically", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({ status: "REJECTED", notifyMember: false }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(200);
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.refundRequestUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "refund_1", status: "PENDING" },
          data: expect.objectContaining({
            status: "REJECTED",
            approvedAmountCents: 0,
          }),
        })
      );
      expect(auditMetadata("refund-request.reject")).toMatchObject({
        bookingId: "booking_1",
        notifyMember: false,
      });
    });

    it("reject with notifyMember:true emails the member and records no notify field", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({ status: "REJECTED", notifyMember: true }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(200);
      expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
      // #2321: outcome-template pinning (see the default-notify reject case).
      expect(mocks.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: "refund-request-declined" })
      );
      expect(mocks.refundRequestDeclinedTemplate).toHaveBeenCalledTimes(1);
      expect(mocks.refundRequestApprovedTemplate).not.toHaveBeenCalled();
      expect(auditMetadata("refund-request.reject")).not.toHaveProperty(
        "notifyMember"
      );
    });

    it("rejects a non-boolean notifyMember on reject with 400 and makes no decision", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(approvedRefundRequest());

      const response = await PUT(
        putRequest({ status: "REJECTED", notifyMember: 0 }),
        { params: Promise.resolve({ id: "refund_1" }) }
      );

      expect(response.status).toBe(400);
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });
  });

  // #5407 item 26: the body is read after the refund request is found PENDING,
  // with no handling of its own, so a malformed body used to be a 500. It is
  // now the shared invalid-JSON 400, before any claim, refund or email.
  describe("malformed body (#5407)", () => {
    function pendingRefundRequest() {
      return {
        id: "refund_1",
        status: "PENDING",
        booking: {
          id: "booking_1",
          checkIn: new Date("2026-07-01"),
          checkOut: new Date("2026-07-03"),
          payment: {
            id: "payment_1",
            stripePaymentIntentId: "pi_1",
            amountCents: 10000,
            refundedAmountCents: 0,
            status: "SUCCEEDED",
          },
          member: { email: "member@example.com" },
        },
        member: {
          id: "member_1",
          firstName: "Alice",
          lastName: "Example",
          email: "member@example.com",
        },
      };
    }

    function putWithBody(body: string) {
      return new NextRequest("http://localhost/api/admin/refund-requests/refund_1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
      });
    }

    it("answers the shared invalid-JSON 400 and claims, refunds and emails nothing", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(pendingRefundRequest());

      const response = await PUT(putWithBody(MALFORMED_JSON_BODY), {
        params: Promise.resolve({ id: "refund_1" }),
      });

      await expectDefaultInvalidJsonAnswer(response);
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
    });

    it("keeps the schema answer for a well-formed body of the wrong shape", async () => {
      mocks.refundRequestFindUnique.mockResolvedValue(pendingRefundRequest());

      const response = await PUT(putWithBody(JSON.stringify({ status: "MAYBE" })), {
        params: Promise.resolve({ id: "refund_1" }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "Validation failed" });
      expect(mocks.refundRequestUpdateMany).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Per-area gate (#2921 / the fork PR #2949 shape). This route declares
// `{ area: "finance", level: "edit" }` and moves member money. Before the sweep
// the mock never received that requirement, so every test above proved only that
// the actor was *some* admin — and re-pointing the literal at
// `{ area: "overview", level: "view" }` would have left the whole file green.
//
// Denials need no fixtures: `requireAdmin` answers before the handler reads the
// refund request, so a 403 plus an untouched transaction is the whole assertion.
// The positive control is every test above, which approves refunds as a full
// ADMIN and does hold `finance: edit`.
// ---------------------------------------------------------------------------
describe("per-area gate on PUT /api/admin/refund-requests/[id] (#2921)", () => {
  function approveRequest() {
    return new NextRequest(
      "http://localhost/api/admin/refund-requests/refund_1",
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "127.0.0.1",
        },
        body: JSON.stringify({ status: "APPROVED", approvedAmountCents: 2500 }),
      },
    );
  }

  const routeParams = { params: Promise.resolve({ id: "refund_1" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveSessionUser.mockResolvedValue(null);
  });

  it("refuses a view-only admin, so the level half of finance:edit is real", async () => {
    mocks.auth.mockResolvedValue(readOnlyAdminSession);

    const response = await PUT(approveRequest(), routeParams);

    expect(response.status).toBe(403);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });

  it("refuses an admin with no finance access, so the area half is real", async () => {
    mocks.auth.mockResolvedValue(contentAdminSession);

    const response = await PUT(approveRequest(), routeParams);

    expect(response.status).toBe(403);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });
});
