import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cancellationRestoreRow, memberCreditReads } from "./support/cancellation-restore-rows";
import { createAlertCooldownFake } from "./helpers/alert-cooldown-fake";
import { UNMUTEABLE_ALERT_SENT } from "@/lib/email/admin-alert-send-result";
import { cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";

const h = vi.hoisted(() => {
  const memberCreditFindMany = vi.fn();
  const memberCreditCreate = vi.fn();
  const memberCreditUpdate = vi.fn();
  const memberCreditUpdateMany = vi.fn();
  const memberCreditAggregate = vi.fn();
  // #3792: the restore-row read of the sync guard, a `findMany` on
  // `cancellationCreditRestoreWhere` (ALP-916), routed here by its shape.
  const memberCreditFindRestores = vi.fn();
  const isRestoreRead = (args: { where?: { OR?: Array<Record<string, unknown>> } }) =>
    args?.where?.OR?.some((branch) => "restoredFromBookingId" in branch) ?? false;
  const allocationAggregate = vi.fn();
  // #5204: the booking's overpayment slices, and the cents a cancel's restore handed back from them.
  const cashSliceFindMany = vi.fn();
  const cashReturnAggregate = vi.fn();
  const paymentFindUnique = vi.fn();
  // Whether the payment's booking is still the member's whose key is held.
  const paymentStillOwned = vi.fn();
  const paymentUpdate = vi.fn();
  const operationFindMany = vi.fn();
  const linkFindMany = vi.fn();
  const sliceFindMany = vi.fn();
  const sliceFindFirst = vi.fn();
  const paymentFindMany = vi.fn();
  const sliceCount = vi.fn();
  const memberBalance = vi.fn();
  const repairPrecise = vi.fn();
  const lockLedger = vi.fn();
  const notifyXeroSyncError = vi.fn();
  // #3792: the durable record of a refused change.
  const createAuditLog = vi.fn();
  const tx = {
    xeroObjectLink: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    booking: { findUnique: vi.fn() },
    memberCredit: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn((args) => (isRestoreRead(args) ? memberCreditFindRestores(args) : memberCreditFindMany(args))),
      create: memberCreditCreate,
      update: memberCreditUpdate,
      updateMany: memberCreditUpdateMany,
      aggregate: memberCreditAggregate,
    },
    memberCreditNoteAllocation: { aggregate: allocationAggregate, count: sliceCount },
    memberCreditCashAllocation: { findMany: cashSliceFindMany, aggregate: async () => ({ _sum: { heldCents: ((await cashSliceFindMany()) as Array<{ heldCents: number }>).reduce((sum, slice) => sum + slice.heldCents, 0) } }) },
    memberCreditCashReturn: { aggregate: cashReturnAggregate },
    payment: { findUnique: paymentFindUnique, findFirst: paymentStillOwned, update: paymentUpdate },
    xeroSyncOperation: { findMany: operationFindMany },
    alertCooldown: {} as Record<string, unknown>,
  };
  const prisma = {
    payment: { findMany: paymentFindMany },
    xeroObjectLink: { findMany: linkFindMany },
    memberCreditNoteAllocation: { findMany: sliceFindMany, findFirst: sliceFindFirst },
    alertCooldown: {} as Record<string, unknown>,
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  return {
    prisma,
    tx,
    memberCreditFindMany,
    memberCreditCreate,
    memberCreditUpdate,
    memberCreditUpdateMany,
    memberCreditAggregate,
    memberCreditFindRestores,
    allocationAggregate,
    cashSliceFindMany,
    cashReturnAggregate,
    paymentFindUnique,
    paymentStillOwned,
    paymentUpdate,
    operationFindMany,
    linkFindMany,
    sliceFindMany,
    sliceFindFirst,
    paymentFindMany,
    sliceCount,
    memberBalance,
    repairPrecise,
    lockLedger,
    notifyXeroSyncError,
    createAuditLog,
  };
});

// #3599: the credit rows' ledger lines are posted by one sync, proved in its own
// suites and against Postgres; this suite tests what it always tested.
const syncCredits = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/booking-ledger-credit-sync", () => ({
  syncBookingLedgerCredits: syncCredits,
}));

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: h.lockLedger, getMemberCreditBalance: h.memberBalance }));
// #4517 (M5c): the mirrored row's journal posting; the doors themselves are proved in `member-money-credit-doors.test.ts`.
const creditDoors = vi.hoisted(() => ({ apply: vi.fn(), giveBack: vi.fn() }));
vi.mock("@/lib/member-money/doors", () => ({
  postMemberCreditApplication: creditDoors.apply,
  postMemberCreditGiveBack: creditDoors.giveBack,
  resolveBookingMoneyPostingContext: async () => ({ journal: "context" }),
}));
vi.mock("@/lib/xero-applied-credit-allocation-repair", () => ({
  repairLegacyAppliedCreditNoteAllocationsForBooking: h.repairPrecise,
}));
const freeLots = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-applied-credit-lots", () => ({ loadFreeCreditLots: freeLots }));
vi.mock("@/lib/xero-inbound/object-links", () => ({
  findActiveXeroObjectLinks: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: h.notifyXeroSyncError }));
// ALP-1408: the settled guard's alert goes out through its own claim, never the hourly one; one double hears both.
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: h.notifyXeroSyncError }));
vi.mock("@/lib/audit", () => ({ createAuditLog: h.createAuditLog }));
vi.mock("@/lib/logger", () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  repairAccountCreditAllocationBusinessState,
  resolveAppliedCreditPaymentsFromLocalProvenance,
} from "@/lib/xero-inbound/credit-note-repairs";
import { allocationsPutBackInXero } from "@/lib/xero-inbound/cancelled-booking-credit";

/** The booking's note allocations as the settled guard reads them: before the slice repair, then after it. */
function noteAllocations(beforeCents: number, afterCents: number) {
  h.allocationAggregate
    .mockResolvedValueOnce({ _sum: { amountCents: beforeCents } })
    .mockResolvedValue({ _sum: { amountCents: afterCents } });
}

/** `AlertCooldown`, which holds what is owed and what was told. */
const cooldown = createAlertCooldownFake();

describe("provider-aware inbound applied-credit repair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cooldown.reset();
    h.tx.alertCooldown = cooldown.delegate;
    h.prisma.alertCooldown = cooldown.delegate;
    h.notifyXeroSyncError.mockResolvedValue(UNMUTEABLE_ALERT_SENT);
    h.tx.booking.findUnique.mockResolvedValue({ status: "PAID" });
    h.operationFindMany.mockResolvedValue([]);
    h.linkFindMany.mockResolvedValue([]);
    h.tx.xeroObjectLink.findFirst.mockResolvedValue(null);
    h.tx.xeroObjectLink.findMany.mockResolvedValue([]);
    h.tx.xeroObjectLink.count.mockImplementation(({ where }) => where.OR.length);
    h.prisma.payment.findMany.mockResolvedValue([{
      id: "payment-1",
      bookingId: "booking-1",
      creditAppliedCents: 3000,
      booking: { memberId: "member-1" },
    }]);
    h.memberCreditFindMany.mockResolvedValue([{
      id: "historical-negative",
      amountCents: -3000,
      description: "Applied to booking booking-",
      xeroCreditNoteId: "cn-1",
    }]);
    h.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 3000 });
    h.memberCreditCreate.mockResolvedValue({});
    h.repairPrecise.mockResolvedValue(0);
    h.sliceCount.mockResolvedValue(0);
    h.paymentStillOwned.mockResolvedValue({ id: "payment-1" });
    h.memberBalance.mockResolvedValue(0);
    h.memberCreditFindRestores.mockResolvedValue([]);
    h.createAuditLog.mockResolvedValue(undefined);
    h.cashSliceFindMany.mockResolvedValue([]);
    h.cashReturnAggregate.mockResolvedValue({ _sum: { amountCents: null } });
  });

  it.each([
    ["decrease", 2000, 1000],
    ["increase", 4000, -1000],
  ])(
    "preserves historical rows and appends the provider manual %s delta",
    async (_label, targetCents, expectedOffsetCents) => {
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: targetCents } });
      h.memberCreditAggregate
        .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
        .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
        .mockResolvedValue({ _sum: { amountCents: -targetCents } });
      h.memberCreditCreate.mockImplementationOnce(async ({ data }) => ({ id: "offset-row", ...data }));
      creditDoors.apply.mockClear();
      creditDoors.giveBack.mockClear();

      await repairAccountCreditAllocationBusinessState("cn-1", [{
        invoiceId: "invoice-1",
        amountCents: targetCents,
      }]);

      expect(h.repairPrecise).toHaveBeenCalledWith(
        "booking-1",
        "invoice-1",
        h.tx,
        CLUB_FORMAT_TEST,
        {
          providerTarget: { xeroCreditNoteId: "cn-1", amountCents: targetCents, otherInvoices: [] },
          creditLedgerMemberId: "member-1",
        },
      );
      expect(h.memberCreditUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amountCents: expect.anything() }) }),
      );
      expect(h.memberCreditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          amountCents: expectedOffsetCents,
          xeroCreditNoteId: "cn-1",
        }),
      });
      // #3599: the appended row reaches the ledger, for ITS booking, in this transaction.
      expect(syncCredits).toHaveBeenCalledWith({ bookingId: "booking-1", store: h.tx });
      // #4517 (M5c): a positive offset gives credit back, a negative one applies it, both as XERO, before the Payment write.
      const [door, other] = expectedOffsetCents > 0 ? [creditDoors.giveBack, creditDoors.apply] : [creditDoors.apply, creditDoors.giveBack];
      expect(door).toHaveBeenCalledWith(h.tx, { journal: "context" }, expect.objectContaining({
        memberCreditId: "offset-row", cents: Math.abs(expectedOffsetCents), bookingId: "booking-1", origin: "XERO",
      }));
      expect(other).not.toHaveBeenCalled();
      expect(door.mock.invocationCallOrder[0]).toBeLessThan(h.paymentUpdate.mock.invocationCallOrder[0]!);
      expect(h.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "payment-1" },
        data: { creditAppliedCents: targetCents },
      });
      expect(h.lockLedger.mock.invocationCallOrder[0]).toBeLessThan(
        h.operationFindMany.mock.invocationCallOrder[0],
      );
      expect(h.operationFindMany.mock.invocationCallOrder[0]).toBeLessThan(
        h.repairPrecise.mock.invocationCallOrder[0],
      );
    },
  );

  it("defers stale inbound provider truth while a fresh clamp deallocation is pending", async () => {
    h.operationFindMany.mockResolvedValue([{
      id: "dealloc-pending",
      status: "PENDING",
      requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION" },
    }]);

    await expect(
      repairAccountCreditAllocationBusinessState("cn-1", [{
        invoiceId: "invoice-1",
        amountCents: 3000,
      }]),
    ).rejects.toThrow("dealloc-pending is PENDING");
    expect(h.repairPrecise).not.toHaveBeenCalled();
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("reconciles a manually deleted final provider allocation to zero from its active link", async () => {
    h.linkFindMany.mockResolvedValue([{
      metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
    }]);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
      .mockResolvedValue({ _sum: { amountCents: 0 } });

    await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.linkFindMany).toHaveBeenCalledWith({
      where: {
        xeroObjectType: "ALLOCATION",
        role: {
          in: [
            "APPLIED_CREDIT_ALLOCATION",
            "APPLIED_CREDIT_REMAINDER_ALLOCATION",
          ],
        },
        active: true,
        metadata: { path: ["creditNoteId"], equals: "cn-1" },
      },
      select: { id: true, updatedAt: true, metadata: true },
    });
    expect(h.repairPrecise).toHaveBeenCalledWith(
      "booking-1",
      "invoice-1",
      h.tx,
      CLUB_FORMAT_TEST,
      {
        providerTarget: { xeroCreditNoteId: "cn-1", amountCents: 0, otherInvoices: [] },
        creditLedgerMemberId: "member-1",
      },
    );
    expect(h.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountCents: 3000,
        xeroCreditNoteId: "cn-1",
      }),
    });
    expect(syncCredits).toHaveBeenCalledWith({ bookingId: "booking-1", store: h.tx });
    expect(h.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment-1" },
      data: { creditAppliedCents: 0 },
    });
    // #3792: a live booking has no restore row, so the de-allocation still
    // credits the member and nothing is alerted.
    expect(h.memberCreditFindRestores).toHaveBeenCalledWith({
      where: cancellationCreditRestoreWhere("booking-1"),
      select: { amountCents: true },
    });
    expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  // `INV-PAY-198`: every rise on a live booking, whatever its note, is held to the member's balance.
  describe("a rise the member's balance cannot cover", () => {
    /** One sync of a $30 allocation raised to $40, which leaves the member `balanceCents`. */
    async function raised(balanceCents: number, laterTargets: Array<{ invoiceId: string; amountCents: number }> = [], allocated: (args: never) => unknown = async () => ({ _sum: { amountCents: 4000 } })) {
      h.memberBalance.mockResolvedValue(balanceCents);
      h.allocationAggregate.mockImplementation(allocated as never);
      h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValueOnce({ _sum: { amountCents: -3000 } }).mockResolvedValue({ _sum: { amountCents: -4000 } });
      return repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }, ...laterTargets]);
    }

    it("MUTATION: is refused whole, naming the rise and how much is short", async () => {
      await expect(raised(-1)).rejects.toThrow("Xero allocates $10.00 more account credit to it than is recorded, and the member's credit is $0.01 short of that. Nothing was changed for this booking.");
      expect(h.paymentUpdate).not.toHaveBeenCalled();
    });

    it("is taken when it leaves nothing", async () => {
      await expect(raised(0)).resolves.toMatchObject({ createdAppliedCredits: 1 });
    });

    it("MUTATION: counts what the same reading then gives back on the member's other live booking, and nothing on a cancelled or another member's", async () => {
      let otherOwner = "member-1";
      h.prisma.payment.findMany.mockImplementation(async ({ where }) =>
        [where.OR[0].xeroInvoiceId === "invoice-2" ? { id: "payment-2", bookingId: "booking-2", booking: { memberId: otherOwner } } : { id: "payment-1", bookingId: "booking-1", booking: { memberId: "member-1" } }]);
      const moved = [{ invoiceId: "invoice-2", amountCents: 0 }];
      const withBookingTwosTenDollars = async ({ where }: { where: { appliedToBookingId: string; xeroCreditNoteId?: string } }) =>
        ({ _sum: { amountCents: where.appliedToBookingId === "booking-1" ? 4000 : where.xeroCreditNoteId ? 1000 : 0 } });
      h.tx.booking.findUnique.mockImplementation(async ({ where }) => ({ status: where.id === "booking-2" ? "CANCELLED" : "PAID" }));
      await expect(raised(-1000, moved, withBookingTwosTenDollars)).rejects.toThrow("$10.00 short of that");
      h.tx.booking.findUnique.mockResolvedValue({ status: "PAID" });
      otherOwner = "member-2";
      h.memberCreditAggregate.mockReset();
      await expect(raised(-1000, moved, withBookingTwosTenDollars)).rejects.toThrow("$10.00 short of that");
      otherOwner = "member-1";
      // Booking 1 goes from $30 to $40, then booking 2 from $10 to nothing.
      const applied = (where: { appliedToBookingId: string; xeroCreditNoteId?: string | null }) => (where.xeroCreditNoteId === null ? 0 : where.appliedToBookingId === "booking-2" ? -1000 : -3000);
      h.memberCreditAggregate.mockReset();
      h.memberCreditAggregate.mockImplementation(async ({ where }) => ({ _sum: { amountCents: applied(where) } }));
      h.memberBalance.mockResolvedValue(-1000);
      h.allocationAggregate.mockImplementation(withBookingTwosTenDollars);
      await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }, ...moved])).resolves.toMatchObject({ matchedPayments: 2 });
    });

    it("a cut is never refused, however low the balance is", async () => {
      h.memberBalance.mockResolvedValue(-5000);
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 2000 } });
      h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValueOnce({ _sum: { amountCents: -3000 } }).mockResolvedValue({ _sum: { amountCents: -2000 } });
      await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 2000 }])).resolves.toMatchObject({ updatedAppliedCredits: 1 });
    });
  });

  it("MUTATION: while the app's own allocation has written its slices and not yet stamped the applied row, the sync waits: both hold the same cents", async () => {
    h.memberCreditFindMany.mockResolvedValue([]);
    h.sliceCount.mockResolvedValue(1);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 10_000 } });
    h.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -10_000 } });
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 8000 }])).rejects.toThrow("account credit is still being allocated in Xero");
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("credit applied since and not allocated yet does not hold the sync up", async () => {
    // $50 allocated and stamped, then $30 more applied.
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 5000 } });
    h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: -3000 } }).mockResolvedValue({ _sum: { amountCents: -8000 } });
    await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 5000 }]);
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("MUTATION: a booking a member merge moved while the sync waited for the key is left alone", async () => {
    h.paymentStillOwned.mockResolvedValue(null);
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 0 }])).rejects.toThrow("changed owner while credit note cn-1 was being synced");
    expect(h.paymentStillOwned).toHaveBeenCalledWith({ where: { id: "payment-1", booking: { memberId: "member-1" } }, select: { id: true } });
    expect(h.lockLedger.mock.invocationCallOrder[0]).toBeLessThan(h.paymentStillOwned.mock.invocationCallOrder[0]!);
    expect(h.repairPrecise).not.toHaveBeenCalled();
  });

  it("MUTATION: a removal racing another sync waits for a new answer", async () => {
    const askedAt = new Date("2026-07-01T00:00:00.000Z");
    h.linkFindMany.mockResolvedValue([{ id: "link", updatedAt: askedAt, metadata: { invoiceId: "invoice-1" } }]);
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [], undefined, { askedAt })).rejects.toThrow("changed while Xero was being asked");
    expect(h.lockLedger).not.toHaveBeenCalled();
  });

  it("MUTATION: the removal must still name the same active record under the member key", async () => {
    const updatedAt = new Date("2026-07-01T00:00:00.000Z");
    h.linkFindMany.mockResolvedValue([{ id: "link", updatedAt, metadata: { invoiceId: "invoice-1" } }]);
    h.tx.xeroObjectLink.count.mockResolvedValue(0);
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [])).rejects.toThrow("changed before its removal");
    expect(h.tx.xeroObjectLink.count).toHaveBeenCalledWith({ where: { active: true, OR: [{ id: "link", updatedAt }] } });
    expect(h.lockLedger).toHaveBeenCalledBefore(h.tx.xeroObjectLink.count);
    expect(h.repairPrecise).not.toHaveBeenCalled();
  });

  /** The app made the note out of the member's credit (`bookingOfMembersRemainderNote`). */
  function noteTheAppMade() {
    h.tx.xeroObjectLink.findFirst.mockResolvedValue({ localId: "payment-1" });
    h.paymentStillOwned.mockResolvedValue({ id: "payment-1", bookingId: "booking-1" });
  }

  it("MUTATION: an ended allocation put back on a live booking fails even for a matched note the app made", async () => {
    noteTheAppMade();
    h.tx.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { invoiceId: "invoice-1" } }]);
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 2000 }])).rejects.toThrow("put on invoice invoice-1");
    expect(h.repairPrecise).not.toHaveBeenCalled();
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("MUTATION: while the app's own give-back is unfinished, its ended record is no put-back: the sync waits", async () => {
    noteTheAppMade();
    h.tx.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { invoiceId: "invoice-1" } }]);
    h.operationFindMany.mockResolvedValue([{ id: "dealloc-running", status: "RUNNING", requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION" } }]);
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 2000 }])).rejects.toThrow("dealloc-running is RUNNING");
  });

  it("an ended record on one invoice says nothing of a live booking the note still has slices on", async () => {
    h.tx.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { invoiceId: "invoice-1" } }]);
    h.sliceCount.mockResolvedValue(1);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
    h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValue({ _sum: { amountCents: -3000 } });
    await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 3000 }])).resolves.toMatchObject({ matchedPayments: 1 });
  });

  it("MUTATION: one note on two invoices of one payment is one target: both amounts, recorded against the payment's own invoice", async () => {
    h.prisma.payment.findMany.mockResolvedValue([{ id: "payment-1", bookingId: "booking-1", xeroInvoiceId: "invoice-1", booking: { memberId: "member-1" } }]);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
    h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValue({ _sum: { amountCents: -3000 } });
    const result = await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "reversal", amountCents: 1000 }, { invoiceId: "invoice-1", amountCents: 2000 }]);
    expect(h.repairPrecise.mock.calls.map(([, invoiceId, , , options]) => [invoiceId, options.providerTarget])).toEqual([["invoice-1", { xeroCreditNoteId: "cn-1", amountCents: 3000, otherInvoices: [{ invoiceId: "reversal", amountCents: 1000 }] }]]);
    expect(result.matchedPayments).toBe(1);
  });

  it("MUTATION: a booking whose slices already record the note gets no second applied row, though its own row names another note", async () => {
    h.memberCreditFindMany.mockResolvedValue([]);
    h.sliceCount.mockResolvedValue(1);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
    h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValue({ _sum: { amountCents: -3000 } });
    await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 1000 }]);
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  // #3792: the booking was cancelled and its applied $30 already given back by
  // restoreCreditFromBooking (the late capacity cancel, the never-captured
  // cancel, the hold release or the settle's capacity void). Xero later loses
  // the allocation: crediting the $30 again would pay the member twice.
  it("refuses to credit a de-allocation on a cancelled booking whose applied credit was already restored, and alerts an operator (#3792)", async () => {
    h.linkFindMany.mockResolvedValue([{
      metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
    }]);
    noteAllocations(3000, 0);
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
      .mockResolvedValue({ _sum: { amountCents: -3000 } });
    h.memberCreditFindRestores.mockResolvedValue([{ amountCents: 3000 }]);

    const result = await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
    expect(syncCredits).not.toHaveBeenCalled();
    expect(h.paymentUpdate).not.toHaveBeenCalled();
    expect(result.skippedAllocations).toBe(1);
    expect(h.notifyXeroSyncError).toHaveBeenCalledTimes(1);
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({
      errorType: "applied-credit-restored-booking-allocation-change",
      operation: "inbound-applied-credit-repair:cn-1",
      errorMessage: expect.stringContaining("was reduced in Xero by $30.00, but booking booking-1 is cancelled"),
    }));
    // The durable record an officer can always find, whatever the email throttle did.
    expect(h.createAuditLog).toHaveBeenCalledTimes(1);
    expect(h.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "xero.allocation.restored-booking-change-refused",
      entityType: "Booking",
      entityId: "booking-1",
      category: "xero",
      severity: "critical",
      metadata: expect.objectContaining({ xeroCreditNoteId: "cn-1", direction: "reduced", refusedCents: 3000, restoredCents: 3000 }),
    }));
    expect(h.createAuditLog.mock.calls[0][0]).not.toHaveProperty("subjectMemberId");
    // A full restore: nothing beyond it to flag.
    expect(h.notifyXeroSyncError.mock.calls[0][0].errorMessage).not.toContain("beyond what was restored");
    expect(h.notifyXeroSyncError.mock.calls[0][0].errorMessage).toContain("its applied credit ($30.00) was already restored to the member");
  });

  it("names the part of a refused de-allocation beyond a TIERED restore: the cancellation fee, for an officer to grant if intended (#3792)", async () => {
    h.linkFindMany.mockResolvedValue([{
      metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
    }]);
    noteAllocations(3000, 0);
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
      .mockResolvedValue({ _sum: { amountCents: -3000 } });
    // A 50% cancellation tier restored $15 of the $30 applied.
    h.memberCreditFindRestores.mockResolvedValue([{ amountCents: 1500 }]);

    await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: expect.stringContaining(
        "$15.00 of this is beyond what was restored (the cancellation fee); grant it by hand if the waiver was intended.",
      ),
    }));
    const tieredMessage = h.notifyXeroSyncError.mock.calls[0][0].errorMessage as string;
    expect(tieredMessage).toContain("is cancelled and the credit restored to the member was $15.00.");
    expect(tieredMessage).not.toContain("its applied credit");
    // The alert goes out after the ledger transaction, not inside it.
    expect(h.prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
      h.notifyXeroSyncError.mock.invocationCallOrder[0],
    );
  });

  it("refuses to debit an allocation INCREASE on a cancelled booking whose applied credit was already restored (#3792)", async () => {
    noteAllocations(3000, 4000);
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
      .mockResolvedValue({ _sum: { amountCents: -3000 } });
    h.memberCreditFindRestores.mockResolvedValue([{ amountCents: 3000 }]);

    const result = await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }]);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
    expect(h.paymentUpdate).not.toHaveBeenCalled();
    expect(result.skippedAllocations).toBe(1);
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({
      errorType: "applied-credit-restored-booking-allocation-change",
      errorMessage: expect.stringContaining("was increased in Xero by $10.00"),
    }));
    expect(h.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ direction: "increased", refusedCents: 1000 }),
    }));
  });

  // ALP-1294 (`INV-PAY-194`): the alert is what CHANGED in this sync, on the
  // booking's note allocations as one running total, never the total itself.
  describe("a settled booking's alerts", () => {
    /** The booking's allocation slices by note: the repair's own writes move them, as Xero's target does. */
    let slices: Map<string, number>;
    function cancelled({ appliedCents, restoredCents, allocated = {}, marked = true }: { appliedCents: number; restoredCents: number; allocated?: Record<string, number>; marked?: boolean }) {
      slices = new Map(Object.entries(allocated));
      h.tx.booking.findUnique.mockResolvedValue({ status: "CANCELLED" });
      h.memberCreditFindRestores.mockResolvedValue(restoredCents ? [{ amountCents: restoredCents }] : []);
      h.memberCreditFindMany.mockResolvedValue(marked ? [{ id: "applied", amountCents: -appliedCents, description: "Applied to booking booking-", xeroCreditNoteId: "cn-1" }] : []);
      h.memberCreditAggregate.mockReset();
      h.memberCreditAggregate.mockImplementation(async ({ where }) => ({ _sum: { amountCents: where.xeroCreditNoteId === null && marked ? 0 : -appliedCents } }));
      h.paymentFindUnique.mockResolvedValue({ creditAppliedCents: appliedCents });
      h.allocationAggregate.mockReset();
      h.allocationAggregate.mockImplementation(async () => ({ _sum: { amountCents: [...slices.values()].reduce((sum, cents) => sum + cents, 0) } }));
      h.repairPrecise.mockReset();
      h.repairPrecise.mockImplementation(async (_booking, _invoice, _tx, _format, { providerTarget }) => {
        slices.set(providerTarget.xeroCreditNoteId, providerTarget.amountCents);
        return 0;
      });
    }
    /** One sync of the note, holding `cents` of the booking's invoice in Xero, and what officers are told of it. */
    async function sync(note: string, cents: number) {
      h.notifyXeroSyncError.mockClear();
      h.createAuditLog.mockClear();
      await repairAccountCreditAllocationBusinessState(note, [{ invoiceId: "invoice-1", amountCents: cents }]);
      // The member's balance and the applied figure are never touched, whatever is told.
      expect(h.memberCreditCreate).not.toHaveBeenCalled();
      expect(h.paymentUpdate).not.toHaveBeenCalled();
      const told = h.notifyXeroSyncError.mock.calls.map(([alert]) => /was (reduced|increased) in Xero by (\$[\d.]+)/.exec(alert.errorMessage)!.slice(1).join(" "));
      expect(h.createAuditLog.mock.calls.map(([row]) => `${row.metadata.direction} $${(row.metadata.refusedCents / 100).toFixed(2)}`)).toEqual(told);
      return told;
    }
    const message = () => h.notifyXeroSyncError.mock.calls[0]![0].errorMessage as string;

    it.each([
      { name: "credit only, 50% back", appliedCents: 20_000, restoredCents: 10_000 },
      { name: "credit only, none back", appliedCents: 20_000, restoredCents: 0 },
      { name: "credit only, all back", appliedCents: 20_000, restoredCents: 20_000 },
      { name: "card and credit, 50% back", appliedCents: 5_000, restoredCents: 2_500 },
    ])("nothing changed in Xero, synced twice: no alert ($name)", async ({ appliedCents, restoredCents }) => {
      cancelled({ appliedCents, restoredCents, allocated: { "cn-1": appliedCents } });
      expect(await sync("cn-1", appliedCents)).toEqual([]);
      expect(await sync("cn-1", appliedCents)).toEqual([]);
    });

    it.each([0, 10_000])("200 dollars cut to 150 is told as a 50 dollar cut, once, and an equal second cut has its own record (%i cents back)", async (restoredCents) => {
      cancelled({ appliedCents: 20_000, restoredCents, allocated: { "cn-1": 20_000 } });
      expect(await sync("cn-1", 15_000)).toEqual(["reduced $50.00"]);
      expect(await sync("cn-1", 15_000)).toEqual([]);
      expect(await sync("cn-1", 10_000)).toEqual(["reduced $50.00"]);
    });

    it("MUTATION: put back in Xero after its removal was told, asked for cancelled bookings only: recorded again, so the next removal is told too", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 0 });
      await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 20_000 }], undefined, { cancelledBookingsOnly: true });
      expect(slices.get("cn-1")).toBe(20_000);
      expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
      expect(await sync("cn-1", 0)).toEqual(["reduced $200.00"]);
    });

    it.each([
      { name: "waits while its own give-back is pending", operations: [{ id: "dealloc-pending", status: "PENDING", requestPayload: { queueType: "APPLIED_CREDIT_DEALLOCATION" } }], error: "dealloc-pending is PENDING" },
      { name: "fails though the note was never on this invoice", operations: [], error: "put on invoice invoice-1" },
    ])("MUTATION: a live booking asked for cancelled bookings only $name, and no credit moves", async ({ operations, error }) => {
      cancelled({ appliedCents: 20_000, restoredCents: 0 });
      h.tx.booking.findUnique.mockResolvedValue({ status: "PAID" });
      h.operationFindMany.mockResolvedValue(operations);
      await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 20_000 }], undefined, { cancelledBookingsOnly: true })).rejects.toThrow(error);
      expect(h.repairPrecise).not.toHaveBeenCalled();
      expect(h.memberCreditCreate).not.toHaveBeenCalled();
      expect(h.paymentUpdate).not.toHaveBeenCalled();
    });

    it("two notes of $120 and $80, removed one after the other: each removal is told at its own amount", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 0, allocated: { "cn-1": 12_000, "cn-2": 8_000 } });
      expect(await sync("cn-1", 0)).toEqual(["reduced $120.00"]);
      expect(await sync("cn-2", 0)).toEqual(["reduced $80.00"]);
      expect(await sync("cn-2", 0)).toEqual([]);
    });

    it.each([[["cn-1", 12_000], ["cn-2", 8_000]], [["cn-2", 8_000], ["cn-1", 12_000]]] as const)("the treasurer allocates the 200 dollars kept across two notes, in either order, then a replay: no alert (%j, %j)", async (...notes) => {
      cancelled({ appliedCents: 20_000, restoredCents: 0, marked: false });
      for (const [note, cents] of [...notes, ...notes]) expect(await sync(note, cents)).toEqual([]);
    });

    it.each([
      { name: "a cent over, one note", restoredCents: 10_000, notes: [["cn-1", 10_001]], told: ["increased $0.01"] },
      { name: "$1 over, two notes", restoredCents: 10_000, notes: [["cn-1", 8_000], ["cn-2", 2_100]], told: ["increased $1.00"] },
      { name: "all of it was given back", restoredCents: 20_000, notes: [["cn-1", 20_000]], told: ["increased $200.00"] },
      { name: "none was given back", restoredCents: 0, notes: [["cn-1", 20_500]], told: ["increased $5.00"] },
    ] as const)("more than was kept is told for the excess only, once: $name", async ({ restoredCents, notes, told }) => {
      cancelled({ appliedCents: 20_000, restoredCents, marked: false });
      const alerts: string[] = [];
      for (const [note, cents] of [...notes, ...notes]) alerts.push(...(await sync(note, cents)));
      expect(alerts).toEqual(told);
    });

    it("above what was kept already, a further rise is told for the rise alone", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 10_000, allocated: { "cn-1": 20_000 } });
      expect(await sync("cn-2", 1_000)).toEqual(["increased $10.00"]);
    });

    it("says the cancellation gave none of the credit back, never that it was restored or would be paid twice", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 0, allocated: { "cn-1": 20_000 } });
      await sync("cn-1", 15_000);
      expect(message()).toContain("is cancelled and the cancellation gave none of its applied credit back to the member. The member's balance was left as it is: crediting it would give the member credit the cancellation did not give back.");
      expect(message()).toContain("$50.00 of this is beyond what was restored (the cancellation fee); grant it by hand if the waiver was intended.");
      expect(message()).not.toMatch(/already restored|pay the member twice/);
      await sync("cn-2", 5_100);
      expect(message()).toContain("the cancellation gave none of its applied credit back to the member");
      expect(message()).not.toMatch(/already restored|pay the member twice/);
    });

    // The grant advice is about what the cancel KEPT, however many syncs the cuts came in.
    it.each([
      { name: "all of it given back already", restoredCents: 10_000, from: 20_000, to: 15_000, beyond: null, why: "pay the member twice" },
      { name: "part of it reaches the kept credit", restoredCents: 10_000, from: 20_000, to: 5_000, beyond: "$50.00", why: "pay the member twice" },
      { name: "a later cut, all of it from the kept credit", restoredCents: 10_000, from: 10_000, to: 5_000, beyond: "$50.00", why: "credit the cancellation did not give back" },
      { name: "an allocation above the kept credit put right", restoredCents: 0, from: 25_000, to: 20_000, beyond: null, why: "credit the cancellation did not give back" },
    ])("advises granting only what a cut took from the kept credit: $name", async ({ restoredCents, from, to, beyond, why }) => {
      cancelled({ appliedCents: 20_000, restoredCents, allocated: { "cn-1": from } });
      expect(await sync("cn-1", to)).toHaveLength(1);
      expect(/(\$[\d.]+) of this is beyond what was restored/.exec(message())?.[1] ?? null).toBe(beyond);
      expect(message()).toContain(why);
    });

    it("says what a rise is measured above, as it can be less than the note's own rise", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 10_000, marked: false });
      await sync("cn-1", 8_000);
      await sync("cn-2", 2_100);
      expect(message()).toContain("was increased in Xero by $1.00 above the $100.00 of kept credit that credit notes may hold, but");
    });

    it("tells of one booking's change before the note's next booking can fail: the retry finds nothing changed", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 10_000, allocated: { "cn-1": 20_000 } });
      const move = h.repairPrecise.getMockImplementation()!;
      h.repairPrecise.mockImplementation(async (...args) => {
        if (args[1] === "invoice-2") throw new Error("a later booking is busy");
        return move(...args);
      });
      h.prisma.payment.findMany.mockImplementation(async ({ where }) =>
        where.OR[0].xeroInvoiceId === "invoice-2" ? [{ id: "payment-2", bookingId: "booking-2", booking: { memberId: "member-1" } }] : [{ id: "payment-1", bookingId: "booking-1", booking: { memberId: "member-1" } }]);
      await expect(repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 15_000 }, { invoiceId: "invoice-2", amountCents: 100 }])).rejects.toThrow("a later booking is busy");
      expect(message()).toContain("was reduced in Xero by $50.00");
      expect(h.createAuditLog).toHaveBeenCalledTimes(1);
    });

    // ALP-1408: captured money, which leaves the credit to the allocation engine (`appliedCreditSettledByCancel`), does not leave it to Xero.
    it.each([
      { name: "unchanged", to: 5_000, told: [] },
      { name: "cut", to: 3_000, told: ["reduced $20.00"] },
      { name: "removed", to: 0, told: ["reduced $50.00"] },
      { name: "raised", to: 8_000, told: ["increased $30.00"] },
    ])("captured money also paid for it and none of the credit came back: the allocation $name in Xero moves no credit, and only a change is told, once", async ({ to, told }) => {
      cancelled({ appliedCents: 5_000, restoredCents: 0, allocated: { "cn-1": 5_000 } });
      h.tx.booking.findUnique.mockResolvedValue({
        status: "CANCELLED",
        payment: { id: "payment-1", bookingId: "booking-1", source: "STRIPE", status: "SUCCEEDED", amountCents: 15_000, refundedAmountCents: 0, transactions: [{ status: "SUCCEEDED" }], booking: { organiserSettled: false, parentBookingId: null } },
      });
      expect(await sync("cn-1", to)).toEqual(told);
      expect(await sync("cn-1", to)).toEqual([]);
    });

    // 50 dollars kept: 20 of it an overpayment holds, so a credit note may hold 30.
    it.each([
      { name: "the 30 dollars the notes may hold", before: 0, to: 3_000, told: [] },
      { name: "15 dollars above them", before: 3_000, to: 4_500, told: ["increased $15.00"] },
    ])("part of the kept credit came from an overpayment: a note raised to $name", async ({ before, to, told }) => {
      cancelled({ appliedCents: 5_000, restoredCents: 0, allocated: { "cn-1": before } });
      h.cashSliceFindMany.mockResolvedValue([{ id: "slice-1", heldCents: 2_000 }]);
      expect(await sync("cn-1", to)).toEqual(told);
      expect(await sync("cn-1", to)).toEqual([]);
    });

    it("never calls what the notes may hold the amount the cancellation kept: 77 dollars kept, 17 of it an overpayment's, the note raised to 109", async () => {
      cancelled({ appliedCents: 7_700, restoredCents: 0, allocated: { "cn-1": 5_000 } });
      h.cashSliceFindMany.mockResolvedValue([{ id: "slice-1", heldCents: 1_700 }]);
      expect(await sync("cn-1", 10_900)).toEqual(["increased $49.00"]);
      expect(message()).toContain("was increased in Xero by $49.00 above the $60.00 of kept credit that credit notes may hold, but");
    });

    // The REAL slice repair: mocked, it hid that a cancelled booking with no applied row had no owner (ALP-1408).
    describe("a cancelled booking that used no account credit, and the slice repair itself", () => {
      type Row = { id: string; memberCreditId: string; xeroCreditNoteId: string; appliedToBookingId: string; amountCents: number; createdAt: Date };
      async function realRepair(lots: Array<{ id: string; memberId: string; amountCents: number }>) {
        freeLots.mockImplementation(async (_db: unknown, [memberId]: string[]) => new Map([[memberId, { lots: lots.filter((lot) => lot.memberId === memberId).map((lot) => ({ memberCreditId: lot.id, creditType: "CANCELLATION_REFUND", xeroCreditNoteId: "cn-1", xeroCashCreditId: null, remainingCents: lot.amountCents })) }]]));
        const { repairLegacyAppliedCreditNoteAllocationsForBooking } = (await vi.importActual("@/lib/xero-applied-credit-allocation-repair")) as typeof import("@/lib/xero-applied-credit-allocation-repair");
        const rows: Row[] = [];
        cancelled({ appliedCents: 0, restoredCents: 0 });
        h.memberCreditFindMany.mockResolvedValue([]);
        h.allocationAggregate.mockImplementation(async ({ where }: { where: { appliedToBookingId?: string } }) => ({ _sum: { amountCents: where.appliedToBookingId ? rows.reduce((sum, row) => sum + row.amountCents, 0) : 0 } }));
        h.repairPrecise.mockImplementation((bookingId, invoiceId, _tx, format, options) => {
          const db = {
            memberCredit: {
              findMany: async ({ where }: { where: { id?: { in: string[] }; memberId?: string } }) =>
                lots.filter((lot) => (where.id ? where.id.in.includes(lot.id) : lot.memberId === where.memberId)).map((lot) => ({ ...lot, xeroCreditNoteId: "cn-1" })),
              groupBy: async () => [],
            },
            memberCreditNoteAllocation: {
              findMany: async () => rows,
              aggregate: async () => ({ _sum: { amountCents: 0 } }),
              create: async ({ data }: { data: Omit<Row, "id" | "createdAt"> }) => { const row = { ...data, id: "slice-1", createdAt: new Date(0) }; rows.push(row); return row; },
            },
            xeroObjectLink: { findFirst: async () => null, findMany: async () => [], upsert: async () => ({}), updateMany: async () => ({ count: 0 }) },
          };
          return repairLegacyAppliedCreditNoteAllocationsForBooking(bookingId, invoiceId, db as never, format, options);
        });
        return rows;
      }

      it("records the 50 dollars as the locked member's, moves no credit, and tells officers once", async () => {
        const rows = await realRepair([{ id: "lot-1", memberId: "member-1", amountCents: 15_000 }]);
        expect(await sync("cn-1", 5_000)).toEqual(["increased $50.00"]);
        expect(message()).toContain("was increased in Xero by $50.00, but booking booking-1 is cancelled and had used no account credit. The member's balance was left as it is: debiting it would charge the member for a cancelled booking.");
        expect(rows).toMatchObject([{ memberCreditId: "lot-1", appliedToBookingId: "booking-1", amountCents: 5_000 }]);
        expect(await sync("cn-1", 5_000)).toEqual([]);
      });

      it("still refuses a note that is another member's credit", async () => {
        const rows = await realRepair([{ id: "lot-2", memberId: "member-2", amountCents: 15_000 }]);
        await expect(sync("cn-1", 5_000)).rejects.toThrow("expected one positive funding lot, found 0");
        expect(rows).toEqual([]);
      });
    });

    it("owes the alert in the transaction that records the change, so a stop before the send does not lose it", async () => {
      cancelled({ appliedCents: 5_000, restoredCents: 0, allocated: { "cn-1": 5_000 } });
      const run = h.prisma.$transaction.getMockImplementation()!;
      let atCommit: string[] = [];
      h.prisma.$transaction.mockImplementationOnce(async (callback) => {
        await run(callback);
        atCommit = [...cooldown.rows.keys()];
        throw new Error("the process stopped as the transaction committed");
      });
      await expect(sync("cn-1", 0)).rejects.toThrow("the process stopped");
      expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
      expect(atCommit).toEqual([
        expect.stringMatching(/^once-ever-owed:cancelled-booking-credit-change:booking-1:/),
        expect.stringMatching(/^cancelled-booking-credit-record:booking-1:1:5000:0:start:/),
      ]);
    });

    it("a cut of a hand-made allocation on a booking that used no credit never says credit was kept", async () => {
      cancelled({ appliedCents: 0, restoredCents: 0, allocated: { "cn-1": 5_000 }, marked: false });
      expect(await sync("cn-1", 0)).toEqual(["reduced $50.00"]);
      expect(message()).toContain("had used no account credit. The member's balance was left as it is: crediting it would give the member credit the booking never used.");
      expect(message()).not.toContain("cancellation gave");
    });

    it("reads the total before the slice repair, under the member's lock", async () => {
      cancelled({ appliedCents: 20_000, restoredCents: 0, allocated: { "cn-1": 20_000 } });
      await sync("cn-1", 15_000);
      expect(h.lockLedger).toHaveBeenCalledBefore(h.tx.booking.findUnique);
      expect(h.lockLedger).toHaveBeenCalledBefore(h.allocationAggregate);
      expect(h.allocationAggregate).toHaveBeenCalledBefore(h.repairPrecise);
    });
  });

  it("creates no fresh applied-credit row on a restored booking either: the create branch is refused too (#3792)", async () => {
    // No applied row linked to the note and none unlinked at the amount: the
    // repair would otherwise create a fresh BOOKING_APPLIED debit.
    h.memberCreditFindMany.mockResolvedValue([]);
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
    h.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -3000 } });
    h.memberCreditFindRestores.mockResolvedValue([{ amountCents: 3000 }]);

    await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 3000 }]);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("records a refused change once: a replayed sync sees no change, writes no second row and sends no second alert (#3792)", async () => {
    h.linkFindMany.mockResolvedValue([{
      metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
    }]);
    noteAllocations(3000, 0);
    h.memberCreditAggregate.mockReset();
    h.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -3000 } });
    h.memberCreditFindRestores.mockResolvedValue([{ amountCents: 3000 }]);

    await repairAccountCreditAllocationBusinessState("cn-1", []);
    await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
    expect(h.createAuditLog).toHaveBeenCalledTimes(1);
    expect(h.notifyXeroSyncError).toHaveBeenCalledTimes(1);
  });

  it("still debits an allocation increase on a booking with no restore row", async () => {
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 4000 } });
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
      .mockResolvedValue({ _sum: { amountCents: -4000 } });

    await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }]);

    expect(h.memberCreditFindRestores).toHaveBeenCalledWith({
      where: cancellationCreditRestoreWhere("booking-1"),
      select: { amountCents: true },
    });
    expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
    expect(h.createAuditLog).not.toHaveBeenCalled();
    expect(h.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: -1000 }),
    });
  });

  // ALP-916 (INV-PAY-019): a booking cancelled before 8 Jul 2026 had its applied
  // credit restored by a row with no `restoredFromBookingId` marker, which was
  // never backfilled. The guard must recognise it by the one shared test, or a
  // Xero change credits (or debits) the member a second time.
  describe("a restore written before the marker existed (ALP-916)", () => {
    const appliedRow = {
      id: "historical-negative",
      memberId: "member-1",
      type: "BOOKING_APPLIED",
      amountCents: -3000,
      description: "Applied to booking booking-",
      appliedToBookingId: "booking-1",
      sourceBookingId: null,
      restoredFromBookingId: null,
      xeroCreditNoteId: "cn-1",
      outsideSpendConvergedAt: null,
    };
    const withUnmarkedRestore = (applied: Array<Record<string, unknown>> = [appliedRow]) => {
      const reads = memberCreditReads([...applied, cancellationRestoreRow({ bookingId: "booking-1", marked: false })]);
      h.memberCreditFindMany.mockImplementation(reads.findMany);
      h.memberCreditFindRestores.mockImplementation(reads.findMany);
    };

    it("refuses to credit a de-allocation, and alerts an operator", async () => {
      withUnmarkedRestore();
      h.linkFindMany.mockResolvedValue([{
        metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
      }]);
      noteAllocations(3000, 0);
      h.memberCreditAggregate
        .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
        .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
        .mockResolvedValue({ _sum: { amountCents: -3000 } });

      const result = await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(h.memberCreditCreate).not.toHaveBeenCalled();
      expect(h.paymentUpdate).not.toHaveBeenCalled();
      expect(result.skippedAllocations).toBe(1);
      expect(h.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({
        errorType: "applied-credit-restored-booking-allocation-change",
        errorMessage: expect.stringContaining("its applied credit ($30.00) was already restored to the member"),
      }));
      expect(h.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        action: "xero.allocation.restored-booking-change-refused",
        metadata: expect.objectContaining({ direction: "reduced", refusedCents: 3000, restoredCents: 3000 }),
      }));
    });

    it("refuses to debit an allocation increase", async () => {
      withUnmarkedRestore();
      noteAllocations(3000, 4000);
      h.memberCreditAggregate
        .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
        .mockResolvedValueOnce({ _sum: { amountCents: -3000 } })
        .mockResolvedValue({ _sum: { amountCents: -3000 } });

      const result = await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }]);

      expect(h.memberCreditCreate).not.toHaveBeenCalled();
      expect(h.paymentUpdate).not.toHaveBeenCalled();
      expect(result.skippedAllocations).toBe(1);
      expect(h.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ direction: "increased", refusedCents: 1000 }),
      }));
    });

    it("creates no fresh applied-credit row", async () => {
      withUnmarkedRestore([]);
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
      h.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -3000 } });

      await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 3000 }]);

      expect(h.memberCreditCreate).not.toHaveBeenCalled();
    });
  });

  it("counts the cents an overpayment covers as applied, so a booking paid with both hands nothing back (#5204)", async () => {
    // 100.00 applied: 40.00 allocated from the note, 60.00 from the member's overpayment.
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 4000 } });
    h.cashSliceFindMany.mockResolvedValue([{ id: "cash-1", heldCents: 6000 }]);
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValue({ _sum: { amountCents: -10000 } });
    h.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 10000 });

    await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 4000 }]);

    // Without the overpayment's share the reconcile read 60.00 as released by Xero and credited it back.
    expect(h.memberCreditCreate).not.toHaveBeenCalled();
    // A row stamped with the overpayment is settled, not unallocated: both stamps must be empty.
    expect(h.memberCreditAggregate.mock.calls[0]![0].where).toMatchObject({ xeroCreditNoteId: null, xeroCashCreditId: null });
  });

  it("is a no-op on replay: deleted-final-allocation reconciliation run twice appends no second offset row (#1887)", async () => {
    h.linkFindMany.mockResolvedValue([{
      metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 },
    }]);

    // Run 1: the provider allocation was deleted (target 0) while a historical
    // -3000 applied row remains, so the reconciler appends a single +3000
    // offset to bring the signed ledger to provider truth (0).
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })     // unstamped (null cn)
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } }) // current ledger (pre-offset)
      .mockResolvedValue({ _sum: { amountCents: 0 } });        // post-offset total

    await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.memberCreditCreate).toHaveBeenCalledTimes(1);
    expect(h.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 3000, xeroCreditNoteId: "cn-1" }),
    });

    // Run 2 (replay): identical provider state, but the +3000 offset from run 1
    // now nets the signed ledger to zero. currentAppliedCents equals the
    // provider-aware applied total (0), so ledgerDeltaCents is 0 and NO new
    // MemberCredit offset row is appended — the reconciliation is idempotent.
    h.memberCreditCreate.mockClear();
    h.memberCreditUpdate.mockClear();
    h.memberCreditUpdateMany.mockClear();
    h.allocationAggregate.mockReset();
    h.memberCreditAggregate.mockReset();
    h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    h.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } }) // unstamped (offset is cn-1-stamped)
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } }) // current ledger already reconciled to 0
      .mockResolvedValue({ _sum: { amountCents: 0 } });    // post total
    // The replay now sees both the historical and reconciliation-offset rows.
    h.memberCreditFindMany.mockResolvedValue([
      { id: "historical-negative", amountCents: -3000, description: "Applied to booking booking-", xeroCreditNoteId: "cn-1" },
      { id: "reconciliation-offset", amountCents: 3000, description: "Applied to booking booking-", xeroCreditNoteId: "cn-1" },
    ]);

    await repairAccountCreditAllocationBusinessState("cn-1", []);

    expect(h.memberCreditCreate).not.toHaveBeenCalled();
  });
  describe("rows the credit-note convergence wrote keep their description (#4219)", () => {
    const replayState = () => {
      h.linkFindMany.mockResolvedValue([{ metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 } }]);
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
      h.memberCreditAggregate.mockReset();
      h.memberCreditAggregate
        .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
        .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
        .mockResolvedValue({ _sum: { amountCents: 0 } });
    };
    const marked = new Date("2026-10-19T00:00:00.000Z");

    it("rewrites a stale description on ordinary rows but never on a marked one", async () => {
      replayState();
      h.memberCreditFindMany.mockResolvedValue([
        { id: "historical-negative", amountCents: -3000, description: "stale", xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: null },
        { id: "release", amountCents: 3000, description: "Automatic adjustment: credit no longer applied", xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: marked },
      ]);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(h.memberCreditUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ["historical-negative"] } } }),
      );
    });

    it("leaves a lone marked row's description alone too", async () => {
      replayState();
      h.memberCreditFindMany.mockResolvedValue([
        { id: "release", amountCents: 3000, description: "Automatic adjustment: credit no longer applied", xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: marked },
      ]);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(h.memberCreditUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: expect.anything() }) }),
      );
    });
  });

  describe("descriptions the repair leaves in place (#5407 item 40)", () => {
    // booking-1's built description; the election appends its price source.
    const BUILT = "Applied to booking booking-";
    const ELECTION = `${BUILT}; price source STORED_BUILD_UP (stored build-up matched the booking)`;
    const replayState = () => {
      h.linkFindMany.mockResolvedValue([{ metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: 3000 } }]);
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
      h.memberCreditAggregate.mockReset();
      h.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    };
    const loneLinkedRow = (description: string) =>
      h.memberCreditFindMany.mockResolvedValue([
        { id: "applied", amountCents: -3000, description, xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: null },
      ]);
    const descriptionWrites = () =>
      [...h.memberCreditUpdate.mock.calls, ...h.memberCreditUpdateMany.mock.calls].filter(
        ([args]) => (args as { data?: { description?: string } }).data?.description !== undefined,
      );

    it("leaves the built description untouched", async () => {
      replayState();
      loneLinkedRow(BUILT);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(descriptionWrites()).toEqual([]);
    });

    it("leaves the credit election's description, price source and all, untouched", async () => {
      replayState();
      loneLinkedRow(ELECTION);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(descriptionWrites()).toEqual([]);
    });

    it.each([
      ["free text", "stale"],
      ["the built text without the separator", `${BUILT}price source x`],
      // Today's behaviour, kept: a row naming another booking is rewritten to this one's.
      ["another booking's description", "Applied to booking other-bo"],
      ["another booking's election description", "Applied to booking other-bo; price source X (y)"],
    ])("still rewrites %s to the built description", async (_label, description) => {
      replayState();
      loneLinkedRow(description);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(h.memberCreditUpdate).toHaveBeenCalledWith({ where: { id: "applied" }, data: { description: BUILT } });
    });

    it("rewrites only the stale rows among several linked rows, keeping the election's", async () => {
      replayState();
      h.memberCreditFindMany.mockResolvedValue([
        { id: "election", amountCents: -3000, description: ELECTION, xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: null },
        { id: "offset", amountCents: 3000, description: "stale", xeroCreditNoteId: "cn-1", outsideSpendConvergedAt: null },
      ]);

      await repairAccountCreditAllocationBusinessState("cn-1", []);

      expect(h.memberCreditUpdateMany).toHaveBeenCalledWith({
        where: { id: { in: ["offset"] } },
        data: { description: BUILT },
      });
    });

    it.each([
      // The election's text is written back exactly as it was.
      ["keeps the election's description", ELECTION, ELECTION],
      ["rewrites a stale description", "stale", BUILT],
    ])("links an unlinked exact row to the note and %s", async (_label, description, written) => {
      h.allocationAggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
      h.memberCreditAggregate.mockReset();
      // The unstamped rows are totalled after the row is stamped, so there are none.
      h.memberCreditAggregate.mockResolvedValueOnce({ _sum: { amountCents: 0 } }).mockResolvedValue({ _sum: { amountCents: -3000 } });
      h.memberCreditFindMany.mockResolvedValue([
        { id: "unlinked", amountCents: -3000, description, xeroCreditNoteId: null, outsideSpendConvergedAt: null },
      ]);

      await repairAccountCreditAllocationBusinessState("cn-1", [{ invoiceId: "invoice-1", amountCents: 3000 }]);

      expect(h.memberCreditUpdate).toHaveBeenCalledWith({
        where: { id: "unlinked" },
        data: { xeroCreditNoteId: "cn-1", description: written },
      });
    });
  });
});


describe("allocationsPutBackInXero (ALP-1408)", () => {
  const targets = [{ invoiceId: "inv-1", amountCents: 5_000 }, { invoiceId: "inv-2", amountCents: 1_000 }];
  beforeEach(() => {
    vi.clearAllMocks();
    h.sliceFindFirst.mockResolvedValue(null);
    h.linkFindMany.mockResolvedValue([{ metadata: { creditNoteId: "cn-1", invoiceId: "inv-1" } }, { metadata: null }]);
  });

  it("MUTATION: answers with every allocation of a note with an ended link, on that invoice or another", async () => {
    expect(await allocationsPutBackInXero("cn-1", targets)).toEqual(targets);
    expect(h.linkFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ active: false, metadata: { path: ["creditNoteId"], equals: "cn-1" } }) }));
  });

  it("MUTATION: a note the app still holds a record of is the local provenance's to judge (#1925)", async () => {
    h.sliceFindFirst.mockResolvedValue({ id: "slice-1" });
    expect(await allocationsPutBackInXero("cn-1", targets)).toEqual([]);
  });

  it("MUTATION: a note the app never recorded an allocation of is not its to judge", async () => {
    h.linkFindMany.mockResolvedValue([]);
    expect(await allocationsPutBackInXero("cn-1", targets)).toEqual([]);
  });

  it("a note with nothing allocated in Xero reads nothing", async () => {
    expect(await allocationsPutBackInXero("cn-1", [])).toEqual([]);
    expect(h.sliceFindFirst).not.toHaveBeenCalled();
  });
});

describe("resolveAppliedCreditPaymentsFromLocalProvenance (#1925)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.sliceFindMany.mockResolvedValue([]);
    h.linkFindMany.mockResolvedValue([]);
    h.paymentFindMany.mockResolvedValue([]);
  });

  it("resolves an admin-adjustment-minted note from precise slice + active link", async () => {
    // No CANCELLATION_REFUND provenance exists; the note is proven by a precise
    // slice stamped with it plus an ACTIVE allocation link (localModel Payment,
    // the minted-remainder shape).
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "Payment", localId: "payment-1" },
    ]);
    h.paymentFindMany.mockResolvedValue([
      { id: "payment-1", bookingId: "booking-1" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([{ id: "payment-1", bookingId: "booking-1" }]);
    // Slice query runs before any link read so the no-provenance path stays cheap.
    expect(h.sliceFindMany).toHaveBeenCalledWith({
      where: { xeroCreditNoteId: "cn-1" },
      select: {
        id: true,
        appliedToBookingId: true,
        memberCredit: { select: { memberId: true } },
      },
    });
    expect(h.linkFindMany).toHaveBeenCalledWith({
      where: {
        xeroObjectType: "ALLOCATION",
        role: {
          in: [
            "APPLIED_CREDIT_ALLOCATION",
            "APPLIED_CREDIT_REMAINDER_ALLOCATION",
          ],
        },
        active: true,
        metadata: { path: ["creditNoteId"], equals: "cn-1" },
      },
      select: { localModel: true, localId: true },
    });
    expect(h.paymentFindMany).toHaveBeenCalledWith({
      where: {
        bookingId: { in: ["booking-1"] },
        booking: { memberId: "member-1" },
      },
      select: { id: true, bookingId: true },
    });
  });

  it("returns [] and does not read links when no slice is stamped with the note", async () => {
    h.sliceFindMany.mockResolvedValue([]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.linkFindMany).not.toHaveBeenCalled();
    expect(h.paymentFindMany).not.toHaveBeenCalled();
    // Benign "nothing to do" short-circuit: no operator alert.
    expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("fails closed (no resurrection) when only a tombstoned inactive link exists", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    // The active-only link query returns nothing (the sole link is inactive).
    h.linkFindMany.mockResolvedValue([]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.paymentFindMany).not.toHaveBeenCalled();
    // Benign "no active link proves the allocation" short-circuit: no alert.
    expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("fails closed when slices resolve to two candidate members", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
      {
        id: "slice-2",
        appliedToBookingId: "booking-2",
        memberCredit: { memberId: "member-2" },
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "MemberCreditNoteAllocation", localId: "slice-1" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.paymentFindMany).not.toHaveBeenCalled();
    // Ambiguous local evidence: emit the deduped operator alert.
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: "applied-credit-repair-ambiguous",
        operation: "inbound-applied-credit-repair:cn-1",
      }),
    );
  });

  it("fails closed when a stamped slice is missing its funding lot", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: null,
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "MemberCreditNoteAllocation", localId: "slice-1" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.paymentFindMany).not.toHaveBeenCalled();
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "applied-credit-repair-ambiguous" }),
    );
  });

  it("fails closed when an active link references a slice not stamped for this note", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    // Conflicting slice-vs-link evidence: the link points at a foreign slice.
    h.linkFindMany.mockResolvedValue([
      { localModel: "MemberCreditNoteAllocation", localId: "slice-foreign" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.paymentFindMany).not.toHaveBeenCalled();
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "applied-credit-repair-ambiguous" }),
    );
  });

  it("fails closed when an active remainder link points outside the stamped member/booking set", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "Payment", localId: "payment-foreign" },
    ]);
    // Only the in-set payment resolves; the foreign remainder link has no match.
    h.paymentFindMany.mockResolvedValue([
      { id: "payment-1", bookingId: "booking-1" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "applied-credit-repair-ambiguous" }),
    );
  });

  it("fails closed when the stamped booking resolves to no local payment", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "MemberCreditNoteAllocation", localId: "slice-1" },
    ]);
    h.paymentFindMany.mockResolvedValue([]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([]);
    expect(h.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "applied-credit-repair-ambiguous" }),
    );
  });

  it("does not alert on the happy path when local provenance is unambiguous", async () => {
    h.sliceFindMany.mockResolvedValue([
      {
        id: "slice-1",
        appliedToBookingId: "booking-1",
        memberCredit: { memberId: "member-1" },
      },
    ]);
    h.linkFindMany.mockResolvedValue([
      { localModel: "Payment", localId: "payment-1" },
    ]);
    h.paymentFindMany.mockResolvedValue([
      { id: "payment-1", bookingId: "booking-1" },
    ]);

    const result = await resolveAppliedCreditPaymentsFromLocalProvenance("cn-1");

    expect(result).toEqual([{ id: "payment-1", bookingId: "booking-1" }]);
    expect(h.notifyXeroSyncError).not.toHaveBeenCalled();
  });
});
