/**
 * #5527 (lane decision of 5 Dec 2026 on the issue): an officer with finance
 * edit access can record a failed own-money receipt again, or withdraw its
 * credit while none of it is used. These tests run the recovery against an
 * in-memory store (`support/own-money-receipt-store.ts`) and assert what it
 * writes and what it refuses. The Xero check and the worker that sends the
 * next receipt are stand-ins: their own behaviour is proved in
 * `xero-own-money-overpayment.test.ts` and the realdb suites.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, OWN_MONEY_RECEIPT_AUDIT_ACTION } from "@/lib/admin-credit-grant-account";
import {
  buildOwnMoneyOverpaymentPayload,
  ownMoneyOverpaymentReference,
  OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE,
  OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE,
  type OwnMoneyOverpaymentPayload,
} from "@/lib/own-money-overpayment-payload";
import { ownMoneyReceiptKey } from "@/lib/own-money-receipt";
import { createOwnMoneyReceiptStore, type OwnMoneyReceiptTables } from "./support/own-money-receipt-store";

type Store = ReturnType<typeof createOwnMoneyReceiptStore>;
const mocks = vi.hoisted(() => ({
  client: null as unknown as Record<string, unknown>,
  events: [] as string[],
  lock: vi.fn(),
  assertNoLive: vi.fn(),
  send: vi.fn(),
  fail: vi.fn(),
  freeLots: vi.fn(),
  toDraw: vi.fn(),
  reverseGrant: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_target, key) => mocks.client[key as string] }) }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lock }));
// #4517 (M5c): the withdrawal's journal reversal; the door itself is proved in `member-money-credit-doors.test.ts`.
vi.mock("@/lib/member-money/doors", () => ({
  postMemberCreditGrantReversal: mocks.reverseGrant,
  resolveBookingMoneyPostingContext: async () => ({ journal: "context" }),
}));
vi.mock("@/lib/xero-own-money-overpayment", () => ({ assertNoLiveOwnMoneyReceipts: mocks.assertNoLive, createOwnMoneyOverpayment: mocks.send }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), failXeroSyncOperation: mocks.fail }));
vi.mock("@/lib/xero-applied-credit-lots", () => ({ loadFreeCreditLots: mocks.freeLots }));
vi.mock("@/lib/xero-credit-note-spent-outside-flag", () => ({ engineDrawCentsByMember: mocks.toDraw }));

import { recoverOwnMoneyReceipt } from "@/lib/own-money-receipt-recovery";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const FAILED_AT = new Date("2026-06-30T21:00:00.000Z");
const ROW_UPDATED_AT = new Date("2026-06-30T21:00:05.000Z");
const PREVIOUS_RUN = new Date("2026-06-30T20:59:00.000Z");
const REASON = "Treasurer removed the receipt: the transfer bounced";

const payloadOf = (receiptGeneration?: number) => buildOwnMoneyOverpaymentPayload({
  memberCreditId: "lot", amountCents: 30_000, receiptAccount: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091",
  receivedOn: "2026-06-30", approvedContactId: "contact-1", ...(receiptGeneration === undefined ? {} : { receiptGeneration }),
});

function operationRow(payload: OwnMoneyOverpaymentPayload, changes: Record<string, unknown> = {}) {
  const key = ownMoneyReceiptKey(payload);
  return {
    id: "receipt-op", queueType: payload.queueType, localModel: "MemberCredit", localId: payload.memberCreditId,
    status: "FAILED", updatedAt: ROW_UPDATED_AT, startedAt: PREVIOUS_RUN, completedAt: FAILED_AT,
    lastErrorCode: "XERO_VALIDATION", lastErrorMessage: "The receipt with the reference was removed in Xero.",
    requestPayload: payload, idempotencyKey: key, correlationKey: key, replayable: false,
    ...changes,
  };
}

function seed(payload = payloadOf(), operation: Record<string, unknown> = {}): Partial<OwnMoneyReceiptTables> {
  return {
    xeroSyncOperation: [operationRow(payload, operation)],
    memberCredit: [{ id: "lot", memberId: "member", amountCents: 30_000, xeroCashCreditId: null, outsideSpendConvergedAt: null, approvalRequestId: "request" }],
    xeroObjectLink: [
      { id: "bank-link", localModel: "MemberCredit", localId: "lot", role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, xeroObjectId: "bank-1", active: true },
      { id: "overpayment-link", localModel: "MemberCredit", localId: "lot", role: OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, xeroObjectId: "overpayment-1", active: true },
      { id: "other-lot-link", localModel: "MemberCredit", localId: "other-lot", role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, xeroObjectId: "bank-9", active: true },
    ],
    xeroCashCredit: [
      { id: "cash-row", xeroDocumentId: "overpayment-1", appReceiptMemberCreditId: "lot", xeroBankTransactionId: "bank-1" },
      { id: "other-cash-row", xeroDocumentId: "overpayment-9", appReceiptMemberCreditId: "other-lot", xeroBankTransactionId: "bank-9" },
    ],
  };
}

/** A free lot as the allocation engine reads it, with only the fields the recovery compares. */
const freeLot = (memberCreditId: string, remainingCents: number) => ({ memberCreditId, remainingCents, xeroCreditNoteId: null, creditType: "ADMIN_ADJUSTMENT" });

let store: Store;
function install(tables: Partial<OwnMoneyReceiptTables>) {
  store = createOwnMoneyReceiptStore(tables);
  mocks.client = store.client as unknown as Record<string, unknown>;
}
const operation = () => store.tables.xeroSyncOperation.find((row) => row.id === "receipt-op")!;
const lot = () => store.tables.memberCredit.find((row) => row.id === "lot")!;
/** Another transaction commits a change to one row: it stays whatever this recovery rolls back. */
const elsewhere = (model: "xeroSyncOperation" | "memberCredit", id: string, changes: Record<string, unknown>) =>
  store.committedElsewhere((state) => { Object.assign(state[model].find((row) => row.id === id)!, changes); });
const recover = (action: "record-again" | "withdraw") => recoverOwnMoneyReceipt({ operationId: "receipt-op", adminId: "officer", action, reason: REASON });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  install(seed());
  mocks.lock.mockImplementation(async (memberId: string) => { mocks.events.push(`lock ${memberId}`); });
  mocks.assertNoLive.mockImplementation(async () => { mocks.events.push("check Xero"); });
  mocks.send.mockImplementation(async () => { mocks.events.push("send receipt"); });
  mocks.freeLots.mockImplementation(async () => new Map([["member", { lots: [freeLot("lot", 30_000)], writtenDownByNote: new Map() }]]));
  mocks.toDraw.mockImplementation(async () => new Map([["member", 0]]));
});

describe("record the receipt again", () => {
  it("bumps the receipt to generation 2 with a new key, retires the old receipt's links, and sends it under the claim it took", async () => {
    await recover("record-again");

    const next = payloadOf(2);
    expect(operation()).toMatchObject({
      status: "RUNNING", startedAt: NOW, completedAt: null, lastErrorCode: null, lastErrorMessage: null,
      requestPayload: next, idempotencyKey: ownMoneyReceiptKey(next), correlationKey: ownMoneyReceiptKey(next), replayable: true,
    });
    expect(ownMoneyReceiptKey(next)).not.toBe(ownMoneyReceiptKey(payloadOf()));
    // The lot keeps every cent: recording again changes no credit.
    expect(lot()).toMatchObject({ amountCents: 30_000, outsideSpendConvergedAt: null, approvalRequestId: "request" });
    expect(store.tables.memberCredit).toHaveLength(1);
    // Only this lot's receipt is retired, in the app and on the snapshot row.
    expect(store.tables.xeroObjectLink.map((link) => [link.id, link.active])).toEqual([["bank-link", false], ["overpayment-link", false], ["other-lot-link", true]]);
    expect(store.tables.xeroCashCredit.map((row) => [row.id, row.appReceiptMemberCreditId, row.xeroBankTransactionId]))
      .toEqual([["cash-row", null, null], ["other-cash-row", "other-lot", "bank-9"]]);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ syncOperation: { id: "receipt-op", startedAt: NOW }, payload: next });
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("claims under the member's ledger key, checks Xero outside any transaction, and writes under the key again before sending", async () => {
    // The order alone cannot tell a Xero call made between the two transactions from
    // one made at the end of the first: the open-transaction count can.
    const openAt: Record<string, number> = {};
    mocks.assertNoLive.mockImplementation(async () => { mocks.events.push("check Xero"); openAt.check = store.openTransactions(); });
    mocks.send.mockImplementation(async () => { mocks.events.push("send receipt"); openAt.send = store.openTransactions(); });
    await recover("record-again");
    expect(mocks.events).toEqual(["lock member", "check Xero", "lock member", "send receipt"]);
    expect(openAt).toEqual({ check: 0, send: 0 });
    expect(mocks.assertNoLive).toHaveBeenCalledExactlyOnceWith(payloadOf());
  });

  it("writes one audit row naming the officer, the member, the reason and both references", async () => {
    await recover("record-again");
    expect(store.tables.auditLog).toHaveLength(1);
    expect(store.tables.auditLog[0]).toMatchObject({
      action: OWN_MONEY_RECEIPT_AUDIT_ACTION["record-again"], category: "payment", entityType: "MemberCredit", entityId: "lot",
      memberId: "officer", targetId: "member", details: REASON,
      metadata: { operationId: "receipt-op", approvalRequestId: "request", memberCreditId: "lot",
        previousReference: ownMoneyOverpaymentReference("lot"), nextReference: ownMoneyOverpaymentReference("lot", 2) },
    });
    expect(OWN_MONEY_RECEIPT_AUDIT_ACTION["record-again"]).toBe("member.credit.receipt.record_again");
  });

  it("moves a second-generation receipt to generation 3 and checks Xero up to generation 2", async () => {
    install(seed(payloadOf(2), { status: "PARTIAL" }));
    await recover("record-again");
    expect(operation()).toMatchObject({ requestPayload: payloadOf(3), idempotencyKey: ownMoneyReceiptKey(payloadOf(3)) });
    expect(mocks.assertNoLive).toHaveBeenCalledWith(payloadOf(2));
    expect(store.tables.auditLog[0]!.metadata).toMatchObject({ previousReference: "App credit lot v2", nextReference: "App credit lot v3" });
    expect(mocks.send).toHaveBeenCalledWith({ syncOperation: { id: "receipt-op", startedAt: NOW }, payload: payloadOf(3) });
  });

  it("keeps the new generation and fails the operation under its claim when the next receipt cannot be sent", async () => {
    const refusal = new Error("Xero is down");
    mocks.send.mockRejectedValue(refusal);
    await expect(recover("record-again")).rejects.toBe(refusal);
    expect(mocks.fail).toHaveBeenCalledExactlyOnceWith({ id: "receipt-op", startedAt: NOW }, refusal);
    // What committed stays: the retry sends generation 2 under its own key, never generation 1 again.
    expect(operation()).toMatchObject({ requestPayload: payloadOf(2), idempotencyKey: ownMoneyReceiptKey(payloadOf(2)) });
    expect(store.tables.auditLog).toHaveLength(1);
  });
});

describe("withdraw this credit", () => {
  it("removes the whole credit with a negative row carrying the fixed wording, never the officer's reason", async () => {
    await recover("withdraw");

    const written = store.tables.memberCredit.filter((row) => row.id !== "lot");
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      memberId: "member", amountCents: -30_000, type: "ADMIN_ADJUSTMENT", approvedById: "officer",
      description: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, outsideSpendConvergedAt: NOW,
    });
    // #4517 (M5c): the lot's grant is reversed in the journal, recorded against this withdrawal row.
    expect(mocks.reverseGrant).toHaveBeenCalledWith(expect.anything(), { journal: "context" }, expect.objectContaining({
      memberCreditId: "lot", origin: "OFFICER", withdrawnBy: { memberId: "member", rowId: written[0]!.id },
    }));
    // The member reads this line on their credit history.
    expect(OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION).toBe("Own-money credit withdrawn: the money did not arrive.");
    expect(String(written[0]!.description)).not.toContain("bounced");
  });

  it("retires the lot and cancels the receipt operation so no retry can send it", async () => {
    await recover("withdraw");
    expect(lot()).toMatchObject({ amountCents: 30_000, outsideSpendConvergedAt: NOW, approvalRequestId: null, xeroCashCreditId: null });
    expect(operation()).toMatchObject({
      status: "CANCELLED", completedAt: NOW, replayable: false, lastErrorMessage: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION,
      // The withdrawn receipt keeps its request: nothing is queued under a new key.
      requestPayload: payloadOf(), idempotencyKey: ownMoneyReceiptKey(payloadOf()),
    });
    expect(store.tables.xeroObjectLink.filter((link) => link.localId === "lot").every((link) => link.active === false)).toBe(true);
    expect(store.tables.xeroCashCredit[0]).toMatchObject({ appReceiptMemberCreditId: null, xeroBankTransactionId: null });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("audits the withdrawal with the officer's reason and no next reference", async () => {
    await recover("withdraw");
    expect(store.tables.auditLog).toHaveLength(1);
    const row = store.tables.auditLog[0]!;
    expect(row).toMatchObject({ action: OWN_MONEY_RECEIPT_AUDIT_ACTION.withdraw, details: REASON, memberId: "officer", targetId: "member",
      metadata: { approvalRequestId: "request", previousReference: ownMoneyOverpaymentReference("lot") } });
    expect(row.metadata).not.toHaveProperty("nextReference");
  });

  it("allows the withdrawal when an older lot covers everything the engine will still draw", async () => {
    mocks.freeLots.mockResolvedValue(new Map([["member", { lots: [freeLot("older", 10_000), freeLot("lot", 30_000)], writtenDownByNote: new Map() }]]));
    mocks.toDraw.mockResolvedValue(new Map([["member", 10_000]]));
    await recover("withdraw");
    expect(operation().status).toBe("CANCELLED");
    expect(store.tables.memberCredit.some((row) => row.amountCents === -30_000)).toBe(true);
  });

  it.each([
    ["a booking has already drawn part of it", [freeLot("lot", 25_000)], 0],
    ["the engine will still draw from it for a booking no slice covers yet", [freeLot("lot", 30_000)], 500],
    ["the engine no longer lists it as free", [], 0],
  ] as const)("refuses when %s, and puts everything back", async (_case, lots, draw) => {
    mocks.freeLots.mockResolvedValue(new Map([["member", { lots: [...lots], writtenDownByNote: new Map() }]]));
    mocks.toDraw.mockResolvedValue(new Map([["member", draw]]));
    const before = structuredClone(store.tables);
    await expect(recover("withdraw")).rejects.toThrow(
      "This credit has been spent in part. Finance must cancel or correct the booking and restore its credit before withdrawing it.",
    );
    // The claim is undone, so the row is again what finance saw: FAILED, with its own error.
    expect(store.tables).toEqual(before);
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("treats a member the engine has no lots or draw for as nothing free", async () => {
    mocks.freeLots.mockResolvedValue(new Map());
    mocks.toDraw.mockResolvedValue(new Map());
    await expect(recover("withdraw")).rejects.toThrow(/spent in part/);
    expect(operation()).toMatchObject({ status: "FAILED", startedAt: PREVIOUS_RUN });
  });

  it("writes nothing when a merge moves the lot between the spend check and its claim", async () => {
    const before = structuredClone(store.tables);
    mocks.toDraw.mockImplementation(async () => {
      elsewhere("memberCredit", "lot", { memberId: "merged-into" });
      return new Map([["member", 0]]);
    });
    await expect(recover("withdraw")).rejects.toThrow("This credit changed while Xero was checked. Reload the page.");
    // The lot's move is the other writer's, and stays; everything this recovery wrote is undone.
    expect(store.tables).toEqual({ ...before, memberCredit: [{ ...before.memberCredit[0], memberId: "merged-into" }] });
  });
});

describe("refusals before anything is written", () => {
  it.each<[string, Partial<OwnMoneyReceiptTables>]>([
    ["no such operation", { xeroSyncOperation: [] }],
    ["another queue's operation", { xeroSyncOperation: [operationRow(payloadOf(), { queueType: "ADMIN_GRANT_CREDIT_NOTE" })] }],
    ["an unreadable request", { xeroSyncOperation: [operationRow(payloadOf(), { requestPayload: { queueType: "OWN_MONEY_OVERPAYMENT" } })] }],
    ["an operation on another model", { xeroSyncOperation: [operationRow(payloadOf(), { localModel: "Booking" })] }],
    ["an operation for another lot", { xeroSyncOperation: [operationRow(payloadOf(), { localId: "other-lot" })] }],
  ])("does not recognise %s", async (_case, tables) => {
    install({ ...seed(), ...tables });
    const before = structuredClone(store.tables);
    await expect(recover("withdraw")).rejects.toThrow("Own-money receipt operation not found.");
    expect(store.tables).toEqual(before);
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "RUNNING", "SUCCEEDED", "CANCELLED"])("only repairs a failed or partial receipt, not a %s one", async (status) => {
    install(seed(payloadOf(), { status }));
    const before = structuredClone(store.tables);
    await expect(recover("record-again")).rejects.toThrow("Only failed or partial receipts can be repaired.");
    expect(store.tables).toEqual(before);
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it("refuses a receipt whose credit row is gone", async () => {
    install({ ...seed(), memberCredit: [] });
    await expect(recover("withdraw")).rejects.toThrow("The receipt's credit was not found.");
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it.each([
    ["already has its receipt", { xeroCashCreditId: "cash-row" }],
    ["was already withdrawn", { outsideSpendConvergedAt: FAILED_AT }],
  ] as const)("refuses a credit that %s, leaving the operation as finance saw it", async (_case, changes) => {
    install({ ...seed(), memberCredit: [{ ...seed().memberCredit![0], ...changes }] });
    const before = structuredClone(store.tables);
    await expect(recover("record-again")).rejects.toThrow("This credit moved, was withdrawn or already has its receipt. Reload the page.");
    expect(store.tables).toEqual(before);
    expect(mocks.assertNoLive).not.toHaveBeenCalled();
  });

  it("refuses a credit a merge moved to another member before the ledger key was taken", async () => {
    mocks.lock.mockImplementationOnce(async () => { elsewhere("memberCredit", "lot", { memberId: "merged-into" }); });
    await expect(recover("record-again")).rejects.toThrow(/This credit moved/);
    expect(operation()).toMatchObject({ status: "FAILED", startedAt: PREVIOUS_RUN });
  });

  it("loses the claim to a retry that took the row first, and runs no Xero check or write", async () => {
    // Another officer's Retry claims the row while this one waits for the ledger key.
    mocks.lock.mockImplementationOnce(async () => { elsewhere("xeroSyncOperation", "receipt-op", { status: "PENDING", updatedAt: NOW }); });
    await expect(recover("record-again")).rejects.toThrow("This receipt changed or a retry is running. Reload the page.");
    expect(operation()).toMatchObject({ status: "PENDING", startedAt: PREVIOUS_RUN, requestPayload: payloadOf() });
    expect(mocks.assertNoLive).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(store.tables.auditLog).toHaveLength(0);
  });
});

describe("a refusal after the claim puts the operation back", () => {
  it.each(["FAILED", "PARTIAL"])("restores a %s receipt exactly when Xero still holds a live receipt", async (status) => {
    install(seed(payloadOf(), { status }));
    const before = structuredClone(store.tables);
    const refusal = new Error("Xero still holds a live receipt with the reference \"App credit lot\".");
    mocks.assertNoLive.mockRejectedValue(refusal);

    await expect(recover("withdraw")).rejects.toBe(refusal);

    // Its status, times and error are what finance needs, so all come back as they were.
    expect(store.tables).toEqual(before);
    expect(mocks.events).toEqual(["lock member"]);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("refuses, and restores, when the receipt was stamped while Xero was checked", async () => {
    mocks.assertNoLive.mockImplementation(async () => { elsewhere("memberCredit", "lot", { xeroCashCreditId: "cash-row" }); });
    await expect(recover("record-again")).rejects.toThrow("This credit changed while Xero was checked. Reload the page.");
    expect(operation()).toMatchObject({ status: "FAILED", startedAt: PREVIOUS_RUN, completedAt: FAILED_AT,
      lastErrorCode: "XERO_VALIDATION", requestPayload: payloadOf() });
    expect(store.tables.xeroObjectLink.every((link) => link.active)).toBe(true);
    expect(store.tables.auditLog).toHaveLength(0);
  });

  it("writes nothing, and leaves the row to the run that took it, when the claim is lost during the Xero check", async () => {
    const stale = new Date("2026-07-01T00:05:00.000Z");
    mocks.assertNoLive.mockImplementation(async () => { elsewhere("xeroSyncOperation", "receipt-op", { status: "RUNNING", startedAt: stale }); });
    await expect(recover("withdraw")).rejects.toThrow("The receipt claim changed. Reload the page.");
    // The lot's claim inside the transaction is undone with it.
    expect(lot()).toMatchObject({ outsideSpendConvergedAt: null, approvalRequestId: "request" });
    expect(store.tables.memberCredit).toHaveLength(1);
    // The restore is guarded by this run's claim, so the other run's row is untouched.
    expect(operation()).toMatchObject({ status: "RUNNING", startedAt: stale });
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("fails the operation under its claim when the restore itself cannot be written", async () => {
    const refusal = new Error("Xero check failed");
    mocks.assertNoLive.mockRejectedValue(refusal);
    const updateMany = store.client.xeroSyncOperation.updateMany;
    let writes = 0;
    store.client.xeroSyncOperation.updateMany = async (args) => {
      writes += 1;
      if (writes === 2) throw new Error("connection lost");
      return updateMany(args);
    };
    await expect(recover("withdraw")).rejects.toBe(refusal);
    expect(mocks.fail).toHaveBeenCalledExactlyOnceWith({ id: "receipt-op", startedAt: NOW }, refusal);
  });
});
