import type { Prisma } from "@prisma/client";
import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { isHeldRefundRequestId } from "@/lib/held-refund-request";
import { refundRequestHandBackOccurrenceKey, refundRequestIdOfHandBack } from "@/lib/manual-refund-task-settlement-rules";

/** What the two questions below read of a task. */
export type RefundRequestTaskFacts = Parameters<typeof refundRequestIdOfHandBack>[0] & { reviewContext?: unknown };

/**
 * #4391 (`INV-PAY-118`, `INV-ADDPAY-042`): THE REFUND REQUEST A HAND-BACK PAYS, or null. Its own hand-back names it in
 * its key; a "Refund to re-confirm" raised when Xero voided the request's own note names it in its context, because its
 * key names the note. Asked wherever a request's cash must be told from the refunds the payment's own notes record.
 */
export function refundRequestIdOfTask(task: RefundRequestTaskFacts): string | null {
  const ofHandBack = refundRequestIdOfHandBack(task);
  if (ofHandBack !== null || !isBankRefundVoidFollowUpTask(task)) return ofHandBack;
  return readBankRefundVoidFollowUpContext(task.reviewContext)?.refundRequestId ?? null;
}

/**
 * The hand-backs a void took back out of the payment's records: each one a follow-up among these names as its original,
 * whatever became of that follow-up. Their tasks stay COMPLETED, so a reader counting cash from tasks leaves these out;
 * the follow-up counts instead, once it is completed.
 */
export function handBacksUndoneByVoid(tasks: readonly RefundRequestTaskFacts[]): Set<string> {
  return new Set(tasks.flatMap((task) => (isBankRefundVoidFollowUpTask(task) ? (readBankRefundVoidFollowUpContext(task.reviewContext)?.originalTaskId ?? []) : [])));
}

/** Whether the task pays a member's APPEAL: its own hand-back, or the re-confirmation raised when Xero voided its note. */
export function paysAppeal(task: RefundRequestTaskFacts): boolean {
  const requestId = refundRequestIdOfTask(task);
  return requestId !== null && !isHeldRefundRequestId(requestId);
}

/**
 * The tasks that say where each request's bank refund stands now, by request id: its hand-back, or, once Xero voided its
 * note, the "Refund to re-confirm" in its place. So a refund taken back out of the payment's records never reads as paid.
 */
export async function readStandingRefundRequestTasks(db: Pick<Prisma.TransactionClient, "manualRefundTask">, requestIds: readonly string[]) {
  const select = { id: true, kind: true, status: true, paymentId: true, amountCents: true, occurrenceKey: true, dismissalOutcome: true, reviewContext: true } as const;
  const handBacks = await db.manualRefundTask.findMany({ where: { occurrenceKey: { in: requestIds.map(refundRequestHandBackOccurrenceKey) } }, select });
  // Only a completed hand-back has a note for Xero to void.
  const paymentIds = [...new Set(handBacks.flatMap((task) => (task.status === "COMPLETED" && task.paymentId ? [task.paymentId] : [])))];
  const followUps = paymentIds.length ? await db.manualRefundTask.findMany({ where: { ...BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, paymentId: { in: paymentIds } }, select }) : [];
  const undone = handBacksUndoneByVoid(followUps);
  const standing = [...handBacks, ...followUps].filter((task) => !undone.has(task.id));
  return new Map(requestIds.map((id) => [id, standing.filter((task) => refundRequestIdOfTask(task) === id)]));
}
