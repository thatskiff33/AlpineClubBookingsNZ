import { describe, expect, it, vi } from "vitest";

import { CreditNoteSpentOutsideAppError } from "@/lib/xero-credit-note-spent-outside-app";

/**
 * #4219 — the allocation worker's entry into the converge routine. The routine's
 * own behaviour is proved against real PostgreSQL
 * (`credit-note-spent-outside-app.realdb.test.ts`); this pins the two ways the
 * worker must NOT call it.
 */

const mocks = vi.hoisted(() => ({ bookingFindUnique: vi.fn(), transaction: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: { booking: { findUnique: mocks.bookingFindUnique }, $transaction: mocks.transaction },
}));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: vi.fn(), deriveBookingAppliedCreditCents: vi.fn() }));
vi.mock("@/lib/xero-applied-credit-operation-serialization", () => ({ assertNoAppliedCreditDeallocationFence: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  CREDIT_SPENT_OUTSIDE_APP_RESOLUTION_REASON,
  convergeCreditNoteSpentOutsideApp,
  convergedForNamedFailure,
} from "@/lib/xero-applied-credit-spent-outside-app";
import { cancellationRestoreRow, memberCreditReads } from "./support/cancellation-restore-rows";
import { resolutionLabel } from "@/lib/xero-operation-resolution";

describe("convergedForNamedFailure", () => {
  it("never acts on an error that is not the confirmed named failure", async () => {
    await expect(convergedForNamedFailure(new Error("boom"), "booking_1")).resolves.toBe(false);
    expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
  });

  it("stops after three converge attempts for one run", async () => {
    const named = new CreditNoteSpentOutsideAppError("spent", "cn_1", 0, 5250);
    await expect(convergedForNamedFailure(named, "booking_1", 3)).resolves.toBe(false);
    expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
  });

  it("leaves the failure standing when the booking has no payment or owner", async () => {
    mocks.bookingFindUnique.mockResolvedValue(null);
    const named = new CreditNoteSpentOutsideAppError("spent", "cn_1", 0, 5250);
    await expect(convergedForNamedFailure(named, "booking_1")).resolves.toBe(false);
  });
});

// ALP-916: the converge refuses a booking whose credit a cancel already gave
// back, whether or not the booking still reads CANCELLED, so a release here
// cannot lower what the restore returned. A restore written before 8 Jul 2026
// carries no marker and must count all the same.
describe("convergeCreditNoteSpentOutsideApp on a restored booking", () => {
  it("refuses a booking whose only evidence of the cancel is a restore written before the marker existed", async () => {
    const booking = { id: "booking_1", memberId: "member_1", status: "CONFIRMED", payment: { id: "payment_1" } };
    mocks.bookingFindUnique.mockResolvedValue(booking);
    const tx = {
      $executeRaw: vi.fn(),
      booking: { findUnique: vi.fn(async () => booking) },
      memberCredit: memberCreditReads([cancellationRestoreRow({ bookingId: "booking_1", marked: false, memberId: "member_1" })]),
      // Past the guard, two slices for the note stop the converge with another reason.
      memberCreditNoteAllocation: { findMany: vi.fn(async () => [{ id: "s1" }, { id: "s2" }]) },
    };
    mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(convergeCreditNoteSpentOutsideApp({
      bookingId: "booking_1",
      creditNoteId: "cn_1",
      requestedCents: 5_250,
      xeroAllocations: [],
      xeroPayments: [],
      noteTotalCents: 5_250,
      remainingCents: 0,
    })).resolves.toEqual({ converged: false, reason: "cancelled" });
  });
});

describe("resolutionLabel", () => {
  it("names a close the app made itself, and keeps \"Resolved in Xero\" for an officer's mark", () => {
    expect(resolutionLabel(CREDIT_SPENT_OUTSIDE_APP_RESOLUTION_REASON)).toBe("Closed: credit used outside the app");
    expect(resolutionLabel("Fixed the invoice by hand")).toBe("Resolved in Xero");
    expect(resolutionLabel(null)).toBe("Resolved in Xero");
  });
});
