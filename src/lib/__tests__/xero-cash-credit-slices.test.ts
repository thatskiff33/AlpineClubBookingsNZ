/**
 * #5204 (`INV-PAY-164`): the ledger side of overpayment-backed credit, with the
 * rows held in memory: what each credit row has given to slices, the slices a
 * plan writes, and what a draw must wait for while cents are on their way back.
 * The hand-back itself is in `xero-cash-credit-allocation.test.ts`; the same
 * rules under real locks are in `xero-cash-credit-allocation.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { CreditType, type Prisma } from "@prisma/client";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { AppliedCreditLot } from "@/lib/xero-applied-credit-plan";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const startXeroSyncOperation = vi.hoisted(() => vi.fn<(input: { requestPayload: { clearReturnedCents: boolean } }) => Promise<void>>(async () => undefined));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), startXeroSyncOperation }));

const {
  assertCashReturnsLeaveEnough,
  assertNoCashSpendAfterRestore,
  cashCentsDrawnByLot,
  committedCashSlices,
  handBackRestoredCashCredit,
  leftToPlanAfterCapturedRestore,
  markCashSlicesReturning,
  memberCashReturnsInFlight,
  recordPlannedCashSlices,
} = await import("@/lib/xero-cash-credit-slices");
const { XeroAppliedCreditOperationBusyError } = await import("@/lib/xero-applied-credit-operation-serialization");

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

describe("the hand-back's guards (INV-PAY-164)", () => {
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

describe("who clears the invoice a return reopens (#5204)", () => {
  const tx = (status: string) => ({
    memberCreditCashAllocation: { findMany: vi.fn(async () => [row()]), updateMany: vi.fn(async () => ({ count: 1 })) },
    memberCreditCashReturn: { create: vi.fn() },
    booking: { findUnique: vi.fn(async () => ({ status, payment: { id: "pay_1" } })) },
  }) as unknown as Prisma.TransactionClient;
  const clears = async (input: Partial<Parameters<typeof markCashSlicesReturning>[1]>, status = "CANCELLED") => {
    startXeroSyncOperation.mockClear();
    await markCashSlicesReturning(tx(status), { bookingId: "b1", cents: 6_000, creditRowId: "restore_1", cause: "restore", ...input });
    return startXeroSyncOperation.mock.calls[0]![0].requestPayload.clearReturnedCents;
  };

  it("leaves it to a restore's caller only when that caller says its own clearing note counts the cents", async () => {
    await expect(clears({ callerClearsInvoice: true })).resolves.toBe(false);
    // A capacity cancel, a captured or part-paid cancel, the orphan heal: no note of their own.
    await expect(clears({ callerClearsInvoice: false })).resolves.toBe(true);
    await expect(clears({})).resolves.toBe(true);
  });

  it("clears a give-back's cents on a cancelled booking only: a live booking's invoice still stands", async () => {
    await expect(clears({ cause: "give-back" }, "CANCELLED")).resolves.toBe(true);
    await expect(clears({ cause: "give-back" }, "CONFIRMED")).resolves.toBe(false);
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
    memberCredit: { findUnique: vi.fn(async () => restore) },
    memberCreditCashReturn: { aggregate: vi.fn(async () => ({ _sum: { amountCents: restoredCents } })) },
  }) as unknown as Prisma.TransactionClient;

  it("leaves a booking with no slice, or that no restore names, exactly as it was", async () => {
    await expect(leftToPlanAfterCapturedRestore(tx([], { id: "restore_1" }), "b1", 7_500)).resolves.toEqual({ appliedCents: 7_500, answeredFor: null });
    await expect(leftToPlanAfterCapturedRestore(tx([row()], null), "b1", 7_500)).resolves.toEqual({ appliedCents: 7_500, answeredFor: null });
  });

  it("does not plan again the cents the slices still hold or the restore handed back", async () => {
    // 75.00 applied: 20.00 kept as the fee, 40.00 handed back, so 15.00 of note credit is left to plan.
    const db = tx([row({ heldCents: 2_000 })], { id: "restore_1" }, 4_000);

    await expect(leftToPlanAfterCapturedRestore(db, "b1", 7_500)).resolves.toEqual({
      appliedCents: 1_500,
      answeredFor: [{ memberCreditId: "lot_1", xeroCashCreditId: "doc_1", amountCents: 2_000 }],
    });
    // Never below zero, whatever the rows say.
    await expect(leftToPlanAfterCapturedRestore(db, "b1", 5_000)).resolves.toMatchObject({ appliedCents: 0 });
  });

  it("refuses a plan that would draw what is left from an overpayment again", () => {
    const planned = [{ memberCreditId: "lot_1", xeroCashCreditId: "doc_1", amountCents: 1_500 }];

    expect(() => assertNoCashSpendAfterRestore("b1", [], planned)).toThrow(
      "Booking b1's cancel handed its overpayment-backed credit back, and what is left to allocate would be drawn from an overpayment again. Nothing was sent to Xero; the booking's credit rows need checking before this is retried.",
    );
    // No restore, or nothing planned from an overpayment: nothing to refuse.
    expect(() => assertNoCashSpendAfterRestore("b1", null, planned)).not.toThrow();
    expect(() => assertNoCashSpendAfterRestore("b1", [], [])).not.toThrow();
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
