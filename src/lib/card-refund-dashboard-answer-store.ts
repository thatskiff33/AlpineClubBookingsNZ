/**
 * Record which Stripe dashboard refund paid which card-refund debt (INV-PAY-176).
 *
 * The choice is `decideDashboardRefunds`. This writer locks only the Payment
 * row, the same lock the refund recorder already takes, and compare-and-sets
 * the plan it read. A lost claim writes nothing. Provider reads stay outside
 * this transaction. When the table is not on the client, every function here
 * does nothing, so a build from before the migration keeps today's hold.
 */
import { PaymentRecoveryOperationStatus, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import {
  dashboardRefundCandidates,
  decideDashboardRefunds,
  dashboardRefundsHolding,
  type DashboardDebtView,
  type DashboardRefundDecision,
  type DashboardRefundView,
  type LiveDashboardAnswer,
} from "@/lib/card-refund-dashboard-answer";
import {
  alertDashboardAnswerExhaustion,
  dashboardAnswerDelegate,
  refundSliceWithoutMark,
  releaseDashboardAnswersForFailedRefunds,
  type DashboardAnswerExhaustionAlert,
} from "@/lib/card-refund-dashboard-answer-release";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_PAYMENT_SELECT,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
} from "@/lib/card-refund-dead-row";
import {
  isOwedCardRefundOperation,
  isOpenCardRefundOperationStatus,
  OPEN_CARD_REFUND_OPERATION_WHERE,
  parseRefundAllocationPlan,
} from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { isGroupSettlementRefundRecoveryKey, isOrganiserChildRefundKey, ORGANISER_CHILD_REFUND_KEY_WHERE } from "@/lib/payment-recovery-keys";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS, type RefundAllocationSlice } from "@/lib/payment-transactions";
import { isRecordedRefundStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import { onPlanWhere } from "@/lib/refused-card-refund-retry";

export type ListedDashboardRefund = {
  id: string;
  amount?: number | null;
  status?: string | null;
  created?: number;
  metadata?: Record<string, string> | null;
};

export type DashboardRefundChoice = {
  stripeRefundId: string;
  amountCents: number;
  /** Open, recorded as this row's debt, or recorded as paying none of them. */
  state: "ask" | "answered" | "pays-none";
};

export type DashboardSettleResult = {
  plans: ReadonlyMap<string, RefundAllocationSlice[]>;
  holdingByOperation: ReadonlyMap<string, string[]>;
  adoptedByOperation: ReadonlyMap<string, { refundId: string; sliceIndex: number | null }[]>;
  /** Terminal failures written in this settle. The caller emails after commit. */
  exhaustionAlerts: readonly DashboardAnswerExhaustionAlert[];
};

type OpenRow = {
  id: string;
  status: string;
  attempts: number;
  amountCents: number;
  allocationPlan: Prisma.JsonValue;
  createdAt: Date;
  processingStartedAt: Date | null;
  idempotencyKey: string;
  type: string;
  bookingId: string;
};

/** A live table row. The debt is `paymentRecoveryOperationId`, the column the match reads as `operationId`. */
type StoredAnswer = {
  id: string;
  stripeRefundId: string;
  amountCents: number;
  answered: boolean;
  paymentId: string;
  paymentTransactionId: string;
  paymentRecoveryOperationId: string | null;
  sliceIndex: number | null;
};

function liveAnswer(row: StoredAnswer): LiveDashboardAnswer {
  return {
    stripeRefundId: row.stripeRefundId,
    answered: row.answered,
    operationId: row.paymentRecoveryOperationId,
    sliceIndex: row.sliceIndex,
  };
}

const CLOSED_BY_ANSWER = "A Stripe refund made outside the app paid this debt.";

function refundViews(refunds: readonly ListedDashboardRefund[], readAsRefused: ReadonlySet<string>): DashboardRefundView[] {
  const views: DashboardRefundView[] = [];
  for (const refund of refunds) {
    if (views.some((row) => row.id === refund.id)) continue;
    if (typeof refund.amount !== "number" || typeof refund.created !== "number") continue;
    const refused = readAsRefused.has(refund.id) || isRefusedRefundStatus(refund.status);
    const counted = isRecordedRefundStatus(refund.status ?? "unknown") && !readAsRefused.has(refund.id) && !refused;
    const outside = cardRefundDoorOf(refund.metadata ?? null) === "outside-app";
    views.push({
      id: refund.id,
      amountCents: refund.amount,
      createdSeconds: refund.created,
      outsideAppCounted: outside && counted,
      refused,
    });
  }
  return views;
}

function debtView(operation: OpenRow): DashboardDebtView {
  const plan = parseRefundAllocationPlan(operation.allocationPlan) ?? [];
  return {
    operationId: operation.id,
    raisedAtMs: operation.createdAt.getTime(),
    amountCents: operation.amountCents,
    slices: plan.map((slice, index) => ({
      index,
      amountCents: slice.amountCents,
      paymentTransactionId: slice.paymentTransactionId,
      ...(slice.madeRefundId ? { markedRefundId: slice.madeRefundId } : {}),
    })),
    // Only a debt the runner will not claim. A live per-joiner row is still
    // sent by its own executor, which does not read this answer.
    ...(isOrganiserChildRefundKey(operation.idempotencyKey) && isPaymentRecoveryOperationExhausted(operation)
      ? { offChargeWhole: true }
      : {}),
  };
}

async function loadOpen(tx: Prisma.TransactionClient, paymentId: string): Promise<OpenRow[]> {
  const rows = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId, ...OPEN_CARD_REFUND_OPERATION_WHERE },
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
    },
  });
  return rows.filter((row) => isOwedCardRefundOperation(row) && isOpenCardRefundOperationStatus(row.status));
}

async function loadAnswers(tx: Prisma.TransactionClient, paymentId: string): Promise<StoredAnswer[]> {
  const table = dashboardAnswerDelegate(tx);
  if (!table) return [];
  return (await table.findMany({ where: { paymentId, undoneAt: null } })) as StoredAnswer[];
}

function markSlice(plan: RefundAllocationSlice[], index: number, refundId: string): RefundAllocationSlice[] | null {
  const slice = plan[index];
  if (!slice) return null;
  if (slice.madeRefundId && slice.madeRefundId !== refundId) return null;
  return plan.map((each, at) => (at === index ? { ...each, madeRefundId: refundId } : each));
}

async function auditAnswer(
  tx: Prisma.TransactionClient,
  input: { bookingId: string; paymentId: string; stripeRefundId: string; operationId: string | null; source: string; memberId?: string },
): Promise<void> {
  await createAuditLog(
    {
      action: "booking-payment.card-refund.dashboard-answer",
      targetId: input.bookingId,
      actorMemberId: input.memberId ?? null,
      entityType: "CardRefundDashboardAnswer",
      entityId: input.stripeRefundId,
      category: "payment",
      severity: "important",
      outcome: "success",
      summary: input.operationId
        ? `Stripe refund ${input.stripeRefundId} is recorded as paying card refund ${input.operationId}`
        : `Stripe refund ${input.stripeRefundId} is recorded as paying none of the open card refunds`,
      metadata: {
        stripeRefundId: input.stripeRefundId,
        paymentId: input.paymentId,
        operationId: input.operationId,
        source: input.source,
      },
    },
    tx,
  );
}

/**
 * Apply one charge's listing. The caller holds the Payment row. Refused
 * refunds lose any answer first, so a debt closed on a refund Stripe then
 * canceled is open again.
 */
export async function applyDashboardRefundAnswers(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    paymentTransactionId: string;
    refunds: readonly ListedDashboardRefund[];
    readAsRefused?: readonly string[];
    inFlightOperationId?: string;
  },
): Promise<DashboardSettleResult> {
  const empty: DashboardSettleResult = { plans: new Map(), holdingByOperation: new Map(), adoptedByOperation: new Map(), exhaustionAlerts: [] };
  if (!dashboardAnswerDelegate(tx)) return empty;
  const refused = input.refunds.filter((refund) => isRefusedRefundStatus(refund.status) || input.readAsRefused?.includes(refund.id)).map((refund) => refund.id);
  const exhaustionAlerts = await releaseDashboardAnswersForFailedRefunds(tx, refused, { clearMark: true });
  const operations = await loadOpen(tx, input.paymentId);
  await appendExhaustedOrganiserChildren(tx, input.paymentTransactionId, operations);
  const existing = await loadAnswers(tx, input.paymentId);
  const views = refundViews(input.refunds, new Set(input.readAsRefused ?? []));
  const debts = operations.map(debtView);
  const decisions = decideDashboardRefunds({
    chargeId: input.paymentTransactionId,
    refunds: views,
    debts,
    existing: existing.map(liveAnswer),
  });
  const plans = new Map<string, RefundAllocationSlice[]>();
  const adopted = new Map<string, { refundId: string; sliceIndex: number | null }[]>();
  for (const [refundId, decision] of decisions) {
    if (decision.kind !== "adopt") continue;
    const operation = operations.find((row) => row.id === decision.operationId);
    if (!operation) {
      decisions.set(refundId, { kind: "ask" });
      continue;
    }
    if (decision.sliceIndex === null) {
      const list = adopted.get(operation.id) ?? [];
      list.push({ refundId, sliceIndex: null });
      adopted.set(operation.id, list);
      continue;
    }
    const current = plans.get(operation.id) ?? parseRefundAllocationPlan(operation.allocationPlan);
    const next = current ? markSlice(current, decision.sliceIndex, refundId) : null;
    if (!next) {
      decisions.set(refundId, { kind: "ask" });
      continue;
    }
    plans.set(operation.id, next);
    const list = adopted.get(operation.id) ?? [];
    list.push({ refundId, sliceIndex: decision.sliceIndex });
    adopted.set(operation.id, list);
  }
  for (const [operationId, plan] of plans) {
    const operation = operations.find((row) => row.id === operationId);
    if (!operation) continue;
    const allMarked = plan.length > 0 && plan.every((slice) => Boolean(slice.madeRefundId));
    const succeed =
      allMarked &&
      operation.id !== input.inFlightOperationId &&
      operation.status !== "PROCESSING" &&
      isPaymentRecoveryOperationExhausted(operation);
    const written = await tx.paymentRecoveryOperation.updateMany({
      where: {
        id: operation.id,
        status: operation.status as PaymentRecoveryOperationStatus,
        attempts: operation.attempts,
        ...(operation.status === "PROCESSING" ? { processingStartedAt: operation.processingStartedAt } : {}),
        ...onPlanWhere(operation.allocationPlan),
      },
      data: {
        allocationPlan: plan as unknown as Prisma.InputJsonValue,
        ...(succeed
          ? { status: "SUCCEEDED", succeededAt: new Date(), nextRetryAt: null, lastError: CLOSED_BY_ANSWER }
          : {}),
      },
    });
    if (written.count !== 1) throw new Error("Dashboard refund answer lost the plan claim (INV-PAY-176)");
  }
  await writeDecisions(tx, {
    paymentId: input.paymentId,
    paymentTransactionId: input.paymentTransactionId,
    views,
    decisions,
    existing,
    operations,
    source: "automatic",
  });
  return {
    plans,
    holdingByOperation: dashboardRefundsHolding(views, debts, decisions),
    adoptedByOperation: adopted,
    exhaustionAlerts,
  };
}

/**
 * Dead per-joiner refunds live on the joiner's payment, not the charge's.
 * A read of those rows lets one dashboard refund on the organiser's card be
 * the answer. Only an exhausted row: one the runner may still claim would be
 * sent again, because that sender does not read this answer. No write to the
 * joiner's payment, so the charge's Payment row remains the only lock.
 */
async function appendExhaustedOrganiserChildren(
  tx: Prisma.TransactionClient,
  paymentTransactionId: string,
  operations: OpenRow[],
): Promise<void> {
  const transactions = (tx as { paymentTransaction?: { findUnique?: (args: unknown) => Promise<{ stripePaymentIntentId: string | null } | null> } }).paymentTransaction;
  if (!transactions?.findUnique) return;
  const charge = await transactions.findUnique({
    where: { id: paymentTransactionId },
    select: { stripePaymentIntentId: true },
  });
  const intent = charge?.stripePaymentIntentId;
  if (!intent) return;
  const children = (await tx.paymentRecoveryOperation.findMany({
    where: { paymentIntentId: intent, ...ORGANISER_CHILD_REFUND_KEY_WHERE, ...OPEN_CARD_REFUND_OPERATION_WHERE },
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
    },
  })) as OpenRow[];
  for (const child of children) {
    if (operations.some((row) => row.id === child.id)) continue;
    if (!isOwedCardRefundOperation(child) || !isOpenCardRefundOperationStatus(child.status)) continue;
    if (!isPaymentRecoveryOperationExhausted(child)) continue;
    operations.push(child);
  }
}

async function writeDecisions(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    paymentTransactionId: string;
    views: readonly DashboardRefundView[];
    decisions: ReadonlyMap<string, DashboardRefundDecision>;
    existing: readonly StoredAnswer[];
    operations: readonly OpenRow[];
    source: "automatic" | "officer";
    memberId?: string;
    /** Officer pays-none, which the automatic rule never emits. */
    paysNoneRefundId?: string;
  },
): Promise<void> {
  const table = dashboardAnswerDelegate(tx);
  if (!table) return;
  for (const view of input.views) {
    const decision = input.decisions.get(view.id);
    const paysNone = input.paysNoneRefundId === view.id;
    if (!paysNone && decision?.kind !== "adopt" && decision?.kind !== "ask") continue;
    const prior = input.existing.find((row) => row.stripeRefundId === view.id);
    if (prior?.answered && !paysNone) continue;
    const operationId = paysNone ? null : decision?.kind === "adopt" ? decision.operationId : null;
    const sliceIndex = paysNone ? null : decision?.kind === "adopt" ? decision.sliceIndex : null;
    const answered = paysNone || decision?.kind === "adopt";
    if (!answered && prior) continue;
    const data = {
      paymentId: input.paymentId,
      paymentTransactionId: input.paymentTransactionId,
      stripeRefundId: view.id,
      amountCents: view.amountCents,
      paymentRecoveryOperationId: operationId,
      sliceIndex,
      answered,
      source: input.source,
      answeredByMemberId: input.memberId ?? null,
    };
    if (prior && !prior.answered) {
      const updated = await table.updateMany({
        where: { id: prior.id, undoneAt: null, answered: false },
        data: {
          answered,
          paymentRecoveryOperationId: operationId,
          sliceIndex,
          source: input.source,
          answeredByMemberId: input.memberId ?? null,
        },
      });
      if (updated.count !== 1) {
        if (input.source === "officer") throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
        continue;
      }
    } else if (!prior) {
      try {
        await table.create({ data });
      } catch (error) {
        if (!isPrismaKnownUniqueConstraintError(error)) throw error;
        if (input.source === "officer") throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
        continue;
      }
    }
    if (!answered) continue;
    const operation = operationId ? input.operations.find((row) => row.id === operationId) : undefined;
    const bookingId = operation?.bookingId ?? (await tx.payment.findUnique({ where: { id: input.paymentId }, select: { bookingId: true } }))?.bookingId;
    if (!bookingId) continue;
    await auditAnswer(tx, {
      bookingId,
      paymentId: input.paymentId,
      stripeRefundId: view.id,
      operationId,
      source: input.source,
      memberId: input.memberId,
    });
  }
}

/** The charge's listing, in its own Payment-row transaction. Null when the table is absent. */
export async function settleListedDashboardRefunds(input: {
  paymentId: string;
  paymentTransactionId: string;
  refunds: readonly ListedDashboardRefund[];
  readAsRefused?: readonly string[];
  inFlightOperationId?: string;
}): Promise<DashboardSettleResult | null> {
  if (!dashboardAnswerDelegate(prisma)) return null;
  const settled = await prisma.$transaction(
    (tx) => lockPaymentForRefundedTotal(tx, input.paymentId).then(() => applyDashboardRefundAnswers(tx, input)),
    PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS,
  );
  await alertDashboardAnswerExhaustion(settled.exhaustionAlerts);
  return settled;
}

export async function liveAnsweredRefundId(client: object, operationId: string): Promise<string | null> {
  const table = dashboardAnswerDelegate(client);
  if (!table) return null;
  const rows = (await table.findMany({
    where: { paymentRecoveryOperationId: operationId, undoneAt: null, answered: true },
    take: 1,
  })) as Array<{ stripeRefundId: string }>;
  return rows[0]?.stripeRefundId ?? null;
}

/** Open questions on the payment, answers for this row, and a "paid none" the officer can undo. */
/** Attach a row's choices, omitting the field when it has none so an empty list stays the old shape. */
export async function withListedDashboardRefunds<T extends { operationId: string }>(
  operations: readonly { id: string; paymentId: string }[],
  rows: readonly T[],
): Promise<Array<T & { dashboardRefunds?: DashboardRefundChoice[] }>> {
  const choices = await dashboardRefundChoicesByOperation(
    operations.map((operation) => ({ operationId: operation.id, paymentId: operation.paymentId })),
  );
  return rows.map((row) => {
    const found = choices.get(row.operationId);
    return found && found.length > 0 ? { ...row, dashboardRefunds: found } : row;
  });
}

export async function dashboardRefundChoicesByOperation(
  rows: readonly { operationId: string; paymentId: string }[],
): Promise<Map<string, DashboardRefundChoice[]>> {
  const result = new Map<string, DashboardRefundChoice[]>();
  const table = dashboardAnswerDelegate(prisma);
  if (!table || rows.length === 0) return result;
  const paymentIds = [...new Set(rows.map((row) => row.paymentId))];
  const live = (await table.findMany({ where: { paymentId: { in: paymentIds }, undoneAt: null } })) as StoredAnswer[];
  const onIntent = await organiserAnswersOnChargeIntent(table, rows);
  for (const row of rows) {
    const choices: DashboardRefundChoice[] = [];
    const seen = new Set<string>();
    const samePayment = live.filter((answer) => answer.paymentId === row.paymentId);
    // Intent answers are the charge's, on a joiner's row whose payment is not
    // the charge. An open question names no debt, so it is shown here too.
    for (const answer of [...samePayment, ...(onIntent.get(row.operationId) ?? [])]) {
      if (seen.has(answer.id)) continue;
      seen.add(answer.id);
      const namesThis = answer.paymentRecoveryOperationId === row.operationId;
      if (!answer.answered) choices.push({ stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents, state: "ask" });
      else if (namesThis) choices.push({ stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents, state: "answered" });
      else if (!answer.paymentRecoveryOperationId) choices.push({ stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents, state: "pays-none" });
    }
    if (choices.length > 0) result.set(row.operationId, choices);
  }
  return result;
}

/**
 * A per-joiner debt's payment is not the charge's, so the answer stored on
 * the charge would otherwise never appear on its row.
 */
async function organiserAnswersOnChargeIntent(
  table: NonNullable<ReturnType<typeof dashboardAnswerDelegate>>,
  rows: readonly { operationId: string }[],
): Promise<Map<string, StoredAnswer[]>> {
  const found = new Map<string, StoredAnswer[]>();
  const operations = await prisma.paymentRecoveryOperation.findMany({
    where: { id: { in: rows.map((row) => row.operationId) }, ...ORGANISER_CHILD_REFUND_KEY_WHERE },
    select: { id: true, paymentIntentId: true },
  });
  const intents = [...new Set(operations.flatMap((operation) => (operation.paymentIntentId ? [operation.paymentIntentId] : [])))];
  if (intents.length === 0) return found;
  const charges = await prisma.paymentTransaction.findMany({
    where: { stripePaymentIntentId: { in: intents } },
    select: { id: true, stripePaymentIntentId: true },
  });
  if (charges.length === 0) return found;
  const intentByCharge = new Map(charges.map((charge) => [charge.id, charge.stripePaymentIntentId]));
  const answers = (await table.findMany({
    where: { paymentTransactionId: { in: charges.map((charge) => charge.id) }, undoneAt: null },
  })) as StoredAnswer[];
  for (const operation of operations) {
    const mine = answers.filter((answer) => intentByCharge.get(answer.paymentTransactionId) === operation.paymentIntentId);
    if (mine.length > 0) found.set(operation.id, mine);
  }
  return found;
}

const NOT_WAITING = "This Stripe refund is not waiting for an answer. Refresh the list.";
const ALREADY = "This Stripe refund already has an answer. Undo that answer first.";
const SENDING = "This card refund is being sent. Wait until that finishes, then refresh the list.";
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
    const view: DashboardRefundView = {
      id: prior.stripeRefundId,
      amountCents: prior.amountCents,
      createdSeconds: Math.floor(operation.createdAt.getTime() / 1000),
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
      const next = plan ? markSlice(plan, sliceIndex, prior.stripeRefundId) : null;
      if (!next) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
      const allMarked = next.every((slice) => Boolean(slice.madeRefundId));
      const succeed = allMarked && isPaymentRecoveryOperationExhausted(operation);
      const written = await tx.paymentRecoveryOperation.updateMany({
        where: {
          id: operation.id,
          status: operation.status as PaymentRecoveryOperationStatus,
          attempts: operation.attempts,
          ...onPlanWhere(operation.allocationPlan),
        },
        data: {
          allocationPlan: next as unknown as Prisma.InputJsonValue,
          ...(succeed ? { status: "SUCCEEDED", succeededAt: new Date(), nextRetryAt: null, lastError: CLOSED_BY_ANSWER } : {}),
        },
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
