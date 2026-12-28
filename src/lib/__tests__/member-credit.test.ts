import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adjustmentIsNamedDeduction, adjustmentIsOverlapMark, NAMED_DEDUCTION_WHERE, OVERLAP_MARK_WHERE } from "@/lib/admin-credit-grant-account";
import type { CardPlanHeldBack } from "@/lib/card-plan-held-back";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { matchesWhere } from "./support/prisma-where";

// ── Mock Prisma ─────────────────────────────────────────────────────────────

const prismaMock = {
  bookingEvent: { create: vi.fn().mockResolvedValue({}) },
  memberCredit: {
    aggregate: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    findUnique: vi.fn(),
    // #5204: no converted lot, so an own-money grant is not refused.
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    groupBy: vi.fn().mockResolvedValue([]),
    update: vi.fn(),
  },
  memberCreditNoteAllocation: {
    groupBy: vi.fn().mockResolvedValue([]),
  },
  // #5204: no overpayment-backed credit here.
  memberCreditCashAllocation: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { heldCents: null } })), groupBy: vi.fn(async () => []) },
  memberCreditCashReturn: { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) },
  xeroSyncOperation: {
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
  },
  auditLog: {
    create: vi.fn(),
    // #5527: the request queue reads a withdrawal from its audit row.
    findMany: vi.fn<(args?: any) => Promise<any[]>>(async () => []),
  },
  adminCreditAdjustmentRequest: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn<(args?: any) => Promise<any[]>>(async () => []),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  payment: { findUnique: vi.fn() },
  // #5204: a conversion's document and the member whose contact it must be.
  xeroCashCredit: { findUnique: vi.fn(), findMany: vi.fn<(args?: any) => Promise<any[]>>(async () => []) },
  member: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
  // #5527: the receipt account's Xero code, and the club's calendar for the receipt's date.
  xeroAccountMapping: { findUnique: vi.fn(async () => ({ code: "090", itemCode: null })) },
  clubTimeSettings: { findUnique: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) },
  cancellationPolicy: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  $executeRaw: vi.fn().mockResolvedValue(undefined),
  $transaction: vi.fn(),
};

prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => unknown) =>
  callback(prismaMock)
);

vi.mock("@/lib/prisma", () => ({
  prisma: prismaMock,
}));

// #3599: every credit writer posts the booking's ledger lines through the one
// sync, inside its own client. The sync itself is proved in
// `booking-ledger-credit-sync.test.ts` and against Postgres; here it is a spy,
// so these suites keep testing the credit rows and can assert the handoff.
const mockSyncBookingLedgerCredits = vi.fn().mockResolvedValue(undefined);
// #4517 (M5c): approval resolves the journal itself; inactive unless a case sets `journalState.context`, so the
// credit doors post nothing. A case that sets it reads the plan each door would post from `journalState.posted`.
const journalState = vi.hoisted(() => ({ context: null as unknown }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: async () => journalState.context ?? { inactive: "unusable-currency", detail: "unit test" },
}));
vi.mock("@/lib/member-money/internal/post", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/post")),
  postMemberMoneyEvent: vi.fn(async () => null),
}));
/** The account the approved grant's posted plan debits, with the journal active for that one approval. */
async function approvedGrantDebit(approve: () => Promise<unknown>): Promise<string | undefined> {
  const { memberMoneyTestContext } = await import("./support/member-money-fixtures");
  const { postMemberMoneyEvent } = await import("@/lib/member-money/internal/post");
  vi.mocked(postMemberMoneyEvent).mockClear();
  journalState.context = memberMoneyTestContext();
  try { await approve(); } finally { journalState.context = null; }
  const plan = vi.mocked(postMemberMoneyEvent).mock.calls.map((call) => call[2]).find((candidate) => candidate.kind === "CREDIT_GRANT");
  return plan && plan.kind !== "ZERO" ? plan.legs.find((leg) => leg.side === "DEBIT")?.account : undefined;
}
vi.mock("@/lib/booking-ledger-credit-sync", () => ({
  syncBookingLedgerCredits: mockSyncBookingLedgerCredits,
}));

const mockApplyLocalRefundAllocation = vi.fn();
const mockReadCardPlanHeldBack = vi.fn<(...args: unknown[]) => Promise<CardPlanHeldBack>>(async () => ({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: new Map(), owedHeldCents: 0 }));
const mockStartXeroSyncOperation = vi.fn();
const mockKickQueuedXeroOutbox = vi.fn().mockResolvedValue(null);
const mockRepairLegacyAppliedCreditNoteAllocationsForBooking = vi.fn();

vi.mock("@/lib/payment-transactions", () => ({
  applyLocalRefundAllocation: mockApplyLocalRefundAllocation,
  lockPaymentForRefundedTotal: vi.fn(async () => undefined),
}));
vi.mock("@/lib/card-plan-held-back", () => ({
  readCardPlanHeldBack: (...args: unknown[]) => mockReadCardPlanHeldBack(...args),
}));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.join(":"),
  startXeroSyncOperation: mockStartXeroSyncOperation,
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  kickQueuedXeroOutboxOperationsIfConnected: (...args: unknown[]) => mockKickQueuedXeroOutbox(...args),
}));
// #5241: a deduction's reservation (noted credit, its Xero correction) is proved in
// `admin-credit-deduction-reserve.test.ts` and against Postgres. Here it writes the
// plain deduction row, so these suites keep testing the approval around it.
const plainDeductionReserve = async (tx: any, request: any) => ({
  credit: await tx.memberCredit.create({
    data: { memberId: request.memberId, amountCents: request.amountCents, type: "ADMIN_ADJUSTMENT", description: request.description, requestedById: request.requestedById, approvedById: request.approvedById, approvalRequestId: request.id },
  }),
  correctionId: null,
});
const mockReserveNotedCreditDeduction = vi.fn<(tx: any, request: any) => Promise<{ credit: any; correctionId: string | null }>>(plainDeductionReserve);
vi.mock("@/lib/admin-credit-deduction-reserve", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-credit-deduction-reserve")),
  reserveNotedCreditDeduction: (tx: unknown, request: unknown) => mockReserveNotedCreditDeduction(tx, request),
}));
// #5204: a conversion's approval reads its document from Xero; never live here.
const mockReadXeroCashCreditDocument = vi.fn();
vi.mock("@/lib/xero-cash-credits", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-cash-credits")),
  readXeroCashCreditDocument: (...args: unknown[]) => mockReadXeroCashCreditDocument(...args),
}));
vi.mock("@/lib/xero-applied-credit-allocation-repair", () => ({
  repairLegacyAppliedCreditNoteAllocationsForBooking:
    mockRepairLegacyAppliedCreditNoteAllocationsForBooking,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

function aggregateResult(amountCents: number | null) {
  return {
    _sum: { amountCents },
    _count: null,
    _avg: null,
    _max: null,
    _min: null,
  } as any;
}

type PendingAdjustmentRequest = {
  id: string;
  memberId: string;
  amountCents: number;
  description: string;
  idempotencyKey: string;
  status: string;
  requestedById: string;
  grantAccount: "MEMBER_OWN_MONEY" | "GOODWILL" | null;
  xeroCashCreditId: string | null;
  ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" | "STRIPE_BANK" | null;
  overlapGrantRequestId: string | null;
  overlapXeroCashCreditId: string | null;
  reviewedById?: string;
  reviewedAt?: Date;
};

function pendingRequest(
  overrides: Record<string, unknown> = {}
): PendingAdjustmentRequest {
  return {
    id: "req-1",
    memberId: "member-1",
    amountCents: 2500,
    description: "Service recovery",
    idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
    status: "PENDING",
    requestedById: "admin-requester",
    grantAccount: "GOODWILL",
    xeroCashCreditId: null,
    ownMoneyReceiptAccount: null,
    overlapGrantRequestId: null,
    overlapXeroCashCreditId: null,
    ...overrides,
  };
}

// ── Tests: Credit Balance Helpers ───────────────────────────────────────────

describe("member-credit helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getMemberCreditBalance", () => {
    it("returns 0 when no credits exist", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({
        _sum: { amountCents: null },
        _count: null, _avg: null, _max: null, _min: null,
      } as any);

      const { getMemberCreditBalance } = await import("@/lib/member-credit");
      const balance = await getMemberCreditBalance("member-1");

      expect(balance).toBe(0);
    });

    it("returns correct sum of mixed credits", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({
        _sum: { amountCents: 3000 },
        _count: null, _avg: null, _max: null, _min: null,
      } as any);

      const { getMemberCreditBalance } = await import("@/lib/member-credit");
      const balance = await getMemberCreditBalance("member-1");

      expect(balance).toBe(3000);
    });

    it("accepts optional transaction client", async () => {
      const txClient = {
        memberCredit: {
          aggregate: vi.fn().mockResolvedValue({
            _sum: { amountCents: 5000 },
          }),
        },
      };

      const { prisma } = await import("@/lib/prisma");
      const { getMemberCreditBalance } = await import("@/lib/member-credit");
      const balance = await getMemberCreditBalance("member-1", txClient as any);

      expect(balance).toBe(5000);
      expect(txClient.memberCredit.aggregate).toHaveBeenCalled();
      expect(prisma.memberCredit.aggregate).not.toHaveBeenCalled();
    });
  });

  describe("createCancellationCredit", () => {
    it("creates a CANCELLATION_REFUND record with correct fields", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-1" } as any);

      const { createCancellationCredit } = await import("@/lib/member-credit");
      // #4685: the id is what the account-credit note's row names for its stamp.
      await expect(createCancellationCredit(prisma as any, "member-1", 5000, "booking-abc12345", "xero-cn-1")).resolves.toBe("credit-1");

      expect(prisma.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: 5000,
          type: "CANCELLATION_REFUND",
          sourceBookingId: "booking-abc12345",
          xeroCreditNoteId: "xero-cn-1",
        }),
      });
      expect(mockSyncBookingLedgerCredits).toHaveBeenCalledWith({
        bookingId: "booking-abc12345",
        store: prisma,
      });
    });

    it("writes the settlement through the supplied client and propagates an insert failure", async () => {
      const tx = {
        memberCredit: { create: vi.fn().mockResolvedValue({ id: "credit-tx" }) },
        bookingEvent: { create: vi.fn().mockResolvedValue({}) },
      };
      const { createCancellationCredit } = await import("@/lib/member-credit");
      await expect(createCancellationCredit(tx as any, "member-1", 3000, "booking-tx")).resolves.toBe("credit-tx");
      expect(tx.bookingEvent.create).toHaveBeenCalledWith({ data: {
        bookingId: "booking-tx", type: "CREDITED", amountCents: 3000,
        reason: "Cancellation refund held as account credit.",
      } });
      expect(mockSyncBookingLedgerCredits).toHaveBeenCalledWith({ bookingId: "booking-tx", store: tx });
      expect(prismaMock.bookingEvent.create).not.toHaveBeenCalled();
      const failure = new Error("event refused");
      tx.bookingEvent.create.mockRejectedValueOnce(failure);
      await expect(createCancellationCredit(tx as any, "member-1", 3000, "booking-tx")).rejects.toBe(failure);
    });

    it("handles missing Xero credit note ID", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-2" } as any);

      const { createCancellationCredit } = await import("@/lib/member-credit");
      await createCancellationCredit(prisma as any, "member-1", 3000, "booking-xyz");

      expect(prisma.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          xeroCreditNoteId: null,
        }),
      });
    });
  });

  describe("createBookingModificationCredit", () => {
    it("creates a traceable BOOKING_MODIFICATION_REFUND record", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({} as any);

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      await createBookingModificationCredit(
        "member-1",
        3750,
        "booking-abc12345",
        "mod-1"
      );

      expect(prisma.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: 3750,
          type: "BOOKING_MODIFICATION_REFUND",
          sourceBookingId: "booking-abc12345",
          sourceBookingModificationId: "mod-1",
          xeroCreditNoteId: null,
        }),
      });
      expect(mockSyncBookingLedgerCredits).toHaveBeenCalledWith({
        bookingId: "booking-abc12345",
        store: prisma,
      });
    });

    it("does not duplicate credit for the same booking modification", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findUnique).mockResolvedValue({
        id: "credit-1",
        memberId: "member-1",
        amountCents: 3750,
        type: "BOOKING_MODIFICATION_REFUND",
        sourceBookingId: "booking-abc12345",
        sourceBookingModificationId: "mod-1",
        xeroCreditNoteId: null,
      } as any);

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      await createBookingModificationCredit(
        "member-1",
        3750,
        "booking-abc12345",
        "mod-1"
      );

      expect(prisma.memberCredit.create).not.toHaveBeenCalled();
    });

    it("allocates the credit against the payment when paymentId is provided (#1031)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({} as any);

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      await createBookingModificationCredit(
        "member-1",
        3750,
        "booking-abc12345",
        "mod-1",
        undefined,
        undefined,
        "payment-1"
      );

      expect(mockApplyLocalRefundAllocation).toHaveBeenCalledWith({
        paymentId: "payment-1",
        amountCents: 3750,
        store: prisma,
        heldBackByTransaction: expect.any(Map),
        journal: undefined,
      });
    });

    // ALP-1056 (`INV-PAY-145`, `INV-PAY-150`): the merged card-plan hold-back, a live superseded capture's and what an
    // open card refund row owes, never the superseded part alone, read after the Payment row is locked.
    // MUTATION: pass `heldBack.superseded.byTransaction` and the allocation is handed the superseded charge alone.
    it("passes the card plan's merged hold-back into the allocation and locks the payment after the credit (#4872, ALP-1056)", async () => {
      const { prisma } = await import("@/lib/prisma");
      const superseded = new Map([["txn-superseded", 6_500]]);
      const merged = new Map([["txn-superseded", 6_500], ["txn-change", 10_000]]);
      mockReadCardPlanHeldBack.mockResolvedValueOnce({ superseded: { byTransaction: superseded, totalCents: 6_500 }, byTransaction: merged, owedHeldCents: 10_000 });
      vi.mocked(prisma.memberCredit.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({} as any);

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      const { lockPaymentForRefundedTotal } = await import("@/lib/payment-transactions");
      await createBookingModificationCredit("member-1", 3750, "booking-abc12345", "mod-held", undefined, undefined, "payment-1");

      expect(prisma.memberCredit.create).toHaveBeenCalled();
      expect(lockPaymentForRefundedTotal).toHaveBeenCalledWith(prisma, "payment-1");
      expect(mockReadCardPlanHeldBack).toHaveBeenCalledWith(prisma, "payment-1");
      expect(vi.mocked(prisma.memberCredit.create).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(lockPaymentForRefundedTotal).mock.invocationCallOrder[0]!,
      );
      expect(vi.mocked(lockPaymentForRefundedTotal).mock.invocationCallOrder[0]).toBeLessThan(mockReadCardPlanHeldBack.mock.invocationCallOrder.at(-1)!);
      expect(mockApplyLocalRefundAllocation).toHaveBeenCalledWith({
        paymentId: "payment-1",
        amountCents: 3750,
        store: prisma,
        heldBackByTransaction: merged,
        journal: undefined,
      });
    });

    it("skips allocation on an idempotent replay (#1031)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findUnique).mockResolvedValue({
        id: "credit-1",
        memberId: "member-1",
        amountCents: 3750,
        type: "BOOKING_MODIFICATION_REFUND",
        sourceBookingId: "booking-abc12345",
        sourceBookingModificationId: "mod-1",
        xeroCreditNoteId: null,
      } as any);

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      await createBookingModificationCredit(
        "member-1",
        3750,
        "booking-abc12345",
        "mod-1",
        undefined,
        undefined,
        "payment-1"
      );

      expect(mockApplyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it("replays safely after a unique conflict", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findUnique)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: "credit-1",
          memberId: "member-1",
          amountCents: 3750,
          type: "BOOKING_MODIFICATION_REFUND",
          sourceBookingId: "booking-abc12345",
          sourceBookingModificationId: "mod-1",
          xeroCreditNoteId: null,
        } as any);
      vi.mocked(prisma.memberCredit.create).mockRejectedValueOnce({ code: "P2002" });

      const { createBookingModificationCredit } = await import("@/lib/member-credit");
      await createBookingModificationCredit(
        "member-1",
        3750,
        "booking-abc12345",
        "mod-1"
      );

      expect(prisma.memberCredit.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("applyCreditToBooking", () => {
    it("creates a negative BOOKING_APPLIED record", async () => {
      const txClient = {
        $executeRaw: vi.fn().mockResolvedValue(undefined),
        memberCredit: {
          aggregate: vi.fn().mockResolvedValue({
            _sum: { amountCents: 10000 },
          }),
          create: vi.fn().mockResolvedValue({} as any),
        },
      };

      const { applyCreditToBooking } = await import("@/lib/member-credit");
      await applyCreditToBooking("member-1", 5000, "booking-new", txClient as any, CLUB_FORMAT_TEST);

      expect(txClient.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: -5000,
          type: "BOOKING_APPLIED",
          appliedToBookingId: "booking-new",
        }),
      });
      expect(mockSyncBookingLedgerCredits).toHaveBeenCalledWith({
        bookingId: "booking-new",
        store: txClient,
      });
    });

    it("throws if insufficient balance", async () => {
      const txClient = {
        $executeRaw: vi.fn().mockResolvedValue(undefined),
        memberCredit: {
          aggregate: vi.fn().mockResolvedValue({
            _sum: { amountCents: 2000 },
          }),
        },
      };

      const { applyCreditToBooking } = await import("@/lib/member-credit");
      await expect(
        applyCreditToBooking("member-1", 5000, "booking-new", txClient as any, CLUB_FORMAT_TEST)
      ).rejects.toThrow("Insufficient credit balance");
    });

    it("throws if amount is zero or negative", async () => {
      const txClient = {
        $executeRaw: vi.fn().mockResolvedValue(undefined),
        memberCredit: { aggregate: vi.fn() },
      };

      const { applyCreditToBooking } = await import("@/lib/member-credit");
      await expect(
        applyCreditToBooking("member-1", 0, "booking-new", txClient as any, CLUB_FORMAT_TEST)
      ).rejects.toThrow("Credit amount must be positive");
    });
  });

  describe("restoreCreditFromBooking", () => {
    it("takes the member credit-ledger lock before reading the applied rows when it joins a transaction (#3792)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -3000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.$executeRaw).mockClear();

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      await restoreCreditFromBooking("member-1", "booking-locked", prisma as any);

      const lockCall = vi.mocked(prisma.$executeRaw).mock.calls.findIndex(([strings, ...values]) => {
        // `Array.isArray` would narrow the tagged template to `any[]`, which cannot be passed to `Prisma.sql`.
        if (!("raw" in strings)) return false;
        const bound = Prisma.sql(strings, ...values).values;
        return bound.includes("member-credit-ledger") && bound.includes("member-1");
      });
      expect(lockCall).toBeGreaterThanOrEqual(0);
      expect(vi.mocked(prisma.$executeRaw).mock.invocationCallOrder[lockCall]).toBeLessThan(
        vi.mocked(prisma.memberCredit.findMany).mock.invocationCallOrder[0],
      );
    });

    it("takes no lock outside a transaction: an advisory xact lock there would be released at once (#3792)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([]);
      vi.mocked(prisma.$executeRaw).mockClear();

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      await restoreCreditFromBooking("member-1", "booking-no-tx");

      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("restores the FULL applied total when no override is passed (guards the payment-reconciliation system void, #1164)", async () => {
      // The capacity_failed system void in payment-reconciliation.ts calls this
      // with no override and MUST still restore 100% — a system void never
      // penalises the member. This is an explicit assertion, not an assumption.
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -3000, type: "BOOKING_APPLIED" },
        { id: "c2", amountCents: -2000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking("member-1", "booking-cancelled");

      expect(restored).toBe(5000);
      // #1636: the restore now inserts via createMany + skipDuplicates (ON
      // CONFLICT DO NOTHING on the unique restoredFromBookingId key).
      expect(prisma.memberCredit.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            memberId: "member-1",
            amountCents: 5000,
            type: "CANCELLATION_REFUND",
            sourceBookingId: "booking-cancelled",
            restoredFromBookingId: "booking-cancelled",
          }),
        ],
        skipDuplicates: true,
      });
      expect(mockSyncBookingLedgerCredits).toHaveBeenCalledWith({
        bookingId: "booking-cancelled",
        store: prisma,
      });
    });

    it("restores the SIGNED net (not the abs-sum) when the ledger carries an F20 clamp offset (#1887 F2)", async () => {
      // A card booking applied 4000 then repriced down: the F20 clamp appended a
      // POSITIVE +1000 BOOKING_APPLIED offset, netting applied to 3000. The
      // DEFAULT (no-override) restore MUST return the net 3000, not Σ|amount|
      // (5000) — over-restoring by 2×excess would mint credit from nothing.
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -4000, type: "BOOKING_APPLIED" },
        { id: "c2", amountCents: 1000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking("member-1", "booking-clamped");

      expect(restored).toBe(3000);
      expect(prisma.memberCredit.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ amountCents: 3000 })],
        skipDuplicates: true,
      });
    });

    it("restores exactly the tiered override when one is passed (#1164)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -3000, type: "BOOKING_APPLIED" },
        { id: "c2", amountCents: -2000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      // Tiered override of 2500 against a 5000 applied total restores 2500.
      const restored = await restoreCreditFromBooking(
        "member-1",
        "booking-cancelled",
        undefined,
        2500
      );

      expect(restored).toBe(2500);
      expect(prisma.memberCredit.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            memberId: "member-1",
            amountCents: 2500,
            type: "CANCELLATION_REFUND",
            sourceBookingId: "booking-cancelled",
            restoredFromBookingId: "booking-cancelled",
          }),
        ],
        skipDuplicates: true,
      });
    });

    it("caps the override at the applied total in the safe (never over-restore) direction (#1164)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -3000, type: "BOOKING_APPLIED" },
        { id: "c2", amountCents: -2000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      // Override 9000 exceeds the 5000 applied total -> capped to 5000.
      const restored = await restoreCreditFromBooking(
        "member-1",
        "booking-cancelled",
        undefined,
        9000
      );

      expect(restored).toBe(5000);
      expect(prisma.memberCredit.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ amountCents: 5000 })],
        skipDuplicates: true,
      });
    });

    it("returns 0 and writes nothing when the override is 0 (#1164)", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -5000, type: "BOOKING_APPLIED" },
      ] as any);

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking(
        "member-1",
        "booking-cancelled",
        undefined,
        0
      );

      expect(restored).toBe(0);
      expect(prisma.memberCredit.createMany).not.toHaveBeenCalled();
    });

    it("returns 0 when no credit was applied", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([]);

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking("member-1", "booking-new");

      expect(restored).toBe(0);
      expect(prisma.memberCredit.createMany).not.toHaveBeenCalled();
    });

    it("conserves the ledger: a never-captured cancel restore nets applied credit to 0 (#1547)", async () => {
      // Real restore math with no override: apply X (a −X BOOKING_APPLIED row),
      // then restore on cancel writes exactly +X as CANCELLATION_REFUND with the
      // booking as sourceBookingId, so Σ(applied) + restored === 0.
      const { prisma } = await import("@/lib/prisma");
      const appliedRows = [
        { id: "c1", amountCents: -8000, type: "BOOKING_APPLIED" },
        { id: "c2", amountCents: -4000, type: "BOOKING_APPLIED" },
      ];
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue(
        appliedRows as never
      );
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking("member-1", "booking-nc");

      const appliedSum = appliedRows.reduce((s, r) => s + r.amountCents, 0);
      expect(restored).toBe(12000);
      const createManyData = vi.mocked(prisma.memberCredit.createMany).mock
        .calls[0][0]!.data;
      const createdRow = Array.isArray(createManyData)
        ? createManyData[0]
        : createManyData;
      expect(createdRow).toMatchObject({
        amountCents: 12000,
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking-nc",
      });
      // Ledger conservation: the negative applied rows plus the positive restore
      // net exactly to zero.
      expect(appliedSum + restored).toBe(0);
    });

    // ── #1636: structural single-restore per booking ────────────────────────
    it("is a no-op returning 0 when a restore row for the booking already exists (idempotent re-call)", async () => {
      // The unique restoredFromBookingId makes the insert an ON CONFLICT DO
      // NOTHING; a second restore of the same booking inserts nothing (count 0)
      // and MUST return 0 — never a second credit — WITHOUT throwing or aborting
      // the caller's transaction. This is the defence the issue exists for: if a
      // future per-lodge lock split lets two credit-restoring paths race off the
      // shared lock(1), the DB — not the lock — guarantees single-restore.
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -5000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 0 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const restored = await restoreCreditFromBooking("member-1", "booking-dup");

      expect(restored).toBe(0);
      // It still ATTEMPTED the insert (the conflict is resolved in-DB, not by a
      // pre-read) with skipDuplicates so the conflict does not raise.
      expect(prisma.memberCredit.createMany).toHaveBeenCalledTimes(1);
      expect(prisma.memberCredit.createMany).toHaveBeenCalledWith(
        expect.objectContaining({ skipDuplicates: true })
      );
    });

    it("simulates both restore callers: the first restores the amount, the second is a structural no-op", async () => {
      // Two callers (e.g. booking-cancel and the IB release cron) restore the
      // SAME booking. The first insert wins (count 1 -> amount); the second hits
      // the unique restoredFromBookingId and is skipped (count 0 -> 0). Net
      // ledger effect: exactly one restore row, never two.
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -4000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany)
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const { restoreCreditFromBooking } = await import("@/lib/member-credit");
      const first = await restoreCreditFromBooking("member-1", "booking-race");
      const second = await restoreCreditFromBooking("member-1", "booking-race");

      expect(first).toBe(4000);
      expect(second).toBe(0);
      expect(prisma.memberCredit.createMany).toHaveBeenCalledTimes(2);
    });

    it("permits the legitimate multi-CANCELLATION_REFUND shape: restore carries the dedupe key, createCancellationCredit does not (they coexist for one booking)", async () => {
      // The dedupe key is restore-SPECIFIC on purpose. A booking can legitimately
      // hold BOTH a restore row (reversing applied credit) AND a held-as-credit
      // refund row (createCancellationCredit) — both type=CANCELLATION_REFUND with
      // the same sourceBookingId (booking-cancel.ts paid credit path). Only the
      // restore row sets restoredFromBookingId, so the unique constraint never
      // rejects the held-as-credit refund. This proves the design still permits
      // the multi-row shape a naive unique(sourceBookingId, type) would break.
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
        { id: "c1", amountCents: -3000, type: "BOOKING_APPLIED" },
      ] as any);
      vi.mocked(prisma.memberCredit.createMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({} as any);

      const { restoreCreditFromBooking, createCancellationCredit } = await import(
        "@/lib/member-credit"
      );

      await restoreCreditFromBooking("member-1", "booking-both", undefined, 3000);
      await createCancellationCredit(prisma as any, "member-1", 2000, "booking-both");

      // Restore row: type=CANCELLATION_REFUND, sourceBookingId set, AND the
      // restore-specific dedupe key set.
      const restoreManyData = vi.mocked(prisma.memberCredit.createMany).mock
        .calls[0][0]!.data;
      const restoreRow = Array.isArray(restoreManyData)
        ? restoreManyData[0]
        : restoreManyData;
      expect(restoreRow).toMatchObject({
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking-both",
        restoredFromBookingId: "booking-both",
      });

      // Held-as-credit refund row: type=CANCELLATION_REFUND, SAME sourceBookingId,
      // but NO restoredFromBookingId — so the unique constraint cannot reject it.
      const cancellationRow = vi.mocked(prisma.memberCredit.create).mock.calls[0][0]
        .data;
      expect(cancellationRow).toMatchObject({
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking-both",
      });
      expect(cancellationRow).not.toHaveProperty("restoredFromBookingId");
    });
  });

  // F20 (#1887): a pre-payment reduction can drop finalPriceCents below the
  // credit applied at create; the clamp refunds the excess and nets the applied
  // credit down to the new price so the booking can never dead-end unpayable
  // with credit over-consumed.
  describe("clampAppliedCreditToBookingPrice", () => {
    function makeTx(appliedNetCents: number) {
      return {
        $executeRaw: vi.fn().mockResolvedValue(undefined),
        xeroSyncOperation: { findMany: vi.fn().mockResolvedValue([]) },
        booking: { findUnique: vi.fn().mockResolvedValue(null) },
        memberCreditNoteAllocation: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }),
        },
        // #5204: no overpayment-backed credit here.
        memberCreditCashAllocation: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { heldCents: null } })), groupBy: vi.fn(async () => []) },
        memberCreditCashReturn: { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) },
        memberCredit: {
          // deriveBookingAppliedCreditCents reads Σ BOOKING_APPLIED (negative);
          // magnitude is the applied credit.
          aggregate: vi
            .fn()
            .mockResolvedValue({ _sum: { amountCents: appliedNetCents } }),
          create: vi.fn().mockResolvedValue({} as any),
        },
      };
    }

    it("refunds the over-consumed slice and clamps applied credit to the new price", async () => {
      // Applied 4000, reprice to 3000 -> return 1000, net applied 3000.
      const tx = makeTx(-4000);
      const { clampAppliedCreditToBookingPrice } = await import(
        "@/lib/member-credit"
      );

      const result = await clampAppliedCreditToBookingPrice(
        { memberId: "member-1", bookingId: "booking-x", newWorthCents: 3000, format: CLUB_FORMAT_TEST },
        tx as any,
      );

      expect(result).toEqual({
        appliedCreditCents: 3000,
        refundedExcessCents: 1000,
      });
      // A positive BOOKING_APPLIED offset returns the excess to the member's
      // balance and nets the applied credit down to the new price.
      expect(tx.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: 1000,
          type: "BOOKING_APPLIED",
          appliedToBookingId: "booking-x",
        }),
      });
      // It serialises on the member-credit ledger lock first.
      expect(tx.$executeRaw).toHaveBeenCalled();
    });

    it("atomically queues IB Xero deallocation for the clamped target", async () => {
      const tx = makeTx(-4000);
      tx.booking.findUnique.mockResolvedValue({
        payment: { id: "payment-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" },
      });
      tx.memberCreditNoteAllocation.aggregate.mockResolvedValue({ _sum: { amountCents: 4000 } });
      const { clampAppliedCreditToBookingPrice } = await import("@/lib/member-credit");
      await clampAppliedCreditToBookingPrice(
        { memberId: "member-1", bookingId: "booking-ib", newWorthCents: 3000, format: CLUB_FORMAT_TEST },
        tx as any
      );
      expect(
        mockRepairLegacyAppliedCreditNoteAllocationsForBooking,
      ).toHaveBeenCalledWith("booking-ib", "inv-1", tx, CLUB_FORMAT_TEST);
      expect(mockStartXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({
        operationType: "UPDATE",
        correlationKey: "booking:booking-ib:applied-credit-deallocation:3000:v1",
        requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION", bookingId: "booking-ib" },
        store: tx,
      }));
    });

    it("fences a competing clamp before its first ledger mutation", async () => {
      const tx = makeTx(-4000);
      tx.booking.findUnique.mockResolvedValue({
        payment: { id: "payment-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" },
      });
      tx.xeroSyncOperation.findMany.mockResolvedValue([{
        id: "dealloc-pending",
        status: "PENDING",
        requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION" },
      }]);
      const { clampAppliedCreditToBookingPrice } = await import("@/lib/member-credit");

      await expect(
        clampAppliedCreditToBookingPrice(
          { memberId: "member-1", bookingId: "booking-ib", newWorthCents: 3000, format: CLUB_FORMAT_TEST },
          tx as any,
        ),
      ).rejects.toThrow("dealloc-pending is PENDING");
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.xeroSyncOperation.findMany.mock.invocationCallOrder[0],
      );
    });

    it("is a no-op when applied credit still fits the new price", async () => {
      const tx = makeTx(-3000);
      const { clampAppliedCreditToBookingPrice } = await import(
        "@/lib/member-credit"
      );

      const result = await clampAppliedCreditToBookingPrice(
        { memberId: "member-1", bookingId: "booking-y", newWorthCents: 5000, format: CLUB_FORMAT_TEST },
        tx as any,
      );

      expect(result).toEqual({
        appliedCreditCents: 3000,
        refundedExcessCents: 0,
      });
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
    });

    it("is a no-op when applied credit exactly equals the new price (fully covered, nothing over-consumed)", async () => {
      const tx = makeTx(-3000);
      const { clampAppliedCreditToBookingPrice } = await import(
        "@/lib/member-credit"
      );

      const result = await clampAppliedCreditToBookingPrice(
        { memberId: "member-1", bookingId: "booking-z", newWorthCents: 3000, format: CLUB_FORMAT_TEST },
        tx as any,
      );

      expect(result).toEqual({
        appliedCreditCents: 3000,
        refundedExcessCents: 0,
      });
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
    });

    it("is idempotent under re-drive: a re-run over the already-clamped ledger writes nothing", async () => {
      // After the first clamp the net applied is exactly newFinalPriceCents, so a
      // retry (transaction re-drive) sees no excess.
      const tx = makeTx(-3000);
      const { clampAppliedCreditToBookingPrice } = await import(
        "@/lib/member-credit"
      );

      const result = await clampAppliedCreditToBookingPrice(
        { memberId: "member-1", bookingId: "booking-x", newWorthCents: 3000, format: CLUB_FORMAT_TEST },
        tx as any,
      );

      expect(result.refundedExcessCents).toBe(0);
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
    });
  });

  describe("giveBackAppliedCredit, the one give-back the clamp and a review share share (#3791)", () => {
    function makeTx(appliedNetCents: number, payment: Record<string, unknown> | null, allocatedCents: number | null) {
      return {
        $executeRaw: vi.fn().mockResolvedValue(undefined),
        xeroSyncOperation: { findMany: vi.fn().mockResolvedValue([]) },
        booking: { findUnique: vi.fn().mockResolvedValue(payment ? { payment } : null) },
        memberCreditNoteAllocation: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: allocatedCents } }),
          count: vi.fn().mockResolvedValue(allocatedCents ? 1 : 0),
        },
        // #5204: no overpayment-backed credit here.
        memberCreditCashAllocation: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { heldCents: null } })), groupBy: vi.fn(async () => []) },
        memberCreditCashReturn: { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) },
        memberCredit: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: appliedNetCents } }),
          create: vi.fn().mockResolvedValue({} as any),
        },
      };
    }
    const ibPayment = {
      id: "payment-1",
      source: "INTERNET_BANKING",
      xeroInvoiceId: "inv-1",
      creditAppliedCents: 20000,
    };
    const giveBack = async (tx: ReturnType<typeof makeTx>, giveBackCentsOf: (applied: number) => number) => {
      const { giveBackAppliedCredit } = await import("@/lib/member-credit");
      return giveBackAppliedCredit(
        { memberId: "member-1", bookingId: "booking-1", giveBackCentsOf, description: "review share", format: CLUB_FORMAT_TEST },
        tx as any,
      );
    };

    it("MUTATION: a review share on a Xero-allocated bank-transfer booking queues the clamp's deallocation to the new applied figure", async () => {
      const tx = makeTx(-20000, ibPayment, 20000);

      const result = await giveBack(tx, () => 5000);

      expect(result).toMatchObject({ appliedCreditCents: 20000, givenBackCents: 5000 });
      expect(tx.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ amountCents: 5000, type: "BOOKING_APPLIED", appliedToBookingId: "booking-1" }),
      });
      // Without this the next inbound sync pulls applied credit back up to
      // Xero's $200 and undoes the give-back (the review's High finding).
      expect(mockRepairLegacyAppliedCreditNoteAllocationsForBooking).toHaveBeenCalledWith("booking-1", "inv-1", tx, CLUB_FORMAT_TEST);
      expect(mockStartXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({
        correlationKey: "booking:booking-1:applied-credit-deallocation:15000:v1",
        localId: "payment-1",
        requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION", bookingId: "booking-1" },
        store: tx,
      }));
    });

    it("MUTATION: never deallocates on a CANCELLED booking - its invoice stands as the cancellation left it", async () => {
      const tx = makeTx(-20000, ibPayment, 20000);
      tx.booking.findUnique.mockResolvedValue({ status: "CANCELLED", payment: ibPayment });

      const result = await giveBack(tx, () => 2500);

      expect(result.givenBackCents).toBe(2500);
      expect(mockRepairLegacyAppliedCreditNoteAllocationsForBooking).not.toHaveBeenCalled();
      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: says which deallocation fences it, so a FAILED one can be told from one in flight", async () => {
      const tx = makeTx(-20000, ibPayment, 20000);
      tx.xeroSyncOperation.findMany.mockResolvedValue([{ id: "dealloc-failed", status: "FAILED", requestPayload: {} }]);
      const { needsOperatorXeroRetry, XeroAppliedCreditOperationBusyError } = await import(
        "@/lib/xero-applied-credit-operation-serialization"
      );

      const error = await giveBack(tx, () => 5000).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(XeroAppliedCreditOperationBusyError);
      expect(needsOperatorXeroRetry(error as InstanceType<typeof XeroAppliedCreditOperationBusyError>)).toBe(true);
      expect(needsOperatorXeroRetry(new XeroAppliedCreditOperationBusyError("x", "PENDING"))).toBe(false);
    });

    it("MUTATION: marks a review's give-back row with its booking as source, and the clamp's with none", async () => {
      const tx = makeTx(-20000, null, null);
      const { giveBackAppliedCredit } = await import("@/lib/member-credit");

      await giveBackAppliedCredit(
        { memberId: "member-1", bookingId: "booking-1", giveBackCentsOf: () => 5000, description: "review share", format: CLUB_FORMAT_TEST, sourceBookingId: "booking-1" },
        tx as any,
      );
      await giveBack(tx, () => 1000);

      expect(tx.memberCredit.create.mock.calls[0]![0]).toMatchObject({ data: { sourceBookingId: "booking-1" } });
      expect(tx.memberCredit.create.mock.calls[1]![0].data).not.toHaveProperty("sourceBookingId");
    });

    it("MUTATION: queues no deallocation where Xero already holds no more than the new applied figure", async () => {
      const tx = makeTx(-20000, ibPayment, 15000);

      await giveBack(tx, () => 5000);

      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION (#3809): a card booking whose credit #1641 allocated has its slices checked against their provenance, then deallocated", async () => {
      const tx = makeTx(-10000, { ...ibPayment, source: "STRIPE", creditAppliedCents: 10000 }, 10000);

      await giveBack(tx, () => 5000);

      expect(mockRepairLegacyAppliedCreditNoteAllocationsForBooking).toHaveBeenCalledWith("booking-1", "inv-1", tx, CLUB_FORMAT_TEST);
      expect(mockStartXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({
        correlationKey: "booking:booking-1:applied-credit-deallocation:5000:v1",
      }));
    });

    it("a card booking whose credit was never allocated (#3836) takes no Xero step", async () => {
      const tx = makeTx(-10000, { ...ibPayment, source: "STRIPE", creditAppliedCents: 10000 }, null);

      await giveBack(tx, () => 5000);

      expect(mockRepairLegacyAppliedCreditNoteAllocationsForBooking).not.toHaveBeenCalled();
      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: takes no Xero step for a booking with no internet-banking invoice", async () => {
      const tx = makeTx(-20000, { ...ibPayment, source: "STRIPE", xeroInvoiceId: null }, 20000);

      await giveBack(tx, () => 5000);

      expect(mockRepairLegacyAppliedCreditNoteAllocationsForBooking).not.toHaveBeenCalled();
      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: asks for the amount under the lock, with the applied credit and payment, and never gives back more than is applied", async () => {
      const tx = makeTx(-3000, ibPayment, null);
      const giveBackCentsOf = vi.fn().mockReturnValue(5000);

      const result = await giveBack(tx, giveBackCentsOf);

      expect(giveBackCentsOf).toHaveBeenCalledWith(3000, ibPayment);
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(giveBackCentsOf.mock.invocationCallOrder[0]);
      expect(result.givenBackCents).toBe(3000);
      expect(tx.memberCredit.create).toHaveBeenCalledWith({ data: expect.objectContaining({ amountCents: 3000 }) });
    });

    it("writes nothing, and takes no Xero step, when there is nothing to give back", async () => {
      const tx = makeTx(-20000, ibPayment, 20000);

      expect((await giveBack(tx, () => 0)).givenBackCents).toBe(0);
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
      expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    });

    it("refuses while an applied-credit deallocation is in flight, before it asks or writes", async () => {
      const tx = makeTx(-20000, ibPayment, 20000);
      tx.xeroSyncOperation.findMany.mockResolvedValue([{
        id: "dealloc-pending",
        status: "PENDING",
        requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION" },
      }]);
      const giveBackCentsOf = vi.fn().mockReturnValue(5000);

      await expect(giveBack(tx, giveBackCentsOf)).rejects.toThrow("dealloc-pending is PENDING");
      expect(giveBackCentsOf).not.toHaveBeenCalled();
      expect(tx.memberCredit.create).not.toHaveBeenCalled();
    });
  });

  describe("createAdminAdjustment", () => {
    it("creates a pending admin adjustment request", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.adminCreditAdjustmentRequest.create).mockResolvedValue({
        ...pendingRequest({
          amountCents: 2000,
          description: "Goodwill credit",
          requestedById: "admin-1",
        }),
      } as any);
      vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const result = await createAdminAdjustmentRequest(
        "member-1",
        2000,
        "Goodwill credit",
        "admin-1",
        "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
        "GOODWILL"
      );

      expect(prisma.adminCreditAdjustmentRequest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: 2000,
          description: "Goodwill credit",
          idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
          requestedById: "admin-1",
          grantAccount: "GOODWILL",
        }),
        select: expect.any(Object),
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.memberCredit.create).not.toHaveBeenCalled();
      expect(result.replayed).toBe(false);
      expect(result.request.status).toBe("PENDING");
    });

    it("replays a duplicate request with the same idempotency key", async () => {
      const { prisma } = await import("@/lib/prisma");
      const existingRequest = pendingRequest({
        amountCents: 2000,
        description: "Goodwill credit",
        requestedById: "admin-1",
      });

      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingRequest as any);
      vi.mocked(prisma.adminCreditAdjustmentRequest.create).mockResolvedValue(
        existingRequest as any
      );
      vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const first = await createAdminAdjustmentRequest(
        "member-1",
        2000,
        "Goodwill credit",
        "admin-1",
        existingRequest.idempotencyKey,
        "GOODWILL"
      );
      const replay = await createAdminAdjustmentRequest(
        "member-1",
        2000,
        "Goodwill credit",
        "admin-1",
        existingRequest.idempotencyKey,
        "GOODWILL"
      );

      expect(prisma.adminCreditAdjustmentRequest.create).toHaveBeenCalledTimes(1);
      expect(first.replayed).toBe(false);
      expect(replay.replayed).toBe(true);
      expect(replay.request).toEqual(first.request);
    });

    it("rolls back request creation when the audit write fails", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValueOnce(null);

      const committedRequestIds: string[] = [];
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (callback: (tx: any) => Promise<unknown>) => {
        const stagedRequestIds: string[] = [];
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(undefined),
          adminCreditAdjustmentRequest: {
            create: vi.fn(async ({ data }: any) => {
              stagedRequestIds.push("req-audit-fail");
              return {
                ...pendingRequest({
                  id: "req-audit-fail",
                  amountCents: data.amountCents,
                  description: data.description,
                  idempotencyKey: data.idempotencyKey,
                  requestedById: data.requestedById,
                }),
              };
            }),
          },
          memberCredit: {
            aggregate: vi.fn().mockResolvedValue(aggregateResult(5000)),
          },
          auditLog: {
            create: vi.fn().mockRejectedValue(new Error("audit write failed")),
          },
        };

        try {
          const result = await callback(tx);
          committedRequestIds.push(...stagedRequestIds);
          return result;
        } catch (error) {
          return Promise.reject(error);
        }
      });

      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        createAdminAdjustmentRequest(
          "member-1",
          2000,
          "Goodwill credit",
          "admin-1",
          "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
          "GOODWILL"
        )
      ).rejects.toThrow("audit write failed");

      expect(committedRequestIds).toHaveLength(0);
    });

    it("validates negative adjustment doesn't exceed balance", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.adminCreditAdjustmentRequest.create).mockResolvedValue(
        pendingRequest({
          amountCents: -2000,
          description: "Correction",
          requestedById: "admin-1",
        }) as any
      );
      vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue(
        aggregateResult(1000)
      );

      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        createAdminAdjustmentRequest(
          "member-1",
          -2000,
          "Correction",
          "admin-1",
          "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
          null
        )
      ).rejects.toThrow("Cannot deduct $20.00: only $10.00 available");

      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it("rejects zero amount", async () => {
      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        createAdminAdjustmentRequest(
          "member-1",
          0,
          "Nothing",
          "admin-1",
          "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
          null
        )
      ).rejects.toThrow("Adjustment amount cannot be zero");
    });
  });

  describe("reviewAdminAdjustmentRequest", () => {
    it("approves a pending request and stamps both admins on the credit row", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
        pendingRequest() as any
      );
      vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.memberCredit.create).mockResolvedValue({
        id: "credit-1",
      } as any);
      vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const result = await reviewAdminAdjustmentRequest(
        "member-1",
        "req-1",
        "APPROVE",
        "admin-approver"
      );

      expect(prisma.adminCreditAdjustmentRequest.updateMany).toHaveBeenCalledWith({
        where: {
          id: "req-1",
          memberId: "member-1",
          status: "PENDING",
        },
        data: expect.objectContaining({
          status: "APPROVED",
          reviewedById: "admin-approver",
        }),
      });
      expect(prisma.memberCredit.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          memberId: "member-1",
          amountCents: 2500,
          type: "ADMIN_ADJUSTMENT",
          description: "Service recovery",
          requestedById: "admin-requester",
          approvedById: "admin-approver",
          approvalRequestId: "req-1",
        }),
      });
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
      const approveAudit = vi.mocked(prisma.auditLog.create).mock.calls[0][0] as {
        data: { details: string; metadata: { memberFacingText: string } };
      };
      expect(approveAudit.data.details).toContain("Account: Goodwill.");
      expect(approveAudit.data.metadata.memberFacingText).toBe(
        "Credit of $25.00 added to your account. Reason: Service recovery",
      );
      expect(mockStartXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          localModel: "MemberCredit",
          localId: "credit-1",
          status: "PENDING",
          store: prisma,
          idempotencyKey: "member-credit:credit-1:admin-grant-credit-note:2500:goodwillWriteOffs:v1",
          correlationKey: "member-credit:credit-1:admin-grant-credit-note:2500:goodwillWriteOffs:v1",
          requestPayload: expect.objectContaining({
            queueType: "ADMIN_GRANT_CREDIT_NOTE",
            amountCents: 2500,
            mappingKey: "goodwillWriteOffs",
            memberCreditId: "credit-1",
          }),
        }),
      );
      expect(result.credit).toEqual({ id: "credit-1" });
      await vi.waitFor(() => expect(mockKickQueuedXeroOutbox).toHaveBeenCalledTimes(1));
    });

    it("rejects self-approval", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
        pendingRequest({ requestedById: "admin-1" }) as any
      );

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-1")
      ).rejects.toThrow("A different admin must approve this adjustment");

      expect(prisma.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.memberCredit.create).not.toHaveBeenCalled();
    });

    it("rejects a pending request without creating a credit row", async () => {
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
        pendingRequest() as any
      );
      vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const result = await reviewAdminAdjustmentRequest(
        "member-1",
        "req-1",
        "REJECT",
        "admin-approver"
      );

      expect(prisma.adminCreditAdjustmentRequest.updateMany).toHaveBeenCalledWith({
        where: {
          id: "req-1",
          memberId: "member-1",
          status: "PENDING",
        },
        data: expect.objectContaining({
          status: "REJECTED",
          reviewedById: "admin-approver",
        }),
      });
      expect(prisma.memberCredit.create).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(result.credit).toBeNull();
    });

    it("rolls back approval when the audit write fails", async () => {
      const { prisma } = await import("@/lib/prisma");

      const state = {
        credits: [] as Array<{ id: string; amountCents: number; memberId: string }>,
        request: pendingRequest(),
      };

      vi.mocked(prisma.$transaction).mockImplementationOnce(async (callback: (tx: any) => Promise<unknown>) => {
        const stagedCredits: typeof state.credits = [];
        const stagedRequest = {
          ...state.request,
        };
        const lockState: { release: (() => void) | null } = { release: null };
        const tx = {
          $executeRaw: vi.fn(async () => {
            lockState.release = () => undefined;
          }),
          adminCreditAdjustmentRequest: {
            findUnique: vi.fn(async () => ({ ...state.request })),
            updateMany: vi.fn(async () => {
              stagedRequest.status = "APPROVED";
              stagedRequest.reviewedById = "admin-approver";
              return { count: 1 };
            }),
          },
          memberCredit: {
            aggregate: vi.fn().mockResolvedValue(aggregateResult(5000)),
            create: vi.fn(async ({ data }: any) => {
              const credit = { id: "credit-audit-fail", ...data };
              stagedCredits.push(credit);
              return credit;
            }),
          },
          auditLog: {
            create: vi.fn().mockRejectedValue(new Error("audit write failed")),
          },
        };

        try {
          const result = await callback(tx);
          state.credits.push(...stagedCredits);
          state.request = stagedRequest as any;
          return result;
        } finally {
          lockState.release?.();
        }
      });

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        reviewAdminAdjustmentRequest(
          "member-1",
          "req-1",
          "APPROVE",
          "admin-approver"
        )
      ).rejects.toThrow("audit write failed");

      expect(state.credits).toHaveLength(0);
      expect(state.request.status).toBe("PENDING");
      expect((state.request as any).reviewedById).toBeUndefined();
      expect(mockKickQueuedXeroOutbox).not.toHaveBeenCalled();
    });

    it("rolls back rejection when the audit write fails", async () => {
      const { prisma } = await import("@/lib/prisma");

      const state = {
        request: pendingRequest(),
      };

      vi.mocked(prisma.$transaction).mockImplementationOnce(async (callback: (tx: any) => Promise<unknown>) => {
        const stagedRequest = {
          ...state.request,
        };
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(undefined),
          adminCreditAdjustmentRequest: {
            findUnique: vi.fn(async () => ({ ...state.request })),
            updateMany: vi.fn(async () => {
              stagedRequest.status = "REJECTED";
              stagedRequest.reviewedById = "admin-approver";
              return { count: 1 };
            }),
          },
          memberCredit: {
            create: vi.fn(),
          },
          auditLog: {
            create: vi.fn().mockRejectedValue(new Error("audit write failed")),
          },
        };

        try {
          const result = await callback(tx);
          state.request = stagedRequest as any;
          return result;
        } catch (error) {
          return Promise.reject(error);
        }
      });

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(
        reviewAdminAdjustmentRequest(
          "member-1",
          "req-1",
          "REJECT",
          "admin-approver"
        )
      ).rejects.toThrow("audit write failed");

      expect(state.request.status).toBe("PENDING");
      expect((state.request as any).reviewedById).toBeUndefined();
    });

    it("prevents concurrent negative approvals from overdrawing the balance", async () => {
      const { prisma } = await import("@/lib/prisma");

      const state = {
        credits: [
          {
            id: "credit-seed",
            memberId: "member-1",
            amountCents: 1000,
            type: "CANCELLATION_REFUND",
          },
        ],
        requests: {
          "req-1": pendingRequest({
            id: "req-1",
            amountCents: -700,
            description: "Manual deduction 1",
            requestedById: "admin-requester-1",
          }),
          "req-2": pendingRequest({
            id: "req-2",
            amountCents: -700,
            description: "Manual deduction 2",
            requestedById: "admin-requester-2",
            idempotencyKey: "26822a78-5929-4471-889f-b49f7c88914d",
          }),
        } as Record<string, any>,
        audits: [] as Array<{ action: string }>,
      };

      let lockTail: Promise<void> = Promise.resolve();

      vi.mocked(prisma.$transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const stagedCredits: any[] = [];
        const stagedRequestUpdates: Array<() => void> = [];
        const stagedAudits: Array<{ action: string }> = [];
        const lockState: { release: (() => void) | null } = { release: null };

        const tx = {
          $executeRaw: vi.fn(async () => {
            const previousLock = lockTail;
            lockTail = new Promise<void>((resolve) => {
              lockState.release = resolve;
            });
            await previousLock;
          }),
          adminCreditAdjustmentRequest: {
            findUnique: vi.fn(async ({ where }: any) => {
              const request = state.requests[where.id];
              return request ? { ...request } : null;
            }),
            updateMany: vi.fn(async ({ where, data }: any) => {
              const request = state.requests[where.id];
              if (!request || request.memberId !== where.memberId || request.status !== where.status) {
                return { count: 0 };
              }

              stagedRequestUpdates.push(() => {
                request.status = data.status;
                request.reviewedById = data.reviewedById;
                request.reviewedAt = data.reviewedAt;
              });

              return { count: 1 };
            }),
          },
          memberCredit: {
            findMany: vi.fn(async () =>
              state.credits
                .filter((credit) => credit.amountCents > 0)
                .map((credit) => ({
                  id: credit.id,
                  memberId: credit.memberId,
                  amountCents: credit.amountCents,
                  type: credit.type,
                  xeroCreditNoteId: (credit as { xeroCreditNoteId?: string | null }).xeroCreditNoteId ?? null,
                })),
            ),
            aggregate: vi.fn(async ({ where }: any) => {
              const committedBalance = state.credits
                .filter((credit) => credit.memberId === where.memberId)
                .reduce((sum, credit) => sum + credit.amountCents, 0);
              const stagedBalance = stagedCredits
                .filter((credit) => credit.memberId === where.memberId)
                .reduce((sum, credit) => sum + credit.amountCents, 0);

              return aggregateResult(committedBalance + stagedBalance);
            }),
            create: vi.fn(async ({ data }: any) => {
              const credit = {
                id: `credit-${state.credits.length + stagedCredits.length + 1}`,
                ...data,
              };
              stagedCredits.push(credit);
              return credit;
            }),
          },
          memberCreditNoteAllocation: {
            groupBy: vi.fn(async () => []),
          },
          // #5204: no overpayment-backed credit here.
          memberCreditCashAllocation: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { heldCents: null } })), groupBy: vi.fn(async () => []) },
          memberCreditCashReturn: { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) },
          xeroSyncOperation: {
            findMany: vi.fn(async () => []),
          },
          auditLog: {
            create: vi.fn(async ({ data }: any) => {
              stagedAudits.push(data);
              return data;
            }),
          },
        };

        try {
          const result = await callback(tx);
          stagedRequestUpdates.forEach((commit) => commit());
          state.credits.push(...stagedCredits);
          state.audits.push(...stagedAudits);
          return result;
        } finally {
          lockState.release?.();
        }
      });

      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const [firstResult, secondResult] = await Promise.allSettled([
        reviewAdminAdjustmentRequest(
          "member-1",
          "req-1",
          "APPROVE",
          "admin-approver-1"
        ),
        reviewAdminAdjustmentRequest(
          "member-1",
          "req-2",
          "APPROVE",
          "admin-approver-2"
        ),
      ]);

      expect([firstResult.status, secondResult.status].sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);

      const rejectedResult = [firstResult, secondResult].find(
        (result) => result.status === "rejected"
      ) as PromiseRejectedResult;
      expect(rejectedResult.reason.message).toBe(
        "Cannot deduct $7.00: only $3.00 available"
      );

      const approvedRequests = Object.values(state.requests).filter(
        (request) => request.status === "APPROVED"
      );
      const pendingRequests = Object.values(state.requests).filter(
        (request) => request.status === "PENDING"
      );

      expect(
        state.credits.filter((credit) => credit.type === "ADMIN_ADJUSTMENT")
      ).toHaveLength(1);
      expect(approvedRequests).toHaveLength(1);
      expect(pendingRequests).toHaveLength(1);
    });
  });
});

describe("admin grant credit note (#4431)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { prisma } = await import("@/lib/prisma");
    // The concurrent-approval case replaces the transaction for the rest of the file.
    vi.mocked(prisma.$transaction).mockImplementation(async (callback: (tx: typeof prisma) => unknown) =>
      callback(prisma),
    );
    mockStartXeroSyncOperation.mockResolvedValue({ id: "op-grant" });
    mockKickQueuedXeroOutbox.mockResolvedValue(null);
  });

  it("#5527: approves a member's-own-money credit as one lot and one Xero receipt, with no credit note", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", description: "Double charge" }) as any,
    );
    vi.mocked(prisma.member.findUnique).mockResolvedValue({ xeroContactId: "contact-1" } as any);
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-own" } as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");

    // One operation, keyed on the lot, its cents and the account's code; the frozen 1 Jul 2026 is 1 Jul in New Zealand.
    expect(mockStartXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(mockStartXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: "BANK_TRANSACTION",
        idempotencyKey: "member-credit:credit-own:own-money-overpayment:2500:090:v1",
        requestPayload: {
          queueType: "OWN_MONEY_OVERPAYMENT",
          memberCreditId: "credit-own",
          amountCents: 2500,
          receiptAccount: "MEMBER_RECEIPTS_BANK",
          bankAccountCode: "090",
          receivedOn: "2026-07-01",
          approvedContactId: "contact-1",
        },
      }),
    );
    const audit = vi.mocked(prisma.auditLog.create).mock.calls.at(-1)![0] as any;
    expect(audit.data.details).toContain("recorded in Xero as an overpayment");
  });

  it("#4517 (M5c): posts an approved own-money credit from the receipt account the request names, never goodwill", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-own" } as any);
    vi.mocked(prisma.member.findUnique).mockResolvedValue({ xeroContactId: "contact-1" } as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    for (const [receiptAccount, account] of [["MEMBER_RECEIPTS_BANK", "BANK"], ["STRIPE_BANK", "STRIPE_CLEARING"]] as const) {
      vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
        pendingRequest({ grantAccount: null, ownMoneyReceiptAccount: receiptAccount, description: "Double charge" }) as any,
      );
      expect(await approvedGrantDebit(() => reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"))).toBe(account);
    }
  });

  it("#5527: refuses a receipt into an account with no Xero code, before writing anything", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" }) as any,
    );
    vi.mocked(prisma.xeroAccountMapping.findUnique).mockResolvedValueOnce(null as any);

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow("Member Money Received at Bank");
    expect(prisma.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("#5527: refuses a \"Member's own money\" request from before receipts and leaves it pending", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ grantAccount: "MEMBER_OWN_MONEY", description: "Double charge" }) as any,
    );

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow("reject it and ask for a new one");
    expect(prisma.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.memberCredit.create).not.toHaveBeenCalled();
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("#5527: refuses a second identical receipt request while the first waits, but not converted credit", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(null);
    const created = pendingRequest({ id: "req-2", grantAccount: null, ownMoneyReceiptAccount: "STRIPE_BANK", requestedById: "admin-1" });
    vi.mocked(prisma.adminCreditAdjustmentRequest.create).mockResolvedValue(created as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);
    const findFirst = vi.fn(async () => ({ id: "req-1" }));
    (prisma.adminCreditAdjustmentRequest as any).findFirst = findFirst;

    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(
      createAdminAdjustmentRequest("member-1", 2500, "Double charge", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", { ownMoneyReceiptAccount: "STRIPE_BANK" }),
    ).rejects.toThrow("already waiting for approval");
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { not: "req-2" }, memberId: "member-1", amountCents: 2500, ownMoneyReceiptAccount: "STRIPE_BANK", status: "PENDING" }),
    }));

    findFirst.mockResolvedValueOnce(null as any);
    await expect(
      createAdminAdjustmentRequest("member-1", 2500, "Double charge", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", { ownMoneyReceiptAccount: "STRIPE_BANK" }),
    ).resolves.toMatchObject({ replayed: false });
    // #5641's blanket refusal is gone: nothing asks whether the member holds converted credit.
    expect(prisma.memberCredit.findFirst).not.toHaveBeenCalled();
  });

  it("a second approve adds nothing", async () => {
    const { prisma } = await import("@/lib/prisma");
    // Each approval reads the request before its transaction too (#5204: is it a conversion? #5527: a receipt? ALP-1205: does it name a grant?).
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique)
      .mockResolvedValueOnce(pendingRequest({ grantAccount: "GOODWILL" }) as any)
      .mockResolvedValueOnce(pendingRequest({ grantAccount: "GOODWILL" }) as any)
      .mockResolvedValueOnce(pendingRequest({ grantAccount: "GOODWILL" }) as any)
      .mockResolvedValueOnce(pendingRequest({ grantAccount: "GOODWILL" }) as any)
      .mockResolvedValue(pendingRequest({ grantAccount: "GOODWILL", status: "APPROVED" }) as any);
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-1" } as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");
    await expect(
      reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"),
    ).rejects.toThrow("This adjustment request has already been reviewed");
    expect(prisma.memberCredit.create).toHaveBeenCalledTimes(1);
    expect(mockStartXeroSyncOperation).toHaveBeenCalledTimes(1);
  });

  it("refuses a positive request stored with no account and leaves it pending", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ grantAccount: null }) as any,
    );

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(
      reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"),
    ).rejects.toThrow("before an account was chosen");
    expect(prisma.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.memberCredit.create).not.toHaveBeenCalled();
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("approves a deduction of legacy noteless credit and queues nothing", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ amountCents: -500, grantAccount: null, description: "Correction" }) as any,
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue(aggregateResult(2000));
    vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
      { id: "legacy", memberId: "member-1", amountCents: 2000, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null },
    ] as any);
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.memberCredit.create).mockResolvedValue({ id: "credit-down" } as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");
    expect(prisma.memberCredit.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: -500, type: "ADMIN_ADJUSTMENT" }),
    });
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("#5241: approves a deduction through the reservation, withholds the member notice, and kicks the outbox", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ amountCents: -500, grantAccount: null, description: "Granted by mistake" }) as any,
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue(aggregateResult(2000));
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);
    mockReserveNotedCreditDeduction.mockResolvedValueOnce({ credit: { id: "reserved-row" }, correctionId: "correction-1" });

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    const result = await reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");
    expect(result.correctionId).toBe("correction-1");
    expect(mockReserveNotedCreditDeduction).toHaveBeenCalledWith(prisma, expect.objectContaining({ id: "req-1", amountCents: -500, approvedById: "admin-approver" }));
    expect(prisma.memberCredit.create).not.toHaveBeenCalled();
    const audit = vi.mocked(prisma.auditLog.create).mock.calls.at(-1)![0] as any;
    expect(audit.data.details).toMatch(/^Xero correction queued\. /);
    expect(JSON.stringify(audit.data)).not.toContain("member-facing");
    await vi.waitFor(() => expect(mockKickQueuedXeroOutbox).toHaveBeenCalled());
  });

  it("#5241: a reservation refusal leaves the request pending", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ amountCents: -500, grantAccount: null }) as any,
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue(aggregateResult(2000));
    vi.mocked(prisma.adminCreditAdjustmentRequest.updateMany).mockResolvedValue({ count: 1 } as any);
    const { MemberCreditValidationError } = await import("@/lib/policies/member-credit");
    mockReserveNotedCreditDeduction.mockRejectedValueOnce(new MemberCreditValidationError("approve once its Xero note is raised"));

    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(
      reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"),
    ).rejects.toThrow("approve once its Xero note is raised");
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(mockKickQueuedXeroOutbox).not.toHaveBeenCalled();
  });

  it("rejects a positive grant with no account on create, and a deduction that sends one", async () => {
    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(
      createAdminAdjustmentRequest("member-1", 2000, "Goodwill credit", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", null),
    ).rejects.toThrow("Choose which account this credit belongs to.");
    await expect(
      createAdminAdjustmentRequest("member-1", -2000, "Correction", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", "GOODWILL"),
    ).rejects.toThrow("A deduction does not choose a Xero account.");
  });

  it("#5241: accepts a request to deduct credit that has a Xero note; approval reserves it", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.memberCredit.findMany).mockResolvedValue([
      { id: "lot-1", memberId: "member-1", amountCents: 2000, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: "cn-1" },
    ] as any);
    vi.mocked(prisma.adminCreditAdjustmentRequest.create).mockResolvedValue(pendingRequest({ amountCents: -500, grantAccount: null }) as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);

    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await createAdminAdjustmentRequest("member-1", -500, "Correction", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", null);
    expect(prisma.adminCreditAdjustmentRequest.create).toHaveBeenCalledTimes(1);
    expect(mockReserveNotedCreditDeduction).not.toHaveBeenCalled();
  });

  it("treats the same key with a different account as a conflict", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.adminCreditAdjustmentRequest.findUnique).mockResolvedValue(
      pendingRequest({ grantAccount: "GOODWILL", requestedById: "admin-1", amountCents: 2000, description: "Goodwill credit" }) as any,
    );
    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(
      createAdminAdjustmentRequest(
        "member-1",
        2000,
        "Goodwill credit",
        "admin-1",
        "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
        { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" },
      ),
    ).rejects.toThrow("different adjustment request");
    // #5527: a new "Member's own money" grant must say where the money arrived.
    await expect(
      createAdminAdjustmentRequest("member-1", 2000, "Goodwill credit", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", "MEMBER_OWN_MONEY"),
    ).rejects.toThrow("Choose where the member's money arrived");
  });
});

// ── Tests: Dual Refund Percentages ──────────────────────────────────────────

describe("cancellation dual refund percentages", () => {
  describe("getRefundTier", () => {
    it("returns both card and credit percentages", async () => {
      const { getRefundTier } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100, fixedFeeCents: 800, creditFixedFeeCents: 200 },
        { daysBeforeStay: 7, refundPercentage: 50, creditRefundPercentage: 75 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const tier = getRefundTier(15, policy);
      expect(tier.refundPercentage).toBe(90);
      expect(tier.creditRefundPercentage).toBe(100);
      expect(tier.fixedFeeCents).toBe(800);
      expect(tier.creditFixedFeeCents).toBe(200);
    });

    it("returns correct tier for mid-range days", async () => {
      const { getRefundTier } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100 },
        { daysBeforeStay: 7, refundPercentage: 50, creditRefundPercentage: 75 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const tier = getRefundTier(10, policy);
      expect(tier.refundPercentage).toBe(50);
      expect(tier.creditRefundPercentage).toBe(75);
    });

    it("returns 0/0 for empty policy", async () => {
      const { getRefundTier } = await import("@/lib/cancellation");
      const tier = getRefundTier(10, []);
      expect(tier.refundPercentage).toBe(0);
      expect(tier.creditRefundPercentage).toBe(0);
    });
  });

  describe("calculateRefundAmount", () => {
    it("uses card percentage by default", async () => {
      const { calculateRefundAmount } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100, fixedFeeCents: 1000, creditFixedFeeCents: 300 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const result = calculateRefundAmount(10000, 15, policy);
      expect(result.refundAmountCents).toBe(8000);
      expect(result.refundPercentage).toBe(90);
    });

    it("uses credit percentage when refundMethod is credit", async () => {
      const { calculateRefundAmount } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100, fixedFeeCents: 1000, creditFixedFeeCents: 300 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const result = calculateRefundAmount(10000, 15, policy, "credit");
      expect(result.refundAmountCents).toBe(9700);
      expect(result.refundPercentage).toBe(100);
    });
  });

  describe("calculateDualRefundAmounts", () => {
    it("returns both card and credit amounts", async () => {
      const { calculateDualRefundAmounts } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100, fixedFeeCents: 1000, creditFixedFeeCents: 250 },
        { daysBeforeStay: 7, refundPercentage: 50, creditRefundPercentage: 75 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const result = calculateDualRefundAmounts(10000, 15, policy);
      expect(result.cardRefundAmountCents).toBe(8000);
      expect(result.cardRefundPercentage).toBe(90);
      expect(result.creditRefundAmountCents).toBe(9750);
      expect(result.creditRefundPercentage).toBe(100);
    });

    it("rounds correctly for odd amounts", async () => {
      const { calculateDualRefundAmounts } = await import("@/lib/cancellation");

      const policy = [
        { daysBeforeStay: 7, refundPercentage: 33, creditRefundPercentage: 50 },
        { daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 },
      ];

      const result = calculateDualRefundAmounts(999, 10, policy);
      expect(result.cardRefundAmountCents).toBe(330);
      expect(result.creditRefundAmountCents).toBe(500);
    });
  });
});

// ── Tests: Schema Contracts ─────────────────────────────────────────────────

describe("schema contracts", () => {
  it("adjustment schema requires description", async () => {
    const { z } = await import("zod");
    const schema = z.object({
      amountCents: z.number().int().refine((v: number) => v !== 0, "Amount cannot be zero"),
      description: z.string().min(1, "Description is required").max(500),
      idempotencyKey: z.string().uuid("Idempotency key must be a UUID"),
    });

    expect(schema.safeParse({ amountCents: 100 }).success).toBe(false);
    expect(schema.safeParse({ amountCents: 100, description: "" }).success).toBe(false);
    expect(schema.safeParse({
      amountCents: 0,
      description: "test",
      idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
    }).success).toBe(false);
    expect(schema.safeParse({
      amountCents: 100,
      description: "test",
      idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
    }).success).toBe(true);
    expect(schema.safeParse({
      amountCents: -500,
      description: "deduct",
      idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
    }).success).toBe(true);
  });

  it("cancellation policy schema accepts creditRefundPercentage", async () => {
    const { z } = await import("zod");
    const policySchema = z.object({
      rules: z.array(
        z.object({
          daysBeforeStay: z.number().int().min(0),
          refundPercentage: z.number().int().min(0).max(100),
          creditRefundPercentage: z.number().int().min(0).max(100).optional(),
          fixedFeeCents: z.number().int().min(0).optional(),
          creditFixedFeeCents: z.number().int().min(0).optional(),
        })
      ).min(1),
    });

    expect(policySchema.safeParse({
      rules: [{ daysBeforeStay: 14, refundPercentage: 90 }],
    }).success).toBe(true);

    expect(policySchema.safeParse({
      rules: [{ daysBeforeStay: 14, refundPercentage: 90, creditRefundPercentage: 100 }],
    }).success).toBe(true);

    expect(policySchema.safeParse({
      rules: [{ daysBeforeStay: 14, refundPercentage: 90, fixedFeeCents: 500, creditFixedFeeCents: 250 }],
    }).success).toBe(true);
  });
});

// #5204 (ALP-674 plan step 9): a Xero overpayment or prepayment becomes member
// credit through the two-person adjustment, capped by Xero's balance read fresh
// at approval, and raises no credit note.
describe("converting a Xero overpayment into credit", () => {
  const CASH_ROW = { id: "cash-row", kind: "OVERPAYMENT", xeroDocumentId: "overpayment-1", xeroContactId: "contact-1", currencyCode: CLUB_FORMAT_TEST.currencyCode, remainingCents: 5_000 };
  const conversion = (overrides: Record<string, unknown> = {}) =>
    pendingRequest({ amountCents: 2_500, description: "Overpaid subscription", grantAccount: null, xeroCashCreditId: "cash-row", ...overrides });
  /** A lot already converted from the document, holding `freeCents` free. */
  function alreadyConverted(freeCents: number) {
    prismaMock.memberCredit.findMany.mockImplementation(async (args: any) => {
      if (args?.distinct) return [{ memberId: "member-1" }];
      if (args?.where?.memberId?.in) {
        return [{ id: "lot-1", memberId: "member-1", amountCents: freeCents, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, openingCreditBatchId: null, xeroCashCreditId: "cash-row" }];
      }
      return [];
    });
  }
  const xeroReads = (remainingCents: number | null, contact = "contact-1") =>
    mockReadXeroCashCreditDocument.mockResolvedValue(
      remainingCents === null ? null : { ...CASH_ROW, xeroContactId: contact, kind: "OVERPAYMENT", totalCents: 5_000, documentDate: null, remainingCents },
    );

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.memberCredit.findMany.mockResolvedValue([]);
    prismaMock.memberCredit.groupBy.mockResolvedValue([]);
    prismaMock.memberCredit.aggregate.mockResolvedValue(aggregateResult(0));
    prismaMock.memberCredit.create.mockImplementation(async ({ data }: any) => ({ id: "credit-1", ...data }));
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(conversion());
    prismaMock.adminCreditAdjustmentRequest.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.xeroCashCredit.findUnique.mockResolvedValue(CASH_ROW);
    prismaMock.member.findUnique.mockResolvedValue({ xeroContactId: "contact-1" });
    xeroReads(4_000);
  });

  it("approves it as credit backed by the overpayment, raising no credit note, under the document's lock", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    const result = await reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");

    expect(result.credit).toMatchObject({ amountCents: 2_500, xeroCashCreditId: "cash-row", approvedById: "admin-approver" });
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    expect(mockReadXeroCashCreditDocument).toHaveBeenCalledWith("OVERPAYMENT", "overpayment-1", undefined);
    const lockKeys = prismaMock.$executeRaw.mock.calls.map((call: unknown[]) => call.slice(1));
    expect(lockKeys).toContainEqual(["xero-cash-credit-document", "cash-row"]);
    const audit = prismaMock.auditLog.create.mock.calls[0]![0] as { data: { details: string } };
    expect(audit.data.details).toContain("Converted from Xero overpayment overpayment-1; no credit note raised.");
  });

  it("#4517 (M5c): posts the converted credit from CONVERTED_CREDIT_FUNDING_ACCOUNT, never goodwill or a bank", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    const { CONVERTED_CREDIT_FUNDING_ACCOUNT } = await import("@/lib/member-money/internal/credit-plan");
    expect(await approvedGrantDebit(() => reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"))).toBe(CONVERTED_CREDIT_FUNDING_ACCOUNT);
    expect(CONVERTED_CREDIT_FUNDING_ACCOUNT).toBe("EXTERNAL_CONTROL");
  });

  it("caps it at Xero's balance now, less credit already converted from it that Xero still holds", async () => {
    alreadyConverted(2_000);
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    // 4,000 in Xero, 2,000 of it already the member's credit: 2,000 left, not 2,500.
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/Only \$20\.00 of this overpayment is left to convert/);
    expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();

    alreadyConverted(1_500);
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).resolves.toMatchObject({ decision: "APPROVE" });
  });

  it("waits while credit from the document is on its way back after a cancel", async () => {
    // The return removes the allocation in Xero before it records that, so Xero's balance cannot be trusted yet.
    const returning = [
      { id: "slice-1", xeroCashCreditId: "cash-row", heldCents: 0, returningCents: 1_000, generation: 1, xeroAllocationId: "allocation-1", updatedAt: new Date("2026-06-30T00:00:00.000Z") },
    ];
    // Read before and after the lots (#5204 review): both reads see it returning.
    prismaMock.memberCreditCashAllocation.findMany.mockResolvedValueOnce(returning as never).mockResolvedValueOnce(returning as never);
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/still being returned/);
    expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
  });

  // #5204, the named acceptance item of 22 Nov 2026: money that already has ordinary credit is not credited twice.
  it("refuses to convert an open overpayment an earlier own-money grant to the member may already have credited", async () => {
    // A $25 transfer: an officer granted it as "Member's own money" (credit note raised), and Xero still holds it as an overpayment.
    xeroReads(2_500);
    prismaMock.xeroCashCredit.findMany.mockResolvedValue([{ id: "cash-row", xeroContactId: "contact-1", documentDate: new Date("2026-06-10T00:00:00.000Z") }] as never);
    prismaMock.member.findMany.mockResolvedValue([{ id: "member-1", xeroContactId: "contact-1" }] as never);
    prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([
      { memberId: "member-1", amountCents: 2_500, reviewedAt: new Date("2026-06-12T00:00:00.000Z"), createdAt: new Date("2026-06-11T00:00:00.000Z"), overlapMarks: [] },
    ] as never);
    try {
      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(
        /None of this overpayment can be converted: since its date this member was granted ordinary credit that may be the same money/,
      );
      expect(prismaMock.adminCreditAdjustmentRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: { in: ["APPROVED", "PENDING"] }, xeroCashCreditId: null, OR: [{ grantAccount: "MEMBER_OWN_MONEY" }, { grantAccount: null }], AND: [{ OR: [{ memberId: { in: ["member-1"] } }, expect.anything()] }] }),
      }));
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
    } finally {
      prismaMock.xeroCashCredit.findMany.mockResolvedValue([] as never);
      prismaMock.member.findMany.mockResolvedValue([] as never);
      prismaMock.adminCreditAdjustmentRequest.findMany.mockReset();
    }
  });

  // ALP-1278: earlier grants are found by the contact the last refresh saved, so one that is out of date hides them.
  it("refuses when the contact Xero shows now, the member's own, is not the saved one, however it came to differ", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    prismaMock.member.findUnique.mockResolvedValue({ xeroContactId: "contact-2" });
    xeroReads(4_000, "contact-2");
    // The row is judged as the backing reads it under the document's key, not as it stood before Xero was read.
    prismaMock.xeroCashCredit.findUnique.mockResolvedValue({ ...CASH_ROW, xeroContactId: "contact-2" });
    const saved = (xeroContactId: string) => [{ id: "cash-row", kind: "OVERPAYMENT", xeroContactId, documentDate: null, totalCents: 5_000, appReceiptMemberCreditId: null }] as never;
    prismaMock.xeroCashCredit.findMany.mockResolvedValue(saved("contact-1"));
    try {
      await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver"))
        .rejects.toThrow("This overpayment now belongs to another contact in Xero. Refresh the list from Xero, then check it again.");
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
      expect(prismaMock.auditLog.create).not.toHaveBeenCalled();

      prismaMock.xeroCashCredit.findMany.mockResolvedValue(saved("contact-2"));
      await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).resolves.toMatchObject({ decision: "APPROVE" });
    } finally {
      prismaMock.xeroCashCredit.findMany.mockResolvedValue([] as never);
    }
  });

  it("refuses when Xero shows the document used up, or now on another contact", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    xeroReads(null);
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/fully used or removed/);
    xeroReads(4_000, "contact-2");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/not linked to this member/);
    expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
  });

  it("changes nothing when Xero cannot be read, and needs no Xero read to reject", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    mockReadXeroCashCreditDocument.mockRejectedValue(new Error("Xero is down"));
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/Xero could not be read/);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();

    await reviewAdminAdjustmentRequest("member-1", "req-1", "REJECT", "admin-approver");
    expect(mockReadXeroCashCreditDocument).toHaveBeenCalledTimes(1);
  });

  it("still needs a different admin to approve it, without reading Xero for one who cannot", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-requester")).rejects.toThrow("A different admin must approve this adjustment");
    expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
    expect(mockReadXeroCashCreditDocument).not.toHaveBeenCalled();
  });

  it("records the request with its document and no grant account, after checking the last refresh", async () => {
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValueOnce(null);
    prismaMock.adminCreditAdjustmentRequest.create.mockImplementation(async ({ data }: any) => ({ id: "req-2", status: "PENDING", ...data }));
    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await createAdminAdjustmentRequest("member-1", 2_500, "Overpaid subscription", "admin-1", "5b1f3c1e-8d2a-4c11-9f0e-2a3b4c5d6e7f", { xeroCashCreditId: "cash-row" });
    expect(prismaMock.adminCreditAdjustmentRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amountCents: 2_500, grantAccount: null, xeroCashCreditId: "cash-row" }),
    }));

    // A contact no member is linked to cannot be converted.
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValueOnce(null);
    prismaMock.member.findUnique.mockResolvedValue({ xeroContactId: null });
    await expect(createAdminAdjustmentRequest("member-1", 2_500, "Overpaid", "admin-1", "6c2f3c1e-8d2a-4c11-9f0e-2a3b4c5d6e7f", { xeroCashCreditId: "cash-row" }))
      .rejects.toThrow(/not linked to this member/);
    // Nor can more than the last refresh shows.
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValueOnce(null);
    prismaMock.member.findUnique.mockResolvedValue({ xeroContactId: "contact-1" });
    await expect(createAdminAdjustmentRequest("member-1", 5_001, "Overpaid", "admin-1", "7d2f3c1e-8d2a-4c11-9f0e-2a3b4c5d6e7f", { xeroCashCreditId: "cash-row" }))
      .rejects.toThrow(/Only \$50\.00/);
  });
});

// INV-PAY-187 (#5682): a mark that an overlap was sorted in Xero goes through the same two-person approval, and moves no
// money. Its cap, races and withdrawal are proved in `xero-cash-credit-duplicate-warnings.realdb.test.ts`.
describe("a mark that a grant's overlap was sorted in Xero", () => {
  const SYNCED_AT = new Date("2026-06-30T00:00:00.000Z");
  const CASH_ROW = { id: "cash-row", kind: "OVERPAYMENT", xeroDocumentId: "overpayment-1", xeroContactId: "contact-1", currencyCode: CLUB_FORMAT_TEST.currencyCode, remainingCents: 2_500, syncedAt: SYNCED_AT };
  const names = { grantRequestId: "grant-1", xeroCashCreditId: "cash-row" };
  const mark = pendingRequest({ description: "Refunded in Xero", grantAccount: null, overlapGrantRequestId: "grant-1", overlapXeroCashCreditId: "cash-row" });
  const audited = () => prismaMock.auditLog.create.mock.calls.map((call) => (call[0] as { data: Record<string, string> }).data);

  beforeEach(() => {
    // $25 converted and a $25 grant, while Xero holds $25: the grant reads as credited twice.
    vi.clearAllMocks();
    prismaMock.memberCredit.groupBy.mockResolvedValue([]);
    prismaMock.memberCredit.aggregate.mockResolvedValue(aggregateResult(5_000));
    prismaMock.memberCredit.findMany.mockImplementation(async (args: any) => {
      if (args?.distinct) return [{ memberId: "member-1" }];
      return args?.where?.memberId?.in && !args.where.amountCents?.lt
        ? [{ id: "lot-1", memberId: "member-1", amountCents: 2_500, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, openingCreditBatchId: null, xeroCashCreditId: "cash-row" }] : [];
    });
    prismaMock.xeroCashCredit.findUnique.mockResolvedValue(CASH_ROW);
    prismaMock.xeroCashCredit.findMany.mockResolvedValue([{ id: "cash-row", xeroContactId: "contact-1", documentDate: null, totalCents: 5_000 }] as never);
    prismaMock.member.findMany.mockResolvedValue([{ id: "member-1", xeroContactId: "contact-1" }] as never);
    prismaMock.adminCreditAdjustmentRequest.findFirst.mockResolvedValue(null);
    prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([
      { id: "grant-1", memberId: "member-1", amountCents: 2_500, status: "APPROVED", reviewedAt: new Date("2026-06-12T00:00:00.000Z"), createdAt: new Date("2026-06-11T00:00:00.000Z"), approvedCredit: null, overlapMarks: [] },
    ] as never);
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(mark);
    prismaMock.adminCreditAdjustmentRequest.updateMany.mockResolvedValue({ count: 1 });
    mockReadXeroCashCreditDocument.mockResolvedValue({ ...CASH_ROW, totalCents: 5_000, documentDate: null });
  });
  afterEach(() => {
    prismaMock.xeroCashCredit.findMany.mockResolvedValue([] as never);
    prismaMock.member.findMany.mockResolvedValue([] as never);
    prismaMock.adminCreditAdjustmentRequest.findMany.mockReset();
    prismaMock.memberCreditCashAllocation.findMany.mockResolvedValue([] as never);
  });
  /** A booking's use of the document, as the backing reads it. */
  const sliceOf = (updatedAt: Date, returningCents = 0) => prismaMock.memberCreditCashAllocation.findMany.mockResolvedValue([
    { id: "slice-1", xeroCashCreditId: "cash-row", heldCents: 0, returningCents, generation: 1, xeroAllocationId: "allocation-1", updatedAt },
  ] as never);
  const askForMark = async () => {
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(null);
    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    return createAdminAdjustmentRequest("member-1", 2_500, "Refunded in Xero", "admin-requester", "mark-key", { sortedInXero: names });
  };

  it("stores the grant and the document it names, with no account, and audits it as a mark", async () => {
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(null);
    prismaMock.adminCreditAdjustmentRequest.create.mockImplementation(async ({ data }: any) => ({ id: "req-1", status: "PENDING", ...data }));
    const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await createAdminAdjustmentRequest("member-1", 2_500, "Refunded in Xero", "admin-requester", "mark-key", { sortedInXero: names });
    expect(prismaMock.adminCreditAdjustmentRequest.create.mock.calls[0]![0].data).toMatchObject({
      amountCents: 2_500, grantAccount: null, xeroCashCreditId: null, ownMoneyReceiptAccount: null, overlapGrantRequestId: "grant-1", overlapXeroCashCreditId: "cash-row",
    });
    expect(audited()).toEqual([expect.objectContaining({ action: "member.credit.overlap_mark.request", details: expect.stringMatching(/^Asked for a mark .*No credit is added/) })]);
  });

  it("approved or rejected, writes no credit and no Xero work: only the officers' audit row", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    for (const [decision, action] of [["APPROVE", "member.credit.overlap_mark.approve"], ["REJECT", "member.credit.overlap_mark.reject"]] as const) {
      prismaMock.auditLog.create.mockClear();
      expect(await reviewAdminAdjustmentRequest("member-1", "req-1", decision, "admin-approver")).toMatchObject({ decision, credit: null, correctionId: null });
      expect(audited().map((row) => row.action)).toEqual([action]);
    }
    expect(prismaMock.memberCredit.create).not.toHaveBeenCalled();
    expect(mockStartXeroSyncOperation).not.toHaveBeenCalled();
    expect(mockReserveNotedCreditDeduction).not.toHaveBeenCalled();
  });

  it("refuses the officer who asked for it, a mark for more than the overlap, and one beside a waiting deduction", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-requester")).rejects.toThrow("A different admin must approve this adjustment");
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue({ ...mark, amountCents: 2_501 });
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/at most \$25\.00/);
    prismaMock.adminCreditAdjustmentRequest.findFirst.mockResolvedValue({ id: "deduction" });
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow(/deduction of this credit is waiting/);
    expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to approve a mark Xero no longer supports, or when Xero could not be read", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    const approve = () => reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");
    // Xero holds the grant's $25 again: it is held back from conversion, so nothing reads as credited twice.
    mockReadXeroCashCreditDocument.mockResolvedValue({ ...CASH_ROW, remainingCents: 5_000, totalCents: 5_000, documentDate: null });
    await expect(approve()).rejects.toThrow(/nothing to mark/);
    // The request could not be found when Xero was to be read, before the transaction, so there is no reading to judge by.
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValueOnce(null);
    await expect(approve()).rejects.toThrow(/could not be read/);
    expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
  });

  it("claims only a request still pending, and a lost claim leaves no audit row", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    prismaMock.adminCreditAdjustmentRequest.updateMany.mockImplementation(async ({ where }: any) => ({ count: where.status === "PENDING" ? 0 : 1 }));
    await expect(reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver")).rejects.toThrow("already been reviewed");
    expect(audited()).toEqual([]);
  });

  it("is one test, in code and as a query filter", () => {
    for (const row of [
      { overlapGrantRequestId: "grant-1", amountCents: 2_500 },
      { overlapGrantRequestId: "grant-1", amountCents: 0 },
      { overlapGrantRequestId: "grant-1", amountCents: -2_500 },
      { overlapGrantRequestId: null, amountCents: 2_500 },
    ]) {
      expect(matchesWhere(row, OVERLAP_MARK_WHERE)).toBe(adjustmentIsOverlapMark(row));
      expect(matchesWhere(row, NAMED_DEDUCTION_WHERE)).toBe(adjustmentIsNamedDeduction(row));
    }
    expect(adjustmentIsOverlapMark({ overlapGrantRequestId: "grant-1", amountCents: 2_500 })).toBe(true);
    expect(adjustmentIsNamedDeduction({ overlapGrantRequestId: "grant-1", amountCents: -2_500 })).toBe(true);
  });

  // The queue's own test (`readingIsSettled`): a reading it would not judge cannot carry a mark either.
  it("is not asked for or approved on a reading a booking's use has changed since, or while credit is returning", async () => {
    const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
    const approve = () => reviewAdminAdjustmentRequest("member-1", "req-1", "APPROVE", "admin-approver");
    // Asked for against the last refresh; approved against Xero read now, which the frozen clock puts a day later.
    sliceOf(SYNCED_AT);
    await expect(askForMark()).rejects.toThrow(/moved on a booking after Xero was last read/);
    prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(mark);
    await expect(approve()).resolves.toMatchObject({ decision: "APPROVE" });

    prismaMock.adminCreditAdjustmentRequest.updateMany.mockClear();
    for (const [updatedAt, returningCents] of [[new Date(), 0], [new Date(SYNCED_AT.getTime() - 1), 1_000]] as const) {
      sliceOf(updatedAt, returningCents);
      await expect(askForMark()).rejects.toThrow(/still being returned to it\. Nothing was changed/);
      prismaMock.adminCreditAdjustmentRequest.findUnique.mockResolvedValue(mark);
      await expect(approve()).rejects.toThrow(/moved on a booking after Xero was last read/);
    }
    expect(prismaMock.adminCreditAdjustmentRequest.create).not.toHaveBeenCalled();
    expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
  });

  // ALP-1205: the same two names with a negative amount deduct the duplicate, from credit converted from that document only.
  describe("a deduction that names the duplicate it is for", () => {
    const deduction = { ...mark, amountCents: -2_500, description: "Duplicate of the overpayment" };
    const GRANTS = [{ id: "grant-1", memberId: "member-1", amountCents: 2_500, status: "APPROVED", reviewedAt: new Date("2026-06-12T00:00:00.000Z"), createdAt: new Date("2026-06-11T00:00:00.000Z"), approvedCredit: null, overlapMarks: [] }];
    let stored: Record<string, unknown>;
    let grantMember: string;
    beforeEach(() => {
      stored = { ...deduction };
      grantMember = "member-1";
      prismaMock.adminCreditAdjustmentRequest.findUnique.mockImplementation(async ({ where }: any) =>
        where.id === "grant-1" ? { memberId: grantMember } : where.id === "req-1" ? { ...stored, overlapGrantRequest: { memberId: "member-1" } } : null);
      prismaMock.adminCreditAdjustmentRequest.create.mockImplementation(async ({ data }: any) => ({ id: "req-1", status: "PENDING", ...data }));
      mockReserveNotedCreditDeduction.mockResolvedValue({ credit: { id: "taken", amountCents: -2_500, xeroCashCreditId: "cash-row" }, correctionId: null });
    });
    afterEach(() => { mockReserveNotedCreditDeduction.mockReset(); });
    const lockKeys = () => prismaMock.$executeRaw.mock.calls.map((call: unknown[]) => call.slice(1).map((part) => (typeof part === "string" ? part : (part as { values: string[] }).values[0])).join(" "));
    const ask = async (cents: number, memberId = "member-1") => {
      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      return createAdminAdjustmentRequest(memberId, cents, "Duplicate of the overpayment", "admin-requester", "named-key", { duplicateDeduction: names });
    };
    const decide = async (decision: "APPROVE" | "REJECT", by = "admin-approver") => {
      const { reviewAdminAdjustmentRequest } = await import("@/lib/member-credit");
      return reviewAdminAdjustmentRequest("member-1", "req-1", decision, by);
    };

    it("stores the grant and the document, audits them, and reads nothing from Xero to ask", async () => {
      await ask(-2_500);
      expect(prismaMock.adminCreditAdjustmentRequest.create.mock.calls[0]![0].data).toMatchObject({
        amountCents: -2_500, grantAccount: null, xeroCashCreditId: null, ownMoneyReceiptAccount: null, overlapGrantRequestId: "grant-1", overlapXeroCashCreditId: "cash-row",
      });
      expect(audited()).toEqual([expect.objectContaining({ action: "member.credit.adjustment.request", details: expect.stringMatching(/Takes only credit converted from Xero overpayment or prepayment record cash-row, as the duplicate of grant request grant-1\./) })]);
      expect(mockReadXeroCashCreditDocument).not.toHaveBeenCalled();
    });

    it("approved, reads Xero first, takes the document's key after the member's, and hands the reserve the names it takes from", async () => {
      await expect(decide("APPROVE")).resolves.toMatchObject({ decision: "APPROVE", correctionId: null });
      expect(mockReadXeroCashCreditDocument).toHaveBeenCalledTimes(1);
      expect(lockKeys()).toEqual(["member-credit-ledger member-1", "xero-cash-credit-document cash-row"]);
      expect(mockReserveNotedCreditDeduction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amountCents: -2_500, overlapGrantRequestId: "grant-1", overlapXeroCashCreditId: "cash-row" }));
      expect(audited()[0]).toMatchObject({ action: "member.credit.adjustment.approve", details: expect.stringMatching(/as the duplicate of grant request grant-1/) });
    });

    it("rejects one without reading Xero, and never lets the officer who asked approve it", async () => {
      await expect(decide("REJECT")).resolves.toMatchObject({ decision: "REJECT", credit: null });
      await expect(decide("APPROVE", "admin-requester")).rejects.toThrow("A different admin must approve this adjustment");
      expect(mockReadXeroCashCreditDocument).not.toHaveBeenCalled();
      expect(mockReserveNotedCreditDeduction).not.toHaveBeenCalled();
      expect(audited().map((row) => row.action)).toEqual(["member.credit.adjustment.reject"]);
    });

    it("refuses a positive amount, more than the duplicate, and a document with none", async () => {
      await expect(ask(2_500)).rejects.toThrow("Deducting a duplicate takes credit off: enter a negative amount.");
      await expect(ask(-2_501)).rejects.toThrow(/Only \$25\.00 of the credit converted from this overpayment is left on this member/);
      stored = { ...deduction, amountCents: -2_501 };
      await expect(decide("APPROVE")).rejects.toThrow(/Only \$25\.00 of the credit converted from this overpayment/);
      stored = { ...deduction };
      // Xero holds the grant's $25 again: it is held back from conversion, so nothing reads as credited twice.
      mockReadXeroCashCreditDocument.mockResolvedValue({ ...CASH_ROW, remainingCents: 5_000, totalCents: 5_000, documentDate: null });
      await expect(decide("APPROVE")).rejects.toThrow(/nothing to deduct/);
      expect(prismaMock.adminCreditAdjustmentRequest.create).not.toHaveBeenCalled();
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      expect(mockReserveNotedCreditDeduction).not.toHaveBeenCalled();
    });

    it("is for at most the grant's own duplicate when more converted credit than that is free", async () => {
      prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([{ ...GRANTS[0], amountCents: 1_000 }] as never);
      await expect(ask(-1_001)).rejects.toThrow(/for at most \$10\.00: that is as much of this grant as reads as credited twice beside this overpayment/);
      await expect(ask(-1_000)).resolves.toBeDefined();
    });

    it("waits behind a mark on the grant, and behind another deduction, at request and at approval; its own request never blocks it", async () => {
      const pending = (rows: Array<Record<string, unknown>>) => prismaMock.adminCreditAdjustmentRequest.findFirst.mockImplementation(async ({ where }: any) =>
        rows.find((row) => (where.amountCents.gt === undefined) === ((row.amountCents as number) < 0) && where.id?.not !== row.id) ?? null);
      pending([{ id: "other-mark", amountCents: 2_500 }]);
      await expect(ask(-2_500)).rejects.toThrow(/mark that this grant was sorted in Xero is waiting/);
      await expect(decide("APPROVE")).rejects.toThrow(/mark that this grant was sorted in Xero is waiting/);
      pending([{ id: "other-deduction", amountCents: -100 }]);
      await expect(ask(-2_500)).rejects.toThrow(/Another deduction is waiting/);
      await expect(decide("APPROVE")).rejects.toThrow(/Another deduction is waiting/);
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      pending([{ id: "req-1", amountCents: -2_500 }]);
      await expect(decide("APPROVE")).resolves.toMatchObject({ decision: "APPROVE" });
    });

    it("changes nothing when the grant moved to another member after its key was chosen", async () => {
      grantMember = "member-2"; // Under the keys; the read before the transaction said member-1.
      await expect(decide("APPROVE")).rejects.toThrow(/moved to another member while it was being handled/);
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
      expect(mockReserveNotedCreditDeduction).not.toHaveBeenCalled();
    });

    it("locks both members' ledgers, in key order, when the credit is on another member than the grant", async () => {
      grantMember = "a-member"; // Sorts first though it is named second.
      await expect(ask(-2_500)).resolves.toBeDefined();
      expect(lockKeys()).toEqual(["member-credit-ledger a-member", "member-credit-ledger member-1"]);
    });

    it("changes nothing when Xero cannot be read, or shows the document on another contact", async () => {
      mockReadXeroCashCreditDocument.mockRejectedValue(new Error("Xero is down"));
      await expect(decide("APPROVE")).rejects.toThrow("Xero could not be read, so this deduction was not approved. Nothing was changed; try again.");
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      mockReadXeroCashCreditDocument.mockResolvedValue({ ...CASH_ROW, xeroContactId: "contact-2", totalCents: 5_000, documentDate: null });
      await expect(decide("APPROVE")).rejects.toThrow(/now belongs to another contact in Xero/);
      expect(prismaMock.adminCreditAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    });

    it("returns the same request when the page sends it twice, and refuses the key for a different grant", async () => {
      const { createAdminAdjustmentRequest } = await import("@/lib/member-credit");
      const first = { ...deduction, requestedById: "admin-requester", xeroCashCreditId: null, ownMoneyReceiptAccount: null, idempotencyKey: "named-key" };
      prismaMock.adminCreditAdjustmentRequest.findUnique.mockImplementation(async ({ where }: any) => (where.requestedById_idempotencyKey ? first : { memberId: "member-1" }));
      await expect(ask(-2_500)).resolves.toMatchObject({ replayed: true, request: { id: "req-1" } });
      await expect(createAdminAdjustmentRequest("member-1", -2_500, "Duplicate of the overpayment", "admin-requester", "named-key", { duplicateDeduction: { ...names, grantRequestId: "grant-2" } })).rejects.toThrow("This idempotency key was already used for a different adjustment request");
      expect(prismaMock.adminCreditAdjustmentRequest.create).not.toHaveBeenCalled();
    });
  });
});

describe("the officer screens show where each own-money receipt stands (#5527)", () => {
  type Row = Record<string, unknown>;
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  /** Credit rows as the receipt readers filter them: a receipt lot names its request's account. */
  const credit = (id: string, memberId: string, receiptAccount: string | null, xeroCashCreditId: string | null = null, amountCents = 30_000): Row => ({
    id, memberId, amountCents, xeroCashCreditId, type: "ADMIN_ADJUSTMENT", description: `credit ${id}`,
    approvalRequest: receiptAccount ? { ownMoneyReceiptAccount: receiptAccount, createdAt: null, reviewedAt: null } : null,
  });
  const receiptOperation = (localId: string, status: string): Row => ({ localModel: "MemberCredit", localId, queueType: "OWN_MONEY_OVERPAYMENT", status });
  const request = (id: string, status: string, receiptAccount: string | null, approvedCreditId: string | null = null): Row => ({
    id, memberId: "member-1", amountCents: 30_000, status, ownMoneyReceiptAccount: receiptAccount, grantAccount: receiptAccount ? "MEMBER_OWN_MONEY" : "GOODWILL",
    approvedCredit: approvedCreditId ? { id: approvedCreditId } : null,
  });
  const openOverpayment = {
    id: "doc-1", xeroDocumentId: "overpayment-1", kind: "OVERPAYMENT", documentDate: null, totalCents: 10_000, remainingCents: 10_000,
    currencyCode: CLUB_FORMAT_TEST.currencyCode, appReceiptMemberCreditId: null, backedCredits: [],
  };
  let credits: Row[];
  let operations: Row[];
  let audits: Row[];

  beforeEach(() => {
    vi.clearAllMocks();
    credits = [
      credit("lot-recorded", "member-1", "MEMBER_RECEIPTS_BANK", "cash-1"),
      credit("lot-failed", "member-1", "STRIPE_BANK"),
      credit("lot-waiting", "member-1", "MEMBER_RECEIPTS_BANK"),
      credit("lot-goodwill", "member-1", null),
    ];
    operations = [receiptOperation("lot-failed", "FAILED"), receiptOperation("lot-waiting", "PENDING")];
    audits = [
      { action: "member.credit.receipt.withdraw", metadata: { approvalRequestId: "r-withdrawn" } },
      { action: "member.credit.receipt.record_again", metadata: { approvalRequestId: "r-unlinked" } },
      { action: "member.credit.receipt.withdraw", metadata: { approvalRequestId: "r-not-listed" } },
    ];
    prismaMock.memberCredit.findMany.mockImplementation(async (args: any) => (args?.include ? credits : pick(credits, args?.where)));
    prismaMock.xeroSyncOperation.findMany.mockImplementation(async (args: any) => pick(operations, args?.where));
    prismaMock.auditLog.findMany.mockImplementation(async (args: any) => pick(audits, args?.where));
    prismaMock.member.findUnique.mockResolvedValue({ xeroContactId: "contact-1" });
    prismaMock.xeroCashCredit.findMany.mockResolvedValue([openOverpayment]);
  });

  afterEach(() => {
    prismaMock.memberCredit.findMany.mockResolvedValue([]);
    prismaMock.xeroSyncOperation.findMany.mockResolvedValue([]);
    prismaMock.auditLog.findMany.mockImplementation(async () => []);
    prismaMock.xeroCashCredit.findMany.mockImplementation(async () => []);
    prismaMock.adminCreditAdjustmentRequest.findMany.mockReset();
  });

  it("gives each approved receipt credit its Xero status, and other credit none", async () => {
    prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([
      request("r-recorded", "APPROVED", "MEMBER_RECEIPTS_BANK", "lot-recorded"),
      request("r-failed", "APPROVED", "STRIPE_BANK", "lot-failed"),
      request("r-waiting", "APPROVED", "MEMBER_RECEIPTS_BANK", "lot-waiting"),
      request("r-goodwill", "APPROVED", null, "lot-goodwill"),
    ]);
    const { getAdminAdjustmentRequests } = await import("@/lib/member-credit");
    const listed = await getAdminAdjustmentRequests("ALL");
    expect(listed.map((row) => [row.id, row.approvedCredit?.receiptStatus])).toEqual([
      ["r-recorded", "RECORDED"], ["r-failed", "NEEDS_FINANCE"], ["r-waiting", "WAITING"], ["r-goodwill", null],
    ]);
    expect(listed.every((row) => row.receiptWithdrawn === false && row.ownMoneyDocumentNotice === null)).toBe(true);
    // Nothing is unlinked, so no audit row is read.
    expect(prismaMock.auditLog.findMany).not.toHaveBeenCalled();
    expect(prismaMock.adminCreditAdjustmentRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: undefined }));
  });

  it("reads a request whose credit was withdrawn from the withdrawal's audit row, and only that one", async () => {
    prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([
      request("r-withdrawn", "APPROVED", "MEMBER_RECEIPTS_BANK"),
      request("r-unlinked", "APPROVED", "STRIPE_BANK"),
      request("r-rejected", "REJECTED", "MEMBER_RECEIPTS_BANK"),
    ]);
    audits.push({ action: "member.credit.receipt.withdraw", metadata: null });
    const { getAdminAdjustmentRequests } = await import("@/lib/member-credit");
    const listed = await getAdminAdjustmentRequests("ALL");
    expect(listed.map((row) => [row.id, row.receiptWithdrawn, row.approvedCredit])).toEqual([
      ["r-withdrawn", true, null], ["r-unlinked", false, null], ["r-rejected", false, null],
    ]);
    // Only the approved, unlinked receipt requests are looked up.
    const where = prismaMock.auditLog.findMany.mock.calls[0]![0].where;
    expect(where.OR).toEqual([
      { metadata: { path: ["approvalRequestId"], equals: "r-withdrawn" } },
      { metadata: { path: ["approvalRequestId"], equals: "r-unlinked" } },
    ]);
  });

  it("shows today's Xero documents for a receipt request still waiting for approval, and none for a goodwill one", async () => {
    prismaMock.adminCreditAdjustmentRequest.findMany.mockResolvedValue([
      request("r-pending", "PENDING", "MEMBER_RECEIPTS_BANK"),
      request("r-pending-goodwill", "PENDING", null),
    ]);
    const { getAdminAdjustmentRequests } = await import("@/lib/member-credit");
    const [receipt, goodwill] = await getAdminAdjustmentRequests();
    expect(prismaMock.adminCreditAdjustmentRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "PENDING" } }));
    expect(receipt!.ownMoneyDocumentNotice?.documents).toEqual([
      { id: "doc-1", xeroDocumentId: "overpayment-1", kind: "OVERPAYMENT", documentDate: null, totalCents: 10_000, remainingCents: 10_000, currencyCode: CLUB_FORMAT_TEST.currencyCode, convertedCents: 0 },
    ]);
    expect(receipt!.ownMoneyDocumentNotice?.snapshot).toMatch(/^[0-9a-f]{64}$/);
    expect(goodwill!.ownMoneyDocumentNotice).toBeNull();
  });

  it("gives each row of a member's credit history its receipt status, keeping the row as read", async () => {
    const { getAdminMemberCreditHistory } = await import("@/lib/member-credit");
    const history = await getAdminMemberCreditHistory("member-1");
    expect(history.map((row) => [row.id, row.amountCents, row.receiptStatus])).toEqual([
      ["lot-recorded", 30_000, "RECORDED"], ["lot-failed", 30_000, "NEEDS_FINANCE"], ["lot-waiting", 30_000, "WAITING"], ["lot-goodwill", 30_000, null],
    ]);
    expect(prismaMock.memberCredit.findMany.mock.calls[0]![0]).toMatchObject({ where: { memberId: "member-1" }, orderBy: { createdAt: "desc" } });
  });
});
