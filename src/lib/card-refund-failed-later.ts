/**
 * #4104 (`INV-PAY-128`): A CARD REFUND STRIPE ACCEPTED AND FAILED LATER IS OWED
 * AGAIN.
 *
 * Stripe can answer a refund `pending` and fail it days later (a closed card, an
 * issuer's refusal). A `pending` refund counts as made (`isRecordedRefundStatus`),
 * so the door that asked for it - a cancellation, an edit, an approved refund
 * request, the recovery runner - closed its debt or wrote none, and when the
 * refund failed only the payment's refunded total fell back. Nothing owed it.
 *
 * WHO SEES IT. The one writer of a transaction's refund rows
 * (`recordStripeRefundsAgainstTransaction`) is the only place a refund is seen
 * to fail after it counted (`recordStripeRefundLedgerEntry`'s `failedLater`):
 * its own guarded counted -> refused write (`transition`), or a caller told the
 * refund counts - a replayed key reads Stripe's original `pending` back - while
 * the row already says refused (`replayed`). Whoever sees it - the refund-failed
 * webhook, a `charge.refunded` sync, the payments cron's read-back, a door or
 * the runner replaying its key - decides here, in the same transaction, under
 * the Payment row lock that writer already holds.
 *
 * WHICH ROW OWES IT. One row, never two:
 *
 * - **Already owed**: a row of its own (`card_refund_failed_later_<refund>`), or
 *   an open row whose slice it already moved (`failedRefundIds`): nothing.
 * - **An open row that counted it as made** - the slice marked with it
 *   (`madeRefundId`), or the unmarked slice the owed figure fills with it
 *   (`cardRefundSliceFilledBy`, read as the payment stood before the failure)
 *   when the refund carries exactly the metadata that row's runner sends
 *   (`cardRefundOperationRefundMetadata`; #4104 review, CM - a refund another
 *   door or the Stripe dashboard made is never taken for the row's own, which
 *   the runner sends anyway): that slice is moved to its next key and records the failure
 *   (`failedRefundIds`), so the runner sends it again and "Refunds owed" counts
 *   it once. A row someone may be writing - a worker's attempt (`PROCESSING`),
 *   or one no worker has claimed yet (a door's inline attempt may still be
 *   closing or re-planning it) - is not touched: a `transition` fails and is
 *   retried (`FailedLaterRefundHeldError`); a `replayed` refund is read back to
 *   its caller as refused, since the caller is that row's door or worker and
 *   moves it itself (`INV-PAY-128`'s refusal path).
 * - **Otherwise** a new row, for exactly that refund's amount on its own charge,
 *   under a key Stripe has never seen. A closed row is never reopened: nothing
 *   ties its other slices to the refunds that made them.
 * - **A debt that has moved** (#5535, `card-refund-moved-debt.ts`): an Undo of a
 *   closed match, or a part close, may have moved what the refund was sent for to
 *   another row since. While that row is open, or was settled on the card, it
 *   owes or owed the debt itself, so nothing new is raised (the audit log says
 *   why); a bank transfer on it, or two debts that could each have made the
 *   refund, is HELD for a person as below.
 *
 * NEVER RE-SENT AUTOMATICALLY, raised dead (attempts spent) for the treasurer's
 * "Paid another way" (#3372) and alerted: a retry that failed later too (a card
 * that keeps taking refunds and failing them), and a refund no open row owes
 * that Stripe CREATED before this install could notice such failures
 * (`CARD_REFUND_FAILED_LATER_CUTOFF_MIGRATION`) - the treasurer may already have
 * paid it back by hand. #4210 (`INV-PAY-142`; owner, #4361 decision 4): HELD,
 * the same way, when a row that may have made the refund - any whose runner
 * metadata it carries, or whose slice it fills - was closed "Paid another
 * way" (`closedPaidAnotherWay`), or a row raised for an earlier failure of the
 * same debt was (`rowsRaisedFor`, #5535): the bank transfer that close recorded may
 * already have paid this money back, so an officer checks it and settles
 * anything still owed with "Paid another way". A slice of an open row is
 * re-planned whenever its refund was made: that row is still being worked,
 * and no close can have been recorded on it. Not owed at all, only alerted and
 * recorded in the audit log (#4104 review, CL3): a refund whose Stripe
 * metadata names no booking of this payment (made by hand in the Stripe
 * dashboard, or a legacy group refund), unless an answer said it paid a debt
 * now closed (INV-PAY-176), or a closed row is marked with it - "Nothing left
 * owed" marks the refund it closed on (#5535): that debt was paid by it, and it
 * is raised as above.
 *
 * The officers are alerted once per decision, after the commit that made it
 * (`alertFailedLaterCardRefunds`).
 */
import {
  PaymentRecoveryOperationStatus,
  PaymentRecoveryOperationType,
  type PaymentRecoveryOperation,
  type Prisma,
} from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { cardRefundFailureAlreadyOwed, liveDashboardAnswersOf, releaseDashboardAnswersForFailedRefunds } from "@/lib/card-refund-dashboard-answer-release";
import { refundsPlacedByMarkOnly, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { HELD_ROW_NOTHING_LEFT_OWED_ADVICE } from "@/lib/card-refund-repair-copy";
import { owedElsewhereCents } from "@/lib/card-refund-closed-match-undo";
import { planOnceMarkReleased, whereMovedDebtIs, type MovedDebt } from "@/lib/card-refund-moved-debt";
import { cardRefundCarriedTo, undoneMatchRowIds } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY, RECORDED_CARD_REFUND_ORDER_BY } from "@/lib/card-refund-tie-order";
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import logger from "@/lib/logger";
import { cardRefundPaidAnotherWayClosesWhere } from "@/lib/manual-refund-task-settlement-rules";
import { readMigrationFinishedAt } from "@/lib/migration-finished-at";
import {
  CARD_REFUND_OPERATION_WHERE,
  cardRefundPaymentBeforeFailure,
  carriesCardRefundOperationMetadata,
  cardRefundSliceFilledBy,
  isOpenCardRefundOperationStatus,
  openRowsOwingMore,
  parseRefundAllocationPlan,
  recordedAfterClose,
} from "@/lib/open-card-refund-owed";
import {
  isPaymentRecoveryOperationExhausted,
  isUntouchedPrePersistedRow,
  MAX_PAYMENT_RECOVERY_ATTEMPTS,
} from "@/lib/payment-recovery-constants";
import {
  buildCardRefundFailedLaterRecoveryKey,
  CARD_REFUND_FAILED_LATER_REASON,
  nextRefusedRefundKeySuffix,
} from "@/lib/payment-recovery-keys";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { stripeReferenceId, type StripeReference } from "@/lib/stripe-references";
import { formatCents } from "@/lib/utils";

/**
 * The cutoff (#4104 review, ops 8): the migration that shipped this release.
 * A refund Stripe CREATED before it finished on this install that no open row
 * owes is raised dead, never re-sent: it may have failed while nothing here
 * could notice, and the treasurer may have paid it back by hand since. It
 * changes no schema.
 */
export const CARD_REFUND_FAILED_LATER_CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";

/** The refund as the ledger writer has it: Stripe's object, or the part of it the writer reads. */
export type FailedLaterRefundInput = {
  id: string;
  amount: number;
  status?: string | null;
  created?: number | null;
  metadata?: Record<string, string> | null;
  payment_intent?: StripeReference;
};

/** How the ledger writer saw it fail (see the module comment). */
export type FailedLaterKind = "transition" | "replayed";

/** A decision about one failed-later refund, for the alert after commit. */
export type FailedLaterCardRefundDebt = {
  /**
   * `raised-dead`: a retry that failed too; `raised-backlog`: made before the
   * cutoff; `raised-after-paid-another-way` (#4210): the row that made it was
   * closed "Paid another way"; `raised-debt-may-have-moved` (#5535): one of the
   * debts it could have been sent for has moved to another row; `re-planned-dead`: moved on a row whose retries
   * are already spent; `not-resent`: not the club's refund for this booking -
   * nothing is owed here; `not-resent-answered` (#5535): one an officer said
   * paid no debt here, so a debt it was once matched to is owed on its own;
   * `owed-elsewhere` (#5535): another refund had paid its debt, but had counted
   * on another card refund (`operationId`), which is the one owed now;
   * `owed-where-counted` (#5535): its debt had moved to another row, and by its
   * amount it had counted on an open one (`operationId`), which owes that again.
   */
  outcome: "raised" | "raised-dead" | "raised-backlog" | "raised-after-paid-another-way" | "raised-debt-may-have-moved" | "re-planned" | "re-planned-dead" | "not-resent" | "not-resent-answered" | "owed-elsewhere" | "owed-where-counted";
  operationId: string | null;
  bookingId: string;
  paymentIntentId: string | null;
  amountCents: number;
  stripeRefundId: string;
};

/** What the ledger writer does next: the decisions to alert, and the refunds its caller must read as refused. */
export type FailedLaterDecisions = { debts: FailedLaterCardRefundDebt[]; readAsRefused: string[] };

/** A row someone may be writing owns this refund; the caller rolls back and is retried. */
export class FailedLaterRefundHeldError extends Error {
  constructor(stripeRefundId: string, operationId: string) {
    super(
      `Card refund ${stripeRefundId} failed after Stripe accepted it, and recovery ${operationId} is mid-attempt or not yet claimed; try again once it is (#4104)`,
    );
    this.name = "FailedLaterRefundHeldError";
  }
}

/** Where the treasurer closes a row the app will not ask Stripe for again (#4104 review, D1). */
const CLOSE_IT_WHERE = `close it under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States`;

/**
 * #4368 (#4361 decision 7): how a refund the app will not ask Stripe for again
 * is settled - never a new Stripe dashboard refund, which on a booking paid by
 * bank transfer is credited in Xero twice (#4327).
 */
export const SETTLE_NOT_IN_DASHBOARD = 'settle it with "Paid another way", never with a new refund in the Stripe dashboard';

/**
 * #4210 (`INV-PAY-142`; #4361 decision 7): what an officer does with a refund
 * held because a "Paid another way" close came first.
 */
const PAID_ANOTHER_WAY_CHECK = `The bank transfer that close recorded may already have paid this money back, so it is not asked for again automatically. Check whether the member is still owed anything: after a part close the figure can include what that close recorded as no longer owed, so check its record before paying. If they are owed, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/** #5535: what an officer does with a refund that two card refunds could have sent, one of them now owed on another row. */
const DEBT_MAY_HAVE_MOVED_CHECK = `More than one card refund on this booking could have made it, and what one of them owed was moved to a card refund of its own, so it may be owed there already and is not asked for again automatically. Check this booking's other card refunds and the bank before paying. If the member is still owed it, pay them another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}. ${HELD_ROW_NOTHING_LEFT_OWED_ADVICE}`;

/** What the row says, for a person reading it; nothing parses it. */
function failedLaterLastError(refundId: string, outcome: FailedLaterCardRefundDebt["outcome"]): string {
  if (outcome === "raised-dead") {
    return `Stripe accepted retried refund ${refundId} and later reported it failed too. Not asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  if (outcome === "raised-backlog") {
    return `Stripe reported refund ${refundId} failed; it was made before this release could notice that, so it is not asked for again automatically. Check whether the member was paid back, then ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  if (outcome === "raised-after-paid-another-way") {
    return `Stripe reported refund ${refundId} failed after the card refund that made it, or one raised for the same debt, was closed "Paid another way". ${PAID_ANOTHER_WAY_CHECK} (#4210).`;
  }
  if (outcome === "raised-debt-may-have-moved") {
    return `Stripe reported refund ${refundId} failed. ${DEBT_MAY_HAVE_MOVED_CHECK} (#5535).`;
  }
  // #4104 review (D7): a row whose retries are already spent is never claimed again.
  if (outcome === "re-planned-dead") {
    return `Stripe accepted refund ${refundId} and later reported it failed, so no money went back. It is still owed, and this refund's retries are already spent, so it is not asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD} (#4104).`;
  }
  return `Stripe accepted refund ${refundId} and later reported it failed, so no money went back. It is owed again and is asked for again as a new request (#4104).`;
}

/** #5535: what the row says when another refund had already paid the debt the failed one was recorded against. */
function failedLaterPaidByAnother(refundId: string, paidBy: string): string {
  return `Stripe reported refund ${refundId} failed after accepting it. Refund ${paidBy} had already paid this card refund, so nothing is owed here: close it with Nothing left owed (#5535).`;
}

/** The audit row of a refund that failed later and is not asked for again, on the transaction that decided it. */
async function auditFailedLaterNotResent(
  tx: Prisma.TransactionClient,
  { bookingId, why, ...metadata }: { bookingId: string; stripeRefundId: string; paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; amountCents: number; why: string },
): Promise<void> {
  await createAuditLog(
    {
      action: "booking-payment.card-refund.failed-later-not-resent",
      targetId: bookingId,
      entityType: "PaymentRefund",
      entityId: metadata.stripeRefundId,
      category: "payment",
      severity: "important",
      outcome: "failure",
      summary: `Stripe reported card refund ${metadata.stripeRefundId} failed after accepting it; ${why}`,
      metadata,
    },
    tx,
  );
}

/**
 * When the cutoff migration finished on this install, in whole seconds (Stripe
 * dates a refund in seconds); null where there is no migration history (a
 * `prisma db push` database never ran an older release). Fail-safe (#4104
 * review, ML3): with a history that has no finished cutoff row - rolled back,
 * or not run - every refund is read as made before it, raised dead for the
 * treasurer rather than re-sent.
 */
export async function cardRefundFailedLaterCutoffSeconds(db: Prisma.TransactionClient): Promise<number | null> {
  const cutoff = await readMigrationFinishedAt(db, CARD_REFUND_FAILED_LATER_CUTOFF_MIGRATION);
  if (!cutoff.history) return null;
  if (cutoff.finishedAtSeconds === null) {
    logger.error(
      { migration: CARD_REFUND_FAILED_LATER_CUTOFF_MIGRATION },
      "The failed-later card refund cutoff migration has not finished here: every refund Stripe failed later is raised dead for the treasurer (#4104)",
    );
    return Number.POSITIVE_INFINITY;
  }
  return cutoff.finishedAtSeconds;
}

/**
 * #4210 (`INV-PAY-142`): whether any of these card refund rows was closed "Paid
 * another way" - a completed close record keyed on it, found the one way a
 * close is found by the row it closed (`cardRefundPaidAnotherWayClosesWhere`).
 * Read on the ledger writer's client, under the Payment row
 * lock it holds, which a close takes before it writes its record: a close
 * either committed before this read or waits for this transaction.
 */
async function closedPaidAnotherWay(tx: Prisma.TransactionClient, operationIds: ReadonlyArray<string | null>): Promise<boolean> {
  const ids = [...new Set(operationIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return false;
  const closes = await tx.manualRefundTask.count({ where: cardRefundPaidAnotherWayClosesWhere(ids) });
  return closes > 0;
}

/** Whether a refund carries exactly the Stripe metadata this row's runner sends (`carriesCardRefundOperationMetadata`). */
function sentByRow(row: PaymentRecoveryOperation, refund: FailedLaterRefundInput): boolean {
  return carriesCardRefundOperationMetadata(row, refund.metadata);
}

/** The open row that counted this refund as made: the slice it moves, or (`sliceIndex` null) a plan-less row that re-derives what it sends. */
type OpenOwner = { row: PaymentRecoveryOperation; sliceIndex: number | null };

/**
 * #4166: which row made a refund no open row owes, and no closed row is marked
 * with (that row comes first, `findOwner`), for the row raised to owe
 * it (`madeByOperationId`): the one row on the payment whose runner metadata it
 * carries exactly (`sentByRow`) - by what was sent, not by amount, so a refund
 * of the same amount on the same charge from another door is never taken for
 * it - or, where several carry it (a booking's failed-later retries), the one
 * whose slice it fills; else none.
 */
function madeByRow(senderIds: ReadonlyArray<string>, filled: { operation: { id: string } } | null): string | null {
  if (senderIds.length === 1) return senderIds[0] ?? null;
  return filled && senderIds.includes(filled.operation.id) ? filled.operation.id : null;
}

/**
 * What the raise path knows of who made a refund no open row owes: the row it
 * records (`madeBy`), the row whose slice it fills (`filledBy`) and (#4210
 * review, F1) every row whose runner metadata it carries (`senderIds`) - two
 * edits of one reason send the same, and neither may fill a slice for a refund
 * made before it was raised, so `madeBy` alone can name none of them. `answered`:
 * a closed row's mark or an undone answer names the debt it paid, so it is owed
 * again whatever its metadata names. `raisedForThem`: the rows raised to owe an
 * earlier failure of any of those rows' debts (`rowsRaisedFor`). #5535: where the
 * paying row owed an undone match's debt again, the rows that debt came off
 * (`undoneFrom`), which may hold the close; and where the debt it was sent for is
 * now, if an Undo or a part close has moved it since (`movedDebt`), with the
 * open rows that owe more because it failed (`owingMore`).
 */
type RaisedOwner = { madeBy: string | null; filledBy: string | null; senderIds: string[]; raisedForThem: string[]; answered: boolean; undoneFrom: string[]; movedDebt: MovedDebt; owingMore: Array<{ operationId: string; cents: number }> };

/**
 * #5535: every row raised because a refund of one of these rows failed
 * (`madeByOperationId`), and every row raised for one of those in turn. One debt
 * can have two refunds in Stripe - the app's own, whose reply was lost, and a
 * dashboard refund that answered it. When the second fails, its debt moves to a
 * row of its own, and an officer may pay THAT row by bank before the first fails
 * too. The close is then on the raised row, not on the row that made the refund.
 * Where an Undo moved a maker's own debt is `movedDebt`'s to say, slice by slice.
 * No Undo moves a debt off a raised row: a failed-later row refuses it (`closedMatchUndo`).
 */
function rowsRaisedFor(rows: ReadonlyArray<PaymentRecoveryOperation>, makerIds: ReadonlyArray<string | null>): string[] {
  const makers = new Set(makerIds);
  const raised = new Set<string>();
  for (let before = -1; before !== raised.size; ) {
    before = raised.size;
    for (const row of rows) {
      const madeBy = (parseRefundAllocationPlan(row.allocationPlan) ?? []).flatMap((slice) => slice.madeByOperationId ?? []);
      if (madeBy.some((id) => makers.has(id) || raised.has(id))) raised.add(row.id);
    }
  }
  return [...raised];
}

/**
 * The open row that counted this refund as made, or "owed" when one already
 * owes it, or else who made it (`RaisedOwner`).
 */
async function findOwner(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: string; amountCents: number; refundedAmountCents: number },
  refund: FailedLaterRefundInput,
  paymentTransactionId: string,
  answeredDebtIds: readonly string[],
  /** #5535: the payment's live answers as they stood before the failure, this refund's included. */
  dashboardRefundAnswers: readonly CardRefundLiveAnswerRow[],
): Promise<OpenOwner | "owed" | RaisedOwner> {
  const refundId = refund.id;
  // #4284: one order on a `createdAt` tie, the owed figure's (`CARD_REFUND_OPERATION_ORDER_BY`).
  const rows = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId: payment.id, ...CARD_REFUND_OPERATION_WHERE },
    orderBy: CARD_REFUND_OPERATION_ORDER_BY,
  });
  // Already owed (`cardRefundFailureAlreadyOwed`): any row of its own, open or
  // closed, and an open row's slice that recorded it. The dashboard-answer
  // release reads the same rule before it reopens or clears a mark.
  if (cardRefundFailureAlreadyOwed(rows, refundId)) return "owed";
  const open = rows.filter((row) => isOpenCardRefundOperationStatus(row.status));
  for (const row of open) {
    const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
    const marked = plan.findIndex((slice) => slice.madeRefundId === refundId);
    if (marked >= 0) return { row, sliceIndex: marked };
  }
  // The payment as it stood before the failure: this refund still counted.
  const refunds = await tx.paymentRefund.findMany({
    where: { paymentId: payment.id },
    orderBy: RECORDED_CARD_REFUND_ORDER_BY,
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true, stripeCreatedAt: true },
  });
  const failed = { ...payment, recoveryOperations: rows, refunds, dashboardRefundAnswers };
  const counted = cardRefundPaymentBeforeFailure(failed, refundId);
  const filled = cardRefundSliceFilledBy(counted, refundId);
  const row = filled ? open.find((each) => each.id === filled.operation.id) : undefined;
  // A closed row's refund is owed by a row of its own, and so (CM) is one this
  // row's runner did not send: it sends its unmarked slice anyway. An open row
  // with no plan (a superseded intent's) re-derives what its charge still holds
  // by itself, and reads its own replay as refused (#4104 review, ML2).
  if (!filled || !row || !sentByRow(row, refund)) {
    const senderIds = rows.filter((each) => sentByRow(each, refund)).map((each) => each.id);
    const carriedTo = await cardRefundCarriedTo(tx, rows);
    // A closed row marked with the refund counted it as its own payment, so
    // that row's debt is the one it paid, whoever sent it (#5535). INV-PAY-176:
    // so is the debt now closed that an undone answer said a dashboard refund paid.
    // Not a row a bank transfer closed before the refund was recorded, marked since
    // only so officers see it paid twice: the debt went on from there (`movedDebt`).
    const recordedAt = refunds.find((each) => each.stripeRefundId === refundId)?.createdAt ?? null;
    const closed = rows.filter((each) => !isOpenCardRefundOperationStatus(each.status));
    const marked = closed.find((each) => madeRefundIdsOfPlan(parseRefundAllocationPlan(each.allocationPlan)).includes(refundId));
    const markedSince = marked !== undefined && recordedAfterClose(marked, recordedAt) && (await closedPaidAnotherWay(tx, [marked.id]));
    const answeredBy = closed.find((each) => answeredDebtIds.includes(each.id)) ?? (markedSince ? undefined : marked);
    const filledBy = answeredBy?.id ?? filled?.operation.id ?? null;
    const undoneFrom = filledBy ? await undoneMatchRowIds(tx, rows, filledBy) : [];
    const raisedForThem = rowsRaisedFor(rows, [filledBy, ...undoneFrom, ...senderIds]);
    if (answeredBy) return { madeBy: answeredBy.id, filledBy, senderIds, raisedForThem, answered: true, undoneFrom, movedDebt: null, owingMore: [] };
    const movedDebt = await whereMovedDebtIs({
      rows,
      carriedTo,
      senderIds,
      refund: { id: refundId, paymentTransactionId, amountCents: refund.amount, sliceKey: refund.metadata?.[REFUND_SLICE_KEY_METADATA], recordedAt },
      filled: filled && { operationId: filled.operation.id, sliceIndex: filled.sliceIndex },
      paidAnotherWay: (operationIds) => closedPaidAnotherWay(tx, operationIds),
    });
    return { madeBy: madeByRow(senderIds, filled), filledBy, senderIds, raisedForThem, answered: false, undoneFrom, movedDebt, owingMore: openRowsOwingMore(counted, failed) };
  }
  return { row, sliceIndex: parseRefundAllocationPlan(row.allocationPlan) ? filled.sliceIndex : null };
}

/**
 * Decide one failed-later refund. Runs inside the ledger writer's transaction,
 * after its refund rows and mirror, under its Payment row lock.
 */
export async function keepFailedLaterCardRefundOwed(
  tx: Prisma.TransactionClient,
  {
    paymentId,
    paymentTransactionId,
    refund,
    kind,
    paymentIntentId,
    cutoffSeconds,
  }: {
    paymentId: string;
    paymentTransactionId: string;
    refund: FailedLaterRefundInput;
    kind: FailedLaterKind;
    /** The refund's intent, where the writer has it; else the charge's own. */
    paymentIntentId: string | null;
    cutoffSeconds: number | null;
  },
): Promise<{ debt?: FailedLaterCardRefundDebt; readAsRefused?: true }> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, bookingId: true, status: true, amountCents: true, refundedAmountCents: true },
  });
  if (!payment) return {};
  const failure = { bookingId: payment.bookingId, stripeRefundId: refund.id, paymentId, paymentTransactionId, paymentIntentId, amountCents: refund.amount };
  // A dashboard refund recorded as the answer is undone before the owner
  // search. Its mark stays, so an open debt it marked is the one re-planned
  // below; a closed debt it named owes it on a row of its own (INV-PAY-176).
  const answersBefore = await liveDashboardAnswersOf(tx, paymentId);
  const answeredDebtIds = await releaseDashboardAnswersForFailedRefunds(tx, [refund.id], { clearMark: false });
  const owner = await findOwner(tx, payment, refund, paymentTransactionId, answeredDebtIds, answersBefore);
  if (owner === "owed") return {};

  if ("row" in owner) {
    const { row, sliceIndex } = owner;
    if (sliceIndex === null) {
      // #4104 review (ML2): a superseded intent's plan-less row asks for what its
      // charge still holds, which the failure just raised. Its own replay - the
      // one writer that reads this refund back as counted - is told it failed,
      // so the row moves its key and asks again rather than closing on it.
      return kind === "replayed" ? { readAsRefused: true } : {};
    }
    const held = row.status === PaymentRecoveryOperationStatus.PROCESSING || isUntouchedPrePersistedRow(row);
    if (held) {
      if (kind === "replayed") return { readAsRefused: true };
      throw new FailedLaterRefundHeldError(refund.id, row.id);
    }
    const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
    const replanned = plan.map((slice, index) => {
      if (index !== sliceIndex) return slice;
      return {
        paymentTransactionId: slice.paymentTransactionId,
        amountCents: slice.amountCents,
        stripeKeySuffix: nextRefusedRefundKeySuffix(slice.stripeKeySuffix),
        failedRefundIds: [...(slice.failedRefundIds ?? []), refund.id],
        ...(slice.madeByOperationId === undefined ? {} : { madeByOperationId: slice.madeByOperationId }),
        // #5535: a debt an Undo raised stays that debt: its cash held on the other charges, and counted from when it was first raised.
        ...(slice.undoneRefundId === undefined ? {} : { undoneRefundId: slice.undoneRefundId }),
        ...(slice.owedSince === undefined ? {} : { owedSince: slice.owedSince }),
      };
    });
    // #5535: on a row an Undo raised, a refund of ours that paid the debt before it moved still paid it, now this one has not.
    const { plan: owing, paidBy } = await planOnceMarkReleased(tx, { paymentId, operation: row, stripeRefundId: refund.id, sliceIndex, released: replanned, by: "failure" });
    const outcome = isPaymentRecoveryOperationExhausted(row) ? "re-planned-dead" : "re-planned";
    // Compare-and-set on what the plan and the outcome were read from (#4104
    // review, CL2): a write in between - a re-plan, a claim, a re-arm - means
    // this read is stale.
    const moved = await tx.paymentRecoveryOperation.updateMany({
      where: {
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        nextRetryAt: row.nextRetryAt,
        allocationPlan: { equals: row.allocationPlan as Prisma.InputJsonValue },
      },
      data: { allocationPlan: owing as unknown as Prisma.InputJsonValue, lastError: paidBy === null ? failedLaterLastError(refund.id, outcome) : failedLaterPaidByAnother(refund.id, paidBy.stripeRefundId) },
    });
    if (moved.count !== 1) throw new FailedLaterRefundHeldError(refund.id, row.id);
    if (paidBy !== null) {
      await auditFailedLaterNotResent(tx, { ...failure, why: `refund ${paidBy.stripeRefundId} had already paid the card refund it was recorded against, so nothing more is owed on that one` });
      // By amount alone that refund had counted on another debt, which nobody was told is owed.
      const [elsewhere] = paidBy.owedElsewhere;
      if (!elsewhere) return {};
      return { debt: { outcome: "owed-elsewhere", operationId: elsewhere.operationId, bookingId: row.bookingId, paymentIntentId: row.paymentIntentId, amountCents: owedElsewhereCents(paidBy), stripeRefundId: refund.id } };
    }
    return {
      debt: {
        outcome,
        operationId: row.id,
        bookingId: row.bookingId,
        paymentIntentId: row.paymentIntentId,
        amountCents: plan[sliceIndex]?.amountCents ?? refund.amount,
        stripeRefundId: refund.id,
      },
    };
  }

  // #5535: one an officer said paid no debt (an Undo, or "paid none of these") owes nothing by failing, whatever it
  // names: the debt it was taken for is already owed again.
  const paidNoDebt = !owner.answered && refundsPlacedByMarkOnly(answersBefore).has(refund.id);
  if (!paidNoDebt && refund.metadata?.bookingId === payment.bookingId && owner.movedDebt === "still-owed") {
    // #5535: owed, or settled, on the row its debt moved to, so no row is raised. An open row that had counted it by its
    // amount owes that again by itself, and the officers are told once; with none, nobody has anything to do. The audit
    // log keeps why, on this transaction.
    if (kind !== "transition") return {};
    const [owing] = owner.owingMore;
    await auditFailedLaterNotResent(tx, {
      ...failure,
      why: `what it was made for had moved to another card refund on this booking, so ${owing ? "no new one is raised: the one that had counted it owes that amount again" : "nothing more is owed"}`,
    });
    if (!owing) return {};
    return { debt: { outcome: "owed-where-counted", operationId: owing.operationId, bookingId: payment.bookingId, paymentIntentId, amountCents: owedElsewhereCents({ owedElsewhere: owner.owingMore }), stripeRefundId: refund.id } };
  }
  if (paidNoDebt || (!owner.answered && refund.metadata?.bookingId !== payment.bookingId)) {
    // Not the club's to re-send: made by hand in the Stripe dashboard (and
    // never answered as paying a debt here), or a legacy group refund that
    // names no booking. The officers are told once,
    // and (#4104 review, CL3) the audit log keeps it, on this transaction.
    if (kind !== "transition") return {};
    await auditFailedLaterNotResent(tx, {
      ...failure,
      why: `${paidNoDebt ? "an officer recorded that it paid none of this booking's card refunds" : "the app did not make it for this booking"}, so it is not asked for again`,
    });
    return {
      debt: {
        outcome: paidNoDebt ? "not-resent-answered" : "not-resent",
        operationId: null,
        bookingId: payment.bookingId,
        paymentIntentId,
        amountCents: refund.amount,
        stripeRefundId: refund.id,
      },
    };
  }
  const intentId =
    paymentIntentId ??
    (await tx.paymentTransaction.findUnique({ where: { id: paymentTransactionId }, select: { stripePaymentIntentId: true } }))
      ?.stripePaymentIntentId ??
    null;
  if (!intentId) {
    logger.error({ stripeRefundId: refund.id, paymentTransactionId }, "A card refund that failed later names no card payment to refund again (#4104)");
    return {};
  }
  // #4210 (`INV-PAY-142`): a refund a "Paid another way" close may already have paid back is held first -
  // a close on any row that may have made it (review F1: every sender, not only the one `madeBy` names,
  // which is always one of these two), or (#5535) on a row raised for an earlier failure of their debts, on one an
  // undone debt came off, or on the row a sender's debt has moved to since (`movedDebt`).
  const outcome: FailedLaterCardRefundDebt["outcome"] = owner.movedDebt === "paid-another-way" || (await closedPaidAnotherWay(tx, [owner.filledBy, ...owner.senderIds, ...owner.undoneFrom, ...owner.raisedForThem]))
    ? "raised-after-paid-another-way"
    : owner.movedDebt === "unclear"
    ? "raised-debt-may-have-moved"
    : refund.metadata?.reason === CARD_REFUND_FAILED_LATER_REASON
      ? "raised-dead"
      : cutoffSeconds !== null && typeof refund.created === "number" && refund.created < cutoffSeconds
        ? "raised-backlog"
        : "raised";
  const idempotencyKey = buildCardRefundFailedLaterRecoveryKey(refund.id);
  const inserted = await tx.paymentRecoveryOperation.createMany({
    data: [
      {
        type: PaymentRecoveryOperationType.REFUND_BOOKING_MODIFICATION,
        status: PaymentRecoveryOperationStatus.PENDING,
        bookingId: payment.bookingId,
        paymentId,
        paymentIntentId: intentId,
        amountCents: refund.amount,
        idempotencyKey,
        stripeKeyPrefix: idempotencyKey,
        // #4166: which row made the refund, so the booking page tells it by what was sent, not by amount.
        allocationPlan: [{ paymentTransactionId, amountCents: refund.amount, madeByOperationId: owner.madeBy }] as unknown as Prisma.InputJsonValue,
        // Dead by the recovery module's own rule (attempts spent): never
        // claimed, and closable as paid another way. Not a FAILED write, which
        // has one route (`INV-PAY-056`).
        attempts: outcome === "raised" ? 0 : MAX_PAYMENT_RECOVERY_ATTEMPTS,
        nextRetryAt: new Date(),
        lastError: failedLaterLastError(refund.id, outcome),
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count !== 1) return {};
  const row = await tx.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey }, select: { id: true } });
  return {
    debt: {
      outcome,
      operationId: row.id,
      bookingId: payment.bookingId,
      paymentIntentId: intentId,
      amountCents: refund.amount,
      stripeRefundId: refund.id,
    },
  };
}

/** Each refund the ledger writer saw fail later, decided in its transaction, in the order it saw them. */
export async function keepFailedLaterCardRefundsOwed(
  tx: Prisma.TransactionClient,
  {
    paymentId,
    paymentTransactionId,
    seen,
    fallbackPaymentIntentId,
  }: {
    paymentId: string;
    paymentTransactionId: string;
    seen: ReadonlyArray<{ refund: FailedLaterRefundInput; kind: FailedLaterKind }>;
    fallbackPaymentIntentId?: string | null;
  },
): Promise<FailedLaterDecisions> {
  const decisions: FailedLaterDecisions = { debts: [], readAsRefused: [] };
  if (seen.length === 0) return decisions;
  const cutoffSeconds = await cardRefundFailedLaterCutoffSeconds(tx);
  for (const { refund, kind } of seen) {
    const paymentIntentId = stripeReferenceId(refund.payment_intent) ?? fallbackPaymentIntentId ?? null;
    const decided = await keepFailedLaterCardRefundOwed(tx, { paymentId, paymentTransactionId, refund, kind, paymentIntentId, cutoffSeconds });
    if (decided.debt) decisions.debts.push(decided.debt);
    if (decided.readAsRefused) decisions.readAsRefused.push(refund.id);
  }
  // #6010 (`INV-ADDPAY-069`): a refund answered "no credit note is needed" may be the one that failed, and that answer
  // must not hold back a later refund. A `replayed` one was settled when it first failed. A dynamic import: the hold's
  // readers reach back to `payment-transactions.ts`.
  const failedCents = seen.reduce((sum, { refund, kind }) => sum + (kind === "transition" ? refund.amount : 0), 0);
  const { settleNoneNeededAfterFailure } = await import("@/lib/card-refund-void-settle");
  await settleNoneNeededAfterFailure(tx, paymentId, failedCents);
  return decisions;
}

/** What a failed refund the app does not ask for again means in Xero. */
const NO_SECOND_XERO_NOTE =
  "Raise no refund note for it in Xero: the card refund credit note raised while Stripe counted it, if there is one, already records it, and a second note would credit the member twice. If they are no longer owed, the Xero reconciliation report lists that note as refund coverage above the refunded total, for you to correct in Xero.";

/** #5535: how to settle a card refund that owes again and may still be one the app is trying. */
const PAY_IF_LISTED = `If that one is listed under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States, pay the member another way and close it there: ${SETTLE_NOT_IN_DASHBOARD}. If it is not listed, the app is still trying it: do not pay it as well`;

function alertMessage(debt: FailedLaterCardRefundDebt, amount: string): string {
  switch (debt.outcome) {
    case "raised":
    case "re-planned":
      return `Stripe accepted a card refund of ${amount} and later reported it failed, so no money went back. It is owed again and will be asked for again automatically.`;
    case "re-planned-dead":
      return `Stripe accepted a card refund of ${amount} and later reported it failed, so no money went back. It is still owed, and its retries are already spent: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-dead":
      return `Stripe accepted a retried card refund of ${amount} and later reported it failed too, so no money went back. It is still owed and will not be asked for again automatically: pay the member another way and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-backlog":
      return `Stripe reported a card refund of ${amount} failed. It was made before this release could notice such failures, so it is not asked for again automatically: check whether the member has already been paid back, and ${CLOSE_IT_WHERE}: ${SETTLE_NOT_IN_DASHBOARD}.`;
    case "raised-after-paid-another-way":
      return `Stripe reported a card refund of ${amount} failed after the card refund that made it, or one raised for the same debt, was closed "Paid another way". ${PAID_ANOTHER_WAY_CHECK}.`;
    case "raised-debt-may-have-moved":
      return `Stripe reported a card refund of ${amount} failed. ${DEBT_MAY_HAVE_MOVED_CHECK}.`;
    case "not-resent":
      // #4104 review (D2): which refund, and how to settle it - nothing here owes it.
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. The app did not make it for this booking (a refund made in the Stripe dashboard, or a group refund), so it is not asked for again and is not listed under Refunds owed. Find it in the Stripe dashboard: if the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "not-resent-answered":
      return `Stripe reported card refund ${debt.stripeRefundId} of ${amount} on this booking failed after accepting it. An officer had recorded that it paid none of this booking's card refunds, or undone its match to one, so it is not asked for again. A card refund it was once matched to is owed, or already settled, on its own: settle that one under "${DEAD_CARD_REFUNDS_TITLE}" in Stuck States if it is listed there (if not, the app is still trying it, or it is settled), and do not pay it a second time because of this message. If this refund was made for something else the member is still owed, pay them another way and record it; never make a new refund in the Stripe dashboard. ${NO_SECOND_XERO_NOTE}`;
    case "owed-where-counted":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed, so no money went back. The app had counted it on a card refund on this booking, which owes ${amount} again. ${PAY_IF_LISTED}.`;
    case "owed-elsewhere":
      return `Stripe accepted card refund ${debt.stripeRefundId} and later reported it failed. Another Stripe refund had already paid the card refund it was recorded against, so nothing is owed on that one. The app had counted that other refund on a different card refund on this booking, which is still owed ${amount}. ${PAY_IF_LISTED}.`;
  }
}

/**
 * The officers' alert, once per decision, after the commit that wrote it.
 * Never throws: the debt is already owed.
 */
export async function alertFailedLaterCardRefunds(debts: ReadonlyArray<FailedLaterCardRefundDebt>): Promise<void> {
  if (debts.length === 0) return;
  try {
    const [{ clubFormatValues }, { alertPaymentRecoveryOfficers }] = await Promise.all([
      import("@/lib/club-format-server"),
      import("@/lib/payment-recovery-alert"),
    ]);
    const format = await clubFormatValues();
    for (const debt of debts) {
      await alertPaymentRecoveryOfficers(
        {
          bookingId: debt.bookingId,
          operationId: debt.operationId ?? undefined,
          amountCents: debt.amountCents,
          paymentIntentId: debt.paymentIntentId ?? "",
          errorMessage: alertMessage(debt, formatCents(debt.amountCents, format)),
        },
        format,
      ).catch((err: unknown) =>
        logger.error({ err, operationId: debt.operationId }, "Could not alert the officers to a card refund that failed later (#4104)"),
      );
    }
  } catch (err) {
    logger.error({ err }, "Could not alert the officers to card refunds that failed later (#4104)");
  }
}
