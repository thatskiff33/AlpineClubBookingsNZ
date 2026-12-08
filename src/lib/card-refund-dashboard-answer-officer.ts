/**
 * An officer's answer to which dashboard refund paid a card-refund debt,
 * and undoing that answer (INV-PAY-176). Sends nothing and does not re-queue
 * the row. The match and the automatic writer stay in
 * card-refund-dashboard-answer-store.ts.
 */
import { PaymentRecoveryOperationStatus, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { dashboardRefundCandidates, type DashboardRefundView } from "@/lib/card-refund-dashboard-answer";
import { alertDashboardAnswerExhaustion, dashboardAnswerDelegate, refundSliceWithoutMark, type DashboardAnswerExhaustionAlert } from "@/lib/card-refund-dashboard-answer-release";
import {
  debtView,
  markSlice,
  sliceResendsAFailure,
  writeDecisions,
  type StoredAnswer,
} from "@/lib/card-refund-dashboard-answer-store";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_PAYMENT_SELECT,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
} from "@/lib/card-refund-dead-row";
import { isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { isGroupSettlementRefundRecoveryKey, isOrganiserChildRefundKey } from "@/lib/payment-recovery-keys";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { onPlanWhere } from "@/lib/refused-card-refund-retry";

const NOT_WAITING = "This Stripe refund is not waiting for an answer. Refresh the list.";
const ALREADY = "This Stripe refund already has an answer. Undo that answer first.";
const SENDING = "This card refund is being sent. Wait until that finishes, then refresh the list.";
const RESENDS_FAILURE =
  "This card refund re-sends a refund Stripe failed, so a dashboard refund is not recorded against it: that failure's credit note would then cover the dashboard refund. If the dashboard refund paid this debt, close it with Nothing left owed. Otherwise record that it paid none of these debts.";
const CLOSED = "This card refund is already closed, so that Stripe refund link cannot be undone.";

async function owedNow(tx: Prisma.TransactionClient, operation: { id: string; idempotencyKey: string; amountCents: number; paymentId: string }): Promise<number> {
  if (isOrganiserChildRefundKey(operation.idempotencyKey) || isGroupSettlementRefundRecoveryKey(operation.idempotencyKey)) {
    return operation.amountCents;
  }
  const payment = await tx.payment.findUnique({ where: { id: operation.paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  if (!payment) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  return deadCardRefundStillOwed(payment, operation.id).owedCents;
}

/**
 * The officer's answer to an open question. Does not send a refund and does
 * not put the row back in the queue: Try the card again is that step.
 */
export async function answerDashboardRefund(input: {
  operationId: string;
  stripeRefundId: string;
  actingMemberId: string;
  expectedOwedCents: number;
  paysNone: boolean;
}): Promise<void> {
  if (!dashboardAnswerDelegate(prisma)) throw new DeadCardRefundActionError(NOT_WAITING, 409);
  await prisma.$transaction(async (tx) => {
    const table = dashboardAnswerDelegate(tx);
    if (!table) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    // lock(1) first, then the Payment row (INV-LOCK-001/002), as every dead-row
    // settlement does: Paid another way on the same debt waits, so one refund
    // cannot pay two debts.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const live = (await table.findMany({ where: { stripeRefundId: input.stripeRefundId, undoneAt: null } })) as StoredAnswer[];
    const prior = live[0];
    if (!prior) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    if (prior.answered) throw new DeadCardRefundActionError(ALREADY, 409);
    await lockPaymentForRefundedTotal(tx, prior.paymentId);
    const operation = await tx.paymentRecoveryOperation.findUnique({
      where: { id: input.operationId },
      select: {
        id: true,
        status: true,
        attempts: true,
        amountCents: true,
        allocationPlan: true,
        createdAt: true,
        processingStartedAt: true,
        idempotencyKey: true,
        type: true,
        bookingId: true,
        paymentId: true,
        paymentIntentId: true,
      },
    });
    if (!operation || !(await debtIsOnAnswerCharge(tx, operation, prior))) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    if (operation.status === "PROCESSING") throw new DeadCardRefundActionError(SENDING, 409);
    if (!isOpenCardRefundOperationStatus(operation.status)) throw new DeadCardRefundActionError(CLOSED, 409);
    if ((await owedNow(tx, operation)) !== input.expectedOwedCents) {
      throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    }
    // The refund's Stripe time, not this debt's. The debt's own raise would
    // make the "raised at or before the refund" half of the candidate rule
    // always pass, so an officer could record the refund against a debt opened
    // after it and clear the hold on the debts that refund can have paid.
    const recorded = input.paysNone
      ? null
      : await tx.paymentRefund.findUnique({
          where: { stripeRefundId: prior.stripeRefundId },
          select: { paymentId: true, stripeCreatedAt: true },
        });
    if (!input.paysNone && (!recorded?.stripeCreatedAt || recorded.paymentId !== prior.paymentId)) {
      throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    }
    const view: DashboardRefundView = {
      id: prior.stripeRefundId,
      amountCents: prior.amountCents,
      createdSeconds: Math.floor((recorded?.stripeCreatedAt ?? operation.createdAt).getTime() / 1000),
      outsideAppCounted: true,
      refused: false,
    };
    if (input.paysNone) {
      await writeDecisions(tx, {
        paymentId: prior.paymentId,
        paymentTransactionId: prior.paymentTransactionId,
        views: [view],
        decisions: new Map(),
        existing: [prior],
        operations: [operation],
        source: "officer",
        memberId: input.actingMemberId,
        paysNoneRefundId: prior.stripeRefundId,
      });
      return;
    }
    const found = dashboardRefundCandidates(view, [debtView(operation)], prior.paymentTransactionId);
    // Two slices of the same amount are not ordered into one. One match is
    // the officer's "this debt": a slice on this charge, or an organiser-child
    // plan the ordinary runner does not send. Anything else would leave the
    // slices to be sent after the refund was recorded as paying them.
    const match = found[0];
    if (found.length !== 1 || !match) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    const sliceIndex = match.sliceIndex;
    if (sliceIndex !== null) {
      const plan = parseRefundAllocationPlan(operation.allocationPlan);
      if (sliceResendsAFailure(operation, plan, sliceIndex)) throw new DeadCardRefundActionError(RESENDS_FAILURE, 409);
      const next = plan ? markSlice(plan, sliceIndex, prior.stripeRefundId) : null;
      if (!next) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
      const written = await tx.paymentRecoveryOperation.updateMany({
        where: {
          id: operation.id,
          status: operation.status as PaymentRecoveryOperationStatus,
          attempts: operation.attempts,
          ...onPlanWhere(operation.allocationPlan),
        },
        data: { allocationPlan: next as unknown as Prisma.InputJsonValue },
      });
      if (written.count !== 1) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    }
    await writeDecisions(tx, {
      paymentId: prior.paymentId,
      paymentTransactionId: prior.paymentTransactionId,
      views: [view],
      decisions: new Map([[prior.stripeRefundId, { kind: "adopt", operationId: operation.id, sliceIndex }]]),
      existing: [prior],
      operations: [operation],
      source: "officer",
      memberId: input.actingMemberId,
    });
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/**
 * The debt the officer named is the charge's own, or a per-joiner refund out
 * of this charge. A joiner's payment is a different row; the answer still
 * lives on the charge.
 */
async function debtIsOnAnswerCharge(
  tx: Prisma.TransactionClient,
  operation: { paymentId: string; idempotencyKey: string; paymentIntentId: string | null },
  prior: { paymentId: string; paymentTransactionId: string },
): Promise<boolean> {
  if (operation.paymentId === prior.paymentId) return true;
  if (!isOrganiserChildRefundKey(operation.idempotencyKey) || !operation.paymentIntentId) return false;
  const charge = await tx.paymentTransaction.findUnique({
    where: { id: prior.paymentTransactionId },
    select: { stripePaymentIntentId: true },
  });
  return charge?.stripePaymentIntentId === operation.paymentIntentId;
}

/** Undo while the debt is not closed and not being sent. A re-armed row goes back to the hold. */
export async function undoDashboardRefundAnswer(input: {
  operationId: string;
  stripeRefundId: string;
  actingMemberId: string;
}): Promise<void> {
  if (!dashboardAnswerDelegate(prisma)) throw new DeadCardRefundActionError(NOT_WAITING, 409);
  const exhaustion: DashboardAnswerExhaustionAlert[] = [];
  await prisma.$transaction(async (tx) => {
    const table = dashboardAnswerDelegate(tx);
    if (!table) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    // The same order as the answer: lock(1), then the Payment row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const live = (await table.findMany({ where: { stripeRefundId: input.stripeRefundId, undoneAt: null, answered: true } })) as StoredAnswer[];
    const prior = live[0];
    if (!prior) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    await lockPaymentForRefundedTotal(tx, prior.paymentId);
    // The URL's debt is the one undone. A pays-none answer has no debt: the
    // URL's debt must still be one this charge can show.
    if (prior.paymentRecoveryOperationId && prior.paymentRecoveryOperationId !== input.operationId) {
      throw new DeadCardRefundActionError(NOT_WAITING, 409);
    }
    const operation = await tx.paymentRecoveryOperation.findUnique({
      where: { id: prior.paymentRecoveryOperationId ?? input.operationId },
      select: { id: true, status: true, attempts: true, allocationPlan: true, bookingId: true, paymentId: true, idempotencyKey: true, paymentIntentId: true },
    });
    if (!operation || !(await debtIsOnAnswerCharge(tx, operation, prior))) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    if (operation.status === "PROCESSING") throw new DeadCardRefundActionError(SENDING, 409);
    if (operation.status === "SUCCEEDED") throw new DeadCardRefundActionError(CLOSED, 409);
    if (operation.paymentId === prior.paymentId) {
      const plan = parseRefundAllocationPlan(operation.allocationPlan);
      if (plan?.some((slice) => slice.madeRefundId === prior.stripeRefundId)) {
        const cleared = plan.map((slice) => refundSliceWithoutMark(slice, prior.stripeRefundId));
        const restoreHold = operation.status === "PENDING" && operation.attempts === 0;
        const written = await tx.paymentRecoveryOperation.updateMany({
          where: { id: operation.id, status: operation.status as PaymentRecoveryOperationStatus, attempts: operation.attempts, ...onPlanWhere(operation.allocationPlan) },
          data: { allocationPlan: cleared as unknown as Prisma.InputJsonValue },
        });
        if (written.count !== 1) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
        if (restoreHold) {
          const full = await tx.paymentRecoveryOperation.findUnique({ where: { id: operation.id } });
          if (!full) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
          const { markPaymentRecoveryOperationFailed } = await import("@/lib/payment-recovery");
          const { getClubFormat } = await import("@/lib/club-format-settings");
          const message = "The Stripe refund link was undone, so automatic retries stay stopped.";
          const format = await getClubFormat();
          const outcome = await markPaymentRecoveryOperationFailed({
            operation: full,
            message,
            terminal: true,
            nextRetryAt: full.nextRetryAt ?? new Date(0),
            fromStatuses: [PaymentRecoveryOperationStatus.PENDING],
            format,
            client: tx,
            deferAlert: true,
          });
          if (outcome !== "failed") throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
          exhaustion.push({ operation: full, message, format });
        }
      }
    }
    const undone = await table.updateMany({ where: { id: prior.id, undoneAt: null }, data: { undoneAt: new Date() } });
    if (undone.count !== 1) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    // An open question, so the next listing keeps this refund as a question
    // instead of adopting the same debt again. The live-row index allows it
    // once the answer above is undone.
    await table.create({
      data: {
        paymentId: prior.paymentId,
        paymentTransactionId: prior.paymentTransactionId,
        stripeRefundId: prior.stripeRefundId,
        amountCents: prior.amountCents,
        answered: false,
        source: "undo",
      },
    });
    const bookingId = operation.bookingId ?? (await tx.payment.findUnique({ where: { id: prior.paymentId }, select: { bookingId: true } }))?.bookingId;
    if (!bookingId) return;
    await createAuditLog(
      {
        action: "booking-payment.card-refund.dashboard-answer-undo",
        targetId: bookingId,
        actorMemberId: input.actingMemberId,
        entityType: "CardRefundDashboardAnswer",
        entityId: prior.id,
        category: "payment",
        severity: "important",
        outcome: "success",
        summary: `The record that Stripe refund ${prior.stripeRefundId} paid a card refund was undone`,
        metadata: { stripeRefundId: prior.stripeRefundId, paymentId: prior.paymentId, operationId: prior.paymentRecoveryOperationId },
      },
      tx,
    );
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  await alertDashboardAnswerExhaustion(exhaustion);
}
