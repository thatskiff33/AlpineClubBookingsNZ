/**
 * An opening-credit reversal (a negative adjustment) never writes down credit
 * that already has a Xero note or is waiting for one, and (#5527) never credit
 * of a member's own money still waiting for its Xero receipt: the note or the
 * receipt would stay at its full amount. The free lots are the allocation
 * engine's (a stand-in here); the queued operations and the receipt lots are
 * read through the shared `where` evaluator, as PostgreSQL would answer them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { NOTED_CREDIT_DEDUCTION_MESSAGE, OWN_MONEY_RECEIPT_PENDING_MESSAGE } from "@/lib/admin-credit-grant-account";
import { XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE } from "@/lib/admin-grant-credit-note-payload";
import { matchesWhere } from "./support/prisma-where";

const mocks = vi.hoisted(() => ({ freeLots: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-applied-credit-lots", () => ({ loadFreeCreditLots: mocks.freeLots }));

import { assertDeductionLeavesNotedCreditUntouched } from "@/lib/admin-grant-credit-note";

type Row = Record<string, unknown>;
const freeLot = (memberCreditId: string, xeroCreditNoteId: string | null = null) =>
  ({ memberCreditId, xeroCreditNoteId, remainingCents: 2_500, creditType: "ADMIN_ADJUSTMENT" });
const creditRow = (id: string, receiptAccount: string | null, xeroCashCreditId: string | null = null): Row =>
  ({ id, amountCents: 2_500, xeroCashCreditId, approvalRequest: receiptAccount ? { ownMoneyReceiptAccount: receiptAccount } : null });
const grantNote = (localId: string, status: string): Row =>
  ({ id: `note-${localId}`, localModel: "MemberCredit", localId, queueType: XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE, status });

function db(credits: Row[] = [], operations: Row[] = []) {
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  return {
    memberCredit: { findMany: vi.fn(async ({ where }: { where: unknown }) => pick(credits, where)) },
    xeroSyncOperation: { findMany: vi.fn(async ({ where }: { where: unknown }) => pick(operations, where)) },
  } as unknown as Prisma.TransactionClient;
}
const withFree = (...lots: ReturnType<typeof freeLot>[]) =>
  mocks.freeLots.mockResolvedValue(new Map([["member", { lots, writtenDownByNote: new Map() }]]));

beforeEach(() => {
  mocks.freeLots.mockReset();
  withFree();
});

describe("assertDeductionLeavesNotedCreditUntouched", () => {
  it("asks nothing of a grant, which writes nothing down", async () => {
    await expect(assertDeductionLeavesNotedCreditUntouched("member", 2_500, db())).resolves.toBeUndefined();
    await expect(assertDeductionLeavesNotedCreditUntouched("member", 0, db())).resolves.toBeUndefined();
    expect(mocks.freeLots).not.toHaveBeenCalled();
  });

  it("lets a reversal through for a member with no free credit", async () => {
    const tx = db();
    mocks.freeLots.mockResolvedValue(new Map());
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, tx)).resolves.toBeUndefined();
    expect(mocks.freeLots).toHaveBeenCalledWith(tx, ["member"]);
    expect(tx.xeroSyncOperation.findMany).not.toHaveBeenCalled();
  });

  it("refuses while a free lot already has a Xero credit note", async () => {
    withFree(freeLot("plain"), freeLot("noted", "cn-1"));
    const tx = db();
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, tx)).rejects.toThrow(NOTED_CREDIT_DEDUCTION_MESSAGE);
    expect(tx.xeroSyncOperation.findMany).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "RUNNING", "FAILED", "PARTIAL", "SUCCEEDED"])("refuses while a free lot's grant note is %s", async (status) => {
    withFree(freeLot("granted"));
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, db([creditRow("granted", null)], [grantNote("granted", status)])))
      .rejects.toThrow(NOTED_CREDIT_DEDUCTION_MESSAGE);
  });

  it("does not count a cancelled grant note, nor another lot's note", async () => {
    withFree(freeLot("granted"));
    const operations = [grantNote("granted", "CANCELLED"), grantNote("other-lot", "PENDING")];
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, db([creditRow("granted", null)], operations))).resolves.toBeUndefined();
  });

  it("refuses while a free lot of the member's own money waits for its Xero receipt (#5527)", async () => {
    withFree(freeLot("goodwill"), freeLot("waiting"));
    const credits = [creditRow("goodwill", null), creditRow("waiting", "MEMBER_RECEIPTS_BANK")];
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, db(credits))).rejects.toThrow(OWN_MONEY_RECEIPT_PENDING_MESSAGE);
  });

  it("lets the reversal through once that receipt is recorded", async () => {
    withFree(freeLot("goodwill"), freeLot("recorded"));
    const credits = [creditRow("goodwill", null), creditRow("recorded", "STRIPE_BANK", "cash-row")];
    await expect(assertDeductionLeavesNotedCreditUntouched("member", -2_500, db(credits))).resolves.toBeUndefined();
  });
});
