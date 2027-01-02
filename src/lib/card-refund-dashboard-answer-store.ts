/**
 * Record which Stripe dashboard refund paid which card-refund debt (INV-PAY-176).
 *
 * The choice is `decideDashboardRefunds`. This writer locks only the Payment
 * row, the same lock the refund recorder already takes, and compare-and-sets
 * the plan it read. A lost claim writes nothing. Provider reads stay outside
 * this transaction. When the table is not on the client, every function here
 * does nothing, so a build from before the migration keeps today's hold.
 */
import { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import {
  debtCouldBePaidBy,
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
import { paidClosedDebts } from "@/lib/card-refund-debt-still-paid";
import { readDebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { markSlice, writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import { undoneRefundOf } from "@/lib/card-refund-raised-debts";
import { oweDashboardRefundMatchedAlerts } from "@/lib/dashboard-refund-match-alert";
import {
  CARD_REFUND_OPERATION_WHERE,
  cardRefundSliceFailedRefundIds,
  isOwedCardRefundOperation,
  isOpenCardRefundOperationStatus,
  OPEN_CARD_REFUND_OPERATION_WHERE,
  parseRefundAllocationPlan,
  stripeSecondOf,
} from "@/lib/open-card-refund-owed";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS, type RefundAllocationSlice } from "@/lib/payment-transactions";
import { isRecordedRefundStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";
import { postCardRefundCash, resolveBookingMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { prisma } from "@/lib/prisma";

export type ListedDashboardRefund = {
  id: string;
  amount?: number | null;
  status?: string | null;
  created?: number;
  metadata?: Record<string, string> | null;
};

export type DashboardRefundChoice = {
  /** The stored question or answer, so an Undo names the very record the officer saw. */
  answerId: string;
  stripeRefundId: string;
  amountCents: number;
  /** Open, recorded as this row's debt, or recorded as paying none of them. */
  state: "ask" | "answered" | "pays-none";
};

/** The refunds with a live answer or question on these payments. */
export async function liveAnswersOnPayments(paymentIds: readonly string[]): Promise<StoredAnswer[] | null> {
  const table = dashboardAnswerDelegate(prisma);
  if (!table) return null;
  return (await table.findMany({ where: { paymentId: { in: [...paymentIds] }, undoneAt: null } })) as StoredAnswer[];
}

export type DashboardSettleResult = {
  plans: ReadonlyMap<string, RefundAllocationSlice[]>;
  holdingByOperation: ReadonlyMap<string, string[]>;
  adoptedByOperation: ReadonlyMap<string, { refundId: string; sliceIndex: number }[]>;
  /** The answer each of those matches was recorded as: the officers are told once of each (`dashboard-refund-match-alert.ts`, #5535). */
  matchedAnswerIds: readonly string[];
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
  source: string;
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

export function debtView(operation: Pick<OpenRow, "id" | "amountCents" | "allocationPlan" | "createdAt" | "idempotencyKey">): DashboardDebtView {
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
      ...(slice.owedSince ? { owedSinceMs: Date.parse(slice.owedSince) } : {}),
    })),
    ...(undoneRefundOf(operation) ? { undoneRefundId: undoneRefundOf(operation) } : {}),
    ...(isRowRaisedForAPerson(operation.idempotencyKey) ? { raisedForAPerson: true as const } : {}),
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

/**
 * The refunds marked on any card refund row of the payment, closed ones too
 * (#5535): each paid that row's debt. A dashboard refund's match, automatic or an
 * officer's, reads this under the Payment row it holds. "Nothing left owed" and
 * both matches mark such a refund under that row too, so a refund that carries a
 * mark is never recorded as paying a second debt. Limit: two closes leave no mark,
 * one on a slice that re-sends a failure (`sliceResendsAFailure`) and one an older
 * release made, so the refund either used can still be recorded on another debt.
 */
export async function refundsMarkedOnPayment(tx: Pick<Prisma.TransactionClient, "paymentRecoveryOperation">, paymentId: string): Promise<Set<string>> {
  return refundIdsMarkedOnRows(
    await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: { allocationPlan: true } }),
  );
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

function isDashboardAnswerClient(client: object): client is DashboardAnswerClient {
  return dashboardAnswerDelegate(client) !== null && "paymentRecoveryOperation" in client && "paymentTransaction" in client;
}

/**
 * The listed refunds the app has already recorded as failed or canceled. A listing is read from Stripe before the Payment
 * row is taken, so an older one can still show such a refund as made; matching it would tell the officers it paid a debt
 * that is owed again. Read under the caller's Payment row, which the failure's own writer holds.
 */
async function storedRefusedRefundIds(tx: DashboardAnswerClient, refunds: readonly ListedDashboardRefund[]): Promise<string[]> {
  if (refunds.length === 0) return [];
  const stored = await tx.paymentRefund.findMany({
    where: { stripeRefundId: { in: refunds.map((refund) => refund.id) } },
    select: { stripeRefundId: true, status: true },
  });
  return stored.filter((refund) => isRefusedRefundStatus(refund.status)).map((refund) => refund.stripeRefundId);
}

/**
 * ALP-1347 (`INV-PAY-190`): a match of a refund closed card refunds already counted every cent of becomes a question, as an officer's answer
 * is refused (`paidClosedDebts`): said of another debt, it would leave the closed one short with nobody told. A refund saved while this
 * match failed can be matched only after a bank payment has closed the row that counted it. The debts are read only where there is a match.
 */
async function askOfRefundsClosedDebtsUsed(
  tx: DashboardAnswerClient,
  paymentId: string,
  bookingId: string | undefined,
  views: readonly DashboardRefundView[],
  decisions: Map<string, DashboardRefundDecision>,
): Promise<void> {
  const matched = views.filter((view) => decisions.get(view.id)?.kind === "adopt");
  if (matched.length === 0 || bookingId === undefined) return;
  const debts = await readDebtsTakenTogether(tx as Prisma.TransactionClient, { paymentId, bookingId });
  for (const { id, amountCents } of debts ? matched : []) {
    if (paidClosedDebts(debts!, { stripeRefundId: id, amountCents })) decisions.set(id, { kind: "ask" });
  }
}

/**
 * Apply one charge's listing. The caller holds the Payment row. Refused
 * refunds lose any answer first, so a debt closed on a refund Stripe then
 * canceled is open again.
 */
export async function applyDashboardRefundAnswers(
  tx: object,
  input: {
    paymentId: string;
    paymentTransactionId: string;
    refunds: readonly ListedDashboardRefund[];
    readAsRefused?: readonly string[];
    inFlightOperationId?: string;
    askOnlyCents?: ReadonlySet<number>;
  },
): Promise<DashboardSettleResult> {
  const empty: DashboardSettleResult = { plans: new Map(), holdingByOperation: new Map(), adoptedByOperation: new Map(), matchedAnswerIds: [] };
  if (!isDashboardAnswerClient(tx)) return empty;
  const readAsRefused = new Set([...(input.readAsRefused ?? []), ...(await storedRefusedRefundIds(tx, input.refunds))]);
  const refused = input.refunds.filter((refund) => isRefusedRefundStatus(refund.status) || readAsRefused.has(refund.id)).map((refund) => refund.id);
  await releaseDashboardAnswersForFailedRefunds(tx, refused, { clearMark: true });
  const operations = await loadOpen(tx, input.paymentId);
  const existing = await loadAnswers(tx, input.paymentId);
  const views = refundViews(input.refunds, readAsRefused);
  const debts = operations.map(debtView);
  const decisions = decideDashboardRefunds({
    chargeId: input.paymentTransactionId,
    refunds: views,
    debts,
    existing: existing.map(liveAnswer),
    taken: await refundsMarkedOnPayment(tx, input.paymentId),
  });
  await askOfRefundsClosedDebtsUsed(tx, input.paymentId, operations[0]?.bookingId, views, decisions);
  const plans = new Map<string, RefundAllocationSlice[]>();
  const adopted = new Map<string, { refundId: string; sliceIndex: number }[]>();
  for (const [refundId, decision] of decisions) {
    if (decision.kind !== "adopt") continue;
    const operation = operations.find((row) => row.id === decision.operationId);
    const contested = views.some((view) => view.id === refundId && input.askOnlyCents?.has(view.amountCents));
    if (!operation || contested) {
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
  const matchedAnswerIds = await writeDecisions(tx, {
    paymentId: input.paymentId,
    paymentTransactionId: input.paymentTransactionId,
    views,
    decisions,
    existing,
    operations,
  });
  return {
    plans,
    holdingByOperation: dashboardRefundsHolding(views, debts, decisions),
    adoptedByOperation: adopted,
    matchedAnswerIds,
  };
}

/** Write each decision of the automatic match and audit it. Returns the answers that name a debt: what it matched. */
async function writeDecisions(
  tx: DashboardAnswerClient,
  input: {
    paymentId: string;
    paymentTransactionId: string;
    views: readonly DashboardRefundView[];
    decisions: ReadonlyMap<string, DashboardRefundDecision>;
    existing: readonly StoredAnswer[];
    operations: readonly OpenRow[];
  },
): Promise<string[]> {
  const table = dashboardAnswerDelegate(tx);
  if (!table) return [];
  const matched: string[] = [];
  for (const view of input.views) {
    const decision = input.decisions.get(view.id);
    if (decision?.kind !== "adopt" && decision?.kind !== "ask") continue;
    const prior = input.existing.find((row) => row.stripeRefundId === view.id);
    if (prior?.answered) continue;
    const operationId = decision.kind === "adopt" ? decision.operationId : null;
    const sliceIndex = decision.kind === "adopt" ? decision.sliceIndex : null;
    const answered = decision.kind === "adopt";
    if (!answered && prior) continue;
    const data = {
      paymentId: input.paymentId,
      paymentTransactionId: input.paymentTransactionId,
      stripeRefundId: view.id,
      amountCents: view.amountCents,
      paymentRecoveryOperationId: operationId,
      sliceIndex,
      answered,
      source: "automatic",
      answeredByMemberId: null,
    };
    let answerId = prior?.id;
    if (prior) {
      const updated = await table.updateMany({
        where: { id: prior.id, undoneAt: null, answered: false },
        data: {
          answered,
          paymentRecoveryOperationId: operationId,
          sliceIndex,
          source: "automatic",
          answeredByMemberId: null,
        },
      });
      if (updated.count !== 1) continue;
    } else {
      // Every writer of this payment's answers holds its Payment row, so a
      // second live row for the refund cannot be inserted between the read
      // and here. A unique violation aborts the transaction: it is not caught.
      answerId = (await table.create({ data, select: { id: true } })).id;
    }
    if (!answered) continue;
    if (operationId && answerId) matched.push(answerId);
    const operation = operationId ? input.operations.find((row) => row.id === operationId) : undefined;
    const bookingId = operation?.bookingId ?? (await tx.payment.findUnique({ where: { id: input.paymentId }, select: { bookingId: true } }))?.bookingId;
    if (!bookingId) continue;
    await auditAnswer(tx, {
      bookingId,
      paymentId: input.paymentId,
      stripeRefundId: view.id,
      operationId,
      source: "automatic",
    });
  }
  return matched;
}

/**
 * ALP-1242 (`INV-PAY-176`): an open question about each of these refunds that nobody has answered or been asked about, in the transaction
 * that holds a card refund on them. Every one was made by hand. The caller holds the Payment row, as every writer of this payment's answers
 * does, so no second live record can come between the read and the write. One that counts always has its card payment (`isCountedCardRefund`).
 */
export async function askAboutHandMadeRefunds(
  tx: Prisma.TransactionClient,
  payment: { id: string; refunds: readonly { stripeRefundId: string; paymentTransactionId: string | null; amountCents: number }[] },
  stripeRefundIds: readonly string[],
): Promise<void> {
  const table = dashboardAnswerDelegate(tx);
  if (!table || stripeRefundIds.length === 0) return;
  const live = new Set((await loadAnswers(tx, payment.id)).map((answer) => answer.stripeRefundId));
  for (const { stripeRefundId, paymentTransactionId, amountCents } of payment.refunds) {
    if (!stripeRefundIds.includes(stripeRefundId) || live.has(stripeRefundId) || paymentTransactionId === null) continue;
    await table.create({ data: { paymentId: payment.id, paymentTransactionId, stripeRefundId, amountCents, answered: false, source: "automatic" } });
  }
}

/**
 * An officer's answer (`INV-PAY-190`): the refund paid the debt named, or, with none, none of them. It answers the open question, or
 * makes the record where a hold named a refund nobody had asked about. A debt is recorded with no slice until the refund's cents have
 * fallen on one (`recordAnswersOnTheirSlices`); the audit entry keeps the debt the officer picked.
 */
export async function recordOfficerAnswer(
  tx: Prisma.TransactionClient,
  input: { questionId: string | null; paymentId: string; paymentTransactionId: string; stripeRefundId: string; amountCents: number; bookingId: string; debtId: string | null; memberId: string },
): Promise<void> {
  const table = dashboardAnswerDelegate(tx);
  const answer = { answered: true, paymentRecoveryOperationId: input.debtId, sliceIndex: null, source: "officer", answeredByMemberId: input.memberId } as const;
  if (!table) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  if (input.questionId === null) {
    const { paymentId, paymentTransactionId, stripeRefundId, amountCents } = input;
    await table.create({ data: { paymentId, paymentTransactionId, stripeRefundId, amountCents, ...answer } });
  } else {
    const written = await table.updateMany({ where: { id: input.questionId, undoneAt: null, answered: false }, data: answer });
    if (written.count !== 1) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  }
  await auditAnswer(tx, { bookingId: input.bookingId, paymentId: input.paymentId, stripeRefundId: input.stripeRefundId, operationId: input.debtId, source: "officer", memberId: input.memberId });
}

/**
 * The member-money journal's half of an answer or an Undo, in the transaction
 * that records it, under the Payment row it holds: the one cash writer reads
 * the rows just written and posts or reverses `refund-answer:<refund>`
 * (`reverseUngivenAnswer`). What the journal's rules refuse leaves the answer standing and the refund listed
 * by the census; any other journal fault rolls the answer back with it.
 */
export async function followDashboardAnswersInJournal(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  input: { paymentId: string; justAnswered?: ReadonlySet<string>; undone?: { stripeRefundId: string; memberId: string } },
): Promise<void> {
  await postCardRefundCash(tx, journal, { ...input, attemptKeys: new Map() });
}

/**
 * The charge's listing, in its own Payment-row transaction. Null when the table is absent. Each match's email is stored
 * in that transaction and never sent here (#5535): a caller about to move money must not wait on a mail provider.
 */
export async function settleListedDashboardRefunds(input: {
  paymentId: string;
  paymentTransactionId: string;
  refunds: readonly ListedDashboardRefund[];
  readAsRefused?: readonly string[];
  inFlightOperationId?: string;
  /** #5535: amounts no refund here may be matched to a debt by itself for: the charge lists another of that amount the caller left out. */
  askOnlyCents?: ReadonlySet<number>;
}): Promise<DashboardSettleResult | null> {
  if (!dashboardAnswerDelegate(prisma)) return null;
  const journal = await resolveBookingMoneyPostingContext(); // before the transaction (INV-LOCK-004)
  const settled = await prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, input.paymentId);
    const applied = await applyDashboardRefundAnswers(tx, input);
    const justAnswered = new Set([...applied.adoptedByOperation.values()].flatMap((adopted) => adopted.map(({ refundId }) => refundId)));
    if (justAnswered.size > 0) await followDashboardAnswersInJournal(tx, journal, { paymentId: input.paymentId, justAnswered });
    await oweDashboardRefundMatchedAlerts(tx, applied.matchedAnswerIds);
    return applied;
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  await recountAfterCardReturn(input.paymentId, "dashboard-refund-matched"); // #5466: after the refund's own recount, which read the debt as owed
  return settled;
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

/** What a listed dead row says of the dashboard refunds on its payment; a field with nothing to say is left out. */
export interface DashboardRefundRowFacts {
  dashboardRefunds?: DashboardRefundChoice[];
  /** #5535 (`INV-PAY-176`): the Stripe refund whose undone match raised this row; absent for any other row. */
  undoneRefundId?: string;
}

/** Each listed row with those facts. */
export async function withListedDashboardRefunds<T extends { operationId: string }>(
  operations: readonly (Pick<OpenRow, "id" | "amountCents" | "allocationPlan" | "createdAt" | "idempotencyKey"> & { paymentId: string })[],
  rows: readonly T[],
): Promise<Array<T & DashboardRefundRowFacts>> {
  const choices = await dashboardRefundChoicesByOperation(
    operations.map((operation) => ({
      operationId: operation.id,
      paymentId: operation.paymentId,
      debt: debtView(operation),
    })),
  );
  const undone = new Map(operations.map((operation) => [operation.id, undoneRefundOf(operation)]));
  return rows.map((row) => {
    const dashboardRefunds = choices.get(row.operationId);
    const undoneRefundId = undone.get(row.operationId);
    return { ...row, ...(dashboardRefunds ? { dashboardRefunds } : {}), ...(undoneRefundId ? { undoneRefundId } : {}) };
  });
}

/** Open questions on the payment, answers for this row, and a "paid none" the officer can undo. */
export async function dashboardRefundChoicesByOperation(
  rows: readonly { operationId: string; paymentId: string; debt: DashboardDebtView }[],
): Promise<Map<string, DashboardRefundChoice[]>> {
  const result = new Map<string, DashboardRefundChoice[]>();
  const table = dashboardAnswerDelegate(prisma);
  if (!table || rows.length === 0) return result;
  const paymentIds = [...new Set(rows.map((row) => row.paymentId))];
  const live = (await table.findMany({ where: { paymentId: { in: paymentIds }, undoneAt: null } })) as StoredAnswer[];
  const refundSeconds = await dashboardRefundCreatedSeconds(live.map((answer) => answer.stripeRefundId));
  for (const row of rows) {
    const choices: DashboardRefundChoice[] = [];
    // An open question names no debt, so it is shown on every debt that refund
    // could have paid.
    for (const answer of live.filter((stored) => stored.paymentId === row.paymentId)) {
      const namesThis = answer.paymentRecoveryOperationId === row.operationId;
      const shown = { answerId: answer.id, stripeRefundId: answer.stripeRefundId, amountCents: answer.amountCents };
      const createdSeconds = refundSeconds.get(answer.stripeRefundId);
      // No stored Stripe time: still offer the question, so "paid none" stays
      // available. Naming a debt is refused until that time is known.
      const inTime = createdSeconds === undefined || debtCouldBePaidBy(row.debt, { id: answer.stripeRefundId, createdSeconds, amountCents: answer.amountCents });
      if (!answer.answered) {
        if (inTime) choices.push({ ...shown, state: "ask" });
      } else if (namesThis) choices.push({ ...shown, state: "answered" });
      else if (!answer.paymentRecoveryOperationId) choices.push({ ...shown, state: "pays-none" });
    }
    if (choices.length > 0) result.set(row.operationId, choices);
  }
  return result;
}
