import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ deduction: vi.fn(), grant: vi.fn(), receipt: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-admin-credit-deduction-correction", () => ({ completeAdminCreditDeductionCorrection: mocks.deduction }));
vi.mock("@/lib/xero-admin-grant-credit-note", () => ({ createAdminGrantCreditNote: mocks.grant }));
vi.mock("@/lib/xero-own-money-overpayment", () => ({ createOwnMoneyOverpayment: mocks.receipt }));

import { isAdminCreditQueuePayload, runAdminCreditQueueOperation } from "@/lib/xero-admin-credit-outbox";
import { resolvePrecheckRefusal } from "@/lib/xero-operation-resolve-guards";

const claim = { id: "operation", startedAt: new Date("2026-07-01T00:00:00.000Z") };
beforeEach(() => vi.resetAllMocks());

describe("the outbox's one admin-credit branch (#4431, #5241)", () => {
  it("takes a grant note and a deduction correction, and nothing else", () => {
    expect(isAdminCreditQueuePayload({ queueType: "ADMIN_GRANT_CREDIT_NOTE" })).toBe(true);
    expect(isAdminCreditQueuePayload({ queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION" })).toBe(true);
    expect(isAdminCreditQueuePayload({ queueType: "OWN_MONEY_OVERPAYMENT" })).toBe(true); // #5527
    expect(isAdminCreditQueuePayload({ queueType: "BOOKING_INVOICE" })).toBe(false);
    expect(isAdminCreditQueuePayload(null)).toBe(false);
  });

  it("sends a deduction to its correction and a grant to its note", async () => {
    const deduction = { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION" as const, correctionId: "c1" };
    await runAdminCreditQueueOperation(claim, deduction);
    expect(mocks.deduction).toHaveBeenCalledWith({ syncOperation: claim, payload: deduction });
    expect(mocks.grant).not.toHaveBeenCalled();

    const grant = { queueType: "ADMIN_GRANT_CREDIT_NOTE", memberCreditId: "credit" } as unknown as Parameters<typeof runAdminCreditQueueOperation>[1];
    await runAdminCreditQueueOperation(claim, grant);
    expect(mocks.grant).toHaveBeenCalledWith({ syncOperation: claim, payload: grant });
    expect(mocks.deduction).toHaveBeenCalledTimes(1);

    // #5527: a member's own money goes to its receipt, never to a note.
    const receipt = { queueType: "OWN_MONEY_OVERPAYMENT", memberCreditId: "credit" } as unknown as Parameters<typeof runAdminCreditQueueOperation>[1];
    await runAdminCreditQueueOperation(claim, receipt);
    expect(mocks.receipt).toHaveBeenCalledWith({ syncOperation: claim, payload: receipt });
    expect(mocks.grant).toHaveBeenCalledTimes(1);
  });
});

describe("a member's own money receipt is never marked resolved in Xero (#5527)", () => {
  it("refuses the mark, naming retry and never a second receipt", async () => {
    await expect(resolvePrecheckRefusal({
      id: "operation", status: "PARTIAL", startedAt: null, queueType: "OWN_MONEY_OVERPAYMENT", requestPayload: {},
      correlationKey: null, entityType: "BANK_TRANSACTION", operationType: "CREATE", lastErrorCode: null, manuallyResolvedAt: null, xeroObjectId: null, localModel: "MemberCredit",
    })).resolves.toBe(
      "A receipt for a member’s own money cannot be marked resolved. Retry after fixing it in Xero. If no live receipt remains, record the receipt again here, or withdraw wholly unspent credit for money that never arrived. Never create a second receipt by hand.",
    );
  });
});

describe("an age-group change's credit Xero never answered for (ALP-1270)", () => {
  it("MUTATION: is not marked resolved where it failed so before the ending had a code, but is where Xero refused it", async () => {
    const credit = (statusCode: number) => resolvePrecheckRefusal({
      id: "operation", status: "FAILED", startedAt: null, queueType: "MEMBER_SUBSCRIPTION_AGE_UP_CREDIT", requestPayload: { creditNotes: [{}] }, responsePayload: { response: { statusCode, body: {} } },
      correlationKey: null, entityType: "CREDIT_NOTE", operationType: "CREATE", lastErrorCode: String(statusCode), manuallyResolvedAt: null, xeroObjectId: null, localModel: "MemberSubscriptionAgeUpAdjustment",
    });
    await expect(credit(503)).resolves.toContain("Press Retry in background instead");
    await expect(credit(400)).resolves.toBeNull();
  });
});

describe("a deduction correction is never marked resolved in Xero (#5241)", () => {
  it("refuses the mark whatever the row's status, naming retry or cancel", async () => {
    for (const status of ["FAILED", "PARTIAL", "RUNNING"]) {
      await expect(resolvePrecheckRefusal({
        id: "operation", status, startedAt: null, queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", requestPayload: {},
        correlationKey: null, entityType: "CREDIT_NOTE", operationType: "UPDATE", lastErrorCode: null, manuallyResolvedAt: null, xeroObjectId: null, localModel: "AdminCreditDeductionCorrection",
      })).resolves.toMatch(/cannot be marked resolved.*Retry it, or cancel/);
    }
  });
});
