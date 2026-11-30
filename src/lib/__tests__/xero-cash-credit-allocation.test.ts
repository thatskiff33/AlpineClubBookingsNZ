/**
 * #5204 (`INV-PAY-164`, `INV-PAY-165`): the hand-back contract and the refusal
 * wording, without a database. The spend and the return worker run step by step
 * against the Xero fake in `xero-cash-credit-workers.test.ts`; the ledger lock
 * and the race are proved against PostgreSQL in
 * `xero-cash-credit-allocation.realdb.test.ts` and
 * `xero-cash-credit-spend-race.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startXeroSyncOperation: vi.fn(async (input: unknown) => ({ id: "op_return", input })),
  appliedCreditSettledByCancel: vi.fn(async () => true),
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  startXeroSyncOperation: mocks.startXeroSyncOperation,
}));
vi.mock("@/lib/xero-applied-credit-ledger-state", () => ({
  appliedCreditSettledByCancel: mocks.appliedCreditSettledByCancel,
}));

const { cashSliceIdempotencyKey, markCashSlicesReturning } = await import("@/lib/xero-cash-credit-slices");
const {
  CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE,
  cashCreditReturnRefusal,
  cashCreditSpendRefusal,
  isLockedPeriodRefusal,
  isXeroCashCreditRefusalCode,
  isXeroCashCreditRefusalError,
  isXeroValidationRefusal,
  XERO_CASH_CREDIT_REFUSAL_CODES,
  xeroRefusalReason,
} = await import("@/lib/xero-cash-credit-refusal");
const { namedXeroErrorCode } = await import("@/lib/xero-sync-error-text");

type Slice = { id: string; heldCents: number; returningCents: number; generation: number };

/** The rows the hand-back reads and writes, held in memory. */
function ledger(slices: Slice[], booking: { status: string; payment: { id: string } | null } = { status: "PAYMENT_PENDING", payment: { id: "pay_1" } }) {
  const returns: Array<{ restorationCreditId: string; cashAllocationId: string; amountCents: number; generation: number }> = [];
  const tx = {
    memberCreditCashAllocation: {
      findMany: vi.fn(async () => slices.filter((slice) => slice.heldCents > 0).map((slice) => ({ ...slice }))),
      updateMany: vi.fn(async ({ where, data }: { where: Slice; data: Pick<Slice, "heldCents" | "returningCents"> }) => {
        const row = slices.find((slice) => slice.id === where.id && slice.heldCents === where.heldCents && slice.returningCents === where.returningCents);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    memberCreditCashReturn: { create: vi.fn(async ({ data }: { data: (typeof returns)[number] }) => returns.push(data)) },
    booking: { findUnique: vi.fn(async () => booking) },
  };
  return { tx: tx as never, slices, returns };
}

beforeEach(() => {
  mocks.startXeroSyncOperation.mockClear();
  mocks.appliedCreditSettledByCancel.mockReset().mockResolvedValue(true);
});

describe("the hand-back of overpayment cents (INV-PAY-019, INV-PAY-164)", () => {
  it("returns the cents restored, oldest slice first, and leaves what the club keeps allocated", async () => {
    const { tx, slices, returns } = ledger([
      { id: "s1", heldCents: 3_000, returningCents: 0, generation: 1 },
      { id: "s2", heldCents: 5_000, returningCents: 0, generation: 2 },
    ]);

    await expect(markCashSlicesReturning(tx, { bookingId: "b1", cents: 4_000, creditRowId: "restore_1", cause: "restore" })).resolves.toBe(4_000);

    expect(slices).toEqual([
      { id: "s1", heldCents: 0, returningCents: 3_000, generation: 1 },
      { id: "s2", heldCents: 4_000, returningCents: 1_000, generation: 2 },
    ]);
    expect(returns).toEqual([
      { restorationCreditId: "restore_1", cashAllocationId: "s1", amountCents: 3_000, generation: 1 },
      { restorationCreditId: "restore_1", cashAllocationId: "s2", amountCents: 1_000, generation: 2 },
    ]);
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(mocks.startXeroSyncOperation.mock.calls[0]![0]).toMatchObject({
      entityType: "ALLOCATION",
      operationType: "DELETE",
      localModel: "Payment",
      localId: "pay_1",
      status: "PENDING",
      store: tx,
      requestPayload: { queueType: "APPLIED_CREDIT_CASH_RETURN", bookingId: "b1", restorationCreditId: "restore_1", clearReturnedCents: false },
    });
  });

  it("returns no more than the slices hold, whatever was restored", async () => {
    const { tx, slices } = ledger([{ id: "s1", heldCents: 2_500, returningCents: 500, generation: 1 }]);

    await expect(markCashSlicesReturning(tx, { bookingId: "b1", cents: 9_000, creditRowId: "restore_1", cause: "restore" })).resolves.toBe(2_500);

    expect(slices[0]).toMatchObject({ heldCents: 0, returningCents: 3_000 });
  });

  it("hands back nothing, and queues nothing, for a zero refund or a booking with no slice", async () => {
    const zero = ledger([{ id: "s1", heldCents: 2_000, returningCents: 0, generation: 1 }]);
    await expect(markCashSlicesReturning(zero.tx, { bookingId: "b1", cents: 0, creditRowId: "r", cause: "restore" })).resolves.toBe(0);
    expect(zero.slices[0]!.heldCents).toBe(2_000);

    const none = ledger([]);
    await expect(markCashSlicesReturning(none.tx, { bookingId: "b1", cents: 5_000, creditRowId: "r", cause: "restore" })).resolves.toBe(0);

    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("asks the return to clear the invoice itself only where nothing else will", async () => {
    const clears = async (cause: "restore" | "give-back", status: string) => {
      mocks.startXeroSyncOperation.mockClear();
      const { tx } = ledger([{ id: "s1", heldCents: 1_000, returningCents: 0, generation: 1 }], { status, payment: { id: "pay_1" } });
      await markCashSlicesReturning(tx, { bookingId: "b1", cents: 1_000, creditRowId: "r", cause });
      return (mocks.startXeroSyncOperation.mock.calls[0]![0] as { requestPayload: { clearReturnedCents: boolean } }).requestPayload.clearReturnedCents;
    };
    // An unpaid cancel sizes its own clearing note after the hand-back.
    mocks.appliedCreditSettledByCancel.mockResolvedValue(true);
    expect(await clears("restore", "CANCELLED")).toBe(false);
    // A captured booking's invoice stands as paid: nothing else clears the reopened cents.
    mocks.appliedCreditSettledByCancel.mockResolvedValue(false);
    expect(await clears("restore", "CANCELLED")).toBe(true);
    // A give-back reopens a live invoice on purpose, but a cancelled one's clearing note is already sized.
    expect(await clears("give-back", "CONFIRMED")).toBe(false);
    expect(await clears("give-back", "CANCELLED")).toBe(true);
  });
});

describe("the allocation key (#5204)", () => {
  it("changes with the generation, so the same amount after a return is a new request", () => {
    expect(cashSliceIdempotencyKey("slice_1", 6_000, 1)).not.toBe(cashSliceIdempotencyKey("slice_1", 6_000, 2));
    expect(cashSliceIdempotencyKey("slice_1", 6_000, 2)).toBe(cashSliceIdempotencyKey("slice_1", 6_000, 2));
    expect(cashSliceIdempotencyKey("slice_1", 2_000, 2)).not.toBe(cashSliceIdempotencyKey("slice_1", 6_000, 2));
  });
});

describe("a return Xero refuses (INV-PAY-165)", () => {
  /** Xero's 400 as xero-node rejects with it: a JSON string. */
  const xero400 = (message: string) =>
    JSON.stringify({
      response: { statusCode: 400 },
      body: { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: message }] }] },
    });

  it("says exactly the owner's words for a lock date or a closed period", () => {
    for (const reason of [
      "The allocation cannot be deleted because it is dated before the period lock date",
      "The financial year has been closed",
      "This transaction is in a locked period",
    ]) {
      const refusal = cashCreditReturnRefusal(xero400(reason));
      expect(refusal.message).toBe(
        "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.",
      );
      expect(refusal.message).toBe(CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE);
      expect(namedXeroErrorCode(refusal)).toBe(XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked);
    }
  });

  it("shows any other refusal's actual reason", () => {
    const refusal = cashCreditReturnRefusal(xero400("Allocation amount is greater than amount outstanding on the invoice"));
    expect(refusal.message).toBe("Xero refused to return this credit: Allocation amount is greater than amount outstanding on the invoice");
    expect(namedXeroErrorCode(refusal)).toBe(XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused);
  });

  it("says so when the credit came back but Xero refused to apply again the part the club keeps", () => {
    const refusal = cashCreditReturnRefusal(xero400("Document not of valid status for allocation."), "keep");
    expect(refusal.message).toBe(
      "Xero returned this credit but refused to apply again the part the club keeps: Document not of valid status for allocation. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.",
    );
    expect(namedXeroErrorCode(refusal)).toBe(XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused);
    // A locked period keeps the owner's words whichever request met it.
    expect(cashCreditReturnRefusal(xero400("The allocation date cannot be before the period lock date"), "keep").message).toBe(CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE);
  });

  it("names a spend Xero itself refuses, with its reason, so finance acts before any retry", () => {
    const refusal = cashCreditSpendRefusal(xero400("Allocation amount is greater than amount outstanding on the invoice"));
    expect(refusal.message).toBe(
      "Xero refused to apply this credit to the invoice: Allocation amount is greater than amount outstanding on the invoice. Finance needs to resolve this in Xero, then retry; nothing was applied and no credit note was raised.",
    );
    expect(namedXeroErrorCode(refusal)).toBe(XERO_CASH_CREDIT_REFUSAL_CODES.spendRefused);
  });

  it("reads Xero's reason from wherever its reply carries one, and never shows the raw reply", () => {
    // The first validation message that says something; blank and malformed entries are passed over.
    const body = { Elements: [{}, { ValidationErrors: [{ Message: "  " }, { Message: 7 }, { Message: "The invoice is voided" }, { Message: "A later message" }] }] };
    expect(xeroRefusalReason(JSON.stringify({ response: { statusCode: 400 }, body }))).toBe("The invoice is voided");
    // No validation message: the reply's own message.
    const plain = JSON.stringify({ response: { statusCode: 400, body: { Message: "The organisation is in demo mode" } }, body: { Message: "The organisation is in demo mode" } });
    expect(xeroRefusalReason(plain)).toBe("The organisation is in demo mode");
    expect(xeroRefusalReason(new Error(plain))).toBe("The organisation is in demo mode");
    // Not Xero's JSON at all: the error's own text, or a stated absence of one.
    expect(xeroRefusalReason(new Error("socket hang up"))).toBe("socket hang up");
    expect(xeroRefusalReason("Bad Request")).toBe("Bad Request");
    expect(xeroRefusalReason({ unexpected: true })).toBe("Xero refused the change without a reason");
    expect(cashCreditReturnRefusal(undefined).message).toBe("Xero refused to return this credit: Xero refused the change without a reason");
  });

  it("tells Xero's refusal from a failure, and a locked period from any other refusal", () => {
    expect(isXeroValidationRefusal(xero400("The invoice is voided"))).toBe(true);
    expect(isXeroValidationRefusal(JSON.stringify({ response: { statusCode: 503 } }))).toBe(false);
    expect(isXeroValidationRefusal(new Error("socket hang up"))).toBe(false);
    expect(isLockedPeriodRefusal(xero400("The period is closed"))).toBe(true);
    expect(isLockedPeriodRefusal(xero400("Allocation amount is greater than the remaining credit"))).toBe(false);
    // A mention of "period" alone is not a lock: finance must see the real reason.
    expect(cashCreditReturnRefusal(xero400("The reporting period for this contact is monthly")).message).toBe(
      "Xero refused to return this credit: The reporting period for this contact is monthly",
    );
  });

  it("recognises its own refusals, by error and by the code an operation stored", () => {
    const refusal = cashCreditSpendRefusal(xero400("The invoice is voided"));
    expect(isXeroCashCreditRefusalError(refusal)).toBe(true);
    expect(isXeroCashCreditRefusalError(new Error(refusal.message))).toBe(false);
    for (const code of Object.values(XERO_CASH_CREDIT_REFUSAL_CODES)) expect(isXeroCashCreditRefusalCode(code)).toBe(true);
    expect(isXeroCashCreditRefusalCode(null)).toBe(false);
    // An ordinary 400 an operation stored is retried by an operator, not held for finance.
    expect(isXeroCashCreditRefusalCode("400")).toBe(false);
  });
});
