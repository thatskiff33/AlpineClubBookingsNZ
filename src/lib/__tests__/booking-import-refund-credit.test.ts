/**
 * Giving a cancelled imported booking's refund as account credit (#5005 child D,
 * owner decision O1; `INV-PAY-044` as amended, `INV-PAY-165`). The rule
 * (`refund-credit-rule.ts`) runs for real; the writer (`refund-credit.ts`) runs
 * with the database doubled at the Prisma boundary and each collaborator that
 * does its own database or provider work doubled, recording in one ordered log
 * when it ran. The tests hold the protocol: the locks in `INV-LOCK-002` order,
 * the rule re-asked under them, a stale amount or lost claim writing nothing,
 * the credit, journal withdrawal and Xero note inside the transaction, and the
 * email after commit, where its failure never fails the settlement.
 */
import { ManualRefundTaskDirection, ManualRefundTaskStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const order: string[] = [];
  const tx = {
    $executeRaw: vi.fn(async () => (order.push("lock(1)"), 1)),
    manualRefundTask: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    auditLog: { findMany: vi.fn() },
  };
  const prisma = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => { const out = await fn(tx); order.push("commit"); return out; }) };
  return { order, tx, prisma };
});

// ALP-1230: no credit note to check here; `bank-refund-beside-its-note.realdb.test.ts` proves those.
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noUncountedNoteRefunds());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/admin-modules", () => ({ isEffectiveModuleEnabled: vi.fn() }));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn(async () => { h.order.push("audit"); }) }));
vi.mock("@/lib/booking-row-lock", () => ({ lockBookingRowForOwnerRead: vi.fn(async () => { h.order.push("booking row"); }) }));
vi.mock("@/lib/email/imported-refund-credited", () => ({ sendImportedRefundCreditedEmail: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/manual-refund-task-hand-back-journal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/manual-refund-task-hand-back-journal")),
  withdrawCreditedHandBackDebt: vi.fn(async () => { h.order.push("withdraw debt"); }),
  restoreReopenedHandBackDebt: vi.fn(async () => { h.order.push("undo dismissal"); }),
  decideJournalHandBackDismissal: vi.fn(async () => ({ refusal: null, asksReason: true })),
}));
vi.mock("@/lib/member-credit", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-credit")),
  createCancellationCredit: vi.fn(async () => (h.order.push("credit"), "credit-1")),
  lockMemberCreditLedger: vi.fn(async () => { h.order.push("member credit"); }),
}));
vi.mock("@/lib/member-money/doors", () => ({ resolveBookingDoorClock: vi.fn(async () => ({ journal: { on: true } })) }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  applyLocalRefundAllocation: vi.fn(async () => { h.order.push("allocate refund"); }),
  lockPaymentForRefundedTotal: vi.fn(async () => { h.order.push("payment row"); }),
}));
vi.mock("@/lib/card-plan-held-back", () => ({
  readCardPlanHeldBack: vi.fn(async () => ({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: new Map(), owedHeldCents: 0 })),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroAccountCreditNoteOperation: vi.fn(async () => (h.order.push("xero note"), { queueOperationId: "xop-1" })),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(async () => undefined),
}));

import { isEffectiveModuleEnabled } from "@/lib/admin-modules";
import { createAuditLog } from "@/lib/audit";
import {
  IMPORTED_REFUND_CREDIT_CLOSED,
  IMPORTED_REFUND_CREDIT_NO_AMOUNT,
  IMPORTED_REFUND_CREDIT_NOT_IMPORTED,
  IMPORTED_REFUND_CREDIT_ORGANISATION,
  importedRefundCreditRefusal,
} from "@/lib/booking-import/refund-credit-rule";
import { giveImportedRefundAsCredit, IMPORTED_REFUND_CREDIT_STALE } from "@/lib/booking-import/refund-credit";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { LATER_CASH_HAND_BACK_KEY_PREFIX } from "@/lib/late-cash-task-marks";
import { sendImportedRefundCreditedEmail } from "@/lib/email/imported-refund-credited";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES, SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE } from "@/lib/manual-refund-task-settlement-refusal";
import { decideJournalHandBackDismissal, restoreReopenedHandBackDebt, withdrawCreditedHandBackDebt } from "@/lib/manual-refund-task-hand-back-journal";
import { MANUAL_REFUND_TASK_DISMISS_ACTION } from "@/lib/manual-refund-task-audit";
import { MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { MANUAL_REFUND_TASK_REOPEN_ACTION } from "@/lib/manual-refund-task-reopen-audit";
import { createCancellationCredit } from "@/lib/member-credit";
import { applyLocalRefundAllocation } from "@/lib/payment-transactions";
import { enqueueXeroAccountCreditNoteOperation, kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-03T00:00:00.000Z");

/** A cancelled imported booking's own hand-back, as the cancel raised it. */
function importedTask(overrides: Record<string, unknown> = {}, booking: Record<string, unknown> = {}) {
  return {
    id: "task-1", bookingId: "booking-1", paymentId: "payment-1", kind: "CANCELLED_BOOKING_HAND_BACK",
    occurrenceKey: null, partPaymentReviewPaymentId: null, reason: "Cancelled", status: ManualRefundTaskStatus.OPEN,
    amountCents: 45_000, raisedAmountCents: 45_000,
    booking: {
      memberId: "member-1", lodgeId: "lodge-1", checkIn: CHECK_IN, checkOut: CHECK_OUT,
      member: { email: "m@example.test", firstName: "Mia" }, organisation: null,
      importRow: { status: "IMPORTED" }, payment: { id: "payment-1" },
      ...booking,
    },
    ...overrides,
  };
}

describe("importedRefundCreditRefusal", () => {
  it("offers credit only for an open, cancelled imported booking's own hand-back, owned by a member, with an amount", () => {
    expect(importedRefundCreditRefusal(importedTask())).toBeNull();
    expect(importedRefundCreditRefusal(importedTask({ status: "COMPLETED" }))).toBe(IMPORTED_REFUND_CREDIT_CLOSED);
    expect(importedRefundCreditRefusal(importedTask({}, { importRow: null }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    expect(importedRefundCreditRefusal(importedTask({}, { importRow: { status: "REVERSED" } }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    expect(importedRefundCreditRefusal(importedTask({ paymentId: null }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    expect(importedRefundCreditRefusal(importedTask({ paymentId: "other" }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    expect(importedRefundCreditRefusal(importedTask({}, { payment: null }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    // An edit's hand-back is not the cancellation's.
    expect(importedRefundCreditRefusal(importedTask({ kind: "EDIT_FINANCIAL_REVIEW" }))).toBe(IMPORTED_REFUND_CREDIT_NOT_IMPORTED);
    expect(importedRefundCreditRefusal(importedTask({}, { memberId: null, member: null, organisation: { name: "School", email: "s@example.test" } })))
      .toBe(IMPORTED_REFUND_CREDIT_ORGANISATION);
    expect(importedRefundCreditRefusal(importedTask({ amountCents: null }))).toBe(IMPORTED_REFUND_CREDIT_NO_AMOUNT);
    expect(importedRefundCreditRefusal(importedTask({ amountCents: 0 }))).toBe(IMPORTED_REFUND_CREDIT_NO_AMOUNT);
  });
});

describe("giveImportedRefundAsCredit", () => {
  const give = (expectedAmountCents = 45_000, note: string | null = "  Agreed by phone  ") =>
    giveImportedRefundAsCredit({ taskId: "task-1", actingMemberId: "officer-1", expectedAmountCents, note }, CLUB_FORMAT_TEST);

  beforeEach(() => {
    vi.clearAllMocks();
    h.order.length = 0;
    h.tx.manualRefundTask.findUnique.mockResolvedValue({ bookingId: "booking-1" });
    h.tx.manualRefundTask.findUniqueOrThrow.mockResolvedValue(importedTask());
    h.tx.manualRefundTask.updateMany.mockImplementation(async () => (h.order.push("claim task"), { count: 1 }));
    h.tx.manualRefundTask.update.mockResolvedValue({});
    vi.mocked(isEffectiveModuleEnabled).mockResolvedValue(true);
    vi.mocked(sendImportedRefundCreditedEmail).mockImplementation(async () => (h.order.push("email"), { status: "sent" }) as never);
  });

  it("completes the task as credit in one transaction, in lock order, then nudges Xero and emails the member", async () => {
    const result = await give();
    expect(result).toEqual({ taskId: "task-1", bookingId: "booking-1", amountCents: 45_000, memberCreditId: "credit-1", xeroOperationId: "xop-1", memberEmailed: true });
    expect(h.order).toEqual([
      "lock(1)", "booking row", "member credit", "payment row", "claim task", "allocate refund", "credit",
      "withdraw debt", "xero note", "audit", "commit", "email",
    ]);
    expect(h.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), LOCK1_HOLDER_TRANSACTION_BUDGET);
    expect(h.tx.manualRefundTask.updateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, amountCents: 45_000 },
      data: expect.objectContaining({
        status: ManualRefundTaskStatus.COMPLETED, completedByMemberId: "officer-1", note: "Agreed by phone",
        settlementDirection: ManualRefundTaskDirection.REFUND_TO_MEMBER,
      }),
    });
    expect(applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", amountCents: 45_000, store: h.tx }));
    expect(createCancellationCredit).toHaveBeenCalledWith(h.tx, "member-1", 45_000, "booking-1", undefined, { on: true });
    expect(h.tx.manualRefundTask.update).toHaveBeenCalledWith({ where: { id: "task-1" }, data: { settledAsCreditId: "credit-1" } });
    expect(withdrawCreditedHandBackDebt).toHaveBeenCalledWith(h.tx, { on: true }, expect.objectContaining({ actingMemberId: "officer-1" }));
    expect(enqueueXeroAccountCreditNoteOperation).toHaveBeenCalledWith("payment-1", 45_000, { store: h.tx, createdByMemberId: "officer-1", memberCreditId: "credit-1" });
    expect(kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({ limit: 1 });
    expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({
      action: "booking-payment.manual-refund-task.give-as-credit", subjectMemberId: "member-1", category: "payment",
      metadata: { amountCents: 45_000, memberCreditId: "credit-1", xeroNoteQueued: true, note: "Agreed by phone" },
    });
    expect(sendImportedRefundCreditedEmail).toHaveBeenCalledWith(expect.objectContaining({
      bookingId: "booking-1", recipientMemberId: "member-1", email: "m@example.test", firstName: "Mia",
      creditCents: 45_000, idempotencyKey: "imported-refund-credited:task-1",
    }), CLUB_FORMAT_TEST);
  });

  it("queues no Xero note on a club without the Xero module", async () => {
    vi.mocked(isEffectiveModuleEnabled).mockResolvedValueOnce(false);
    const result = await give();
    expect(result.xeroOperationId).toBeNull();
    expect(enqueueXeroAccountCreditNoteOperation).not.toHaveBeenCalled();
    expect(kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
    expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({ metadata: { xeroNoteQueued: false } });
  });

  it("is a 404 for a task that does not exist", async () => {
    h.tx.manualRefundTask.findUnique.mockResolvedValueOnce(null);
    await expect(give()).rejects.toMatchObject({ status: 404, message: "Refund task not found." });
  });

  it("refuses, under the locks and before any write, a task the rule refuses", async () => {
    h.tx.manualRefundTask.findUniqueOrThrow.mockResolvedValueOnce(importedTask({}, { importRow: { status: "REVERSED" } }));
    await expect(give()).rejects.toEqual(new ManualBookingPaymentError(IMPORTED_REFUND_CREDIT_NOT_IMPORTED, 409));
    expect(h.order).toEqual(["lock(1)", "booking row"]);
  });

  it("MUTATION ALP-1136: refuses, before any write, a late transfer's task whose money an older server may already have paid", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 5, n));
    const replacement = importedTask({
      occurrenceKey: `${LATER_CASH_HAND_BACK_KEY_PREFIX}payment-1:45000`, createdAt: day(3), lateCashXeroPaymentIds: ["xero-real"], lateCashReceiptId: "receipt-real",
    });
    h.tx.manualRefundTask.findUniqueOrThrow.mockResolvedValueOnce(replacement);
    // Closed as never arrived on the 2nd, before the replacement was raised; put back on the 4th and marked paid by that server.
    h.tx.manualRefundTask.findMany.mockResolvedValueOnce([{ id: "mistake", status: "COMPLETED", dismissalOutcome: null, neverArrivedReceiptCents: 45_000, amountCents: 45_000, raisedAmountCents: 45_000, createdAt: day(1), completedAt: day(5), lateCashXeroPaymentIds: ["xero-mistake"] }]).mockResolvedValueOnce([]);
    h.tx.auditLog.findMany.mockResolvedValueOnce([
      { entityId: "mistake", action: MANUAL_REFUND_TASK_DISMISS_ACTION, createdAt: day(2), metadata: { dismissReason: "never-arrived" } },
      { entityId: "mistake", action: MANUAL_REFUND_TASK_REOPEN_ACTION, createdAt: day(4), metadata: {} },
    ]);

    await expect(give()).rejects.toEqual(new ManualBookingPaymentError(MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE, 409));
    expect(h.order).toEqual(["lock(1)", "booking row"]);
    expect(createCancellationCredit).not.toHaveBeenCalled();
  });

  it("refuses a stale screen whose amount no longer matches, writing nothing", async () => {
    await expect(give(40_000)).rejects.toMatchObject({ status: 409, message: IMPORTED_REFUND_CREDIT_STALE });
    expect(h.tx.manualRefundTask.updateMany).not.toHaveBeenCalled();
  });

  it("writes nothing more when the claim is lost to Mark paid back", async () => {
    h.tx.manualRefundTask.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(give()).rejects.toMatchObject({ status: 409, message: IMPORTED_REFUND_CREDIT_STALE });
    expect(applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(createCancellationCredit).not.toHaveBeenCalled();
    expect(sendImportedRefundCreditedEmail).not.toHaveBeenCalled();
  });

  it("turns an allocation refusal into the settlement's own words and rolls back before the credit", async () => {
    vi.mocked(applyLocalRefundAllocation).mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));
    await expect(give()).rejects.toMatchObject({ status: 400, message: expect.stringContaining("more than was ever captured") });
    expect(createCancellationCredit).not.toHaveBeenCalled();
  });

  it("ALP-1063: allocates past the card plan's hold-back, read under the locks after the claim", async () => {
    const byTransaction = new Map([["charge-new", 10_000]]);
    vi.mocked(readCardPlanHeldBack).mockImplementationOnce(async () => (h.order.push("held back"), { superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction, owedHeldCents: 10_000 }));
    await give();
    expect(readCardPlanHeldBack).toHaveBeenCalledWith(h.tx, "payment-1");
    expect(h.order.slice(0, 7)).toEqual(["lock(1)", "booking row", "member credit", "payment row", "claim task", "held back", "allocate refund"]);
    expect(vi.mocked(applyLocalRefundAllocation).mock.calls[0]![0].heldBackByTransaction).toBe(byTransaction);
  });

  it("ALP-1063: a refusal short of headroom names the open card refund owing the cash, or the superseded refund first", async () => {
    const heldBack = (supersededCents: number, owedHeldCents: number) => ({ superseded: { byTransaction: new Map(), totalCents: supersededCents }, byTransaction: new Map(), owedHeldCents });
    // Each refusal queued just before its own call, so a failing expectation leaves nothing queued for the next test.
    const refusedWith = (supersededCents: number, owedHeldCents: number) => {
      vi.mocked(applyLocalRefundAllocation).mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));
      vi.mocked(readCardPlanHeldBack).mockResolvedValueOnce(heldBack(supersededCents, owedHeldCents));
      return give();
    };
    // Review L1: the way out this task's own Dismiss offers, "raised in error" where it asks why, else the treasurer.
    await expect(refusedWith(0, 10_000)).rejects.toEqual(new ManualBookingPaymentError(HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES["dismiss-as-raised-in-error"], 409));
    expect(decideJournalHandBackDismissal).toHaveBeenLastCalledWith(h.tx, expect.objectContaining({ id: "task-1" }), "completed");
    vi.mocked(decideJournalHandBackDismissal).mockResolvedValueOnce({ asksReason: false } as never);
    await expect(refusedWith(0, 10_000)).rejects.toEqual(new ManualBookingPaymentError(HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES.treasurer, 409));
    await expect(refusedWith(5_000, 10_000)).rejects.toEqual(new ManualBookingPaymentError(SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE, 409));
    expect(createCancellationCredit).not.toHaveBeenCalled();
  });

  it("never reports the committed credit as failed when the email or the Xero nudge fails", async () => {
    vi.mocked(kickQueuedXeroOutboxOperationsIfConnected).mockRejectedValueOnce(new Error("xero down"));
    vi.mocked(sendImportedRefundCreditedEmail).mockRejectedValueOnce(new Error("ses down"));
    await expect(give()).resolves.toMatchObject({ memberCreditId: "credit-1", memberEmailed: false });
    vi.mocked(sendImportedRefundCreditedEmail).mockResolvedValueOnce({ status: "suppressed" } as never);
    await expect(give()).resolves.toMatchObject({ memberEmailed: false });
    vi.mocked(sendImportedRefundCreditedEmail).mockResolvedValueOnce({ status: "queued" } as never);
    await expect(give()).resolves.toMatchObject({ memberEmailed: true });
  });

  // #5355 (review MEDIUM 2): a reopen an older server left unfinished (OPEN, still carrying its dismissal's outcome)
  // is found after the task re-read and BEFORE anything this door locks further or claims, so its first run rolls
  // back having written nothing; the reopen is finished in its own transaction, then the credit runs once more.
  // MUTATION: dropping `assertNoUnfinishedReopen` from the door completes the task on the first run and fails this.
  it("#5355: finishes an older server's unfinished reopen before its own claim, then gives the credit once", async () => {
    const unfinished = importedTask({ dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: null, note: null, completedAt: null, completedByMemberId: null });
    // The door's first re-read and the finish's re-read find it unfinished; the door's second run finds it finished.
    h.tx.manualRefundTask.findUniqueOrThrow.mockResolvedValueOnce(unfinished).mockResolvedValueOnce(unfinished);

    await expect(give()).resolves.toMatchObject({ taskId: "task-1", memberCreditId: "credit-1" });

    expect(h.order).toEqual([
      "lock(1)", "booking row",
      "lock(1)", "booking row", "claim task", "undo dismissal", "audit", "commit",
      "lock(1)", "booking row", "member credit", "payment row", "claim task", "allocate refund", "credit",
      "withdraw debt", "xero note", "audit", "commit", "email",
    ]);
    expect(h.tx.manualRefundTask.updateMany.mock.calls[0]![0]).toEqual({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: null },
      data: { dismissalOutcome: null, neverArrivedReceiptCents: null, setAsideAt: null, setAsideNote: null, setAsideByMemberId: null },
    });
    expect(restoreReopenedHandBackDebt).toHaveBeenCalledExactlyOnceWith(h.tx, { on: true }, expect.objectContaining({ origin: "OFFICER", actorMemberId: "officer-1" }));
    expect(createCancellationCredit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createAuditLog).mock.calls.map((call) => call[0].action)).toEqual([
      "booking-payment.manual-refund-task.reopen", "booking-payment.manual-refund-task.give-as-credit",
    ]);
  });
});
