import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManualRefundTaskStatus } from "@prisma/client";
import { bankRefundVoidFollowUpReopenAfterCancelMessage, EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE, editRefundHandBackReopenAfterCancelMessage } from "@/lib/manual-refund-task-copy";
import {
  CAPACITY_RACE_REFUND_EVENT_REASON,
  GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON,
  cancelCardRefundEventReason,
} from "@/lib/cancel-card-refund-event-reason";
import { DUPLICATE_CAPTURE_REFUND_EVENT_REASON } from "@/lib/duplicate-capture-refund-event";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/**
 * #3498 (owner decision D2, epic #2797): putting a DISMISSED money task back on
 * the queue.
 *
 * Every closure used to be terminal and the queue only ever read
 * `status: "OPEN"`, so a wrong dismissal was silent, permanent, and invisible to
 * every later reader - which on the live deployment came within one row of
 * discarding a real $140.00 adjustment. D2 makes a dismissal undoable and leaves
 * a completion terminal.
 *
 * MUTATION PROOF. Delete the DISMISSED-only refusal and "refuses a COMPLETED
 * task" fails. Delete the officer-dismissal fence and "refuses a dismissal the
 * webhook wrote" fails. Delete the `pg_advisory_xact_lock(1)` statement and
 * "takes the global settlement key BEFORE it reads the row" fails. All three
 * mutations were applied, each failed this file, and each was restored
 * (`docs/TESTING.md`).
 */

/**
 * #5197: the where-clause the later-cancellation read sends, evaluated against one event (equality, `gt`, `in`,
 * `notIn`, nested OR), so a filter on the event's `type` or `reason` is really exercised.
 */
type EventWhere = { [key: string]: unknown };
type MockEvent = { occurredAt: Date; type: string; reason: string | null };
function eventMatches(event: MockEvent, where: EventWhere): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as EventWhere[]).some((each) => eventMatches(event, each));
    if (key === "bookingId") return true;
    const value = event[key as keyof MockEvent];
    if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
      const ops = condition as { gt?: Date; notIn?: unknown[]; in?: unknown[] };
      if (ops.gt !== undefined && !(value instanceof Date && value > ops.gt)) return false;
      // SQL three-valued logic: NULL is never NOT IN anything.
      if (ops.notIn !== undefined && (value === null || ops.notIn.includes(value))) return false;
      if (ops.in !== undefined && !ops.in.includes(value)) return false;
      return true;
    }
    return value === condition;
  });
}

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  createAuditLog: vi.fn(),
  executeRaw: vi.fn(),
  aggregate: vi.fn(),
  creditAggregate: vi.fn(),
  // #4124 review F2: the Payment row an appeal task's reopen takes.
  lockPaymentForRefundedTotal: vi.fn(),
  paymentRead: vi.fn(),
  /** #4124: the card refund rows on the payment (none unless a test says). */
  cardRefundOperations: [] as unknown[],
  // #5197: a dispute-loss hand-back's booking row, disputes, restored debt and late-win marker.
  lockBookingRow: vi.fn(),
  disputes: [] as { stripeDisputeId: string; status: string; amountCents: number; paymentId: string | null }[],
  restoreHandBackObligation: vi.fn(),
  lowerReopenedHandBackObligation: vi.fn(),
  reverseHandBackCloseOut: vi.fn(),
  // A booking event after the dismissal: CANCELLED with no reason unless the test says otherwise.
  latestCancellation: null as { occurredAt: Date; type?: string; reason?: string | null } | null,
  dismissalAudit: null as { metadata: Record<string, unknown> } | null,
  /** ALP-1218: the tasks on the payment, as a put-back for less reads them. */
  paymentTasks: [] as Array<Record<string, unknown>>,
  alertCooldownCreateMany: vi.fn(),
  /** ALP-1004: the payment as read under its row lock, when it differs from the task read's snapshot. */
  freshPayment: null as object | null,
  /** ALP-907: a live superseded capture's hold-back on the payment (none unless a test says). */
  heldBackCents: 0,
  heldBackRead: vi.fn(),
  // ALP-1136: a late transfer's receipt set to 0, and the newer task that keeps it there.
  putNeverArrivedReceiptBack: vi.fn(),
  refuseIfNewerLateCashTask: vi.fn(),
  newerLateCashTaskMayHoldMoneyOf: vi.fn(),
  rereadInvoiceOfNeverArrivedTask: vi.fn(),
  logError: vi.fn(),
  queueNeverArrivedReread: vi.fn(),
  withdrawRefundObligation: vi.fn(),
}));

// ALP-1230: no credit note to check here; `bank-refund-beside-its-note.realdb.test.ts` proves those.
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noUncountedNoteRefunds());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.logError, warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: (...a: unknown[]) => mocks.transaction(...a) },
}));
vi.mock("@/lib/audit", () => ({
  createAuditLog: (...a: unknown[]) => mocks.createAuditLog(...a),
}));
vi.mock("@/lib/payment-transactions", () => ({
  lockPaymentForRefundedTotal: (...a: unknown[]) => {
    calls.push("paymentRow");
    return mocks.lockPaymentForRefundedTotal(...a);
  },
}));
vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: async (...a: unknown[]) => {
    mocks.heldBackRead(...a);
    return { byTransaction: new Map(), totalCents: mocks.heldBackCents };
  },
}));
vi.mock("@/lib/late-cash-never-arrived", () => ({
  putNeverArrivedReceiptBack: (...a: unknown[]) => {
    if ((a[2] as { neverArrivedReceiptCents?: number | null }).neverArrivedReceiptCents) calls.push("receipt back");
    return mocks.putNeverArrivedReceiptBack(...a);
  },
  refuseIfNewerLateCashTask: (...a: unknown[]) => mocks.refuseIfNewerLateCashTask(...a),
  newerLateCashTaskMayHoldMoneyOf: async (...a: unknown[]) => (await mocks.newerLateCashTaskMayHoldMoneyOf(...a)) ?? false,
}));
vi.mock("@/lib/late-cash-reread", () => ({
  queueNeverArrivedReread: async (...a: unknown[]) => {
    calls.push("store reread");
    return (await mocks.queueNeverArrivedReread(...a)) ?? { taskId: "task-1", eventId: "event-1" };
  },
  rereadInvoiceOfNeverArrivedTask: async (...a: unknown[]) => {
    calls.push("reread");
    return mocks.rereadInvoiceOfNeverArrivedTask(...a);
  },
}));
vi.mock("@/lib/booking-row-lock", () => ({
  lockBookingRowForOwnerRead: (...a: unknown[]) => {
    calls.push("bookingRow");
    return mocks.lockBookingRow(...a);
  },
}));
vi.mock("@/lib/stripe-dispute-hold", () => ({
  readDisputesByBookingId: async () => {
    calls.push("disputes");
    return new Map([["booking-1", mocks.disputes]]);
  },
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingDoorClock: async () => ({ zone: "Pacific/Auckland", journal: { journalActive: true } }),
  restoreHandBackObligation: (...a: unknown[]) => mocks.restoreHandBackObligation(...a),
  lowerReopenedHandBackObligation: (...a: unknown[]) => mocks.lowerReopenedHandBackObligation(...a),
  reverseHandBackCloseOut: (...a: unknown[]) => mocks.reverseHandBackCloseOut(...a),
  withdrawRefundObligation: (...a: unknown[]) => {
    calls.push("withdraw");
    return mocks.withdrawRefundObligation(...a);
  },
}));

import {
  REOPEN_ALREADY_OPEN_MESSAGE,
  REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE,
  REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE,
  REOPEN_EDIT_REVIEW_RETIRED_MESSAGE,
  REOPEN_NOTE_REQUIRED_MESSAGE,
  REOPEN_ONLY_DISMISSED_MESSAGE,
  REOPEN_ONLY_OFFICER_DISMISSAL_MESSAGE,
  REOPEN_RACED_MESSAGE,
  LATE_WIN_REOPEN_NOT_WON_MESSAGE,
  LATE_WIN_REOPEN_PART_FREE_MESSAGE,
  REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE,
  UNFINISHED_REOPEN_RACED_MESSAGE,
  finishingUnfinishedReopen,
  reopenHandBackAfterLateWin,
  reopenManualRefundTask,
} from "@/lib/manual-refund-task-reopen";
import { ReopenCountedByCancellationError } from "@/lib/reopen-counted-by-cancellation-error";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { HAND_BACK_NEVER_ARRIVED_NOT_READ, HAND_BACK_NEVER_ARRIVED_RETRYING, REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { UnfinishedReopenError } from "@/lib/manual-refund-task-four-way-state";
import { refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { stripeDisputeLateWinReopenKey } from "@/lib/stripe-dispute-keys";

/** Every call the transaction makes, in order, so the LOCK's position is testable. */
const calls: string[] = [];

const tx = {
  $executeRaw: (...a: unknown[]) => {
    const sql = a[0] as { raw?: string[]; strings?: string[] };
    calls.push(`lock:${String(sql?.raw?.join("") ?? sql?.strings?.join("") ?? a[0])}`);
    return mocks.executeRaw(...a);
  },
  refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
  manualRefundTask: {
    findUnique: (...a: unknown[]) => {
      calls.push("findUnique");
      return mocks.findUnique(...a);
    },
    findUniqueOrThrow: (...a: unknown[]) => {
      calls.push("findUniqueOrThrow");
      return mocks.findUnique(...a);
    },
    updateMany: (...a: unknown[]) => {
      calls.push("updateMany");
      return mocks.updateMany(...a);
    },
    aggregate: (...a: unknown[]) => mocks.aggregate(...a),
    // ALP-1218: the payment's tasks, read after the claim by a put-back for less.
    findMany: async () => (calls.push("findMany"), mocks.paymentTasks),
  },
  memberCredit: {
    aggregate: (...a: unknown[]) => mocks.creditAggregate(...a),
  },
  // #5197: the dismissal's audit row, then any cancellation after it.
  auditLog: {
    findFirst: async () => mocks.dismissalAudit,
    findMany: async () => [],
  },
  bookingEvent: {
    findFirst: async ({ where }: { where: EventWhere }) => {
      const event = mocks.latestCancellation;
      if (event === null) return null;
      return eventMatches({ type: "CANCELLED", reason: null, ...event }, where) ? { id: "event-1" } : null;
    },
  },
  alertCooldown: {
    createMany: (...a: unknown[]) => mocks.alertCooldownCreateMany(...a),
  },
  // `INV-PAY-118`: an appeal task's reopen re-reads the payment after the
  // handed-back sums; echo whatever the task row carried.
  payment: {
    findUnique: async (...a: unknown[]) => {
      mocks.paymentRead(...a);
      const task = (await mocks.findUnique.getMockImplementation()?.()) ?? null;
      const payment = mocks.freshPayment ?? (task as { payment?: object } | null)?.payment ?? null;
      // #4124: the appeal cap's card-debt read sees the test's card refund rows.
      return payment && { dashboardRefundAnswers: [], recoveryOperations: mocks.cardRefundOperations, refunds: [], ...payment };
    },
  },
};

const DISMISSED_BY_OFFICER = {
  id: "task-1",
  bookingId: "booking-1",
  kind: "CANCELLED_BOOKING_HAND_BACK",
  status: ManualRefundTaskStatus.DISMISSED,
  amountCents: null,
  raisedAmountCents: null,
  note: "Nothing owed either way.",
  completedAt: new Date("2026-06-20T03:00:00.000Z"),
  completedByMemberId: "officer-9",
  booking: { memberId: "member-1", organisation: null },
};

function reopen(note: string | null = "Closed by mistake.") {
  return reopenManualRefundTask({
    taskId: "task-1",
    actingMemberId: "admin-1",
    note,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  mocks.cardRefundOperations = [];
  mocks.heldBackCents = 0;
  mocks.freshPayment = null;
  mocks.disputes = [];
  mocks.latestCancellation = null;
  mocks.dismissalAudit = null;
  mocks.paymentTasks = [];
  mocks.executeRaw.mockResolvedValue(1);
  mocks.transaction.mockImplementation(
    async (fn: (store: typeof tx) => Promise<unknown>) => fn(tx),
  );
  mocks.findUnique.mockResolvedValue(DISMISSED_BY_OFFICER);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.aggregate.mockResolvedValue({ _sum: { amountCents: null } });
  mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: null } });
});

describe("reopening a dismissed money task (#3498 D2)", () => {
  it("puts it back OPEN through a status-fenced claim, and clears the closure it no longer has", async () => {
    const result = await reopen();

    expect(result).toMatchObject({
      taskId: "task-1",
      bookingId: "booking-1",
      status: ManualRefundTaskStatus.OPEN,
    });
    /*
      The fence lives in the `where`, exactly as the closure's does in the other
      direction: a row somebody else has already reopened or completed matches
      nothing, and that is the whole single-flight guarantee on a path that
      takes no advisory lock.
    */
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.DISMISSED },
      data: {
        status: ManualRefundTaskStatus.OPEN,
        completedAt: null,
        completedByMemberId: null,
        // #5355: the four-way dismissal's outcome describes the closure undone here, and a "not now" it overtook.
        dismissalOutcome: null,
        // ALP-1136: and the cents of a receipt that dismissal set to 0.
        neverArrivedReceiptCents: null,
        setAsideAt: null,
        setAsideNote: null,
        setAsideByMemberId: null,
      },
    });
    // And NOTHING about the money is touched: no amount, no direction. A
    // dismissal wrote neither, so there is nothing of a closure's to undo.
    const written = mocks.updateMany.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(written).not.toHaveProperty("amountCents");
    expect(written).not.toHaveProperty("settlementDirection");
    // The dismissing officer's own note is left exactly as they wrote it - it is
    // the record of the decision being questioned, and overwriting it with the
    // reopen's reason would destroy the thing under review.
    expect(written).not.toHaveProperty("note");
  });

  it("MUTATION: sets its credit notes against it again, after a won claim only (ALP-1230, INV-PAY-195)", async () => {
    const { setNotesAgainstReopenedHandBack } = await import("@/lib/xero-inbound/uncounted-note-refunds");
    mocks.findUnique.mockResolvedValue({ ...DISMISSED_BY_OFFICER, paymentId: "payment-1" });
    await reopen();
    expect(setNotesAgainstReopenedHandBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), { bookingId: "booking-1", paymentId: "payment-1" });
    vi.mocked(setNotesAgainstReopenedHandBack).mockClear();
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(reopen()).rejects.toThrow();
    expect(setNotesAgainstReopenedHandBack).not.toHaveBeenCalled();
  });

  it("audits who undid what, and why - the only place the closure now survives", async () => {
    await reopen("Closed by mistake while working a booking that raised several rows.");

    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.manual-refund-task.reopen",
        category: "payment",
        severity: "important",
        outcome: "success",
        entityType: "ManualRefundTask",
        entityId: "task-1",
        actorMemberId: "admin-1",
        subjectMemberId: "member-1",
        details:
          "Closed by mistake while working a booking that raised several rows.",
        metadata: expect.objectContaining({
          // Cleared from the row by the claim above, so this entry is the only
          // surviving record of whose decision was undone and when.
          dismissedByMemberId: "officer-9",
          dismissedAt: "2026-06-20T03:00:00.000Z",
          dismissalNote: "Nothing owed either way.",
        }),
      }),
      tx,
    );
  });

  it("MUTATION: refuses a COMPLETED task, whose money has already moved", async () => {
    // The asymmetry D2 draws, and the reason for it: a completion settled
    // against an anchor that enforces exactly-once, so reopening it would invite
    // an officer to price a second settlement the database will then refuse -
    // after they had done the work, in front of a screen that offered it.
    mocks.findUnique.mockResolvedValue({
      ...DISMISSED_BY_OFFICER,
      status: ManualRefundTaskStatus.COMPLETED,
      amountCents: 14_000,
    });

    await expect(reopen()).rejects.toMatchObject({
      message: REOPEN_ONLY_DISMISSED_MESSAGE,
      status: 409,
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a dismissal the webhook wrote, which records a refund Stripe already made", async () => {
    // `completedByMemberId: null` is a machine closure, and one population of
    // those is the late-capture auto-refund: DISMISSED because the money had
    // ALREADY gone back. Putting one in the hand-settle queue invites a second
    // refund of the same capture.
    mocks.findUnique.mockResolvedValue({
      ...DISMISSED_BY_OFFICER,
      completedByMemberId: null,
    });

    await expect(reopen()).rejects.toMatchObject({
      message: REOPEN_ONLY_OFFICER_DISMISSAL_MESSAGE,
      status: 409,
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("CONTROL: an OPEN task is already where the officer wants it", async () => {
    mocks.findUnique.mockResolvedValue({
      ...DISMISSED_BY_OFFICER,
      status: ManualRefundTaskStatus.OPEN,
    });

    await expect(reopen()).rejects.toMatchObject({
      message: REOPEN_ALREADY_OPEN_MESSAGE,
      status: 409,
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("requires a note, because this undoes a decision somebody recorded", async () => {
    await expect(reopen("   ")).rejects.toMatchObject({
      message: REOPEN_NOTE_REQUIRED_MESSAGE,
      status: 400,
    });
    // Refused before the row is even read, so a note-less request costs nothing
    // and touches nothing.
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("answers a lost claim as the race it is, rather than reporting success", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await expect(reopen()).rejects.toMatchObject({
      message: REOPEN_RACED_MESSAGE,
      status: 409,
    });
    // No audit entry either: nothing happened, so nothing is recorded as having.
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("answers 404 for a task that is not there", async () => {
    mocks.findUnique.mockResolvedValue(null);

    await expect(reopen()).rejects.toMatchObject({ status: 404 });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a dismissed edit review, officer-closed or machine-closed, and writes nothing", async () => {
    // #4343. Delete the EDIT_FINANCIAL_REVIEW check in reopenManualRefundTask
    // and this reopen succeeds.
    for (const completedByMemberId of ["officer-9", null]) {
      mocks.updateMany.mockClear();
      mocks.createAuditLog.mockClear();
      mocks.findUnique.mockResolvedValue({
        ...DISMISSED_BY_OFFICER,
        kind: "EDIT_FINANCIAL_REVIEW",
        completedByMemberId,
      });

      await expect(reopen()).rejects.toMatchObject({
        message: REOPEN_EDIT_REVIEW_RETIRED_MESSAGE,
        status: 409,
      });
    }
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });
});

describe("the global settlement key the reopen takes (#3498 fix round, C1)", () => {
  /*
    The failure this is about is NOT two officers pressing at once - the
    status-fenced claim already answers that one. `DISMISSED -> OPEN` puts a
    settled money question back in the global settlement cohort, so it has to
    serialise with cancel, capture and refund. (It once also re-armed the
    pending-review fence; #4344 wave C2 retired that fence.)

    The lock has to come BEFORE the read as well as before the write: a reopen
    that read the row first and then queued behind the edit would decide on a
    snapshot the edit has already invalidated.
  */
  it("takes the global settlement key BEFORE it reads the row", async () => {
    await reopen();

    expect(calls[0]).toMatch(/^lock:/);
    expect(calls[0]).toContain("pg_advisory_xact_lock(1)");
    expect(calls.indexOf("findUnique")).toBeGreaterThan(0);
    expect(calls.indexOf("updateMany")).toBeGreaterThan(
      calls.indexOf("findUnique"),
    );
  });

  /*
    The key is taken inside the caller's transaction, which is what makes it
    transaction-scoped: a `pg_advisory_lock` on a pooled connection would
    outlive the rollback below and leak the key for the life of that connection.
  */
  it("holds it on the transaction, so a refusal releases it by rolling back", async () => {
    mocks.findUnique.mockResolvedValue({
      ...DISMISSED_BY_OFFICER,
      status: ManualRefundTaskStatus.COMPLETED,
    });

    await expect(reopen()).rejects.toThrow(REOPEN_ONLY_DISMISSED_MESSAGE);

    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

describe("reopening a dismissed EDIT refund hand-back (#3827, INV-PAY-117)", () => {
  /** A $200 edit refund on a $300 internet-banking payment, dismissed. */
  function dismissedEditRefund(payment: { amountCents: number; refundedAmountCents: number }) {
    return {
      ...DISMISSED_BY_OFFICER,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: "edit-refund-hand-back:mod-1",
      amountCents: 20000,
      raisedAmountCents: 20000,
      payment: { id: "pay-1", status: "SUCCEEDED", ...payment },
    };
  }

  it("puts it back when the cash it promises is still there", async () => {
    mocks.findUnique.mockResolvedValue(dismissedEditRefund({ amountCents: 30000, refundedAmountCents: 0 }));
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 10000 } });

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
    expect(mocks.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: "pay-1", status: "OPEN" }) }),
    );
  });

  it("refuses when a later edit has since promised that cash back, and writes nothing", async () => {
    // $300 taken; a later edit raised its own $200 task after this one was
    // dismissed. Reopening would promise $400 back.
    mocks.findUnique.mockResolvedValue(dismissedEditRefund({ amountCents: 30000, refundedAmountCents: 0 }));
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 20000 } });

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the cash has since been refunded another way", async () => {
    mocks.findUnique.mockResolvedValue(dismissedEditRefund({ amountCents: 30000, refundedAmountCents: 15000 }));

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses once the booking is cancelled, even with the cash still there: the cancel sized its refund without it", async () => {
    mocks.findUnique.mockResolvedValue({
      ...dismissedEditRefund({ amountCents: 30000, refundedAmountCents: 0 }),
      booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
    });
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: null } });
    // The cancellation's own booking event, after the dismissal (#5197 reads it).
    mocks.latestCancellation = { occurredAt: new Date("2026-06-21T00:00:00.000Z") };

    await expect(reopen()).rejects.toMatchObject({
      status: 409,
      message: EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE,
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("CONTROL: a cancellation's own dismissed hand-back on a cancelled booking still reopens", async () => {
    mocks.findUnique.mockResolvedValue({
      ...DISMISSED_BY_OFFICER,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: null,
      booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
    });

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
  });
});

/**
 * ALP-907 (`INV-PAY-118`, `INV-PAY-175`; owner decision, 18 Dec 2026): a cancellation's own hand-back's dismissal frees
 * its amount for a refund appeal, whose ceiling nets only OPEN hand-backs. Reopened whole after an appeal promised
 * that cash, it would promise the same money twice, so it goes back for what the appeal's own ceiling still allows
 * (less a live superseded capture's hold-back, as the approval reads it) and is refused only when that is nothing.
 * MUTATION (applied 18 Dec 2026, then undone): making `reopenForLess` answer null (the cap dropped) reopens the full
 * $22.50 and fails the first six cases here, the organiser's two and the late win's; removing the cancellation branch
 * of `reopenCashCeiling` fails the same; removing its hold-back term fails the fourth; dropping the `ceiling <= 0`
 * refusal fails the second.
 */
describe("reopening a cancellation's own dismissed hand-back (ALP-907, INV-PAY-118)", () => {
  /** C: the cancel's $22.50 hand-back on a $45.00 payment nothing has refunded, dismissed. */
  function dismissedCancellationHandBack(payment: { status?: string } = {}) {
    return {
      ...DISMISSED_BY_OFFICER,
      paymentId: "pay-1",
      occurrenceKey: null,
      amountCents: 2250,
      raisedAmountCents: 2250,
      dismissalOutcome: "RAISED_IN_ERROR",
      payment: { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 4500, refundedAmountCents: 0, ...payment },
      booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
    };
  }
  const claimedAmounts = () => {
    const { amountCents, raisedAmountCents } = mocks.updateMany.mock.calls[0]![0].data as { amountCents?: number; raisedAmountCents?: number | null };
    return { amountCents, raisedAmountCents };
  };

  it("goes back for the $15.00 still free once an appeal approved since has promised $30.00: task, debt and audit all carry it", async () => {
    mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 3000 } }); // the appeal's open hand-back
    mocks.paymentTasks = [{ id: "appeal-task", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: refundRequestHandBackOccurrenceKey("request-1"), amountCents: 3000, raisedAmountCents: 3000, createdAt: new Date("2026-06-25T00:00:00.000Z") }];
    mocks.restoreHandBackObligation.mockResolvedValue("reposted");

    await expect(reopen()).resolves.toEqual({
      taskId: "task-1", bookingId: "booking-1", kind: "CANCELLED_BOOKING_HAND_BACK", status: ManualRefundTaskStatus.OPEN,
      reopenedForLess: { dismissedCents: 2250, reopenedCents: 1500, raisedCents: 1500, payee: "member" },
    });

    // The claim itself writes the smaller amount, fenced on DISMISSED like every reopen.
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.DISMISSED },
      data: expect.objectContaining({ status: ManualRefundTaskStatus.OPEN, amountCents: 1500, raisedAmountCents: 1500 }),
    });
    // Its debt is posted again at the smaller amount: nothing is left to lower.
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
      bookingId: "booking-1", taskId: "task-1", amountCents: 1500, origin: "OFFICER", actorMemberId: "admin-1",
    }));
    expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
    // The audit row carries the reopened amount, both amounts by name, and what the appeal took of the difference (ALP-1218).
    expect(mocks.createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      summary: "Dismissed booking money task put back on the queue for less: only that much of its payment's cash is still free",
      metadata: expect.objectContaining({
        amountCents: 1500, raisedAmountCents: 1500, dismissedAmountCents: 2250, reopenedAmountCents: 1500, dismissalOutcome: "RAISED_IN_ERROR",
        requestTook: [{ taskId: "task-1", requestTaskId: "appeal-task", cents: 750 }],
      }),
    }), tx);
  });

  it("is refused only when nothing is free: a ceiling of 0, or below it, writes nothing", async () => {
    for (const promisedCents of [4500, 5000]) {
      mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
      mocks.aggregate.mockResolvedValue({ _sum: { amountCents: promisedCents } });

      await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    }
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("goes back for one cent less, one cent over the boundary, and for one cent when one cent is free", async () => {
    for (const [promisedCents, reopenedCents] of [[2251, 2249], [4499, 1]] as const) {
      mocks.updateMany.mockClear();
      mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
      mocks.aggregate.mockResolvedValue({ _sum: { amountCents: promisedCents } });

      await expect(reopen()).resolves.toMatchObject({ reopenedForLess: { dismissedCents: 2250, reopenedCents } });
      expect(claimedAmounts()).toEqual({ amountCents: reopenedCents, raisedAmountCents: reopenedCents });
    }
  });

  it("goes back for what a live superseded capture's hold-back leaves, as the appeal's approval nets it (#4872)", async () => {
    mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
    mocks.heldBackCents = 2500;

    await expect(reopen()).resolves.toMatchObject({ reopenedForLess: { dismissedCents: 2250, reopenedCents: 2000 } });
    expect(mocks.heldBackRead).toHaveBeenCalledWith(tx, "pay-1");
    expect(claimedAmounts()).toEqual({ amountCents: 2000, raisedAmountCents: 2000 });
  });

  // A lost card dispute had already taken $7.50 off it (raised $30.00, still owed $22.50). What it was raised at drops
  // by the same cents as what it owes, so the lost dispute's $7.50 is still read off the task (`lossAppliedByTask`).
  it("keeps a lost dispute's reduction as it was: raised and still owed drop by the same cents", async () => {
    mocks.findUnique.mockResolvedValue({ ...dismissedCancellationHandBack(), raisedAmountCents: 3000 });
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });

    await expect(reopen()).resolves.toMatchObject({ reopenedForLess: { dismissedCents: 2250, reopenedCents: 1500, raisedCents: 2250 } });
    expect(claimedAmounts()).toEqual({ amountCents: 1500, raisedAmountCents: 2250 });
  });

  // A debt the restore leaves live (a kept hand-back's close-out reversed, or a reduced one's rest restored) is lowered
  // to the reopened amount; one it posted again already carries it.
  it("lowers a debt the restore left live to the reopened amount, after the claim", async () => {
    for (const restored of ["rest-restored", null] as const) {
      mocks.lowerReopenedHandBackObligation.mockClear();
      mocks.updateMany.mockClear();
      mocks.findUnique.mockResolvedValue({ ...dismissedCancellationHandBack(), dismissalOutcome: restored === null ? "CLUB_KEEPS" : null });
      mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
      mocks.restoreHandBackObligation.mockResolvedValue(restored);

      await reopen();

      expect(mocks.lowerReopenedHandBackObligation).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), {
        bookingId: "booking-1", taskId: "task-1", amountCents: 1500, actorMemberId: "admin-1",
        reason: "Hand-back put back on the queue for less: only that much of its payment's cash is still free",
      });
      expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.lowerReopenedHandBackObligation.mock.invocationCallOrder[0]!);
    }
  });

  it("a lost claim runs no side effect: nothing restored, nothing lowered, no audit row", async () => {
    mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_RACED_MESSAGE });
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("CONTROL: goes back as it was dismissed with nothing promised since, and when what is promised leaves exactly its amount free", async () => {
    for (const promisedCents of [null, 2250]) {
      mocks.updateMany.mockClear();
      mocks.createAuditLog.mockClear();
      mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
      mocks.aggregate.mockResolvedValue({ _sum: { amountCents: promisedCents } });

      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN, reopenedForLess: null });
      expect(claimedAmounts()).toEqual({ amountCents: undefined, raisedAmountCents: undefined });
      expect(mocks.restoreHandBackObligation).toHaveBeenLastCalledWith(tx, expect.anything(), expect.objectContaining({ amountCents: 2250 }));
      const audit = mocks.createAuditLog.mock.calls[0]![0];
      expect(audit.summary).toBe("Dismissed booking money task put back on the queue");
      expect(audit.metadata).not.toHaveProperty("dismissedAmountCents");
      expect(audit.metadata).not.toHaveProperty("reopenedAmountCents");
    }
    expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
  });

  // Nothing can have promised the cash of a payment that shows no capture (an appeal's and an edit's ceilings read 0),
  // so the reopen behaves as before rather than being refused, or reduced to nothing, at a ceiling of 0.
  it("CONTROL: on a payment that shows no capture it is not capped", async () => {
    mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack({ status: "PENDING" }));

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN, reopenedForLess: null });
    expect(mocks.aggregate).not.toHaveBeenCalled();
    expect(claimedAmounts()).toEqual({ amountCents: undefined, raisedAmountCents: undefined });
  });

  // `INV-LOCK-002`: lock(1), the booking row, then the Payment row, then every read the cap makes, then the claim.
  it("reads its cap under lock(1), the booking row and the Payment row, before the claim", async () => {
    mocks.findUnique.mockResolvedValue(dismissedCancellationHandBack());
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 3000 } });

    await reopen();

    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany", "findMany"]);
    // That last read is the audit entry's own (ALP-1218): which request took the lowered part.
    const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!;
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(paymentRowAt);
    const reads = [
      ...mocks.aggregate.mock.invocationCallOrder,
      ...mocks.creditAggregate.mock.invocationCallOrder,
      ...mocks.paymentRead.mock.invocationCallOrder,
      ...mocks.heldBackRead.mock.invocationCallOrder,
    ];
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const readAt of reads) {
      expect(paymentRowAt).toBeLessThan(readAt);
      expect(readAt).toBeLessThan(mocks.updateMany.mock.invocationCallOrder[0]!);
    }
  });
});

describe("reopening a dismissed refund APPEAL hand-back (#3827, D-3813-7, INV-PAY-118)", () => {
  /** A $100 appeal task on a cancelled $200 internet-banking payment, dismissed. */
  function dismissedAppeal(payment: { amountCents: number; refundedAmountCents: number }) {
    return {
      ...DISMISSED_BY_OFFICER,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: "refund-request-hand-back:req-1",
      amountCents: 10000,
      raisedAmountCents: 10000,
      payment: { id: "pay-1", bookingId: "booking-1", status: "PARTIALLY_REFUNDED", ...payment },
      booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
    };
  }

  it("reopens on its cancelled booking while the cash is still there", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: null } });

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
  });

  it("refuses once a later appeal has promised that cash back", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 10000 } });

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  // `INV-PAY-118`: an appeal's task is measured by the APPEAL's ceiling - every
  // open hand-back (a cancellation's own included) and the late-cash credit.
  it("measures it against every open hand-back, any kind", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));

    await reopen();

    expect(mocks.aggregate).toHaveBeenCalledWith({
      where: { paymentId: "pay-1", status: "OPEN", kind: "CANCELLED_BOOKING_HAND_BACK" },
      _sum: { amountCents: true },
    });
  });

  // #4124 review F2 (`INV-LOCK-002`): lock(1), then the Payment row, then the
  // appeal cap's reads, so no refunded-total writer, hand-back completion or
  // failed-later card refund debt (all Payment-row holders) lands between them.
  it("takes the Payment row after lock(1) and before every read the appeal cap makes", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));

    await reopen();

    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "pay-1");
    const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!;
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(paymentRowAt);
    const reads = [
      ...mocks.aggregate.mock.invocationCallOrder,
      ...mocks.creditAggregate.mock.invocationCallOrder,
      ...mocks.paymentRead.mock.invocationCallOrder,
    ];
    expect(reads).toHaveLength(4); // the two sums, the card-debt read and the payment
    for (const readAt of reads) expect(paymentRowAt).toBeLessThan(readAt);
  });

  it("an edit's hand-back takes its booking row, then its Payment row (#5197), never the appeal's cap reads", async () => {
    mocks.findUnique.mockResolvedValue({
      ...dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }),
      paymentId: "pay-1",
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: "edit-refund-hand-back:mod-1",
      booking: { memberId: "member-1", status: "CONFIRMED", organisation: null },
    });

    await reopen();

    // ALP-1004: the cap takes the Payment row a second time, re-entrant on the row the dismissal branch already holds
    // for every journal edit hand-back (kept as a defence in case that condition is ever narrowed), then reads the
    // payment afresh.
    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "paymentRow", "updateMany"]);
    expect(mocks.creditAggregate).not.toHaveBeenCalled();
  });

  // #4124: a card refund not yet made on the payment is money already
  // promised back, so a reopened appeal task cannot promise it again.
  it("refuses once a card refund not yet made has taken that cash", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));
    mocks.cardRefundOperations = [
      {
        id: "op-refused",
        type: "REFUND_BOOKING_MODIFICATION",
        status: "FAILED",
        idempotencyKey: "refund_request_req-0",
        amountCents: 2500,
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2500, stripeKeySuffix: "refused1" }],
        paymentTransactionId: null,
        createdAt: new Date("2026-06-20T00:00:00.000Z"),
        succeededAt: null,
      },
    ];

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses once the member already holds that cash as late-cash credit", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));
    mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: 5000 } });

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  // ALP-907 review (`INV-SSOT`, #4872): measured by the approval's own ceiling (`refundAppealApprovalCeiling`), so a
  // live superseded capture's hold-back comes off it too. Before, this branch left the hold-back out and reopened
  // past the ceiling the approval would have refused at. MUTATION: dropping the hold-back from the helper fails this.
  it("refuses past the approval's ceiling when a live superseded capture holds back the cash (#4872)", async () => {
    mocks.findUnique.mockResolvedValue(dismissedAppeal({ amountCents: 20000, refundedAmountCents: 10000 }));
    mocks.heldBackCents = 1;

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.heldBackRead).toHaveBeenCalledWith(tx, "pay-1");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * ALP-1034 (`INV-PAY-117`, `INV-ADDPAY-042`): a bank refund to re-confirm (the follow-up a voided bank-transfer refund
 * note raises) is netted from refundable cash while open, like an edit's hand-back. Dismissed and put back, it is
 * capped by the same figure as an edit's (`editHandBackCashCeiling`): the cash left once the open non-cancellation
 * hand-backs AND the card refunds the payment still owes are counted, read under its Payment row. Past it, refused.
 * MUTATION (applied 22 Dec 2026, then undone): sizing this branch with `refundableCashNetOfOpenHandBacks` again (no
 * card debt, the task read's snapshot, no Payment row) fails the first, fourth and fifth cases here.
 */
describe("reopening a dismissed bank refund void follow-up (ALP-1034, INV-PAY-117)", () => {
  /** A $100.00 bank refund to re-confirm on a $400.00 payment, nothing refunded since the void took it back out. */
  const DISMISSED_FOLLOW_UP = {
    ...DISMISSED_BY_OFFICER,
    paymentId: "pay-1",
    occurrenceKey: "bank-refund-void:pay-1:cn-1",
    amountCents: 10000,
    raisedAmountCents: 10000,
    payment: { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 40000, refundedAmountCents: 0 },
    booking: { memberId: "member-1", status: "CONFIRMED", organiserSettled: false, parentBookingId: null, payment: { source: "INTERNET_BANKING" }, organisation: null },
  };
  /** A card refund the payment still owes (an appeal's, refused by Stripe), on a card capture of the same payment. */
  const owedCard = (amountCents: number) => [{
    id: "op-appeal", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", idempotencyKey: "refund_request_req-1", amountCents,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents }], paymentTransactionId: null,
    createdAt: new Date("2026-06-25T00:00:00.000Z"), succeededAt: null,
  }];

  beforeEach(() => {
    mocks.findUnique.mockResolvedValue(DISMISSED_FOLLOW_UP);
  });

  it("one cent short of its $100.00 once $300.01 is owed by card: refused, with nothing written", async () => {
    mocks.cardRefundOperations = owedCard(30_001);

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("exactly $100.00 left once $300.00 is owed by card: reopened whole", async () => {
    mocks.cardRefundOperations = owedCard(30_000);

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany.mock.calls[0]![0].data).not.toHaveProperty("amountCents");
  });

  it("still nets the other open non-cancellation hand-backs, as before", async () => {
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 30_001 } });

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: "pay-1", status: "OPEN" }) }),
    );
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("reads the payment afresh under its row, not the task read's snapshot", async () => {
    // The snapshot says nothing refunded; under the lock $300.01 has gone back, so only $99.99 is free.
    mocks.freshPayment = { ...DISMISSED_FOLLOW_UP.payment, refundedAmountCents: 30_001 };

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("takes the Payment row after lock(1) and before the cap's reads; no booking row, never the appeal's parts", async () => {
    mocks.cardRefundOperations = owedCard(30_000);

    await reopen();

    // Not a journal hand-back: no booking row. lock(1), the task read, the Payment row, then the claim.
    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "paymentRow", "updateMany"]);
    const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder.at(-1)!;
    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenLastCalledWith(tx, "pay-1");
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(paymentRowAt);
    const reads = [...mocks.aggregate.mock.invocationCallOrder, ...mocks.paymentRead.mock.invocationCallOrder];
    expect(reads).toHaveLength(3); // how it was paid (ALP-1230), the open hand-backs, then the payment with its card refund rows
    for (const readAt of reads) expect(paymentRowAt).toBeLessThan(readAt);
    expect(mocks.creditAggregate).not.toHaveBeenCalled();
    expect(mocks.heldBackRead).not.toHaveBeenCalled();
  });

  it("with no payment, nothing is free: refused", async () => {
    mocks.findUnique.mockResolvedValue({ ...DISMISSED_FOLLOW_UP, paymentId: null, payment: null });

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(mocks.lockPaymentForRefundedTotal).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  /**
   * ALP-1055 (`INV-PAY-117`, `INV-ADDPAY-042`): a paid cancel since the dismissal sized its refund without the
   * follow-up, and a hand-settled one's own hand-back moves no refunded total until it is paid, so the cap above
   * cannot see it. All the cash still reads free here, yet the reopen is refused as an edit's is.
   * MUTATION (applied 23 Dec 2026, then undone): narrowing the after-cancel refusal back to edit hand-backs alone
   * fails the two refusal cases.
   */
  describe("once its booking is cancelled (ALP-1055)", () => {
    const DISMISSED_AT = DISMISSED_BY_OFFICER.completedAt;
    const ON_CANCELLED = { ...DISMISSED_FOLLOW_UP, booking: { ...DISMISSED_FOLLOW_UP.booking, status: "CANCELLED" } };
    const cancelledAt = (offsetMs: number) => ({ occurredAt: new Date(DISMISSED_AT.getTime() + offsetMs) });
    const dismissedOn = (bookingStatusAtClosure?: string) => ({ metadata: bookingStatusAtClosure ? { bookingStatusAtClosure } : {} });

    beforeEach(() => {
      mocks.findUnique.mockResolvedValue(ON_CANCELLED);
    });

    it("dismissed on the live booking, then cancelled with every cent still free: refused as counted by the cancellation, nothing written", async () => {
      for (const [audit, latest] of [[dismissedOn("CONFIRMED"), cancelledAt(60_000)], [dismissedOn("CONFIRMED"), null], [dismissedOn("CANCELLED"), cancelledAt(60_000)]] as const) {
        mocks.dismissalAudit = audit;
        mocks.latestCancellation = latest;
        const refusal = await reopen().catch((err: unknown) => err);
        expect(refusal).toBeInstanceOf(ReopenCountedByCancellationError);
        expect(refusal).toMatchObject({ status: 409, message: bankRefundVoidFollowUpReopenAfterCancelMessage(ON_CANCELLED.booking) });
      }
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it("names the bank refund to re-confirm, not an edit refund", () => {
      const message = bankRefundVoidFollowUpReopenAfterCancelMessage(ON_CANCELLED.booking);
      expect(message).toContain("bank refund to re-confirm");
      expect(message).not.toBe(EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE);
      // ALP-1055 review: one builder for both; the edit's wording is exactly what it was.
      expect(message).toBe(EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE.replace("edit refund", "bank refund to re-confirm"));
      expect(EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE).toBe(
        "This booking has been cancelled since this edit refund was dismissed, and the cancellation's refund was worked out without it. Putting it back on the queue would promise the member money the cancellation already accounted for. If more is owed, raise it against the cancelled booking, for example as a refund appeal.",
      );
    });

    it("an older dismissal with no booking status recorded, and no cancellation since, is refused to check by hand", async () => {
      for (const audit of [dismissedOn(), { metadata: { bookingStatusAtClosure: null } }, null]) {
        mocks.dismissalAudit = audit;
        mocks.latestCancellation = cancelledAt(-60_000);
        const refusal = await reopen().catch((err: unknown) => err);
        expect(refusal).not.toBeInstanceOf(ReopenCountedByCancellationError);
        expect(refusal).toMatchObject({ status: 409, message: REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE });
      }
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("CONTROL: dismissed after the cancellation, which never counted it, it reopens within the cap", async () => {
      mocks.dismissalAudit = dismissedOn("CANCELLED");
      mocks.latestCancellation = cancelledAt(-60_000);

      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });

      mocks.cardRefundOperations = owedCard(30_001);
      await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    });

    /**
     * ALP-1055 review: dismissed after the cancel, it competes with the cancel's own open hand-back and any appeal
     * approved since for the same cash, so its cap is the appeal's figure (`refundAppealApprovalCeiling`), which nets
     * every open hand-back. $400 taken, the cancel's $300 still open, an appeal's $100 approved since: nothing is free.
     * MUTATION (applied 23 Dec 2026, then undone): capping it by the edit's figure again (`editHandBackCashCeiling`,
     * blind to the cancel's own hand-back) reopens it, $500 promised against $400, and fails this case.
     */
    it("dismissed after the cancellation, with the cancel's $300 and an appeal's $100 still open: refused, nothing written", async () => {
      mocks.dismissalAudit = dismissedOn("CANCELLED");
      mocks.latestCancellation = cancelledAt(-60_000);
      const openHandBacks = (appealCents: number) => async ({ where }: { where: { OR?: unknown } }) =>
        ({ _sum: { amountCents: where.OR ? appealCents : 30_000 + appealCents } }); // the edit's sum leaves the cancel's own out

      mocks.aggregate.mockImplementation(openHandBacks(10_000));
      await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();

      // CONTROL: no appeal since, only the cancel's own $300 open: the $100 it was sized without is free again.
      mocks.aggregate.mockImplementation(openHandBacks(0));
      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenLastCalledWith(tx, "pay-1");
    });

    it("CONTROL: on the live booking it reads no cancellation records", async () => {
      mocks.findUnique.mockResolvedValue(DISMISSED_FOLLOW_UP);
      mocks.dismissalAudit = null;
      mocks.latestCancellation = cancelledAt(60_000);

      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
    });
  });
});

/**
 * #3949 (`INV-PAY-137`): the same two keys on a joiner's booking the group
 * organiser paid for by internet banking. The rules are unchanged - the group
 * cancel nets an open edit refund as a member's cancel does - and the refusal
 * names the organiser, whose money it is.
 */
describe("reopening a dismissed hand-back on a joiner the organiser paid for by internet banking (#3949)", () => {
  const GROUP_CHILD = { organiserSettled: true, parentBookingId: "organiser-booking", payment: { source: "INTERNET_BANKING" } };
  function dismissedOnGroupChild(occurrenceKey: string, status: string) {
    return {
      ...DISMISSED_BY_OFFICER,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey,
      amountCents: 1500,
      raisedAmountCents: 1500,
      payment: { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 4000 },
      booking: { memberId: "member-1", status, organisation: null, ...GROUP_CHILD },
    };
  }

  it("refuses an edit's after the group cancel, naming the organiser", async () => {
    mocks.findUnique.mockResolvedValue(dismissedOnGroupChild("edit-refund-hand-back:mod-1", "CANCELLED"));
    mocks.latestCancellation = { occurredAt: new Date("2026-06-21T00:00:00.000Z") };

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: editRefundHandBackReopenAfterCancelMessage(GROUP_CHILD) });
    expect(editRefundHandBackReopenAfterCancelMessage(GROUP_CHILD)).toBe(
      "This group booking has been cancelled since this edit refund was dismissed, and the cancellation's refund to the group organiser was worked out without it. Putting it back on the queue would promise the organiser money the cancellation already accounted for. If more is owed, raise it against the cancelled booking, for example as a refund appeal.",
    );
    expect(editRefundHandBackReopenAfterCancelMessage({ ...GROUP_CHILD, organiserSettled: false })).toBe(EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("puts an edit's back on a live child, and an appeal's on the cancelled one, while the cash is still there", async () => {
    for (const [key, status] of [["edit-refund-hand-back:mod-1", "PAID"], ["refund-request-hand-back:req-1", "CANCELLED"]] as const) {
      mocks.updateMany.mockClear();
      mocks.findUnique.mockResolvedValue(dismissedOnGroupChild(key, status));
      mocks.aggregate.mockResolvedValue({ _sum: { amountCents: null } });

      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    }
  });

  // ALP-907 (owner decision, 18 Dec 2026): the cancellation's own on the group child, once an appeal took part of its
  // cash, goes back for the rest, and the answer says the refund is the organiser's.
  it("puts the cancellation's own back for the cash still free, and says the refund goes to the organiser", async () => {
    mocks.findUnique.mockResolvedValue({ ...dismissedOnGroupChild("", "CANCELLED"), occurrenceKey: null });
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 5000 } }); // $60.00 free, $50.00 promised: $10.00 left

    await expect(reopen()).resolves.toMatchObject({
      status: ManualRefundTaskStatus.OPEN,
      reopenedForLess: { dismissedCents: 1500, reopenedCents: 1000, raisedCents: 1000, payee: "organiser" },
    });
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amountCents: 1000, raisedAmountCents: 1000 }) }));
  });

  // With nothing left it is still refused, naming the organiser (`INV-PAY-137`).
  it("refuses the cancellation's own when none of its cash is free, naming the organiser", async () => {
    mocks.findUnique.mockResolvedValue({ ...dismissedOnGroupChild("", "CANCELLED"), occurrenceKey: null });
    mocks.aggregate.mockResolvedValue({ _sum: { amountCents: 6000 } }); // $60.00 free, all of it promised

    await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE });
    expect(REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE).toContain("group organiser");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * #5197: a dispute-loss hand-back (a cancellation's own, or an edit's held by a dispute) dismissed while its card
 * dispute read lost. Only a lost dispute lets an edit's be dismissed once its booking is cancelled (#4516, owner
 * decision 18 Nov 2026), and then the cancel counted it as going back: a dismissal whose own audit row read the
 * booking cancelled, with no cancellation since, is spared the after-cancel refusal. Reopening a dispute-loss
 * hand-back owes the member again, so its debt is restored.
 */
describe("reopening a dispute-loss hand-back (#5197)", () => {
  const DISMISSED_AT = new Date("2026-06-20T03:00:00.000Z");
  const LOST_EDIT = {
    ...DISMISSED_BY_OFFICER,
    paymentId: "pay-1",
    occurrenceKey: "edit-refund-hand-back:mod-1",
    amountCents: 10000,
    raisedAmountCents: 10000,
    completedAt: DISMISSED_AT,
    payment: { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 40000, refundedAmountCents: 0 },
    booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
  };
  const dispute = (status: string) => ({ stripeDisputeId: "dp_1", status, amountCents: 40000, paymentId: "pay-1" });
  const cancelledAt = (offsetMs: number) => ({ occurredAt: new Date(DISMISSED_AT.getTime() + offsetMs) });
  const dismissedOn = (bookingStatusAtClosure?: string) => ({ metadata: bookingStatusAtClosure ? { bookingStatusAtClosure } : {} });

  it("an officer reopens an edit's dismissed after its booking was cancelled, and its debt is restored", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    mocks.dismissalAudit = dismissedOn("CANCELLED");
    mocks.latestCancellation = cancelledAt(-60_000);

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({
      bookingId: "booking-1", taskId: "task-1", amountCents: 10000, origin: "OFFICER", actorMemberId: "admin-1",
    }));
  });

  it("MUTATION: dismissed on a live booking, or cancelled again since, it is refused as counted by the cancellation", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    for (const [audit, latest] of [[dismissedOn("PAID"), null], [dismissedOn("CANCELLED"), cancelledAt(60_000)], [dismissedOn(), cancelledAt(60_000)]] as const) {
      mocks.dismissalAudit = audit;
      mocks.latestCancellation = latest;
      const refusal = await reopen().catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(ReopenCountedByCancellationError);
      expect(refusal).toMatchObject({ status: 409, message: EDIT_REFUND_HAND_BACK_REOPEN_AFTER_CANCEL_MESSAGE });
    }
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: an older dismissal with no booking status recorded, and no cancellation since, is refused to check by hand, never as counted", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    for (const audit of [dismissedOn(), { metadata: { bookingStatusAtClosure: null } }, null]) {
      mocks.dismissalAudit = audit;
      mocks.latestCancellation = cancelledAt(-60_000);
      const refusal = await reopen().catch((err: unknown) => err);
      expect(refusal).not.toBeInstanceOf(ReopenCountedByCancellationError);
      expect(refusal).toMatchObject({ status: 409, message: REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE });
    }
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
  });

  it("MUTATION: a REFUNDED event after the dismissal that is not a cancellation, or a settlement marker, is not read as one", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    const notCancellations = [
      // Another hand-back marked paid (manual-refund-task-resolution.ts), a member cancel's card refund row closing, a
      // duplicate capture's refund, a capacity race's refund, and a #2262 marker stored as CANCELLED.
      { type: "REFUNDED", reason: "manual_refund_completed" },
      { type: "REFUNDED", reason: cancelCardRefundEventReason({ cardRefundCents: 10000, policy: null, shortfall: false, format: CLUB_FORMAT_TEST }) },
      { type: "REFUNDED", reason: DUPLICATE_CAPTURE_REFUND_EVENT_REASON },
      { type: "REFUNDED", reason: CAPACITY_RACE_REFUND_EVENT_REASON },
      { type: "REFUNDED", reason: null },
      { type: "CANCELLED", reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON },
    ];
    for (const event of notCancellations) {
      mocks.dismissalAudit = dismissedOn("CANCELLED");
      mocks.latestCancellation = { ...cancelledAt(60_000), ...event };
      await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });
    }
    expect(mocks.updateMany).toHaveBeenCalledTimes(notCancellations.length);

    // With no recorded status it falls through to "check by hand", never to "counted".
    mocks.updateMany.mockClear();
    mocks.dismissalAudit = dismissedOn();
    mocks.latestCancellation = { ...cancelledAt(60_000), type: "REFUNDED", reason: "manual_refund_completed" };
    const refusal = await reopen().catch((err: unknown) => err);
    expect(refusal).not.toBeInstanceOf(ReopenCountedByCancellationError);
    expect(refusal).toMatchObject({ status: 409, message: REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: an organiser's group cancel refunding the beds after the dismissal still reads as the cancellation that counted it", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    for (const audit of [dismissedOn("CANCELLED"), dismissedOn()]) {
      mocks.dismissalAudit = audit;
      mocks.latestCancellation = { ...cancelledAt(60_000), type: "REFUNDED", reason: GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON };
      const refusal = await reopen().catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(ReopenCountedByCancellationError);
    }
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("a lost claim restores nothing", async () => {
    mocks.findUnique.mockResolvedValue(LOST_EDIT);
    mocks.dismissalAudit = dismissedOn("CANCELLED");
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await expect(reopen()).rejects.toMatchObject({ message: REOPEN_RACED_MESSAGE });
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
  });

  /**
   * ALP-1004 (`INV-PAY-117`): an edit's dismissed after the cancel for a lost dispute passes the timing check, then is
   * capped by the cash left once the open hand-backs AND the card refunds the payment still owes (an appeal's in flight,
   * or refused by Stripe) are counted. Past it, refused at either door, never reopened for less.
   */
  describe("capped by the card refunds the payment still owes (ALP-1004)", () => {
    /** An approved appeal's card refund on the $400.00 payment, not yet made. */
    const owedCard = (amountCents: number) => [{
      id: "op-appeal", type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", idempotencyKey: "refund_request_req-1", amountCents,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents }], paymentTransactionId: null,
      createdAt: new Date("2026-06-25T00:00:00.000Z"), succeededAt: null,
    }];
    const doors = [
      ["the officer", () => reopen()],
      ["a late win", () => reopenHandBackAfterLateWin({ taskId: "task-1", disputeId: "dp_1" })],
    ] as const;

    beforeEach(() => {
      mocks.findUnique.mockResolvedValue(LOST_EDIT);
      mocks.dismissalAudit = dismissedOn("CANCELLED");
      mocks.disputes = [dispute("WON")];
    });

    it.each(doors)("%s: one cent short of the $100.00 once $300.01 is owed by card, refused with nothing written", async (_door, door) => {
      mocks.cardRefundOperations = owedCard(30_001);

      await expect(door()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it.each(doors)("%s: the whole $400.00 owed by card leaves nothing, refused", async (_door, door) => {
      mocks.cardRefundOperations = owedCard(40_000);

      await expect(door()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it.each(doors)("%s: exactly $100.00 left once $300.00 is owed by card, reopened whole", async (_door, door) => {
      mocks.cardRefundOperations = owedCard(30_000);

      await expect(door()).resolves.toBeTruthy();
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
      expect(mocks.updateMany.mock.calls[0]![0].data).not.toHaveProperty("amountCents");
    });

    it("reads the payment afresh under its row, not the task read's snapshot", async () => {
      // The snapshot says nothing refunded; under the lock $300.01 has gone back, so only $99.99 is free.
      mocks.freshPayment = { ...LOST_EDIT.payment, refundedAmountCents: 30_001 };

      await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    // ALP-1062: on its cancelled booking the cap is the appeal's figure, every read of it under the Payment row.
    it("takes the Payment row after lock(1) and before every read the appeal's figure makes", async () => {
      mocks.cardRefundOperations = owedCard(30_000);

      await reopen();

      const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder.at(-1)!;
      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenLastCalledWith(tx, "pay-1");
      expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(paymentRowAt);
      const reads = [
        ...mocks.aggregate.mock.invocationCallOrder,
        ...mocks.creditAggregate.mock.invocationCallOrder,
        ...mocks.paymentRead.mock.invocationCallOrder,
        ...mocks.heldBackRead.mock.invocationCallOrder,
      ];
      expect(mocks.creditAggregate).toHaveBeenCalled();
      expect(mocks.heldBackRead).toHaveBeenCalledWith(tx, "pay-1");
      for (const readAt of reads) expect(paymentRowAt).toBeLessThan(readAt);
    });

    /**
     * ALP-1062 (`INV-PAY-117`): dismissed after the cancel for a lost dispute, it competes with the cancel's own open
     * hand-back for the same cash, which the edit's figure leaves out (it has no occurrence key). $400 taken, the
     * cancel's $300 open, an appeal's $100 owed by card: nothing is free, refused at either door.
     * MUTATION (applied 23 Dec 2026, then undone): capping it by the edit's figure again (`editHandBackCashCeiling`)
     * reopens it, $500 promised against $400, and fails this case.
     */
    it.each(doors)("%s: with the cancel's own $300.00 open and an appeal's $100.00 owed by card, refused with nothing written", async (_door, door) => {
      mocks.cardRefundOperations = owedCard(10_000);
      mocks.aggregate.mockImplementation(async ({ where }: { where: { OR?: unknown } }) =>
        ({ _sum: { amountCents: where.OR ? null : 30_000 } })); // the edit's sum leaves the cancel's own out

      await expect(door()).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });
  });

  describe("by the app, for a late win", () => {
    const lateWin = () => reopenHandBackAfterLateWin({ taskId: "task-1", disputeId: "dp_1" });

    it("bounds its lock waits before lock(1), reopens as STRIPE with no actor, names the dispute and marks the task", async () => {
      mocks.findUnique.mockResolvedValue(LOST_EDIT);
      mocks.disputes = [dispute("WON")];
      mocks.dismissalAudit = dismissedOn("CANCELLED");

      await expect(lateWin()).resolves.toBe("reopened");

      expect(calls[0]).toContain("lock_timeout");
      expect(calls[1]).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.restoreHandBackObligation).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({ origin: "STRIPE", actorMemberId: null }));
      const audit = mocks.createAuditLog.mock.calls[0]![0];
      expect(audit).not.toHaveProperty("actorMemberId");
      expect(audit.metadata).toMatchObject({ lateWinDisputeId: "dp_1", dismissedByMemberId: "officer-9" });
      const key = stripeDisputeLateWinReopenKey("dp_1", "task-1");
      expect(mocks.alertCooldownCreateMany).toHaveBeenCalledWith({ data: [{ key, lastAlertedAt: expect.any(Date) }], skipDuplicates: true });
    });

    it("answers a task already open without writing anything", async () => {
      mocks.findUnique.mockResolvedValue({ ...LOST_EDIT, status: ManualRefundTaskStatus.OPEN });

      await expect(lateWin()).resolves.toBe("already-open");
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.alertCooldownCreateMany).not.toHaveBeenCalled();
    });

    it("MUTATION: refuses when its dispute no longer reads won on the task's payment", async () => {
      mocks.findUnique.mockResolvedValue(LOST_EDIT);
      for (const disputes of [[dispute("LOST")], [{ ...dispute("WON"), paymentId: "pay-other" }]]) {
        mocks.disputes = disputes;
        await expect(lateWin()).rejects.toMatchObject({ status: 409, message: LATE_WIN_REOPEN_NOT_WON_MESSAGE });
      }
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    // ALP-907: a cancellation's own dismissed for a lost dispute is capped like an officer's reopen, but the app never
    // changes an amount by itself: a redelivered win must plan the same reopens with the same cents. An appeal
    // approved since took its cash, so the late win's reopen is refused before the claim; `settleLateWinHandBacks`
    // lists it as not reopened with the reason, and no marker is written. With part still free the reason says an
    // officer's reopen puts it back for that part; with none, it is the officer's own refusal.
    it("refuses a cancellation's own once an open appeal hand-back has taken its cash, part or all: no claim, no marker", async () => {
      for (const [promisedCents, message] of [[3000, LATE_WIN_REOPEN_PART_FREE_MESSAGE], [5000, REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE]] as const) {
        mocks.findUnique.mockResolvedValue({ ...LOST_EDIT, occurrenceKey: null, amountCents: 4000, raisedAmountCents: 4000, payment: { ...LOST_EDIT.payment, amountCents: 5000 } });
        mocks.disputes = [dispute("WON")];
        mocks.aggregate.mockResolvedValue({ _sum: { amountCents: promisedCents } }); // the appeal's open hand-back

        await expect(lateWin()).rejects.toMatchObject({ status: 409, message });
      }
      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.lowerReopenedHandBackObligation).not.toHaveBeenCalled();
      expect(mocks.alertCooldownCreateMany).not.toHaveBeenCalled();
    });

    it("keeps the officer's other rules: a machine's dismissal is refused", async () => {
      mocks.findUnique.mockResolvedValue({ ...LOST_EDIT, completedByMemberId: null });
      mocks.disputes = [dispute("WON")];

      await expect(lateWin()).rejects.toMatchObject({ message: REOPEN_ONLY_OFFICER_DISMISSAL_MESSAGE });
    });
  });
});

/**
 * #5480: an officer's reopen restores the refund debt of EVERY journal hand-back, not only a dispute-loss one (#5197).
 * A card shortfall's part to check keeps its dismissal, which withdraws its debt (owner decision, 15 Nov 2026), so
 * put back on the queue it owes the member again. Every journal hand-back takes its booking row straight after the task
 * read (the order its completion and dismissal take), because the restored debt reads its debtor under it. MUTATION:
 * narrowing `restoreReopenedHandBackDebt` back to `isDisputeLossHandBack` fails the first two cases.
 */
describe("reopening any journal hand-back restores its debt (#5480)", () => {
  const CHECK_PART = {
    ...DISMISSED_BY_OFFICER,
    paymentId: "pay-1",
    occurrenceKey: "cancel-card-shortfall:booking-1:check",
    amountCents: 6000,
    raisedAmountCents: 6000,
    booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
  };

  it("a card shortfall's part to check: booking row first, then its debt posted again for the officer", async () => {
    mocks.findUnique.mockResolvedValue(CHECK_PART);

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });

    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "bookingRow", "findUniqueOrThrow", "updateMany"]);
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledWith(tx, expect.anything(), {
      bookingId: "booking-1", taskId: "task-1", amountCents: 6000, origin: "OFFICER", actorMemberId: "admin-1",
      reason: "Hand-back put back on the queue by an officer: the refund is owed again",
    });
    expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.restoreHandBackObligation.mock.invocationCallOrder[0]!);
  });

  it("an approved appeal's bank part takes its Payment row; the concession is the reversed R05's, never decided here", async () => {
    mocks.findUnique.mockResolvedValue({
      ...CHECK_PART,
      occurrenceKey: "refund-request-hand-back:req-1",
      payment: { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 20000, refundedAmountCents: 0 },
    });

    await reopen();

    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany"]);
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({ origin: "OFFICER" }));
    expect(mocks.restoreHandBackObligation.mock.calls[0]![2]).not.toHaveProperty("concession");
  });

  // #5355: a hand-back the member declined (the club kept it) has its close-out reversed, after the claim and before the
  // restore, under its Payment row (the keep's order). MUTATION: skipping the reversal fails the first case; reversing
  // on any other outcome fails the second.
  it("#5355: a kept hand-back (a card shortfall's bank part): Payment row before the claim, then its close-out reversed, then the restore", async () => {
    mocks.findUnique.mockResolvedValue({ ...CHECK_PART, occurrenceKey: "cancel-card-shortfall:booking-1", dismissalOutcome: "CLUB_KEEPS" });

    await reopen();

    expect(calls.filter((call) => !call.startsWith("lock:"))).toEqual(["findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany"]);
    expect(mocks.reverseHandBackCloseOut).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), { bookingId: "booking-1", taskId: "task-1", actorMemberId: "admin-1" });
    expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.reverseHandBackCloseOut.mock.invocationCallOrder[0]!);
    expect(mocks.reverseHandBackCloseOut.mock.invocationCallOrder[0]).toBeLessThan(mocks.restoreHandBackObligation.mock.invocationCallOrder[0]!);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ dismissalOutcome: null, setAsideAt: null, setAsideNote: null, setAsideByMemberId: null }),
    }));
  });

  it("#5355: one raised in error is restored like any dismissal, with no close-out to reverse and no Payment row before the claim", async () => {
    mocks.findUnique.mockResolvedValue({ ...CHECK_PART, occurrenceKey: "cancel-card-shortfall:booking-1", dismissalOutcome: "RAISED_IN_ERROR" });

    await reopen();

    expect(calls).not.toContain("paymentRow");
    expect(mocks.reverseHandBackCloseOut).not.toHaveBeenCalled();
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledTimes(1);
  });

  // ALP-1136 (`INV-PAY-188`). MUTATION: reading the cash before the receipt is back refuses this reopen, and skipping the
  // newer-task check fails the next test.
  describe("a late bank transfer closed as money that never arrived", () => {
    const NEVER_ARRIVED = { ...CHECK_PART, occurrenceKey: "later-cash-hand-back:pay-1:30000", dismissalOutcome: "RAISED_IN_ERROR", lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 };

    it("puts the receipt back under the Payment row, before the claim (whose amount is capped at the cash it holds) and the debt", async () => {
      mocks.findUnique.mockResolvedValue(NEVER_ARRIVED);

      await reopen();

      const steps = calls.filter((call) => !call.startsWith("lock:"));
      expect(steps.filter((step) => ["paymentRow", "receipt back", "updateMany"].includes(step))).toEqual(["paymentRow", "receipt back", "updateMany"]);
      expect(mocks.refuseIfNewerLateCashTask).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ id: "task-1" }));
      expect(mocks.putNeverArrivedReceiptBack).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({ lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 }));
      expect(mocks.putNeverArrivedReceiptBack.mock.invocationCallOrder[0]).toBeLessThan(mocks.restoreHandBackObligation.mock.invocationCallOrder[0]!);
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ receiptPutBackCents: 18_000 }) }), tx);
    });

    it("MUTATION: is refused with no officer on record as closing it, and claims neither a newer task nor an automatic refund", async () => {
      mocks.findUnique.mockResolvedValue({ ...NEVER_ARRIVED, completedByMemberId: null });

      await expect(reopen()).rejects.toMatchObject({ status: 409, message: REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE });

      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("is refused beside a newer task, leaving the receipt and the debt alone", async () => {
      mocks.findUnique.mockResolvedValue(NEVER_ARRIVED);
      mocks.refuseIfNewerLateCashTask.mockRejectedValueOnce(new Error("newer"));

      await expect(reopen()).rejects.toThrow("newer");

      expect(mocks.putNeverArrivedReceiptBack).not.toHaveBeenCalled();
      expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
    });
  });

  it("CONTROL: a task the journal holds no hand-back debt for (a group organiser's) takes no booking row and restores nothing", async () => {
    mocks.findUnique.mockResolvedValue({ ...CHECK_PART, occurrenceKey: "group-organiser-hand-back:settlement-1" });

    await expect(reopen()).resolves.toMatchObject({ status: ManualRefundTaskStatus.OPEN });

    expect(calls).not.toContain("bookingRow");
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
  });
});

/**
 * #5355 (review MEDIUM 2, `INV-LOCK-002`): a reopen an older server left unfinished (an OPEN task still carrying its
 * `dismissalOutcome`) is finished before a closure door's claim, and the door runs once more, exactly once. The order
 * is the reopen's own: `lock(1)`, the task read, the booking row, the task re-read under it, a kept hand-back's
 * Payment row, the guarded claim, the journal undo, the audit entry. MUTATION: moving the claim after the restore,
 * taking the Payment row for every outcome, dropping the claim's `dismissalOutcome` guard, restoring after a lost
 * claim, or retrying a second finding each fails a case here.
 */
describe("finishing a reopen an older server left unfinished (#5355)", () => {
  const UNFINISHED = {
    ...DISMISSED_BY_OFFICER,
    status: ManualRefundTaskStatus.OPEN,
    paymentId: "pay-1",
    occurrenceKey: "cancel-card-shortfall:booking-1",
    amountCents: 6000,
    raisedAmountCents: 6000,
    dismissalOutcome: "RAISED_IN_ERROR",
    neverArrivedReceiptCents: null,
    booking: { memberId: "member-1", status: "CANCELLED", organisation: null },
  };

  /** A closure door that finds the unfinished reopen `findings` times, then closes the task. */
  function closureDoor(findings = 1) {
    const door = vi.fn(async () => {
      calls.push("door");
      return "closed";
    });
    for (let found = 0; found < findings; found += 1) {
      door.mockImplementationOnce(async () => {
        calls.push("door");
        throw new UnfinishedReopenError("task-1");
      });
    }
    return door;
  }

  const finishing = (door: () => Promise<unknown>) => finishingUnfinishedReopen("task-1", "admin-1", door);

  beforeEach(() => {
    mocks.restoreHandBackObligation.mockImplementation(async () => { calls.push("restore"); });
    mocks.reverseHandBackCloseOut.mockImplementation(async () => { calls.push("reverse close-out"); });
    mocks.createAuditLog.mockImplementation(async () => { calls.push("audit"); });
    mocks.findUnique.mockResolvedValue(UNFINISHED);
  });

  afterEach(() => {
    for (const logged of [mocks.restoreHandBackObligation, mocks.reverseHandBackCloseOut, mocks.createAuditLog]) logged.mockReset();
  });

  it("a door that finds nothing unfinished runs once, and no finishing transaction opens", async () => {
    const door = closureDoor(0);

    await expect(finishing(door)).resolves.toBe("closed");

    expect(door).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("MUTATION: sets its credit notes against it again, as this release's own reopen does (ALP-1230)", async () => {
    const { setNotesAgainstReopenedHandBack } = await import("@/lib/xero-inbound/uncounted-note-refunds");
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, paymentId: "payment-1" });

    await expect(finishing(closureDoor())).resolves.toBe("closed");

    expect(setNotesAgainstReopenedHandBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), { bookingId: "booking-1", paymentId: "payment-1" });
  });

  it("any other refusal of the door is the door's answer: nothing is finished and nothing retried", async () => {
    const refusal = new Error("This refund has already been dealt with.");
    const door = vi.fn(async () => { throw refusal; });

    await expect(finishing(door)).rejects.toBe(refusal);

    expect(door).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("raised in error: lock(1), the booking row, the guarded claim, the restore, the audit, and no Payment row; then the door once more", async () => {
    const door = closureDoor();

    await expect(finishing(door)).resolves.toBe("closed");

    expect(calls).toEqual([
      "door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "updateMany", "restore", "audit", "door",
    ]);
    expect(door).toHaveBeenCalledTimes(2);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.lockBookingRow).toHaveBeenCalledExactlyOnceWith(tx, "booking-1");
    // The claim is guarded on what it read: OPEN and still carrying that outcome, so of two doors one finishes it.
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: null },
      data: { dismissalOutcome: null, neverArrivedReceiptCents: null, setAsideAt: null, setAsideNote: null, setAsideByMemberId: null },
    });
    expect(mocks.restoreHandBackObligation).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
      bookingId: "booking-1", taskId: "task-1", amountCents: 6000, origin: "OFFICER", actorMemberId: "admin-1",
    }));
    expect(mocks.reverseHandBackCloseOut).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "booking-payment.manual-refund-task.reopen",
      actorMemberId: "admin-1",
      subjectMemberId: "member-1",
      entityId: "task-1",
      metadata: expect.objectContaining({ dismissalOutcome: "RAISED_IN_ERROR", finishesOlderReopen: "true" }),
    }), tx);
  });

  it("the club kept it: its Payment row is taken before the claim, and its close-out reversed before the restore", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: "CLUB_KEEPS" });
    const door = closureDoor();

    await finishing(door);

    expect(calls).toEqual([
      "door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany",
      "reverse close-out", "restore", "audit", "door",
    ]);
    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledExactlyOnceWith(tx, "pay-1");
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, dismissalOutcome: "CLUB_KEEPS", neverArrivedReceiptCents: null },
    }));
  });

  it("ALP-1136: an older server left a late transfer's receipt at 0: put back under its Payment row where no newer task holds the money", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });

    await finishing(closureDoor());

    expect(calls).toEqual([
      "door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany",
      "receipt back", "restore", "audit", "door",
    ]);
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, dismissalOutcome: null, neverArrivedReceiptCents: 18_000 },
    }));
    expect(mocks.newerLateCashTaskMayHoldMoneyOf).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ id: "task-1" }));
    expect(mocks.queueNeverArrivedReread).not.toHaveBeenCalled();
    expect(mocks.rereadInvoiceOfNeverArrivedTask).not.toHaveBeenCalled();
  });

  it("ALP-1136: where a newer task may hold the money, it is closed again as never arrived, by no officer, so no server puts it back: the debt withdrawn, the receipt left at 0, the reading of its invoice stored with it, then read", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);

    await finishing(closureDoor());

    expect(calls).toEqual([
      "door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany", "withdraw", "audit", "store reread", "reread", "door",
    ]);
    expect(mocks.queueNeverArrivedReread).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ id: "task-1" }));
    expect(mocks.rereadInvoiceOfNeverArrivedTask).toHaveBeenCalledExactlyOnceWith({ taskId: "task-1", eventId: "event-1" });
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN, dismissalOutcome: null, neverArrivedReceiptCents: 18_000 },
      data: { status: ManualRefundTaskStatus.DISMISSED, completedAt: new Date("2026-07-01T00:00:00.000Z"), completedByMemberId: null, dismissalOutcome: "RAISED_IN_ERROR", setAsideAt: null, setAsideNote: null, setAsideByMemberId: null },
    });
    expect(mocks.withdrawRefundObligation).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({ bookingId: "booking-1", scope: "hand-back", id: "task-1" }));
    expect(mocks.createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "booking-payment.manual-refund-task.dismiss", entityId: "task-1" }), tx);
  });

  it.each([
    ["not-read", `This refund task has already been closed. ${HAND_BACK_NEVER_ARRIVED_NOT_READ}`],
    ["retrying", `This refund task has already been closed. ${HAND_BACK_NEVER_ARRIVED_RETRYING}`],
    ["read", "This refund task has already been closed."],
  ] as const)("MUTATION: ALP-1136: closed again by the app, its invoice %s: the door's refusal says what is left to do", async (read, message) => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);
    mocks.rereadInvoiceOfNeverArrivedTask.mockResolvedValueOnce(read);
    const door = closureDoor();
    door.mockImplementationOnce(async () => { throw new ManualBookingPaymentError("This refund task has already been closed.", 409); });

    await expect(finishing(door)).rejects.toMatchObject({ status: 409, message });
  });

  it("MUTATION: ALP-1136: the app's re-close lost its claim: nothing withdrawn, no audit entry, and no reading stored or run", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await finishing(closureDoor());

    expect(calls).toEqual(["door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "paymentRow", "updateMany", "door"]);
    expect(mocks.withdrawRefundObligation).not.toHaveBeenCalled();
    expect(mocks.queueNeverArrivedReread).not.toHaveBeenCalled();
    expect(mocks.rereadInvoiceOfNeverArrivedTask).not.toHaveBeenCalled();
  });

  it("a kept hand-back with no payment takes no Payment row", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: "CLUB_KEEPS", paymentId: null });

    await finishing(closureDoor());

    expect(calls).not.toContain("paymentRow");
    expect(calls).toContain("reverse close-out");
  });

  it("a lost claim (another door finished it first) undoes nothing and writes no audit entry; the door still runs once more", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const door = closureDoor();

    await expect(finishing(door)).resolves.toBe("closed");

    expect(calls).toEqual(["door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "updateMany", "door"]);
    expect(mocks.restoreHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("found already finished under the booking row: no claim, no undo, no audit entry", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null });
    const door = closureDoor();

    await expect(finishing(door)).resolves.toBe("closed");

    expect(calls).toEqual(["door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "bookingRow", "findUniqueOrThrow", "door"]);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("a task deleted meanwhile: nothing is locked beyond lock(1), and the door answers for itself", async () => {
    mocks.findUnique.mockResolvedValue(null);
    const door = closureDoor();

    await expect(finishing(door)).resolves.toBe("closed");

    expect(calls).toEqual(["door", "lock:SELECT pg_advisory_xact_lock(1)", "findUnique", "door"]);
  });

  it("a second finding on the retry is a 409 asking the officer to refresh: one finish, two door runs, never a third", async () => {
    const door = closureDoor(2);

    await expect(finishing(door)).rejects.toMatchObject({ message: UNFINISHED_REOPEN_RACED_MESSAGE, status: 409 });

    expect(door).toHaveBeenCalledTimes(2);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: ALP-1223: the app closed it again and read its invoice in part, then an older server put it back once more: the 409 still says to sync, as no email will", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);
    mocks.rereadInvoiceOfNeverArrivedTask.mockResolvedValueOnce("not-read");

    await expect(finishing(closureDoor(2))).rejects.toMatchObject({ message: `${UNFINISHED_REOPEN_RACED_MESSAGE} ${HAND_BACK_NEVER_ARRIVED_NOT_READ}`, status: 409 });
  });

  it("MUTATION: ALP-1223: the same when the door itself breaks after the app closed the task again: the officer still reads what the invoice needs, and the failure is logged", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);
    mocks.rereadInvoiceOfNeverArrivedTask.mockResolvedValueOnce("not-read");
    const broken = new Error("connection dropped");
    const door = closureDoor();
    door.mockImplementationOnce(async () => { throw broken; });

    await expect(finishing(door)).rejects.toMatchObject({ message: `${UNFINISHED_REOPEN_RACED_MESSAGE} ${HAND_BACK_NEVER_ARRIVED_NOT_READ}`, status: 409 });
    expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ err: broken, taskId: "task-1" }), expect.any(String));
  });

  it("MUTATION: ALP-1223: the invoice was read in full, so there is nothing to add: the door's own failure is passed on, not turned into a 409", async () => {
    mocks.findUnique.mockResolvedValue({ ...UNFINISHED, dismissalOutcome: null, lateCashReceiptId: "receipt-2", neverArrivedReceiptCents: 18_000 });
    mocks.newerLateCashTaskMayHoldMoneyOf.mockResolvedValueOnce(true);
    mocks.rereadInvoiceOfNeverArrivedTask.mockResolvedValueOnce("read");
    const broken = new Error("connection dropped");
    const door = closureDoor();
    door.mockImplementationOnce(async () => { throw broken; });

    await expect(finishing(door)).rejects.toBe(broken);
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("the retry's own refusal is passed through unchanged", async () => {
    const refusal = new Error("This refund has already been dealt with.");
    const door = closureDoor();
    door.mockImplementationOnce(async () => { throw refusal; });

    await expect(finishing(door)).rejects.toBe(refusal);

    expect(door).toHaveBeenCalledTimes(2);
  });
});
