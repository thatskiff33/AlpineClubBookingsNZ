import "server-only";

import { ManualRefundTaskStatus } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { handBackDismissReasons, readHandBackDisputeContext } from "@/lib/manual-refund-task-hand-back-journal";
import { HAND_BACK_DISMISS_REASON_NOT_THIS_TASK } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { prisma } from "@/lib/prisma";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { assertNoUnfinishedReopen } from "@/lib/manual-refund-task-four-way-state";
import { finishingUnfinishedReopen } from "@/lib/manual-refund-task-reopen";

/**
 * #5355 (`INV-PAY-175`, owner decision, 15 Nov 2026, comment 6888293958 on #4516): THE FOUR-WAY DISMISS'S "NOT NOW".
 * An officer looked at a bank or cash hand-back and is not dealing with it yet: nothing is recorded in the money
 * records, the task stays OPEN and still counts as owed (Refunds owed, Net Collected, and every refund sized net of
 * open hand-backs), and the reason and note are audited and shown on the queue.
 *
 * One status-guarded `updateMany` (`where: { id, status: OPEN }`) writes the three set-aside columns and nothing
 * else: no status, no amount, no journal batch, no Xero document and no booking event. A task closed meanwhile
 * matches nothing, and the loser writes no audit row (409). It takes no advisory lock: it moves no money and changes
 * no state another writer reads, so the status guard is its whole single-flight rule (`INV-LOCK-001`: no tier). The
 * scope read (`handBackDismissReasons`) is made in the same transaction, unlocked, and only decides whether to
 * offer it; a task that changed kind cannot, as kind and occurrence key are written once.
 *
 * It runs on the usual budget (`LOCK1_HOLDER_TRANSACTION_BUDGET`), though it takes no advisory key: its claim may wait
 * on the task row behind a Mark paid or Dismiss that holds it while posting its journal, and Prisma's 5 s default
 * would answer that wait as a failure. A reopen an older server left unfinished (`assertNoUnfinishedReopen`) is
 * finished first and the set-aside run once more (`finishingUnfinishedReopen`, review MEDIUM 2).
 */
export const SET_ASIDE_RACED_MESSAGE = "This refund was closed while you were looking at it — refresh and try again.";

export async function setAsideManualRefundTask(input: { taskId: string; note: string; actingMemberId: string }): Promise<{ taskId: string; setAsideAt: Date }> {
  return finishingUnfinishedReopen(input.taskId, input.actingMemberId, () => setAsideManualRefundTaskOnce(input));
}

async function setAsideManualRefundTaskOnce(input: { taskId: string; note: string; actingMemberId: string }): Promise<{ taskId: string; setAsideAt: Date }> {
  return prisma.$transaction(async (tx) => {
    const task = await tx.manualRefundTask.findUnique({
      where: { id: input.taskId },
      select: {
        id: true, bookingId: true, paymentId: true, status: true, kind: true, occurrenceKey: true, partPaymentReviewPaymentId: true, reason: true,
        amountCents: true, raisedAmountCents: true, createdAt: true, dismissalOutcome: true, neverArrivedReceiptCents: true,
        booking: { select: { status: true, memberId: true, organisation: { select: { name: true, email: true } } } },
      },
    });
    if (!task) throw new ManualBookingPaymentError("Refund task not found.", 404);
    if (task.status !== ManualRefundTaskStatus.OPEN) throw new ManualBookingPaymentError(SET_ASIDE_RACED_MESSAGE, 409);
    assertNoUnfinishedReopen(task);
    if (!handBackDismissReasons(task, await readHandBackDisputeContext(tx, task), task.booking.status === "CANCELLED").includes("not-now")) {
      throw new ManualBookingPaymentError(HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, 400);
    }
    const setAsideAt = new Date();
    const claimed = await tx.manualRefundTask.updateMany({
      where: { id: task.id, status: ManualRefundTaskStatus.OPEN },
      data: { setAsideAt, setAsideNote: input.note, setAsideByMemberId: input.actingMemberId },
    });
    if (claimed.count === 0) throw new ManualBookingPaymentError(SET_ASIDE_RACED_MESSAGE, 409);
    await createAuditLog({
      action: "booking-payment.manual-refund-task.set-aside",
      memberId: input.actingMemberId,
      actorMemberId: input.actingMemberId,
      subjectMemberId: bookingOwner(task.booking).memberId,
      targetId: task.bookingId,
      entityType: "ManualRefundTask",
      entityId: task.id,
      category: "payment",
      // It moves no money, but it is a money decision deferred, recorded beside the closures it stands in for.
      severity: "important",
      outcome: "success",
      summary: "Bank or cash refund set aside: not dealt with now, still owed",
      details: input.note,
      // `INV-PRIV-018`: the officer's note is staff working text about the member's money, never shown to the member
      // (their timeline and data export read no `details`); declared rather than left to the default, so a later
      // member-facing sentence is a visible readership change (`INV-PRIV-012`). The same note on the row
      // (`setAsideNote`) is read only by the finance queue and its finance-scoped AI app shape, as the closure `note` is.
      memberDisclosure: { visibility: "internal" },
      metadata: { taskId: task.id, bookingId: task.bookingId, paymentId: task.paymentId, amountCents: task.amountCents, kind: task.kind, dismissReason: "not-now" },
    }, tx);
    return { taskId: task.id, setAsideAt };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}
