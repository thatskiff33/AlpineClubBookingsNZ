import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { assertPlannedLotsHaveReceipts } from "@/lib/own-money-receipt";
import { ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE } from "@/lib/xero-operation-error-codes";

// #5527: a booking's credit allocation never spends a lot still waiting for its Xero receipt as unbacked credit.
type Row = Record<string, unknown>;
const lot = (id: string, receiptAccount: string | null, xeroCashCreditId: string | null = null): Row => ({
  id, amountCents: 2_500, xeroCashCreditId, approvalRequest: receiptAccount ? { ownMoneyReceiptAccount: receiptAccount } : null,
});
function db(lots: Row[], operations: Row[] = []) {
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  return {
    memberCredit: { findMany: async ({ where }: { where: unknown }) => pick(lots, where) },
    xeroSyncOperation: { findFirst: async ({ where }: { where: unknown }) => pick(operations, where)[0] ?? null },
  } as unknown as Prisma.TransactionClient;
}
const operation = (localId: string, status: string): Row => ({ localModel: "MemberCredit", localId, queueType: "OWN_MONEY_OVERPAYMENT", status });

describe("assertPlannedLotsHaveReceipts", () => {
  it("lets a plan through that spends no waiting lot: a goodwill grant, or a receipt already stamped", async () => {
    const lots = [lot("goodwill", null), lot("stamped", "MEMBER_RECEIPTS_BANK", "cash-row")];
    await expect(assertPlannedLotsHaveReceipts(db(lots), [{ memberCreditId: "goodwill" }, { memberCreditId: "stamped" }])).resolves.toBeUndefined();
  });

  it("sends the booking back to wait, unspaced, while the receipt is queued", async () => {
    const error = await assertPlannedLotsHaveReceipts(db([lot("waiting", "STRIPE_BANK")], [operation("waiting", "PENDING")]), [{ memberCreditId: "waiting" }]).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "XeroAppliedCreditOperationBusyError", waitCode: null });
  });

  it("spaces the booking's retries out, never minting a note, once the receipt needs finance", async () => {
    for (const status of ["FAILED", "PARTIAL", "CANCELLED"]) {
      const error = await assertPlannedLotsHaveReceipts(db([lot("stuck", "MEMBER_RECEIPTS_BANK")], [operation("stuck", status)]), [{ memberCreditId: "stuck" }]).catch((e: unknown) => e);
      expect(error).toMatchObject({ waitCode: ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE, fenceStatus: status });
      expect((error as Error).message).toMatch(/Retry the member's own money receipt/);
    }
  });
});
