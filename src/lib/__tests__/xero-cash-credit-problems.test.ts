/**
 * #5204 (`INV-PAY-170`): the one judgement of what finance has to look at on
 * overpayment-backed credit, as the finance queue and the repair check both
 * read it. Stubbed rows only; nothing here reaches a database or Xero.
 */
import { describe, expect, it, vi } from "vitest";
import { CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE, XERO_CASH_CREDIT_REFUSAL_CODES } from "@/lib/xero-cash-credit-refusal";
import {
  cashCreditProblemsForBooking,
  listXeroCashCreditProblems,
  loadUnsettledCashSlices,
  UNSETTLED_CASH_SLICE_WHERE,
  type CashCreditOperationRecord,
  type CashSliceProblemRecord,
} from "@/lib/xero-cash-credit-problems";

const WRITTEN = new Date("2026-07-01T00:00:00.000Z");
const BEFORE = new Date("2026-06-30T00:00:00.000Z");
const AFTER = new Date("2026-07-01T06:00:00.000Z");

function slice(overrides: Partial<CashSliceProblemRecord> = {}): CashSliceProblemRecord {
  return {
    id: "slice-1",
    appliedToBookingId: "booking-1",
    xeroCashCreditId: "document-1",
    heldCents: 0,
    returningCents: 0,
    xeroAllocationId: null,
    updatedAt: WRITTEN,
    xeroCashCredit: { kind: "OVERPAYMENT", remainingCents: 10_000, syncedAt: BEFORE },
    ...overrides,
  };
}

function operation(overrides: Partial<CashCreditOperationRecord> = {}): CashCreditOperationRecord {
  return { id: "operation-1", status: "FAILED", queueType: "APPLIED_CREDIT_CASH_RETURN", lastErrorCode: null, lastErrorMessage: null, manuallyResolvedAt: null, ...overrides };
}

describe("cashCreditProblemsForBooking (#5204)", () => {
  it("has nothing to say about a slice that is held and confirmed, or fully returned", () => {
    expect(cashCreditProblemsForBooking([slice({ heldCents: 6_000, xeroAllocationId: "allocation-1" }), slice({ id: "slice-2" })], [operation()])).toEqual([]);
  });

  it("flags a locked-period return in the owner's exact words, with the operation to retry", () => {
    const failed = operation({ lastErrorCode: XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked, lastErrorMessage: CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE });

    expect(cashCreditProblemsForBooking([slice({ heldCents: 2_000, returningCents: 4_000, xeroAllocationId: "allocation-1" })], [failed])).toEqual([
      {
        kind: "RETURN_FAILED",
        sliceId: "slice-1",
        bookingId: "booking-1",
        xeroCashCreditId: "document-1",
        cents: 4_000,
        message: "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.",
        operation: { id: "operation-1", status: "FAILED", lastErrorCode: "CASH_CREDIT_RETURN_PERIOD_LOCKED" },
      },
    ]);
  });

  it("shows any other refusal's actual reason, and its own words when none was recorded", () => {
    const returning = slice({ returningCents: 4_000, xeroAllocationId: "allocation-1" });
    const reason = "Xero refused to return this credit: The overpayment has been voided";

    expect(cashCreditProblemsForBooking([returning], [operation({ lastErrorCode: XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused, lastErrorMessage: reason })])[0]!.message).toBe(reason);
    expect(cashCreditProblemsForBooking([returning], [operation({ status: "PARTIAL", lastErrorMessage: "  " })])[0]).toMatchObject({
      kind: "RETURN_FAILED",
      message: "The return of this credit to its Xero overpayment failed without a recorded reason. Retry the operation. The invoice has not been cleared.",
    });
  });

  it("flags the cents the club keeps when the return removed the allocation and failed before applying them again", () => {
    // The return records its removal first, so the kept cents then read as held with no allocation.
    const kept = [slice({ heldCents: 2_000 })];
    const reason = "Xero returned this credit but refused to apply again the part the club keeps: Document not of valid status for allocation. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";
    const failed = operation({ lastErrorCode: XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused, lastErrorMessage: reason });

    expect(cashCreditProblemsForBooking(kept, [failed])).toEqual([
      expect.objectContaining({ kind: "RETURN_FAILED", cents: 2_000, message: reason, operation: { id: "operation-1", status: "FAILED", lastErrorCode: "CASH_CREDIT_RETURN_REFUSED" } }),
    ]);
    expect(cashCreditProblemsForBooking(kept, [operation()])[0]!.message).toBe(
      "Applying again the part of this overpayment the club keeps failed without a recorded reason. Retry the operation. The invoice has not been cleared.",
    );
    // A return still to run, or one that succeeded, leaves a waiting slice to the allocation.
    expect(cashCreditProblemsForBooking(kept, [operation({ status: "PENDING" })])).toEqual([]);
  });

  it.each(["PENDING", "RUNNING"])("stays quiet while the return is %s", (status) => {
    expect(cashCreditProblemsForBooking([slice({ returningCents: 4_000, xeroAllocationId: "allocation-1" })], [operation({ status })])).toEqual([]);
  });

  it("blames the same failed operation whatever order the caller loaded them in", () => {
    const returning = [slice({ returningCents: 4_000, xeroAllocationId: "allocation-1" })];
    const first = operation({ id: "operation-1", lastErrorMessage: "The first return failed." });
    const second = operation({ id: "operation-2", lastErrorMessage: "The second return failed." });

    const queueOrder = cashCreditProblemsForBooking(returning, [first, second]);
    const repairOrder = cashCreditProblemsForBooking(returning, [second, first]);

    expect(queueOrder).toEqual(repairOrder);
    expect(queueOrder[0]).toMatchObject({ kind: "RETURN_FAILED", message: "The first return failed.", operation: { id: "operation-1" } });
  });

  it("flags cents on their way back that no return is left to run", () => {
    const returning = slice({ returningCents: 4_000, xeroAllocationId: "allocation-1", xeroCashCredit: { kind: "PREPAYMENT", remainingCents: 0, syncedAt: BEFORE } });
    const settledElsewhere = [
      operation({ status: "SUCCEEDED" }),
      // A failed return finance marked as dealt with no longer speaks for the slice.
      operation({ id: "operation-2", manuallyResolvedAt: AFTER }),
      // Nor does another queue's failure on the same payment.
      operation({ id: "operation-3", queueType: "MODIFICATION_CREDIT_NOTE" }),
    ];

    expect(cashCreditProblemsForBooking([returning], settledElsewhere)).toEqual([
      expect.objectContaining({ kind: "RETURN_NOT_QUEUED", cents: 4_000, operation: null, message: expect.stringContaining("Xero prepayment") }),
    ]);
  });

  it("flags a spend its allocation operation failed, by that operation's message", () => {
    const unconfirmed = slice({ heldCents: 6_000 });
    const mismatch = operation({
      queueType: "APPLIED_CREDIT_ALLOCATION",
      lastErrorCode: XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch,
      lastErrorMessage: "The overpayment belongs to a different Xero contact than the invoice",
    });

    expect(cashCreditProblemsForBooking([unconfirmed], [mismatch])).toEqual([
      expect.objectContaining({ kind: "SPEND_FAILED", cents: 6_000, message: "The overpayment belongs to a different Xero contact than the invoice", operation: { id: "operation-1", status: "FAILED", lastErrorCode: "CASH_CREDIT_CONTACT_MISMATCH" } }),
    ]);
    expect(cashCreditProblemsForBooking([unconfirmed], [operation({ queueType: "APPLIED_CREDIT_ALLOCATION" })])[0]).toMatchObject({
      kind: "SPEND_FAILED",
      message: "Applying this overpayment to the booking's invoice failed without a recorded reason. Retry the operation.",
    });
  });

  it("blames a card booking's invoice operation only for the refusal it names", () => {
    const unconfirmed = slice({ heldCents: 6_000 });
    const invoice = (overrides: Partial<CashCreditOperationRecord>) => operation({ queueType: "BOOKING_INVOICE", ...overrides });

    expect(cashCreditProblemsForBooking([unconfirmed], [invoice({ lastErrorCode: "XERO_VALIDATION", lastErrorMessage: "Account code is archived" })])).toEqual([]);
    expect(
      cashCreditProblemsForBooking([unconfirmed], [invoice({ lastErrorCode: XERO_CASH_CREDIT_REFUSAL_CODES.exhausted, lastErrorMessage: "The overpayment no longer holds these cents" })]),
    ).toEqual([expect.objectContaining({ kind: "SPEND_FAILED", message: "The overpayment no longer holds these cents" })]);
  });

  it("warns that the document is short only on a reading taken after the slice was written", () => {
    const short = (syncedAt: Date) => slice({ heldCents: 6_000, xeroCashCredit: { kind: "OVERPAYMENT", remainingCents: 5_999, syncedAt } });

    expect(cashCreditProblemsForBooking([short(AFTER)], [])).toEqual([expect.objectContaining({ kind: "DOCUMENT_SHORT", cents: 6_000, operation: null })]);
    // An older reading predates the app's own draw on the document, so it proves nothing.
    expect(cashCreditProblemsForBooking([short(BEFORE)], [])).toEqual([]);
    expect(cashCreditProblemsForBooking([slice({ heldCents: 6_000, xeroCashCredit: { kind: "OVERPAYMENT", remainingCents: 6_000, syncedAt: AFTER } })], [])).toEqual([]);
  });

  it("flags an allocation still recorded on a slice that holds and returns nothing", () => {
    expect(cashCreditProblemsForBooking([slice({ xeroAllocationId: "allocation-1" })], [])).toEqual([
      expect.objectContaining({ kind: "ALLOCATION_LEFT_BEHIND", cents: 0, operation: null }),
    ]);
  });
});

describe("the readers of unsettled slices (#5204)", () => {
  it("groups a batch of bookings' unsettled slices, and reads nothing for no bookings", async () => {
    const findMany = vi.fn(async () => [slice({ returningCents: 1 }), slice({ id: "slice-2", appliedToBookingId: "booking-2", returningCents: 1 }), slice({ id: "slice-3", returningCents: 1 })]);
    const db = { memberCreditCashAllocation: { findMany } };

    const byBooking = await loadUnsettledCashSlices(db as never, ["booking-1", "booking-2"]);

    expect([...byBooking].map(([bookingId, rows]) => [bookingId, rows.map((row) => row.id)])).toEqual([["booking-1", ["slice-1", "slice-3"]], ["booking-2", ["slice-2"]]]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { appliedToBookingId: { in: ["booking-1", "booking-2"] }, ...UNSETTLED_CASH_SLICE_WHERE } }));
    await expect(loadUnsettledCashSlices(db as never, [])).resolves.toEqual(new Map());
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("lists every problem on record, each booking judged against its own payment's operations", async () => {
    const db = {
      memberCreditCashAllocation: {
        findMany: vi.fn(async () => [
          slice({ returningCents: 4_000, xeroAllocationId: "allocation-1" }),
          slice({ id: "slice-2", appliedToBookingId: "booking-2", xeroCashCreditId: "document-2", returningCents: 3_000, xeroAllocationId: "allocation-2" }),
        ]),
      },
      booking: {
        findMany: vi.fn(async () => [
          { id: "booking-1", payment: { id: "payment-1" } },
          { id: "booking-2", payment: { id: "payment-2" } },
        ]),
      },
      xeroSyncOperation: {
        findMany: vi.fn(async () => [
          { ...operation({ lastErrorMessage: CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE }), localId: "payment-1" },
          { ...operation({ id: "operation-2", status: "PENDING" }), localId: "payment-2" },
        ]),
      },
    };

    const problems = await listXeroCashCreditProblems(db as never);

    // Booking 2's return is still queued, so only booking 1 is flagged; its failure is not booking 2's.
    expect(problems).toEqual([expect.objectContaining({ kind: "RETURN_FAILED", bookingId: "booking-1", xeroCashCreditId: "document-1", message: CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE })]);
    expect(db.memberCreditCashAllocation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: UNSETTLED_CASH_SLICE_WHERE }));
    expect(db.xeroSyncOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ localModel: "Payment", localId: { in: ["payment-1", "payment-2"] } }) }),
    );
  });

  it("reads no bookings or operations when no slice is unsettled", async () => {
    const db = { memberCreditCashAllocation: { findMany: vi.fn(async () => []) }, booking: { findMany: vi.fn() }, xeroSyncOperation: { findMany: vi.fn() } };

    await expect(listXeroCashCreditProblems(db as never)).resolves.toEqual([]);
    expect(db.booking.findMany).not.toHaveBeenCalled();
    expect(db.xeroSyncOperation.findMany).not.toHaveBeenCalled();
  });
});
