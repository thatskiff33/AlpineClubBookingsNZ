/**
 * `INV-SSOT` (`INV-PAY-186`, `INV-PAY-190`): the one read of a payment's card refund debts taken together, for the runner about to send
 * one of them (`card-refund-resend-preflight.ts`) and for an officer's answer that settles them (`card-refund-answer-settlement.ts`).
 * Both hand it to `refundsBeyondDebtsOn`, under the Payment row's lock, so what holds a row and what releases it are one figure.
 */
import type { Prisma } from "@prisma/client";
import { parseCancelledEventSnapshot } from "@/lib/booking-ledger-projection-census-store";
import { isSizedOnLedger, reArmWouldSendCents } from "@/lib/card-refund-dead-row";
import type { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import { LIVE_DASHBOARD_ANSWERS_READ } from "@/lib/card-refund-live-answers";
import { cardRefundCarriedTo } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import { cardRefundPaidAnotherWayClosesWhere, paidAnotherWayUnpaidCents, paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { CARD_REFUND_OPERATION_WHERE } from "@/lib/open-card-refund-owed";

const DEBTS_TAKEN_TOGETHER_INCLUDE = {
  // One order of rows (#4284): which of two equal debts a refund is counted on first never turns on how PostgreSQL returns them.
  recoveryOperations: { where: CARD_REFUND_OPERATION_WHERE, orderBy: CARD_REFUND_OPERATION_ORDER_BY, include: { paymentTransaction: true } },
  refunds: true,
  dashboardRefundAnswers: LIVE_DASHBOARD_ANSWERS_READ,
} as const satisfies Prisma.PaymentInclude;

type DebtsPayment = Prisma.PaymentGetPayload<{ include: typeof DEBTS_TAKEN_TOGETHER_INCLUDE }>;

/** What `refundsBeyondDebtsOn` reads of the payment, but for the row asked about and Stripe's list. */
export type DebtsTakenTogether = Omit<Parameters<typeof refundsBeyondDebtsOn>[0], "payment" | "operationId" | "plan" | "listed"> & { payment: DebtsPayment };

/** Null where the payment is gone. The caller holds the Payment row. */
export async function readDebtsTakenTogether(tx: Prisma.TransactionClient, { paymentId, bookingId }: { paymentId: string; bookingId: string }): Promise<DebtsTakenTogether | null> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: DEBTS_TAKEN_TOGETHER_INCLUDE });
  if (!payment) return null;
  const closes = await tx.manualRefundTask.findMany({
    where: cardRefundPaidAnotherWayClosesWhere(payment.recoveryOperations.map((row) => row.id)),
    select: { kind: true, occurrenceKey: true, createdAt: true, amountCents: true, raisedAmountCents: true },
  });
  const closedByBank = closes.flatMap((close) => {
    const operationId = paymentRecoveryOperationIdOfPaidAnotherWay(close);
    return operationId ? [{ ...close, operationId }] : [];
  });
  const cancelled = await tx.bookingEvent.findFirst({
    where: { bookingId, type: "CANCELLED", ...NOT_A_SETTLEMENT_MARKER_WHERE },
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    select: { occurredAt: true, snapshot: true },
  });
  return {
    payment,
    carriedTo: await cardRefundCarriedTo(tx, payment.recoveryOperations),
    bankCloses: new Map(closedByBank.map((close) => [close.operationId, { closedAt: close.createdAt, paidCents: close.amountCents ?? 0 }])),
    // A close whose rest is still owed records only what it paid, so nothing reads as kept.
    keptAtClose: new Map(closedByBank.map((close) => [close.operationId, paidAnotherWayUnpaidCents(close)])),
    unsentOnLedger: new Map(payment.recoveryOperations.filter(isSizedOnLedger).map((row) => [row.id, reArmWouldSendCents(row) ?? row.amountCents])),
    keptNothingAt: cancelled && parseCancelledEventSnapshot(cancelled.snapshot)?.policyKeptCents === 0 ? cancelled.occurredAt : null,
  };
}
