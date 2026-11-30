/**
 * #5204 (`INV-PAY-168`): no credit note on a booking - a clearing note above
 * all - is raised while an overpayment return on its payment has not
 * succeeded. The return removes cents from the invoice the note is sized on.
 * PENDING or RUNNING: the note waits (the outbox puts it back to PENDING).
 * FAILED or PARTIAL: the note fails, held, naming the return and its reason,
 * on every attempt until the return is retried and succeeds. The end-to-end
 * case, with a real locked-period refusal, is in
 * `xero-cash-credit-allocation.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const mocks = vi.hoisted(() => ({
  bookingFindUnique: vi.fn(),
  operationFindFirst: vi.fn(),
  failXeroSyncOperation: vi.fn(async () => null),
  getAuthenticatedXeroClient: vi.fn(async () => {
    throw new Error("reached Xero");
  }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.bookingFindUnique },
    xeroSyncOperation: { findFirst: mocks.operationFindFirst },
  },
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  failXeroSyncOperation: mocks.failXeroSyncOperation,
}));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: mocks.getAuthenticatedXeroClient,
}));

const { createXeroCreditNoteForModification } = await import("@/lib/xero-modification-credit-notes");
const { XeroAppliedCreditOperationBusyError, needsOperatorXeroRetry } = await import("@/lib/xero-applied-credit-operation-serialization");

const PERIOD_LOCKED =
  "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";
const claim = { id: "op_note", startedAt: new Date("2026-07-01T00:00:00.000Z") };

/** The cash return the gate finds on the payment, or none. */
function returnOnPayment(operation: { id: string; status: string; lastErrorMessage: string | null } | null) {
  mocks.operationFindFirst.mockImplementation(async ({ where }: { where: { queueType?: string } }) =>
    where.queueType === "APPLIED_CREDIT_CASH_RETURN" ? operation : null,
  );
}

const clearingNote = () =>
  createXeroCreditNoteForModification({ bookingId: "b1", refundAmountCents: 9_000, clearsUnpaidInvoice: true, syncOperation: claim, format: CLUB_FORMAT_TEST });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.bookingFindUnique.mockResolvedValue({ id: "b1", payment: { id: "pay_1", xeroInvoiceId: "inv_1" }, member: null, organisation: null });
});

describe("a clearing note behind an overpayment return (#5204)", () => {
  it.each(["PENDING", "RUNNING"])("waits while the return is %s, without failing the note", async (status) => {
    returnOnPayment({ id: "op_return", status, lastErrorMessage: null });

    const waited = await clearingNote().catch((error: unknown) => error);

    expect(waited).toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    expect(needsOperatorXeroRetry(waited as InstanceType<typeof XeroAppliedCreditOperationBusyError>)).toBe(false);
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it.each(["FAILED", "PARTIAL"])("fails, held, on every attempt while the return is %s, naming it and its reason", async (status) => {
    returnOnPayment({ id: "op_return", status, lastErrorMessage: PERIOD_LOCKED });

    for (let attempt = 1; attempt <= 3; attempt++) {
      const held = await clearingNote().catch((error: unknown) => error);
      expect(held).not.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
      expect((held as Error).message).toBe(
        `Credit note held: overpayment return op_return is ${status} (${PERIOD_LOCKED}). Retry that Xero operation once finance has resolved it, then retry this note.`,
      );
      expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(attempt);
    }
    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it("goes on to Xero once no return is unfinished", async () => {
    returnOnPayment(null);

    await expect(clearingNote()).rejects.toThrow("reached Xero");
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });
});
