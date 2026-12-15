/**
 * #5204 (`INV-PAY-167`): the ledger side of overpayment-backed credit, with the
 * rows held in memory: what each credit row has given to slices, the slices a
 * plan writes, and what a draw must wait for while cents are on their way back.
 * The hand-back itself is in `xero-cash-credit-allocation.test.ts`; the same
 * rules under real locks are in `xero-cash-credit-allocation.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { CreditType, type Prisma } from "@prisma/client";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cancellationRestoreRow, memberCreditReads } from "./support/cancellation-restore-rows";
import type { AppliedCreditLot, AppliedCreditPlan } from "@/lib/xero-applied-credit-plan";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  startXeroSyncOperation: vi.fn(async () => ({ id: "op_return" })),
}));

const {
  assertCashReturnsLeaveEnough,
  cashCentsDrawnByLot,
  committedCashSlices,
  handBackRestoreAheadOfFirstPlan,
  handBackRestoredCashCredit,
  leftToPlanAfterCapturedRestore,
  markCashSlicesReturning,
  memberCashReturnsInFlight,
  recordPlannedCashSlices,
} = await import("@/lib/xero-cash-credit-slices");
const { XeroAppliedCreditOperationBusyError } = await import("@/lib/xero-applied-credit-operation-serialization");
const { planAppliedCreditAllocation } = await import("@/lib/xero-applied-credit-plan");

type Row = { id: string; memberCreditId: string; xeroCashCreditId: string; appliedToBookingId: string; heldCents: number; returningCents: number; generation: number; xeroAllocationId: string | null };

const row = (overrides: Partial<Row> = {}): Row => ({
  id: "slice_1", memberCreditId: "lot_1", xeroCashCreditId: "doc_1", appliedToBookingId: "b1",
  heldCents: 6_000, returningCents: 0, generation: 1, xeroAllocationId: "alloc_1", ...overrides,
});
const lot = (remainingCents: number): AppliedCreditLot => ({
  memberCreditId: "lot_1", xeroCreditNoteId: null, creditType: CreditType.ADMIN_ADJUSTMENT, openingCredit: false, xeroCashCreditId: "doc_1", remainingCents,
});

describe("what each credit row has given to cash slices (#5204)", () => {
  it("counts a lot's held and returning cents and a restoration's handed-back cents, once each", async () => {
    const groupBy = vi.fn(async ({ where }: { where: { returningCents?: unknown } }) =>
      where.returningCents
        ? [{ memberCreditId: "lot_1", _sum: { returningCents: 1_500 } }]
        : [{ memberCreditId: "lot_1", _sum: { heldCents: 4_000 } }, { memberCreditId: "lot_2", _sum: { heldCents: null } }]);
    const returned = vi.fn(async () => [{ restorationCreditId: "restore_1", _sum: { amountCents: 1_500 } }]);
    const db = { memberCreditCashAllocation: { groupBy }, memberCreditCashReturn: { groupBy: returned } };

    const drawn = await cashCentsDrawnByLot(db as never, ["lot_1", "lot_2", "restore_1"]);

    // Returning cents are neither cover nor free: they stay drawn from the lot until Xero confirms.
    expect([...drawn]).toEqual([["lot_1", 5_500], ["lot_2", 0], ["restore_1", 1_500]]);
    expect(groupBy.mock.calls[0]![0].where).toEqual({ memberCreditId: { in: ["lot_1", "lot_2", "restore_1"] } });
    expect(returned).toHaveBeenCalledWith(expect.objectContaining({ where: { restorationCreditId: { in: ["lot_1", "lot_2", "restore_1"] } } }));
  });

  it("sets aside only the retried booking's own held cents, never its returning ones", async () => {
    const groupBy = vi.fn<(query: { where: unknown }) => Promise<never[]>>(async () => []);
    const db = { memberCreditCashAllocation: { groupBy }, memberCreditCashReturn: { groupBy: vi.fn(async () => []) } };

    await cashCentsDrawnByLot(db as never, ["lot_1"], { exceptBookingId: "b1" });

    expect(groupBy.mock.calls.map(([query]) => query.where)).toEqual([
      { memberCreditId: { in: ["lot_1"] }, appliedToBookingId: { not: "b1" } },
      { memberCreditId: { in: ["lot_1"] }, returningCents: { gt: 0 } },
    ]);
  });

  it("reads nothing for no credit rows", async () => {
    await expect(cashCentsDrawnByLot({} as never, [])).resolves.toEqual(new Map());
  });
});

describe("the hand-back's guards (INV-PAY-167)", () => {
  const tx = (overrides: Record<string, unknown>) => ({
    memberCreditCashAllocation: {
      findMany: vi.fn(async () => [row(), row({ id: "slice_2" })]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    memberCreditCashReturn: { create: vi.fn() },
    booking: { findUnique: vi.fn(async () => ({ status: "CANCELLED", payment: null })) },
    ...overrides,
  }) as unknown as Prisma.TransactionClient;

  it("refuses to hand back from a slice that changed under it", async () => {
    const changed = tx({ memberCreditCashAllocation: { findMany: vi.fn(async () => [row()]), updateMany: vi.fn(async () => ({ count: 0 })) } });

    await expect(markCashSlicesReturning(changed, { bookingId: "b1", cents: 1_000, creditRowId: "restore_1", cause: "restore" })).rejects.toThrow(
      "Overpayment slice slice_1 changed while booking b1's credit was being handed back",
    );
    expect(changed.memberCreditCashReturn.create).not.toHaveBeenCalled();
  });

  it("stops at the cents restored, and refuses a booking with slices but no payment to return them through", async () => {
    const orphaned = tx({});

    await expect(markCashSlicesReturning(orphaned, { bookingId: "b1", cents: 6_000, creditRowId: "restore_1", cause: "restore" })).rejects.toThrow(
      "Booking b1 holds overpayment slices but has no payment to return them through",
    );
    // The first slice covered the restore; the second was not touched.
    expect(orphaned.memberCreditCashAllocation.updateMany).toHaveBeenCalledTimes(1);
  });

  it("finds a cancel's restoration row by its booking, and hands back nothing without a transaction, cents or row", async () => {
    const none = tx({ memberCredit: { findUnique: vi.fn(async () => null) } });
    await expect(handBackRestoredCashCredit(undefined, "b1", 6_000)).resolves.toBe(0);
    await expect(handBackRestoredCashCredit(none, "b1", 0)).resolves.toBe(0);
    await expect(handBackRestoredCashCredit(none, "b1", 6_000)).resolves.toBe(0);
    expect(none.memberCreditCashAllocation.findMany).not.toHaveBeenCalled();

    const restored = tx({ memberCredit: { findUnique: vi.fn(async () => ({ id: "restore_1" })) } });
    await expect(handBackRestoredCashCredit(restored, "b1", 6_000)).rejects.toThrow("no payment to return them through");
    expect(restored.memberCredit.findUnique).toHaveBeenCalledWith({ where: { restoredFromBookingId: "b1" }, select: { id: true } });
    expect(restored.memberCreditCashReturn.create).toHaveBeenCalledWith({
      data: { restorationCreditId: "restore_1", cashAllocationId: "slice_1", amountCents: 6_000, generation: 1 },
    });
  });
});

describe("a draw while cents are on their way back (#5204)", () => {
  type Operation = { id: string; status: string; lastErrorMessage: string | null };
  const ledger = (returning: number[], operations: Operation[] = []) => {
    const db = {
      memberCreditCashAllocation: { findMany: vi.fn(async () => returning.map((returningCents, index) => ({ appliedToBookingId: index === 0 ? "b1" : "b2", returningCents }))) },
      booking: { findMany: vi.fn(async () => [{ payment: { id: "pay_1" } }, { payment: null }]) },
      xeroSyncOperation: { findMany: vi.fn<(query: { where: unknown }) => Promise<Operation[]>>(async () => operations) },
    };
    return db;
  };

  it("reports the member's returning cents and the return operations still moving them", async () => {
    const db = ledger([4_000, 500], [{ id: "op_1", status: "PENDING", lastErrorMessage: null }]);

    await expect(memberCashReturnsInFlight(db as never, "member_1")).resolves.toEqual({
      returningCents: 4_500,
      operations: [{ id: "op_1", status: "PENDING", lastErrorMessage: null }],
    });

    expect(db.memberCreditCashAllocation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { returningCents: { gt: 0 }, memberCredit: { memberId: "member_1" } } }));
    expect(db.booking.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["b1", "b2"] } } }));
    expect(db.xeroSyncOperation.findMany.mock.calls[0]![0].where).toMatchObject({ localModel: "Payment", localId: { in: ["pay_1"] }, queueType: "APPLIED_CREDIT_CASH_RETURN" });
  });

  it("reads no operation when nothing is returning", async () => {
    const db = ledger([]);

    await expect(memberCashReturnsInFlight(db as never, "member_1")).resolves.toEqual({ returningCents: 0, operations: [] });

    expect(db.xeroSyncOperation.findMany).not.toHaveBeenCalled();
  });

  it("lets a draw through that the free lots fund, or that nothing returning could fund", async () => {
    const funded = ledger([4_000]);
    await expect(assertCashReturnsLeaveEnough(funded as never, "member_1", [lot(6_000)], 6_000, CLUB_FORMAT_TEST)).resolves.toBeUndefined();
    expect(funded.memberCreditCashAllocation.findMany).not.toHaveBeenCalled();

    await expect(assertCashReturnsLeaveEnough(ledger([]) as never, "member_1", [lot(2_000)], 6_000, CLUB_FORMAT_TEST)).resolves.toBeUndefined();
  });

  it("waits while the return is still pending, saying how much is on its way back", async () => {
    for (const [operations, fence] of [[[{ id: "op_1", status: "RUNNING", lastErrorMessage: null }], "RUNNING"], [[], "PENDING"]] as const) {
      const waiting = assertCashReturnsLeaveEnough(ledger([4_000], [...operations]) as never, "member_1", [lot(2_000)], 6_000, CLUB_FORMAT_TEST);

      await expect(waiting).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
      await expect(waiting).rejects.toMatchObject({
        message: "This allocation waits for $40.00 of overpayment-backed credit still on its way back in Xero",
        fenceStatus: fence,
      });
    }
  });

  it("fails, naming the return and its reason, once the return has failed: only finance and a retry move it", async () => {
    const failed = (operation: Operation) => assertCashReturnsLeaveEnough(ledger([4_000], [{ id: "op_0", status: "PENDING", lastErrorMessage: null }, operation]) as never, "member_1", [lot(2_000)], 6_000, CLUB_FORMAT_TEST);

    const locked = failed({ id: "op_1", status: "FAILED", lastErrorMessage: "The accounting period is locked" });
    await expect(locked).rejects.toThrow(
      "This allocation needs credit that is still being returned to its overpayment by Xero operation op_1, which failed: The accounting period is locked. Retry that operation once finance has resolved it, then retry this one.",
    );
    // A plain failure, not a wait: the outbox must not put it back to PENDING for ever.
    await expect(locked).rejects.not.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    await expect(failed({ id: "op_2", status: "PARTIAL", lastErrorMessage: null })).rejects.toThrow("Xero operation op_2, which failed: no reason recorded.");
  });
});

describe("planning after a cancel restored credit on a captured booking (#5204)", () => {
  const tx = (slices: Row[], restore: { id: string } | null, restoredCents = 0) => ({
    memberCreditCashAllocation: { findMany: vi.fn(async () => slices) },
    memberCredit: { findFirst: vi.fn(async () => restore) },
    memberCreditCashReturn: { aggregate: vi.fn(async () => ({ _sum: { amountCents: restoredCents } })) },
  }) as unknown as Prisma.TransactionClient;

  it("leaves a booking with no slice, or that no restore names, exactly as it was", async () => {
    await expect(leftToPlanAfterCapturedRestore(tx([], { id: "restore_1" }), "b1", 7_500)).resolves.toEqual({ appliedCents: 7_500, unbackedOnly: false, answeredFor: null, hasSlices: false });
    await expect(leftToPlanAfterCapturedRestore(tx([row()], null), "b1", 7_500)).resolves.toEqual({ appliedCents: 7_500, unbackedOnly: false, answeredFor: null, hasSlices: true });
  });

  it("does not plan again the cents the slices still hold or the restore handed back, and plans the rest only from unbacked lots", async () => {
    // 75.00 applied: 20.00 kept as the fee, 40.00 handed back, so 15.00 of note credit is left to plan.
    const db = tx([row({ heldCents: 2_000 })], { id: "restore_1" }, 4_000);

    const left = await leftToPlanAfterCapturedRestore(db, "b1", 7_500);
    expect(left).toEqual({
      appliedCents: 1_500,
      unbackedOnly: true,
      answeredFor: [{ memberCreditId: "lot_1", xeroCashCreditId: "doc_1", amountCents: 2_000 }],
      hasSlices: true,
    });
    // Never below zero, whatever the rows say.
    await expect(leftToPlanAfterCapturedRestore(db, "b1", 5_000)).resolves.toMatchObject({ appliedCents: 0 });

    // The overpayment's lot is free again after the return, oldest first, and is never offered back to this invoice.
    const noteLot: AppliedCreditLot = { ...lot(1_500), memberCreditId: "note_lot", xeroCashCreditId: null, xeroCreditNoteId: "note_1" };
    const planned = planAppliedCreditAllocation([lot(8_000), noteLot], left.appliedCents, CLUB_FORMAT_TEST, left);
    expect(planned).toMatchObject({ cashSlices: [], noteAllocations: [{ memberCreditId: "note_lot", amountCents: 1_500 }] });
    // Before the fix the planner took the 15.00 from the overpayment again (and the engine refused it for ever).
    expect(planAppliedCreditAllocation([lot(8_000), noteLot], 1_500, CLUB_FORMAT_TEST).cashSlices).toHaveLength(1);
  });

  // ALP-916: a restore written before 8 Jul 2026 carries no marker; it is the booking's restore all the same.
  it("treats a restore written before the marker existed as the booking's restore", async () => {
    const db = {
      memberCreditCashAllocation: { findMany: vi.fn(async () => [row({ heldCents: 2_000 })]) },
      memberCredit: memberCreditReads([cancellationRestoreRow({ bookingId: "b1", marked: false, id: "restore_1" })]),
      memberCreditCashReturn: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 4_000 } })) },
    } as unknown as Prisma.TransactionClient;

    await expect(leftToPlanAfterCapturedRestore(db, "b1", 7_500)).resolves.toMatchObject({ appliedCents: 1_500, unbackedOnly: true });
  });

  it("waits for a return only when the unbacked lots cannot cover what is left", async () => {
    const returning = { memberCreditCashAllocation: { findMany: vi.fn(async () => [{ appliedToBookingId: "b2", returningCents: 4_000 }]) }, booking: { findMany: vi.fn(async () => []) }, xeroSyncOperation: { findMany: vi.fn(async () => []) } };
    // The overpayment lot would cover 15.00, but it is not offered: the draw waits for the return.
    await expect(assertCashReturnsLeaveEnough(returning as never, "member_1", [lot(8_000)], 1_500, CLUB_FORMAT_TEST, { unbackedOnly: true })).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    await expect(assertCashReturnsLeaveEnough(returning as never, "member_1", [lot(8_000)], 1_500, CLUB_FORMAT_TEST)).resolves.toBeUndefined();
  });
});

describe("the hand-back a cancel before the first plan could not make (#5204)", () => {
  const restoreLot: AppliedCreditLot = { ...lot(4_000), memberCreditId: "restore_1", xeroCashCreditId: null, creditType: CreditType.CANCELLATION_REFUND };
  const plan = (overrides: Partial<AppliedCreditPlan> = {}): AppliedCreditPlan => ({
    noteAllocations: [], cashSlices: [{ memberCreditId: "lot_1", xeroCashCreditId: "doc_1", amountCents: 6_000 }], mintSlices: [], mintTotalCents: 0, coveredCents: 6_000, ...overrides,
  });
  /** The rows the hand-back reads, its slice held at 60.00, and the return operation it queues. */
  const ledger = (restore: { id: string } | null, memberCredit: Record<string, unknown> = { findFirst: vi.fn(async () => restore) }) => {
    const slices = [row({ heldCents: 6_000, xeroAllocationId: null })];
    const db = {
      memberCredit,
      memberCreditCashAllocation: {
        findMany: vi.fn(async () => slices.filter((slice) => slice.heldCents > 0).map((slice) => ({ ...slice }))),
        updateMany: vi.fn(async ({ data }: { data: Pick<Row, "heldCents" | "returningCents"> }) => {
          Object.assign(slices[0]!, data);
          return { count: 1 };
        }),
      },
      memberCreditCashReturn: { create: vi.fn() },
      booking: { findUnique: vi.fn(async () => ({ status: "CANCELLED", payment: { id: "pay_1" } })) },
    };
    return { db, tx: db as unknown as Prisma.TransactionClient, slices };
  };

  it("hands back what the restore still has free, as a restore the return clears, once the first plan wrote its slice", async () => {
    const { db, tx, slices } = ledger({ id: "restore_1" });

    await expect(handBackRestoreAheadOfFirstPlan(tx, "b1", false, [lot(10_000), restoreLot], plan())).resolves.toBe(4_000);

    expect(slices[0]).toMatchObject({ heldCents: 2_000, returningCents: 4_000 });
    expect(db.memberCreditCashReturn.create).toHaveBeenCalledWith({ data: expect.objectContaining({ restorationCreditId: "restore_1", amountCents: 4_000 }) });
  });

  // ALP-916: the same hand-back for a restore written before 8 Jul 2026, which carries no marker.
  it("hands back from a restore written before the marker existed too", async () => {
    const { db, tx, slices } = ledger(null, memberCreditReads([cancellationRestoreRow({ bookingId: "b1", marked: false, id: "restore_1" })]));

    await expect(handBackRestoreAheadOfFirstPlan(tx, "b1", false, [lot(10_000), restoreLot], plan())).resolves.toBe(4_000);

    expect(slices[0]).toMatchObject({ heldCents: 2_000, returningCents: 4_000 });
    expect(db.memberCreditCashReturn.create).toHaveBeenCalledWith({ data: expect.objectContaining({ restorationCreditId: "restore_1", amountCents: 4_000 }) });
  });

  // ALP-916: a booking carrying a pre-marker restore and a marked one needs a second cancel, which
  // CANCELLED being terminal rules out. Were it to happen, the marked row is the latest cancel's,
  // whichever row is older, so the hand-back returns to it and not to the earlier one.
  for (const [name, unmarkedAt] of [["older", "2026-06-01T00:00:00.000Z"], ["newer", "2026-07-01T00:00:00.000Z"]] as const) {
    it(`hands back to the marked restore when an unmarked one, ${name}, sits beside it`, async () => {
      const rows = [
        cancellationRestoreRow({ bookingId: "b1", marked: false, id: "restore_old", createdAt: new Date(unmarkedAt) }),
        cancellationRestoreRow({ bookingId: "b1", marked: true, id: "restore_1", createdAt: new Date("2026-06-15T00:00:00.000Z") }),
      ];
      const { db, tx } = ledger(null, memberCreditReads(rows));
      const pastRestoreLot: AppliedCreditLot = { ...restoreLot, memberCreditId: "restore_old", remainingCents: 1_000 };

      await expect(handBackRestoreAheadOfFirstPlan(tx, "b1", false, [lot(10_000), pastRestoreLot, restoreLot], plan())).resolves.toBe(4_000);
      expect(db.memberCreditCashReturn.create).toHaveBeenCalledWith({ data: expect.objectContaining({ restorationCreditId: "restore_1", amountCents: 4_000 }) });
    });
  }

  it("never hands back cents this plan itself draws from the restore, so the row is not drawn twice", async () => {
    const { tx, slices } = ledger({ id: "restore_1" });
    const drawsRestore = plan({ mintSlices: [{ memberCreditId: "restore_1", creditType: CreditType.CANCELLATION_REFUND, openingCredit: false, amountCents: 1_500 }] });

    await expect(handBackRestoreAheadOfFirstPlan(tx, "b1", false, [lot(10_000), restoreLot], drawsRestore)).resolves.toBe(2_500);
    expect(slices[0]).toMatchObject({ heldCents: 3_500, returningCents: 2_500 });
  });

  it("does nothing where the cancel's own restore already handed back, nothing was planned from an overpayment, or no restore names the booking", async () => {
    const restored = ledger({ id: "restore_1" });
    await expect(handBackRestoreAheadOfFirstPlan(restored.tx, "b1", true, [restoreLot], plan())).resolves.toBe(0);
    await expect(handBackRestoreAheadOfFirstPlan(restored.tx, "b1", false, [restoreLot], plan({ cashSlices: [] }))).resolves.toBe(0);
    // A restore whose credit another booking has used since has nothing free to hand back.
    await expect(handBackRestoreAheadOfFirstPlan(restored.tx, "b1", false, [], plan())).resolves.toBe(0);
    expect(restored.db.memberCredit.findFirst).toHaveBeenCalledTimes(1);
    const none = ledger(null);
    await expect(handBackRestoreAheadOfFirstPlan(none.tx, "b1", false, [restoreLot], plan())).resolves.toBe(0);
    expect(restored.slices[0]!.returningCents + none.slices[0]!.returningCents).toBe(0);
  });
});

describe("the slices a plan writes (#5204)", () => {
  const planned = { memberCreditId: "lot_1", xeroCashCreditId: "doc_1", amountCents: 6_000 };
  const tx = (existing: Pick<Row, "id" | "heldCents" | "returningCents"> | null) => ({
    memberCreditCashAllocation: {
      findUnique: vi.fn(async () => existing),
      findMany: vi.fn(async () => [row({ heldCents: 2_000 })]),
      create: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  }) as unknown as Prisma.TransactionClient;

  it("reads a booking's committed slices as the cents they still hold", async () => {
    const db = tx(null);

    await expect(committedCashSlices(db, "b1")).resolves.toEqual([{ memberCreditId: "lot_1", xeroCreditNoteId: "doc_1", amountCents: 2_000 }]);
    expect(db.memberCreditCashAllocation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { appliedToBookingId: "b1", heldCents: { gt: 0 } } }));
  });

  it("creates one slice per lot and booking", async () => {
    const db = tx(null);

    await recordPlannedCashSlices(db, "b1", [planned]);

    expect(db.memberCreditCashAllocation.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { memberCreditId_appliedToBookingId: { memberCreditId: "lot_1", appliedToBookingId: "b1" } },
    }));
    expect(db.memberCreditCashAllocation.create).toHaveBeenCalledWith({
      data: { memberCreditId: "lot_1", xeroCashCreditId: "doc_1", appliedToBookingId: "b1", heldCents: 6_000 },
    });
  });

  it("writes nothing when a retry finds its own slice at the planned cents", async () => {
    const db = tx({ id: "slice_1", heldCents: 6_000, returningCents: 0 });

    await recordPlannedCashSlices(db, "b1", [planned]);

    expect(db.memberCreditCashAllocation.create).not.toHaveBeenCalled();
    expect(db.memberCreditCashAllocation.updateMany).not.toHaveBeenCalled();
  });

  it("spends a fully returned slice again on the same row, forgetting the allocation Xero removed", async () => {
    const db = tx({ id: "slice_1", heldCents: 0, returningCents: 0 });

    await recordPlannedCashSlices(db, "b1", [planned]);

    expect(db.memberCreditCashAllocation.create).not.toHaveBeenCalled();
    expect(db.memberCreditCashAllocation.updateMany).toHaveBeenCalledWith({
      where: { id: "slice_1", heldCents: 0, returningCents: 0 },
      data: { heldCents: 6_000, xeroAllocationId: null },
    });
  });

  it("waits for a slice still being returned, or holding other cents, rather than overwrite it", async () => {
    for (const existing of [
      { id: "slice_1", heldCents: 0, returningCents: 6_000 },
      { id: "slice_1", heldCents: 6_000, returningCents: 1_000 },
      { id: "slice_1", heldCents: 2_000, returningCents: 0 },
    ]) {
      const db = tx(existing);
      const waiting = recordPlannedCashSlices(db, "b1", [planned]);

      await expect(waiting).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
      await expect(waiting).rejects.toThrow("Overpayment slice slice_1 is still being returned or holds other cents; booking b1's allocation waits for it");
      expect(db.memberCreditCashAllocation.create).not.toHaveBeenCalled();
      expect(db.memberCreditCashAllocation.updateMany).not.toHaveBeenCalled();
    }
  });
});
