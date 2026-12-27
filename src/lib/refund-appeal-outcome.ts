/**
 * #4117 (`INV-PAY-128`): WHAT AN APPROVED REFUND APPEAL HAS STILL TO GIVE BACK,
 * for the refund-requests screen, so its "Refunded" figure is what went back
 * rather than what was approved, and for the member's own screens
 * (`readMemberAppealOutcomes`), which say the same. A personal data export
 * reads the declined part (`readAppealHandBacks`).
 *
 * - By card, through the request's recovery row: its unmade part, read as
 *   "Refunds owed" reads it (`openCardRefundOwedByOperation`). The row is
 *   retrying while the runner will still make it
 *   (`isPaymentRecoveryOperationInFlight`), and dead after that, owed until the
 *   treasurer closes it as paid another way.
 * - By card, with no row: an approval before ALP-921 that could write none
 *   after Stripe was asked recorded the plan and when it was attempted on its
 *   audit row (`cardRefundUnqueued`); since ALP-921 the row is written with the
 *   claim, so only those older rows carry it. It is read as one
 *   more card refund operation, so a refund recorded later on its slices - a
 *   webhook recording what Stripe made, a dashboard refund - clears it as it
 *   would a row. A refund made another way (a bank transfer) is not recorded on
 *   the payment, so it cannot clear it: the screen says to check and record it.
 * - Capped per payment, as "Refunds owed" is (`openCardRefundOwedCents`), and
 *   the cap is SHARED by the payment's appeals: together they never read more
 *   than the payment can still give back.
 * - By the group organiser's card (#3956, `INV-PAY-123`): the appeal's
 *   `organiser_card_appeal_refund_` debt, which hangs on the joiner's own
 *   payment, read exactly as the request's own row is (#4120).
 * - By bank transfer: this request's own hand-back task
 *   (`refundRequestHandBackOccurrenceKey`, `INV-PAY-118`) while OPEN, and once
 *   DISMISSED - that money never went back. The part of it declined by the
 *   person it was owed to (#5740) is named on its own.
 * - Closed as paid another way (`card-refund-paid-another-way.ts`): the row is
 *   SUCCEEDED, so it owes nothing, but a part close's unpaid rest never went
 *   back - read from the close's task, as a dismissed hand-back is (#4120),
 *   less any card refund Stripe made for it that was recorded after the close
 *   (`cardRefundSentAfterPaidAnotherWay`, the paid-twice reading).
 * - Owed again (#5535, `INV-PAY-176`): a dashboard refund's match undone after
 *   the row closed raised that debt on a row of its own, read exactly as the
 *   appeal's own row is. So is what a part close left still owed
 *   (`card_refund_still_owed_<record>`, #4516): that close's own record says
 *   it left nothing unpaid.
 *
 * - Failed later (ALP-1200, #4104): the row raised for a refund Stripe accepted
 *   and then failed (`card_refund_failed_later_<refund>`) is the appeal's too,
 *   followed from the row that made the refund, through every later failure,
 *   carry and close.
 * - With no refund on record (ALP-1200): what neither a card row, a refund Stripe
 *   made during the approval (`inlineCardRefunds`) nor a bank task accounts for -
 *   a card plan that fell short, or an Internet Banking approval before #3827.
 *   An approval alone is no evidence of payment.
 *
 * Read-only, three queries for a page of requests; a fourth, for any
 * paid-another-way close, when one of the appeals' card refunds has SUCCEEDED;
 * and one each for the undone answers and the part closes when a payment has
 * a debt carried to a row of its own.
 */
import { PaymentRecoveryOperationStatus, type PrismaClient } from "@prisma/client";

import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { readCardRefundCarriedFrom } from "@/lib/card-refund-still-owed-origin";
import { isDeclinedHandBackTask } from "@/lib/manual-refund-task-dismiss-reason-copy";
import {
  cardRefundPaidAnotherWayClosesWhere,
  closeKeysOf,
  paidAnotherWayUnpaidCents,
  refundRequestHandBackOccurrenceKey,
} from "@/lib/manual-refund-task-settlement-rules";
import {
  cardRefundSentAfterPaidAnotherWay,
  cardRefundsAttributedByOperation,
  cardRefundSlicesByOperation,
  failedLaterRefundMaker,
  isCountedCardRefund,
  openCardRefundOwedCents,
  operationWindowTakes,
  parseRefundAllocationPlan,
  unsentSliceCents,
  type CardRefundOperationRow,
  type RecordedCardRefundRow,
} from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationInFlight } from "@/lib/payment-recovery-constants";
import { buildOrganiserChildAppealRefundKey, buildRefundRequestRefundRecoveryIdempotencyKey, cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";
import { memberAppealOutcome, type ApprovedAppealOutcome, type MemberAppealOutcome } from "@/lib/refund-request-card-refund-copy";

const NOTHING_OWED: ApprovedAppealOutcome = {
  cardRefundState: "made",
  cardRefundOwedCents: 0,
  cardRefundRefusedCents: 0,
  cardRefundUnansweredCents: 0,
  handBackOwedCents: 0,
  handBackDismissedCents: 0,
  handBackDeclinedCents: 0,
  cardRefundClosedUnpaidCents: 0,
  unverifiedAmountCents: 0,
};

/** The approve route's audit of a card refund no retry was queued for, as an operation the owed figure can read, or null. */
function unqueuedOperation(requestId: string, metadata: unknown): CardRefundOperationRow | null {
  if (!metadata || typeof metadata !== "object") return null;
  const record = metadata as Record<string, unknown>;
  if (record.cardRefundQueued !== false) return null;
  const unqueued = record.cardRefundUnqueued as { plan?: unknown; attemptedAt?: unknown } | undefined;
  const plan = parseRefundAllocationPlan(unqueued?.plan);
  const attemptedAt = typeof unqueued?.attemptedAt === "string" ? new Date(unqueued.attemptedAt) : null;
  if (!plan || !attemptedAt || Number.isNaN(attemptedAt.getTime())) return null;
  return {
    id: `unqueued:${requestId}`,
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    idempotencyKey: `unqueued:${requestId}`,
    amountCents: plan.reduce((sum, slice) => sum + slice.amountCents, 0),
    allocationPlan: plan,
    paymentTransactionId: null,
    createdAt: attemptedAt,
    succeededAt: null,
  };
}

/**
 * An appeal's card refund row: the request's own, or (#3956) its debt to the group organiser's card.
 * The exact keys decide; they are the two families `isAppealRefundRecoveryKey` names for the census.
 */
function isAppealRefundRow(operation: { idempotencyKey: string }, requestId: string): boolean {
  const key = operation.idempotencyKey;
  return key === buildRefundRequestRefundRecoveryIdempotencyKey(requestId) || key === buildOrganiserChildAppealRefundKey(requestId);
}

type OutcomeStore = Pick<PrismaClient, "payment" | "auditLog" | "manualRefundTask" | "cardRefundDashboardAnswer">;

/**
 * The refunds an approval made by card that no row holds. Before ALP-921 a row was written only for what Stripe left
 * unmade, so an approval Stripe answered in full is recorded by its refunds alone. Each was made between the request's
 * claim (`reviewedAt`) and the approval's audit, written once Stripe had answered; that is the window read here, by the
 * owed figure's own rule. One another row or appeal already counts is not taken twice.
 */
function inlineCardRefunds<T extends RecordedCardRefundRow>(
  refunds: readonly T[],
  { reviewedAt, auditedAt, atMostCents }: { reviewedAt: Date | null; auditedAt: Date | undefined; atMostCents: number },
  taken: Set<string>,
): T[] {
  if (!reviewedAt || !auditedAt) return [];
  const window = { createdAt: reviewedAt, status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: auditedAt };
  let leftCents = atMostCents;
  return refunds.filter((refund) => {
    if (taken.has(refund.stripeRefundId) || refund.amountCents > leftCents || !operationWindowTakes(window, refund)) return false;
    taken.add(refund.stripeRefundId);
    leftCents -= refund.amountCents;
    return true;
  });
}

function isApproved(request: { status: string }) {
  return request.status === "APPROVED";
}

/**
 * The bank or cash part of each approved appeal, by request id: still owed, dismissed, and the part of that declined by
 * the person it was owed to. The officers' list reads it inside `readApprovedAppealOutcomes`; a personal data export reads it alone.
 */
export async function readAppealHandBacks(
  db: Pick<PrismaClient, "manualRefundTask">,
  requests: ReadonlyArray<{ id: string; status: string }>,
) {
  const approved = requests.filter(isApproved);
  const outcomes = new Map<string, Pick<ApprovedAppealOutcome, "handBackOwedCents" | "handBackDismissedCents" | "handBackDeclinedCents"> & { completedCents: number }>();
  if (!approved.length) return outcomes;
  const handBacks = await db.manualRefundTask.findMany({
    where: {
      occurrenceKey: { in: approved.map((request) => refundRequestHandBackOccurrenceKey(request.id)) },
    },
    select: { occurrenceKey: true, status: true, amountCents: true, dismissalOutcome: true },
  });
  for (const request of approved) {
    const key = refundRequestHandBackOccurrenceKey(request.id);
    const tasks = handBacks.filter((task) => task.occurrenceKey === key);
    const cents = (counts: (task: (typeof tasks)[number]) => boolean) => tasks.filter(counts).reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
    outcomes.set(request.id, {
      completedCents: cents((task) => task.status === "COMPLETED"),
      handBackOwedCents: cents((task) => task.status === "OPEN"),
      handBackDismissedCents: cents((task) => task.status === "DISMISSED"),
      handBackDeclinedCents: cents(isDeclinedHandBackTask),
    });
  }
  return outcomes;
}

type AppealRequest = { id: string; status: string; approvedAmountCents?: number | null; booking: { payment: { id: string } | null } };

/** What each approved appeal has still to give back, by request id. Any page of a payment's appeals reads the same: the cap is shared over them all. */
export async function readApprovedAppealOutcomes(db: OutcomeStore, requests: readonly AppealRequest[]) {
  return (await readApprovedAppealEvidence(db, requests)).outcomes;
}

/** Those outcomes, with the keys of every card refund row that is each appeal's: the census must not take one for the cancellation's. */
export async function readApprovedAppealEvidence(db: OutcomeStore, requests: readonly AppealRequest[]) {
  const approved = requests.filter(isApproved);
  const outcomes = new Map<string, ApprovedAppealOutcome>();
  const recoveryKeys = new Map<string, string[]>();
  if (approved.length === 0) return { outcomes, recoveryKeys };
  const paymentIds = [...new Set(approved.flatMap((request) => (request.booking.payment ? [request.booking.payment.id] : [])))];
  const [payments, handBacks] = await Promise.all([
    paymentIds.length
      ? db.payment.findMany({
          where: { id: { in: paymentIds } },
          select: {
            id: true,
            source: true,
            booking: {
              select: {
                refundRequests: {
                  where: { status: "APPROVED" },
                  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                  select: { id: true, approvedAmountCents: true, reviewedAt: true },
                },
              },
            },
            status: true,
            amountCents: true,
            refundedAmountCents: true,
            refunds: netCollectedCardRefundSelect.refunds,
            dashboardRefundAnswers: netCollectedCardRefundSelect.dashboardRefundAnswers,
            recoveryOperations: {
              where: netCollectedCardRefundSelect.recoveryOperations.where,
              orderBy: netCollectedCardRefundSelect.recoveryOperations.orderBy,
              select: { ...netCollectedCardRefundSelect.recoveryOperations.select, attempts: true, nextRetryAt: true },
            },
          },
        })
      : [],
    readAppealHandBacks(db, approved),
  ]);
  const [audits, carriedFrom] = await Promise.all([
    db.auditLog.findMany({
      where: { action: "refund-request.approve", entityType: "RefundRequest", entityId: { in: payments.flatMap(({ booking }) => booking.refundRequests.map(({ id }) => id)) } },
      select: { entityId: true, metadata: true, createdAt: true },
    }),
    readCardRefundCarriedFrom(db, payments.flatMap((payment) => payment.recoveryOperations.map((row) => row.idempotencyKey))),
  ]);
  const auditOf = new Map(audits.map((audit) => [audit.entityId, audit]));
  const cardParts = new Map<string, number>();
  const approvedAmounts = new Map(approved.map((request) => [request.id, request.approvedAmountCents]));

  // #4120: an appeal's card refund closed as paid another way is SUCCEEDED; its close's task says how much.
  const closedRows = new Map<string, { requestId: string; cardAfterCloseCents: number }>();
  for (const payment of payments) {
    const appeals = payment.booking.refundRequests;
    // Each appeal's card refund: its recovery row, or the operation its audit records.
    const unqueued = new Map<string, CardRefundOperationRow>();
    const rowsByRequest = new Map<string, typeof payment.recoveryOperations>();
    // The rows each row's debt went on to, and each failed refund's own row where no row had made that refund.
    const children = new Map<string, typeof payment.recoveryOperations>();
    const owedForInline = new Map<string, (typeof payment.recoveryOperations)[number]>();
    for (const row of payment.recoveryOperations) {
      const refundId = cardRefundFailedLaterRefundId(row.idempotencyKey);
      const parent = refundId ? failedLaterRefundMaker(payment, refundId, row.allocationPlan) : carriedFrom.get(row.idempotencyKey);
      if (parent) children.set(parent, [...(children.get(parent) ?? []), row]);
      else if (refundId) owedForInline.set(refundId, row);
    }
    // Refunds another row counts are never an inline attempt's.
    const taken = new Set([...cardRefundsAttributedByOperation(payment).values()].flatMap((refunds) => refunds.map((refund) => refund.stripeRefundId)));
    const inlineCandidates = payment.refunds.filter((refund) => isCountedCardRefund(refund) || owedForInline.has(refund.stripeRefundId));
    for (const request of appeals) {
      const audit = auditOf.get(request.id);
      const amount = approvedAmounts.get(request.id) ?? request.approvedAmountCents ?? 0;
      approvedAmounts.set(request.id, amount);
      const row = payment.recoveryOperations.find((each) => isAppealRefundRow(each, request.id));
      const operation = row ? null : unqueuedOperation(request.id, audit?.metadata);
      if (operation) unqueued.set(request.id, operation);
      const recorded = row ?? operation;
      const inline = recorded ? [] : inlineCardRefunds(inlineCandidates, { reviewedAt: request.reviewedAt, auditedAt: audit?.createdAt, atMostCents: amount }, taken);
      cardParts.set(request.id, recorded ? recorded.amountCents : inline.reduce((sum, refund) => sum + refund.amountCents, 0));
      const family = new Set([...(row ? [row] : []), ...inline.flatMap((refund) => owedForInline.get(refund.stripeRefundId) ?? [])]);
      for (const each of family) {
        for (const child of children.get(each.id) ?? []) family.add(child);
      }
      rowsByRequest.set(request.id, [...family]);
    }
    const owing = { ...payment, recoveryOperations: [...payment.recoveryOperations, ...unqueued.values()] };
    const slicesById = new Map(cardRefundSlicesByOperation(owing).map(({ operation, slices }) => [operation.id, slices]));
    const rowsOf = (requestId: string) => rowsByRequest.get(requestId) ?? [];
    const succeeded = new Map<string, string>();
    for (const request of appeals) {
      if (!handBacks.has(request.id)) continue;
      const rows = rowsOf(request.id);
      recoveryKeys.set(request.id, rows.map((row) => row.idempotencyKey));
      for (const row of rows) if (row.status === PaymentRecoveryOperationStatus.SUCCEEDED) succeeded.set(row.id, request.id);
    }
    // A refund Stripe made before a close and recorded after it went back by card too (paid twice).
    const cardAfterClose = succeeded.size ? cardRefundSentAfterPaidAnotherWay(owing, new Set(succeeded.keys())) : new Map<string, number>();
    for (const [rowId, requestId] of succeeded) closedRows.set(rowId, { requestId, cardAfterCloseCents: cardAfterClose.get(rowId) ?? 0 });
    // The per-payment cap, shared by the payment's appeals in list order.
    let capLeftCents = openCardRefundOwedCents(owing);
    for (const request of appeals) {
      const open = rowsOf(request.id).filter((row) => row.status !== PaymentRecoveryOperationStatus.SUCCEEDED);
      const audited = unqueued.get(request.id);
      const slices = [...open, ...(audited ? [audited] : [])].flatMap((operation) => slicesById.get(operation.id) ?? []);
      const owedCents = Math.min(capLeftCents, slices.reduce((sum, slice) => sum + unsentSliceCents(slice), 0));
      capLeftCents -= owedCents;
      if (owedCents <= 0 || !handBacks.has(request.id)) continue;
      const refusedCents = Math.min(
        owedCents,
        slices.filter((slice) => slice.stripeKeySuffix).reduce((sum, slice) => sum + unsentSliceCents(slice), 0),
      );
      outcomes.set(request.id, {
        ...NOTHING_OWED,
        cardRefundState: audited ? "not_queued" : open.some(isPaymentRecoveryOperationInFlight) ? "retrying" : "dead",
        cardRefundOwedCents: owedCents,
        ...(!audited ? {} : { cardRefundRefusedCents: refusedCents, cardRefundUnansweredCents: owedCents - refusedCents }),
      });
    }
  }

  // #4120: a part close is final - what it did not pay back went nowhere, as a dismissed hand-back.
  const closes = closedRows.size
    ? await db.manualRefundTask.findMany({
        where: cardRefundPaidAnotherWayClosesWhere(closedRows.keys()),
        select: { occurrenceKey: true, amountCents: true, raisedAmountCents: true },
      })
    : [];
  for (const [rowId, { requestId, cardAfterCloseCents }] of closedRows) {
    const keys = closeKeysOf(rowId);
    const closedUnpaidCents = closes
      .filter((close) => close.occurrenceKey !== null && keys.includes(close.occurrenceKey))
      .reduce((sum, close) => sum + paidAnotherWayUnpaidCents(close), 0);
    const unpaidCents = Math.max(0, closedUnpaidCents - cardAfterCloseCents);
    const outcome = outcomes.get(requestId) ?? NOTHING_OWED;
    if (unpaidCents > 0) outcomes.set(requestId, { ...outcome, cardRefundClosedUnpaidCents: outcome.cardRefundClosedUnpaidCents + unpaidCents });
  }

  for (const [requestId, { completedCents, ...handBack }] of handBacks) {
    const bank = handBack.handBackOwedCents + handBack.handBackDismissedCents + completedCents;
    const unverifiedAmountCents = Math.max(0, (approvedAmounts.get(requestId) ?? 0) - (cardParts.get(requestId) ?? 0) - bank);
    outcomes.set(requestId, { ...(outcomes.get(requestId) ?? NOTHING_OWED), ...handBack, unverifiedAmountCents });
  }
  return { outcomes, recoveryKeys };
}

/**
 * ALP-1192 (`INV-PAY-118`): what has become of a booking's appeals, by request id, for the member's own screens and the
 * AI app connection. The reader shares the cap across all approved appeals on the payment.
 */
export async function readMemberAppealOutcomes(
  db: OutcomeStore,
  paymentId: string | null,
  requests: ReadonlyArray<{ id: string; status: string; approvedAmountCents: number | null }>,
): Promise<Map<string, MemberAppealOutcome>> {
  const booking = { payment: paymentId === null ? null : { id: paymentId } };
  const outcomes = await readApprovedAppealOutcomes(db, requests.map((request) => ({ ...request, booking })));
  return new Map(requests.map((request) => [request.id, memberAppealOutcome(request.approvedAmountCents, outcomes.get(request.id) ?? NOTHING_OWED)]));
}

/** A booking's appeals, newest first, each with what has become of it beside its approved amount, which stays as it was approved. */
export async function readMemberRefundAppeals(db: OutcomeStore & Pick<PrismaClient, "refundRequest">, bookingId: string) {
  const rows = await db.refundRequest.findMany({
    where: { bookingId },
    orderBy: { createdAt: "desc" },
    include: { booking: { select: { payment: { select: { id: true } } } } },
  });
  const outcomes = await readMemberAppealOutcomes(db, rows[0]?.booking.payment?.id ?? null, rows);
  return rows.map(({ booking: _booking, ...request }) => ({ ...request, ...outcomes.get(request.id)! }));
}
