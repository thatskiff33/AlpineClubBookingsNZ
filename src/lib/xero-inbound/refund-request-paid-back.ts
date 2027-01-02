import type { Prisma } from "@prisma/client";
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE } from "@/lib/bank-refund-void-follow-up-key";
import { COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { prisma } from "@/lib/prisma";
import { handBacksUndoneByVoid, refundRequestIdOfTask } from "@/lib/refund-request-hand-backs";

type TaskReader = Pick<Prisma.TransactionClient, "manualRefundTask">;

/** One refund request paid back on a payment: its id, and the cash its completion recorded. */
export type PaidBackRefundRequest = { paymentId: string; refundRequestId: string; amountCents: number };

/**
 * #4215 (`INV-PAY-118`, `INV-ADDPAY-021`): every refund request paid back on
 * these payments, as their completions recorded it
 * (`COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE`). THE one read of it: the
 * inbound repair that rebuilds a refunded total from the payment's Xero notes
 * adds the cash, and the booking repair tool takes it out of the cash a
 * cancellation's note answers and (#4231) queues a request's own note the
 * completion could not, so they give one answer.
 *
 * Never read from a request's own note (`REFUND_REQUEST_CREDIT_NOTE`): it may
 * still be queued or voided (#4195) while the cash stays paid back, and a
 * request completed before the booking had an invoice queued none. Never
 * attributed to the canonical note.
 *
 * #4391 (`INV-ADDPAY-042`): a request whose own note Xero voided is counted as
 * the nightly undo left it. The undo takes its cash back out of the payment's
 * records while its hand-back stays COMPLETED, so that hand-back no longer
 * counts; the "Refund to re-confirm" raised for it counts instead, once, when a
 * person says the money went to the member. Counted from both, the next recount
 * would put the undone refund back on the total.
 */
export async function readPaidBackRefundRequests(
  paymentIds: readonly string[],
  db: TaskReader = prisma,
): Promise<PaidBackRefundRequest[]> {
  if (paymentIds.length === 0) return [];
  const tasks = await db.manualRefundTask.findMany({
    // The follow-ups in every status: an open or dismissed one still says its hand-back was undone.
    where: { paymentId: { in: [...paymentIds] }, OR: [COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE, BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE] },
    select: { id: true, status: true, paymentId: true, amountCents: true, kind: true, occurrenceKey: true, reviewContext: true },
  });
  const undone = handBacksUndoneByVoid(tasks);
  return tasks.flatMap((task) => {
    const refundRequestId = refundRequestIdOfTask(task);
    return task.paymentId === null || refundRequestId === null || task.status !== "COMPLETED" || undone.has(task.id)
      ? []
      : [{ paymentId: task.paymentId, refundRequestId, amountCents: Math.max(task.amountCents ?? 0, 0) }];
  });
}

/** The same requests' cash, summed per payment. */
export async function readRefundRequestPaidBackCentsByPaymentId(
  paymentIds: readonly string[],
  db: TaskReader = prisma,
): Promise<Map<string, number>> {
  return sumPaidBackByPaymentId(await readPaidBackRefundRequests(paymentIds, db));
}

function sumPaidBackByPaymentId(requests: readonly PaidBackRefundRequest[]): Map<string, number> {
  const centsByPaymentId = new Map<string, number>();
  for (const request of requests) {
    centsByPaymentId.set(request.paymentId, (centsByPaymentId.get(request.paymentId) ?? 0) + request.amountCents);
  }
  return centsByPaymentId;
}
