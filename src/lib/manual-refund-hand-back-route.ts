/**
 * WHICH COMPLETED REFUND TASKS SEND MONEY BACK, AND BY WHICH ROUTE — the one
 * statement of those rules. `handsBackByHand` is read by
 * `chooseEditReviewSettlementRoute` when a task is completed and by the
 * booking-ledger back-post (#3583) when it posts a completed hand-back's line
 * from history; `settlementRefundedMember` and `editReviewRefundedMember` by
 * that back-post, the booking cash reader (`INV-PAY-159`), the group-child
 * plan and the projection census; `SETTLEMENT_REFUNDED_MEMBER_WHERE`, the same
 * rule as a query, by the card refund cap-overflow alert (ALP-1059).
 */
import { ManualRefundTaskDirection, ManualRefundTaskKind, ManualRefundTaskStatus, type Prisma } from "@prisma/client";

/**
 * The `local-allocation` route: any kind but an edit review, not an approved
 * late capture (that goes back to the card), and on a payment.
 */
export function handsBackByHand(task: {
  kind: ManualRefundTaskKind | null;
  lateCaptureApprovalIntentId: string | null;
  paymentId: string | null;
}): boolean {
  return (
    task.kind !== ManualRefundTaskKind.EDIT_FINANCIAL_REVIEW &&
    !task.lateCaptureApprovalIntentId &&
    task.paymentId !== null
  );
}

/**
 * Did a task's settlement give money back to the member? Anything but
 * `CHARGE_TO_MEMBER`: before #3170 a completion stated no direction, and could
 * then only refund.
 */
export function settlementRefundedMember(task: { settlementDirection: ManualRefundTaskDirection | null }): boolean {
  return task.settlementDirection !== ManualRefundTaskDirection.CHARGE_TO_MEMBER;
}

/**
 * `settlementRefundedMember` as a `where` fragment. SQL's `<>` drops a null,
 * so the legacy no-direction row is named beside it. A top-level `OR`: spread
 * it only into a `where` with no other `OR`, else put it in an `AND: [...]`.
 */
export const SETTLEMENT_REFUNDED_MEMBER_WHERE = {
  OR: [{ settlementDirection: { not: ManualRefundTaskDirection.CHARGE_TO_MEMBER } }, { settlementDirection: null }],
} satisfies Prisma.ManualRefundTaskWhereInput;

/** A completed edit financial review that refunded the member (`INV-PAY-051`). */
export function editReviewRefundedMember(task: {
  kind: ManualRefundTaskKind | string | null;
  status: ManualRefundTaskStatus | string;
  settlementDirection: ManualRefundTaskDirection | null;
}): boolean {
  return (
    task.kind === ManualRefundTaskKind.EDIT_FINANCIAL_REVIEW &&
    task.status === ManualRefundTaskStatus.COMPLETED &&
    settlementRefundedMember(task)
  );
}
