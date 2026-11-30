/**
 * #5204 (`INV-PAY-167`): what the applied-credit engine stamps a booking's
 * applied rows with once Xero holds every allocation. A booking a credit note
 * covered is stamped with the note; one only an overpayment or prepayment
 * covered is stamped with that document, never with a note id; and the stamp
 * changes nothing but the stamp, under the member's credit-ledger lock.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
  lockMemberCreditLedger: vi.fn<(memberId: string, tx: unknown) => Promise<void>>(async () => undefined),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ memberCredit: { updateMany: mocks.updateMany } }) },
}));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lockMemberCreditLedger }));

const { appliedCreditStamp, stampAppliedCreditAllocated } = await import("@/lib/xero-applied-credit-stamp");

beforeEach(() => {
  mocks.updateMany.mockClear();
  mocks.lockMemberCreditLedger.mockClear();
});

describe("what a booking's applied credit is stamped with", () => {
  it("names the credit note when one covered the booking, even beside overpayment slices", () => {
    expect(appliedCreditStamp("note_1", [{ xeroCashCreditId: "cash_1" }])).toEqual({ xeroCreditNoteId: "note_1" });
  });

  it("names the overpayment or prepayment when no note covered it, and nothing when neither did", () => {
    expect(appliedCreditStamp(null, [{ xeroCashCreditId: "cash_1" }, { xeroCashCreditId: "cash_2" }])).toEqual({ xeroCashCreditId: "cash_1" });
    expect(appliedCreditStamp(undefined, [])).toBeNull();
  });
});

describe("stamping the rows", () => {
  it("writes only the document's own column on unstamped applied rows, under the member's ledger lock", async () => {
    await stampAppliedCreditAllocated("booking_1", "member_1", { xeroCashCreditId: "cash_1" });

    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith("member_1", expect.anything());
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { appliedToBookingId: "booking_1", type: "BOOKING_APPLIED", xeroCreditNoteId: null, xeroCashCreditId: null },
      data: { xeroCreditNoteId: undefined, xeroCashCreditId: "cash_1" },
    });
  });

  it("stamps a note the same way, and takes no lock for a booking with no member ledger", async () => {
    await stampAppliedCreditAllocated("booking_2", null, { xeroCreditNoteId: "note_1" });

    expect(mocks.lockMemberCreditLedger).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { xeroCreditNoteId: "note_1", xeroCashCreditId: undefined } }));
  });
});
