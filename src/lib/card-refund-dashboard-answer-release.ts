/**
 * A dashboard refund that Stripe later refused is no longer an answer
 * (INV-PAY-176). Runs inside the refund recorder's transaction, which already
 * holds the Payment row. No new lock.
 */
import { PaymentRecoveryOperationStatus, Prisma, type PaymentRecoveryOperation } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { LIVE_DASHBOARD_ANSWERS_READ, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import type { ClubFormat } from "@/lib/club-format";
import { CARD_REFUND_OPERATION_WHERE, cardRefundSliceFailedRefundIds, isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

/** The delegates the dashboard-answer writer uses. A transaction has them; a test builds the same shape. */
export type DashboardAnswerClient = Pick<
  Prisma.TransactionClient,
  "auditLog" | "cardRefundDashboardAnswer" | "payment" | "paymentRecoveryOperation" | "paymentRefund" | "paymentTransaction" | "$executeRaw"
>;

/** A debt an officer's undo put back on hold inside a transaction. Emailed only after that transaction commits. */
export type DashboardAnswerExhaustionAlert = {
  operation: PaymentRecoveryOperation;
  message: string;
  format: ClubFormat;
};

type AnswerTable = {
  findMany: (args: unknown) => Promise<unknown[]>;
  create: (args: unknown) => Promise<{ id: string }>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
};

type LiveAnswerRow = {
  id: string;
  paymentId: string;
  stripeRefundId: string;
  paymentRecoveryOperationId: string | null;
};

/** The new table, or null when this client was built before the migration. */
export function dashboardAnswerDelegate(client: object | null | undefined): AnswerTable | null {
  if (!client || !("cardRefundDashboardAnswer" in client)) return null;
  const table = (client as { cardRefundDashboardAnswer?: Partial<AnswerTable> }).cardRefundDashboardAnswer;
  if (!table || typeof table.findMany !== "function" || typeof table.create !== "function" || typeof table.updateMany !== "function") {
    return null;
  }
  return table as AnswerTable;
}

/** The payment's live answers, as the owed figure reads them; none on a client from before the migration. */
export async function liveDashboardAnswersOf(tx: object, paymentId: string): Promise<CardRefundLiveAnswerRow[]> {
  const { where, select } = LIVE_DASHBOARD_ANSWERS_READ;
  return ((await dashboardAnswerDelegate(tx)?.findMany({ where: { paymentId, ...where }, select })) ?? []) as CardRefundLiveAnswerRow[];
}

/** A plan with this refund's mark off every slice that carries it, and the note of other refunds that stood beside it (`ownRefundIds`), which only that mark gave a meaning. */
export function refundPlanWithoutMark(plan: readonly RefundAllocationSlice[], refundId: string): RefundAllocationSlice[] {
  return plan.map((slice) => {
    if (slice.madeRefundId !== refundId) return slice;
    const rest = { ...slice };
    delete rest.madeRefundId;
    delete rest.ownRefundIds;
    return rest;
  });
}

/**
 * Drop the live answer for each refund, and return the debts those answers
 * named. No answer closes a debt, so none is reopened here: an open debt keeps
 * its mark, and the failed-later writer re-plans it from that mark; a closed
 * debt (the runner found nothing to send, or an officer closed it) stays
 * closed, and that writer owes the failure on a row of its own, made by the
 * debt returned here (INV-PAY-142). `clearMark` is for a refusal that writer will not
 * re-plan (a canceled refund): the open slice can be sent again only when an
 * officer asks. A PROCESSING row is left as the runner holds it, and a mark is
 * not cleared when another row already owes that failure.
 */
export async function releaseDashboardAnswersForFailedRefunds(
  tx: DashboardAnswerClient,
  refundIds: readonly string[],
  options: { clearMark: boolean },
): Promise<string[]> {
  const answered: string[] = [];
  const table = dashboardAnswerDelegate(tx);
  if (!table || refundIds.length === 0) return answered;
  const live = (await table.findMany({
    where: { stripeRefundId: { in: [...refundIds] }, undoneAt: null },
  })) as LiveAnswerRow[];
  const now = new Date();
  for (const answer of live) {
    let bookingId: string | null = null;
    if (answer.paymentRecoveryOperationId) {
      const operation = await tx.paymentRecoveryOperation.findUnique({
        where: { id: answer.paymentRecoveryOperationId },
        select: { id: true, status: true, allocationPlan: true, bookingId: true, paymentId: true },
      });
      if (operation) {
        bookingId = operation.bookingId;
        answered.push(operation.id);
        const plan = parseRefundAllocationPlan(operation.allocationPlan);
        const clearable =
          options.clearMark &&
          isOpenCardRefundOperationStatus(operation.status) &&
          operation.status !== "PROCESSING" &&
          Boolean(plan?.some((slice) => slice.madeRefundId === answer.stripeRefundId));
        // A draining release's recorder may already owe this failure on a row
        // of its own; clearing here too would owe it twice.
        if (clearable && plan && !(await failureOwedByAnotherRow(tx, operation, answer.stripeRefundId))) {
          const cleared = refundPlanWithoutMark(plan, answer.stripeRefundId);
          await tx.paymentRecoveryOperation.updateMany({
            where: { id: operation.id, status: operation.status as PaymentRecoveryOperationStatus },
            data: { allocationPlan: cleared as unknown as Prisma.InputJsonValue },
          });
        }
      }
    }
    await table.updateMany({ where: { id: answer.id, undoneAt: null }, data: { undoneAt: now } });
    if (!bookingId) {
      bookingId = (await tx.payment.findUnique({ where: { id: answer.paymentId }, select: { bookingId: true } }))?.bookingId ?? null;
    }
    if (!bookingId) continue;
    await createAuditLog(
      {
        action: "booking-payment.card-refund.dashboard-answer-undo",
        targetId: bookingId,
        entityType: "CardRefundDashboardAnswer",
        entityId: answer.id,
        category: "payment",
        severity: "important",
        outcome: "failure",
        summary: `Stripe refund ${answer.stripeRefundId} no longer counts as paying a card refund, because Stripe refused it`,
        metadata: {
          stripeRefundId: answer.stripeRefundId,
          paymentId: answer.paymentId,
          operationId: answer.paymentRecoveryOperationId,
        },
      },
      tx,
    );
  }
  return answered;
}

/** Whether a row, open or closed, was raised to owe this failed refund: its key names it. */
export const isRowOfFailedCardRefund = (row: { idempotencyKey: string }, refundId: string) => cardRefundFailedLaterRefundId(row.idempotencyKey) === refundId;

/**
 * Whether a row already owes this failed refund: a row of its own
 * (`isRowOfFailedCardRefund`) or an open row's slice sent for it. The failed-later
 * owner search and the dashboard-answer release read this one rule.
 */
export function cardRefundFailureAlreadyOwed(
  rows: readonly { idempotencyKey: string; status: string; allocationPlan?: unknown }[],
  refundId: string,
): boolean {
  return rows.some((row) =>
    isRowOfFailedCardRefund(row, refundId) ||
    (isOpenCardRefundOperationStatus(row.status) &&
      (parseRefundAllocationPlan(row.allocationPlan ?? null) ?? []).some((slice) => cardRefundSliceFailedRefundIds(row, slice).includes(refundId))),
  );
}

/** The failed-later owner search's "already owed" rule, over the debt's other rows. */
async function failureOwedByAnotherRow(
  tx: DashboardAnswerClient,
  operation: { id: string; paymentId: string },
  refundId: string,
): Promise<boolean> {
  const others = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId: operation.paymentId, id: { not: operation.id }, ...CARD_REFUND_OPERATION_WHERE },
    select: { idempotencyKey: true, status: true, allocationPlan: true },
  });
  return cardRefundFailureAlreadyOwed(others, refundId);
}

/** The exhaustion emails for alerts collected inside a transaction, after it commits. */
export async function alertDashboardAnswerExhaustion(alerts: readonly DashboardAnswerExhaustionAlert[]): Promise<void> {
  if (alerts.length === 0) return;
  const { alertExhaustedPaymentRecoveryOperation } = await import("@/lib/payment-recovery");
  for (const alert of alerts) {
    await alertExhaustedPaymentRecoveryOperation(alert.operation, alert.message, alert.format);
  }
}
