import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";

const mocks = vi.hoisted(() => ({ startOperation: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), startXeroSyncOperation: mocks.startOperation }));

import {
  assertNoIdenticalPendingReceiptRequest,
  assertNoPendingReceiptLots,
  assertPlannedLotsHaveReceipts,
  enqueueOwnMoneyOverpayment,
  ownMoneyReceiptKey,
  ownMoneyReceiptStatuses,
  pendingReceiptLotIds,
} from "@/lib/own-money-receipt";
import { OWN_MONEY_RECEIPT_PENDING_MESSAGE, OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE } from "@/lib/admin-credit-grant-account";
import { buildOwnMoneyOverpaymentPayload } from "@/lib/own-money-overpayment-payload";
import { ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE } from "@/lib/xero-operation-error-codes";

// #5527: a booking's credit allocation never spends a lot still waiting for its Xero receipt as unbacked credit.
type Row = Record<string, unknown>;
const lot = (id: string, receiptAccount: string | null, xeroCashCreditId: string | null = null): Row => ({
  id, amountCents: 2_500, xeroCashCreditId, approvalRequest: receiptAccount ? { ownMoneyReceiptAccount: receiptAccount } : null,
});
function db(lots: Row[], operations: Row[] = []) {
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  return {
    memberCredit: { findMany: vi.fn(async ({ where }: { where: unknown }) => pick(lots, where)) },
    xeroSyncOperation: {
      findFirst: async ({ where }: { where: unknown }) => pick(operations, where)[0] ?? null,
      findMany: vi.fn(async ({ where }: { where: unknown }) => pick(operations, where)),
    },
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
    for (const status of ["FAILED", "PARTIAL"]) {
      const error = await assertPlannedLotsHaveReceipts(db([lot("stuck", "MEMBER_RECEIPTS_BANK")], [operation("stuck", status)]), [{ memberCreditId: "stuck" }]).catch((e: unknown) => e);
      expect(error).toMatchObject({ waitCode: ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE, fenceStatus: status });
      expect((error as Error).message).toMatch(/Retry the member's own money receipt/);
    }
  });
});

describe("ownMoneyReceiptStatuses: where each receipt lot stands, for the officer screens", () => {
  it("reads a stamped lot as recorded, a queued or running one as waiting, and a failed or partial one as needing finance", async () => {
    const lots = [lot("stamped", "MEMBER_RECEIPTS_BANK", "cash-row"), lot("queued", "MEMBER_RECEIPTS_BANK"), lot("running", "STRIPE_BANK"),
      lot("failed", "MEMBER_RECEIPTS_BANK"), lot("partial", "STRIPE_BANK"), lot("not-yet-queued", "MEMBER_RECEIPTS_BANK")];
    const operations = [operation("queued", "PENDING"), operation("running", "RUNNING"), operation("failed", "FAILED"), operation("partial", "PARTIAL")];
    const statuses = await ownMoneyReceiptStatuses(db(lots, operations), lots.map((row) => row.id as string));
    expect(Object.fromEntries(statuses)).toEqual({
      stamped: "RECORDED", queued: "WAITING", running: "WAITING", failed: "NEEDS_FINANCE", partial: "NEEDS_FINANCE", "not-yet-queued": "WAITING",
    });
  });

  it("leaves out lots that are not receipt lots: a goodwill grant and a deduction", async () => {
    const lots = [lot("goodwill", null), { ...lot("deduction", "MEMBER_RECEIPTS_BANK"), amountCents: -2_500 }];
    expect((await ownMoneyReceiptStatuses(db(lots), ["goodwill", "deduction"])).size).toBe(0);
  });

  it("reads another lot's failed receipt as nothing to do with this one", async () => {
    const statuses = await ownMoneyReceiptStatuses(db([lot("mine", "MEMBER_RECEIPTS_BANK")], [operation("someone-else", "FAILED")]), ["mine"]);
    expect(statuses.get("mine")).toBe("WAITING");
  });

  it("asks for no operations when every lot is stamped, and reads nothing for no lots", async () => {
    const stamped = db([lot("stamped", "MEMBER_RECEIPTS_BANK", "cash-row")]);
    expect(Object.fromEntries(await ownMoneyReceiptStatuses(stamped, ["stamped"]))).toEqual({ stamped: "RECORDED" });
    expect(stamped.xeroSyncOperation.findMany).not.toHaveBeenCalled();
    const empty = db([]);
    expect((await ownMoneyReceiptStatuses(empty, [])).size).toBe(0);
    expect(empty.memberCredit.findMany).not.toHaveBeenCalled();
  });
});

describe("a deduction or reversal waits for a pending receipt", () => {
  it("refuses while any of the lots waits for its receipt, with the officer's words", async () => {
    const lots = [lot("goodwill", null), lot("waiting", "MEMBER_RECEIPTS_BANK")];
    await expect(assertNoPendingReceiptLots(db(lots), ["goodwill", "waiting"])).rejects.toThrow(OWN_MONEY_RECEIPT_PENDING_MESSAGE);
    expect(OWN_MONEY_RECEIPT_PENDING_MESSAGE).toBe(
      "This credit's Xero receipt is still being recorded. The member can use the credit now, but finance cannot deduct it until Xero has the receipt.",
    );
  });

  it("lets it through once every receipt lot is stamped", async () => {
    const lots = [lot("goodwill", null), lot("stamped", "STRIPE_BANK", "cash-row")];
    await expect(assertNoPendingReceiptLots(db(lots), ["goodwill", "stamped"])).resolves.toBeUndefined();
  });

  it("lists only the waiting lots among those asked about, and reads nothing for none", async () => {
    const lots = [lot("b-waiting", "STRIPE_BANK"), lot("a-waiting", "MEMBER_RECEIPTS_BANK"), lot("unasked", "MEMBER_RECEIPTS_BANK")];
    // The database orders them by id; this stand-in does not, so only membership is compared.
    expect((await pendingReceiptLotIds(db(lots), ["b-waiting", "a-waiting"])).sort()).toEqual(["a-waiting", "b-waiting"]);
    const none = db(lots);
    expect(await pendingReceiptLotIds(none, [])).toEqual([]);
    expect(none.memberCredit.findMany).not.toHaveBeenCalled();
  });
});

describe("assertNoIdenticalPendingReceiptRequest", () => {
  const request = { id: "new", memberId: "member", amountCents: 30_000, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" as const };
  const pending = (changes: Row = {}): Row => ({ id: "earlier", memberId: "member", amountCents: 30_000, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", status: "PENDING", ...changes });
  const requests = (rows: Row[]) => {
    const findFirst = vi.fn(async ({ where }: { where: unknown }) => rows.find((row) => matchesWhere(row, where as Record<string, unknown>)) ?? null);
    return { adminCreditAdjustmentRequest: { findFirst } } as unknown as Prisma.TransactionClient;
  };

  it("refuses a second request for the same member, cents and account while the first waits", async () => {
    await expect(assertNoIdenticalPendingReceiptRequest(requests([pending()]), request)).rejects.toThrow(
      "A request for the same amount of this member's own money, received in the same account, is already waiting for approval. Approve or reject that one first; if this is different money, ask again once it is decided.",
    );
  });

  it.each([
    ["the first was already decided", { status: "APPROVED" }],
    ["the cents differ", { amountCents: 29_999 }],
    ["the money arrived in another account", { ownMoneyReceiptAccount: "STRIPE_BANK" }],
    ["it is another member's", { memberId: "someone-else" }],
    ["the only match is the request itself", { id: "new" }],
  ] as const)("lets a request through when %s", async (_case, changes) => {
    await expect(assertNoIdenticalPendingReceiptRequest(requests([pending(changes)]), request)).resolves.toBeUndefined();
  });

  it("asks nothing for a request that records no receipt", async () => {
    const tx = requests([pending()]);
    await expect(assertNoIdenticalPendingReceiptRequest(tx, { ...request, ownMoneyReceiptAccount: null })).resolves.toBeUndefined();
    expect(tx.adminCreditAdjustmentRequest.findFirst).not.toHaveBeenCalled();
  });
});

describe("enqueueOwnMoneyOverpayment: the receipt queued in the approval's transaction", () => {
  const approvalTx = (contactId: string | null, timeZone = "Pacific/Auckland") => ({
    member: { findUnique: vi.fn(async () => ({ xeroContactId: contactId })) },
    clubTimeSettings: { findUnique: vi.fn(async () => ({ timeZone })) },
  }) as unknown as Prisma.TransactionClient;
  const approvedLot = { memberCreditId: "lot", memberId: "member", amountCents: 30_000, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" as const };
  const reading = { account: "MEMBER_RECEIPTS_BANK" as const, bankAccountCode: "091" };

  beforeEach(() => mocks.startOperation.mockReset());

  it("freezes the lot, its cents, the account's code, the member's contact and the club's date, under the receipt's key", async () => {
    const tx = approvalTx("contact-1");
    await enqueueOwnMoneyOverpayment(tx, approvedLot, reading);
    const payload = buildOwnMoneyOverpaymentPayload({ memberCreditId: "lot", amountCents: 30_000, receiptAccount: "MEMBER_RECEIPTS_BANK",
      bankAccountCode: "091", receivedOn: "2026-07-01", approvedContactId: "contact-1" });
    expect(mocks.startOperation).toHaveBeenCalledExactlyOnceWith({
      direction: "OUTBOUND", entityType: "BANK_TRANSACTION", operationType: "CREATE", localModel: "MemberCredit", localId: "lot",
      status: "PENDING", idempotencyKey: ownMoneyReceiptKey(payload), correlationKey: ownMoneyReceiptKey(payload), requestPayload: payload, store: tx,
    });
  });

  it("dates the receipt on the club's calendar, not UTC's", async () => {
    // 1 July 00:00 UTC is still 30 June in Honolulu.
    await enqueueOwnMoneyOverpayment(approvalTx(null, "Pacific/Honolulu"), approvedLot, reading);
    expect(mocks.startOperation.mock.calls[0]![0]).toMatchObject({ requestPayload: { receivedOn: "2026-06-30", approvedContactId: null } });
  });

  it("refuses, queuing nothing, when the request's account changed since approval read it", async () => {
    const tx = approvalTx("contact-1");
    await expect(enqueueOwnMoneyOverpayment(tx, { ...approvedLot, ownMoneyReceiptAccount: "STRIPE_BANK" }, reading)).rejects.toThrow(OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE);
    await expect(enqueueOwnMoneyOverpayment(tx, { ...approvedLot, ownMoneyReceiptAccount: null }, reading)).rejects.toThrow(OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE);
    expect(mocks.startOperation).not.toHaveBeenCalled();
  });

  it("keys each generation, cents and bank code apart, so a changed request is never a replay", () => {
    const base = { memberCreditId: "lot", amountCents: 30_000, bankAccountCode: "091" };
    const keys = [ownMoneyReceiptKey(base), ownMoneyReceiptKey({ ...base, receiptGeneration: 2 }), ownMoneyReceiptKey({ ...base, amountCents: 30_001 }), ownMoneyReceiptKey({ ...base, bankAccountCode: "092" })];
    expect(new Set(keys).size).toBe(4);
    expect(ownMoneyReceiptKey({ ...base, receiptGeneration: 1 })).toBe(ownMoneyReceiptKey(base));
  });
});
