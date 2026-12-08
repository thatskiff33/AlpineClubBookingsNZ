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
  debtRaisedByRefund,
  decideDashboardRefunds,
  dashboardRefundsHolding,
  type DashboardDebtView,
  type DashboardRefundDecision,
  type DashboardRefundView,
  type LiveDashboardAnswer,
} from "@/lib/card-refund-dashboard-answer";
import {
  dashboardAnswerDelegate,
  releaseDashboardAnswersForFailedRefunds,
  type DashboardAnswerClient,
} from "@/lib/card-refund-dashboard-answer-release";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import {
  cardRefundSliceFailedRefundIds,
  isOwedCardRefundOperation,
  isOpenCardRefundOperationStatus,
  OPEN_CARD_REFUND_OPERATION_WHERE,
  parseRefundAllocationPlan,
  stripeSecondOf,
} from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { isOrganiserChildRefundKey, ORGANISER_CHILD_REFUND_KEY_WHERE } from "@/lib/payment-recovery-keys";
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
export type StoredAnswer = {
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

export function debtView(operation: OpenRow): DashboardDebtView {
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

async function loadOpen(tx: DashboardAnswerClient, paymentId: string): Promise<OpenRow[]> {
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

async function loadAnswers(tx: DashboardAnswerClient, paymentId: string): Promise<StoredAnswer[]> {
  const table = dashboardAnswerDelegate(tx);
  if (!table) return [];
  return (await table.findMany({ where: { paymentId, undoneAt: null } })) as StoredAnswer[];
}

/**
 * The slice re-sends a refund Stripe failed. Marking it with a dashboard refund
 * would make that failure's note cover the dashboard refund, so the dashboard
 * money would not be credited (#4312). The automatic match and an officer's
 * answer both refuse it.
 */
export function sliceResendsAFailure(
  operation: { idempotencyKey: string },
  plan: readonly RefundAllocationSlice[] | null | undefined,
  sliceIndex: number | null,
): boolean {
  const slice = sliceIndex === null ? undefined : plan?.[sliceIndex];
  return slice ? cardRefundSliceFailedRefundIds(operation, slice).length > 0 : false;
}

/**
 * The one write of an answer's mark, for the automatic match and an officer's
 * answer: a compare-and-set on the status, attempts and plan read. It never
 * closes the row (INV-PAY-149): an exhausted row whose every slice is marked
 * is closed with Nothing left owed, under lock(1). False when the claim lost.
 */
export async function writeAnsweredPlan(
  tx: Pick<Prisma.TransactionClient, "paymentRecoveryOperation">,
  operation: { id: string; status: string; attempts: number; allocationPlan: Prisma.JsonValue },
  plan: readonly RefundAllocationSlice[],
): Promise<boolean> {
  const written = await tx.paymentRecoveryOperation.updateMany({
    where: {
      id: operation.id,
      status: operation.status as PaymentRecoveryOperationStatus,
      attempts: operation.attempts,
      ...onPlanWhere(operation.allocationPlan),
    },
    data: { allocationPlan: plan as unknown as Prisma.InputJsonValue },
  });
  return written.count === 1;
}

export function markSlice(plan: RefundAllocationSlice[], index: number, refundId: string): RefundAllocationSlice[] | null {
  const slice = plan[index];
  if (!slice) return null;
  if (slice.madeRefundId && slice.madeRefundId !== refundId) return null;
  return plan.map((each, at) => (at === index ? { ...each, madeRefundId: refundId } : each));
}

async function auditAnswer(
  tx: DashboardAnswerClient,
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
function isDashboardAnswerClient(client: object): client is DashboardAnswerClient {
  return dashboardAnswerDelegate(client) !== null && "paymentRecoveryOperation" in client && "paymentTransaction" in client;
}

export async function applyDashboardRefundAnswers(
  tx: object,
  input: {
    paymentId: string;
    paymentTransactionId: string;
    refunds: readonly ListedDashboardRefund[];
    readAsRefused?: readonly string[];
    inFlightOperationId?: string;
  },
): Promise<DashboardSettleResult> {
  const empty: DashboardSettleResult = { plans: new Map(), holdingByOperation: new Map(), adoptedByOperation: new Map() };
  if (!isDashboardAnswerClient(tx)) return empty;
  const refused = input.refunds.filter((refund) => isRefusedRefundStatus(refund.status) || input.readAsRefused?.includes(refund.id)).map((refund) => refund.id);
  await releaseDashboardAnswersForFailedRefunds(tx, refused, { clearMark: true });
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
    // Any row a runner holds is in flight (INV-PAY-145), whoever reads the
    // listing: the claim already read its plan, so a mark written now would not
    // stop that send and the card would be refunded twice (#4368). A failed-later
    // re-send's mark would make that failure's note cover the dashboard refund,
    // so the dashboard money would not be credited (#4312). Both stay a question.
    const currentPlan = plans.get(operation.id) ?? parseRefundAllocationPlan(operation.allocationPlan);
    if (
      operation.status === "PROCESSING" ||
      operation.id === input.inFlightOperationId ||
      sliceResendsAFailure(operation, currentPlan, decision.sliceIndex)
    ) {
      decisions.set(refundId, { kind: "ask" });
      continue;
    }
    if (decision.sliceIndex === null) {
      const list = adopted.get(operation.id) ?? [];
      list.push({ refundId, sliceIndex: null });
      adopted.set(operation.id, list);
      continue;
    }
    const next = currentPlan ? markSlice(currentPlan, decision.sliceIndex, refundId) : null;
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
    if (!(await writeAnsweredPlan(tx, operation, plan))) throw new Error("Dashboard refund answer lost the plan claim (INV-PAY-176)");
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
  tx: DashboardAnswerClient,
  paymentTransactionId: string,
  operations: OpenRow[],
): Promise<void> {
  const charge = await tx.paymentTransaction.findUnique({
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

export async function writeDecisions(
  tx: DashboardAnswerClient,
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
  return prisma.$transaction(
    (tx) => lockPaymentForRefundedTotal(tx, input.paymentId).then(() => applyDashboardRefundAnswers(tx, input)),
    PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS,
  );
}

export async function liveAnsweredRefundId(client: object, operationId: string): Promise<string | null> {
  return (await liveAnsweredRefundIds(client, operationId))[0] ?? null;
}

/** Every Stripe refund a live answer records as paying this debt. */
export async function liveAnsweredRefundIds(client: object, operationId: string): Promise<string[]> {
  const table = dashboardAnswerDelegate(client);
  if (!table) return [];
  const rows = (await table.findMany({
    where: { paymentRecoveryOperationId: operationId, undoneAt: null, answered: true },
  })) as Array<{ stripeRefundId: string }>;
  return rows.map((row) => row.stripeRefundId);
}

/** Stripe's whole second for each recorded refund, the same clock the candidate rule uses. */
async function dashboardRefundCreatedSeconds(stripeRefundIds: readonly string[]): Promise<Map<string, number>> {
  const ids = [...new Set(stripeRefundIds)];
  if (ids.length === 0) return new Map();
  const recorded = await prisma.paymentRefund.findMany({
    where: { stripeRefundId: { in: ids } },
    select: { stripeRefundId: true, stripeCreatedAt: true },
  });
  return new Map(
    recorded.flatMap((refund) =>
      refund.stripeCreatedAt ? [[refund.stripeRefundId, stripeSecondOf(refund.stripeCreatedAt)] as const] : [],
    ),
  );
}

/** Open questions on the payment, answers for this row, and a "paid none" the officer can undo. */
/** Attach a row's choices, omitting the field when it has none so an empty list stays the old shape. */
export async function withListedDashboardRefunds<T extends { operationId: string }>(
  operations: readonly { id: string; paymentId: string; createdAt: Date }[],
  rows: readonly T[],
): Promise<Array<T & { dashboardRefunds?: DashboardRefundChoice[] }>> {
  const choices = await dashboardRefundChoicesByOperation(
    operations.map((operation) => ({
      operationId: operation.id,
      paymentId: operation.paymentId,
      raisedAtMs: operation.createdAt.getTime(),
    })),
  );
  return rows.map((row) => {
    const found = choices.get(row.operationId);
    return found && found.length > 0 ? { ...row, dashboardRefunds: found } : row;
  });
}

export async function dashboardRefundChoicesByOperation(
  rows: readonly { operationId: string; paymentId: string; raisedAtMs: number }[],
): Promise<Map<string, DashboardRefundChoice[]>> {
  const result = new Map<string, DashboardRefundChoice[]>();
  const table = dashboardAnswerDelegate(prisma);
  if (!table || rows.length === 0) return result;
  const paymentIds = [...new Set(rows.map((row) => row.paymentId))];
  const live = (await table.findMany({ where: { paymentId: { in: paymentIds }, undoneAt: null } })) as StoredAnswer[];
  const refundSeconds = await dashboardRefundCreatedSeconds(live.map((answer) => answer.stripeRefundId));
  const onIntent = await organiserAnswersOnChargeIntent(table, rows);
  for (const row of rows) {
    const choices: DashboardRefundChoice[] = [];
    const seen = new Set<string>();
    const samePayment = live.filter((answer) => answer.paymentId === row.paymentId);
    // Intent answers are the charge's, on a joiner's row whose payment is not
    // the charge. An open question names no debt, so it is shown on a debt
    // raised at or before that refund.
    for (const answer of [...samePayment, ...(onIntent.get(row.operationId) ?? [])]) {
      if (seen.has(answer.id)) continue;
      seen.add(answer.id);
      const namesThis = answer.paymentRecoveryOperationId === row.operationId;
      const createdSeconds = refundSeconds.get(answer.stripeRefundId);
      // No stored Stripe time: still offer the question, so "paid none" stays
      // available. Naming a debt is refused until that time is known.
      const inTime = createdSeconds === undefined || debtRaisedByRefund(row.raisedAtMs, createdSeconds);
      if (!answer.answered) {
        if (inTime) choices.push({ stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents, state: "ask" });
      } else if (namesThis) choices.push({ stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents, state: "answered" });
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
