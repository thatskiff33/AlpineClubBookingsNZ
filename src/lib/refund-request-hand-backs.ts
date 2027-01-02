import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { refundRequestIdOfHandBack } from "@/lib/manual-refund-task-settlement-rules";

/** What the two questions below read of a task. */
export type RefundRequestTaskFacts = Parameters<typeof refundRequestIdOfHandBack>[0] & { reviewContext: unknown };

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
