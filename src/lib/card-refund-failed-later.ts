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
 * - **The open row that alone can have sent it** (`INV-PAY-183`, `openSliceMadeFor`),
 *   whichever row the amounts counted it on: moved to its next key in the same way, so a
 *   door still finishing cannot close it on the failed refund. Where another refund had
 *   answered that debt and still pays it, and no other open row had counted the failed one,
 *   nothing is owed on it and only the audit log says so. An open row that had counted the
 *   failed one owes that again by itself, and the officers are told of that one too
 *   (`owed-where-counted`): both are named, since of two equal debts the amounts cannot say
 *   which one the refund still standing paid.
 * - **Otherwise** a new row, for exactly that refund's amount on its own charge,
 *   under a key Stripe has never seen. A closed row is never reopened: nothing
 *   ties its other slices to the refunds that made them.
 * - **A debt that has moved** (#5535, `card-refund-moved-debt.ts`): an Undo of a
 *   closed match, or a part close, may have moved what the refund was sent for to
 *   another row since. While that row is open, or was settled on the card, it
 *   owes or owed the debt itself, so nothing new is raised (the audit log says
 *   why); a bank transfer on it, or two debts that could each have made the
 *   refund, is HELD for a person as below.
 * - **The row that may have sent it is being worked** (`INV-PAY-183`,
 *   `rowSendingRefund`): refused or read as refused, as for an open row that counted it, whichever row the amounts
 *   counted the refund on. That row would otherwise close on it.
 * - **A debt refunded twice** (`INV-PAY-183`, `card-refund-debt-still-paid.ts`):
 *   the app's own refund, whose reply was lost, and a dashboard refund that answered
 *   it. It is owed once both have failed, on one row. While one of them counts,
 *   or a row already owes the debt, the other's failure raises nothing. HELD as
 *   below where only the amounts say another refund paid it, or where the
 *   booking was cancelled, edited or refunded while both counted
 *   (`card-refund-counted-while-sized.ts`): that used the second refund, so the
 *   member may be short of it.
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
import { freedSlicePaidAlready, moneySizedSince } from "@/lib/card-refund-counted-while-sized";
import { cardRefundFailureAlreadyOwed, liveDashboardAnswersOf, releaseDashboardAnswersForFailedRefunds } from "@/lib/card-refund-dashboard-answer-release";
import { equalRefundPaysNothingKnown, failedRefundDebtStillPaid, openSliceMadeFor, raisedForSameDebt, rowSendingRefund, rowsRaisedFor } from "@/lib/card-refund-debt-still-paid";
import { failedLaterAlertMessage, failedLaterCheckedBeforeSending, failedLaterLastError, failedLaterPaidByAnother } from "@/lib/card-refund-failed-later-copy";
import { refundsPlacedByMarkOnly, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { owedElsewhereCents } from "@/lib/card-refund-closed-match-undo";
import { markSlice, writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { planOnceMarkReleased, whereMovedDebtIs, type MovedDebt } from "@/lib/card-refund-moved-debt";
import { cardRefundCarriedTo, undoneMatchRowIds } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY, RECORDED_CARD_REFUND_ORDER_BY } from "@/lib/card-refund-tie-order";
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
  type CardRefundOwedPaymentRow,
} from "@/lib/open-card-refund-owed";
import {
  isPaymentRecoveryOperationExhausted,
  isRowBeingWorked,
  MAX_PAYMENT_RECOVERY_ATTEMPTS,
} from "@/lib/payment-recovery-constants";
import {
  buildCardRefundFailedLaterRecoveryKey,
  CARD_REFUND_FAILED_LATER_REASON,
  isRowOfFailedCardRefund,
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
   * debts it could have been sent for has moved to another row; `raised-may-be-paid`
   * (#5535): another refund may have paid the same debt, or the booking's money was
   * worked out while both counted; `re-planned-dead`: moved on a row whose retries
   * are already spent; `re-planned-may-be-paid` (#5535): that, where another refund
   * now pays the debt; `not-resent`: not the club's refund for this booking -
   * nothing is owed here; `not-resent-answered` (#5535): one an officer said
   * paid no debt here, so a debt it was once matched to is owed on its own;
   * `owed-elsewhere` (#5535): another refund had paid its debt, but had counted
   * on another card refund (`operationId`), which is the one owed now;
   * `owed-where-counted` (#5535): by its amount it had counted on an open row
   * (`operationId`) that did not send it, which owes that again.
   */
  outcome: "raised" | "raised-dead" | "raised-backlog" | "raised-after-paid-another-way" | "raised-debt-may-have-moved" | "raised-may-be-paid" | "re-planned" | "re-planned-dead" | "re-planned-may-be-paid" | "not-resent" | "not-resent-answered" | "owed-elsewhere" | "owed-where-counted";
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

/** The payment as the attribution reads it, this refund failed. */
type FailedPayment = Omit<CardRefundOwedPaymentRow, "recoveryOperations"> & { recoveryOperations: PaymentRecoveryOperation[] };

/**
 * The open row that counted this refund as made: the slice it moves, or (`sliceIndex` null) a plan-less row that re-derives what
 * it sends. #5535, for the open row that alone can have sent it: `paidBy`, the refund that pays that slice without this one, and
 * `alsoOwing`, the other open rows the amounts had counted it on, which owe that again.
 */
type OpenOwner = { row: PaymentRecoveryOperation; sliceIndex: number | null; failed: FailedPayment; paidBy?: string; alsoOwing?: ReturnType<typeof openRowsOwingMore> };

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
 * open rows that owe more because it failed (`owingMore`). `stillPaid`: where it
 * has not moved, whether another refund pays it, or a row owes it, without this
 * one (`failedRefundDebtStillPaid`). `recordedAt`: when the app first recorded it.
 */
type RaisedOwner = {
  madeBy: string | null;
  filledBy: string | null;
  senderIds: string[];
  raisedForThem: string[];
  answered: boolean;
  undoneFrom: string[];
  movedDebt: MovedDebt;
  stillPaid: "paid" | "unclear" | null;
  owingMore: Array<{ operationId: string; cents: number }>;
  recordedAt: Date | null;
};

/**
 * The open row that counted this refund as made, or was the only one to send it, or "owed" when one already
 * owes it, or else who made it (`RaisedOwner`).
 */
async function findOwner(
  tx: Prisma.TransactionClient,
  payment: { id: string; bookingId: string; status: string; amountCents: number; refundedAmountCents: number },
  refund: FailedLaterRefundInput,
  paymentTransactionId: string,
  answeredDebtIds: readonly string[],
  /** #5535: the payment's live answers as they stood before the failure, this refund's included. */
  dashboardRefundAnswers: readonly CardRefundLiveAnswerRow[],
  /** #5535: the other refunds the same delivery reports failed. */
  alsoFailing: ReadonlySet<string>,
): Promise<OpenOwner | "owed" | { sending: PaymentRecoveryOperation } | RaisedOwner> {
  const refundId = refund.id;
  // #4284: one order on a `createdAt` tie, the owed figure's (`CARD_REFUND_OPERATION_ORDER_BY`).
  const rows = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId: payment.id, ...CARD_REFUND_OPERATION_WHERE },
    orderBy: CARD_REFUND_OPERATION_ORDER_BY,
  });
  // Already owed on a row of its own, open or closed.
  if (rows.some((row) => isRowOfFailedCardRefund(row, refundId))) return "owed";
  const open = rows.filter((row) => isOpenCardRefundOperationStatus(row.status));
  // The payment as it stood before the failure: this refund still counted.
  const refunds = await tx.paymentRefund.findMany({
    where: { paymentId: payment.id },
    orderBy: RECORDED_CARD_REFUND_ORDER_BY,
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true, stripeCreatedAt: true },
  });
  const failed = { ...payment, recoveryOperations: rows, refunds, dashboardRefundAnswers };
  const senderIds = rows.filter((each) => sentByRow(each, refund)).map((each) => each.id);
  const debt = { paymentTransactionId, amountCents: refund.amount };
  const sliceKey = refund.metadata?.[REFUND_SLICE_KEY_METADATA];
  const sending = rowSendingRefund(failed, senderIds, { ...debt, id: refundId, sliceKey });
  if (sending) return { sending };
  // Already owed on an open row's slice that recorded it. Asked after its sender: by its amount it may have counted on, and be
  // recorded by, another row than the one that sent it. The dashboard-answer release reads the same rule.
  if (cardRefundFailureAlreadyOwed(rows, refundId)) return "owed";
  for (const row of open) {
    const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
    const marked = plan.findIndex((slice) => slice.madeRefundId === refundId);
    if (marked >= 0) return { row, sliceIndex: marked, failed };
  }
  const sentFrom = openSliceMadeFor(failed, senderIds, { ...debt, id: refundId, sliceKey });
  const counted = cardRefundPaymentBeforeFailure(failed, refundId);
  const sender = sentFrom && { ...sentFrom, failed, alsoOwing: openRowsOwingMore(counted, failed).filter(({ operationId }) => operationId !== sentFrom.row.id) };
  const filled = cardRefundSliceFilledBy(counted, refundId);
  const row = filled ? open.find((each) => each.id === filled.operation.id) : undefined;
  // A closed row's refund is owed by a row of its own, and so (CM) is one this
  // row's runner did not send: it sends its unmarked slice anyway. An open row
  // with no plan (a superseded intent's) re-derives what its charge still holds
  // by itself, and reads its own replay as refused (#4104 review, ML2).
  if (!filled || !row || !sentByRow(row, refund)) {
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
    const equalStands = (rowIds: string[]) =>
      equalRefundPaysNothingKnown(failed, { rowIds, debt, failedRefundId: refundId, ours: refund.metadata?.bookingId === payment.bookingId, alsoFailing });
    if (answeredBy) {
      // The app's own refund for the same debt may have failed first, and be owed on a row of its own already.
      const owedTwice = raisedForSameDebt(rows, rowsRaisedFor(rows, [answeredBy.id, ...undoneFrom]), debt);
      return { madeBy: answeredBy.id, filledBy, senderIds, raisedForThem, answered: true, undoneFrom, movedDebt: null, stillPaid: owedTwice || equalStands([answeredBy.id, ...undoneFrom]) ? "unclear" : null, owingMore: [], recordedAt };
    }
    const sent = { ...debt, id: refundId, sliceKey, recordedAt };
    const movedDebt = await whereMovedDebtIs({
      rows,
      carriedTo,
      senderIds,
      refund: sent,
      filled: filled && { operationId: filled.operation.id, sliceIndex: filled.sliceIndex },
      paidAnotherWay: (operationIds) => closedPaidAnotherWay(tx, operationIds),
    });
    const stillPaid = movedDebt === null ? failedRefundDebtStillPaid({ payment: failed, senderIds, refund: sent, alsoFailing }) : null;
    if (stillPaid === "paid" && sender) return sender;
    const owedUnlessSpare = movedDebt === null && stillPaid === null && equalStands([...senderIds, ...(filledBy ? [filledBy] : []), ...undoneFrom]) ? "unclear" : stillPaid;
    return { madeBy: madeByRow(senderIds, filled), filledBy, senderIds, raisedForThem, answered: false, undoneFrom, movedDebt, stillPaid: owedUnlessSpare, owingMore: openRowsOwingMore(counted, failed), recordedAt };
  }
  if (sender) return sender;
  return { row, sliceIndex: parseRefundAllocationPlan(row.allocationPlan) ? filled.sliceIndex : null, failed };
}

/** The failed refund, as each decision's audit row names it. */
type Failure = { bookingId: string; stripeRefundId: string; paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; amountCents: number };
/** `alsoOwing`: a second card refund the same failure left owing, told of beside `debt`. */
type Decision = { debt?: FailedLaterCardRefundDebt; alsoOwing?: FailedLaterCardRefundDebt; readAsRefused?: true };

/** The open rows that had counted the failed refund by its amount, and owe that again by themselves. */
function owedWhereCounted(owing: ReturnType<typeof openRowsOwingMore>, { bookingId, paymentIntentId, stripeRefundId }: Failure): FailedLaterCardRefundDebt | undefined {
  const [first] = owing;
  return first && { outcome: "owed-where-counted", operationId: first.operationId, bookingId, paymentIntentId, amountCents: owedElsewhereCents({ owedElsewhere: owing }), stripeRefundId };
}

/**
 * Nothing is decided over a row someone may be writing: a `transition` is refused, and Stripe, or the cron's read-back of one
 * not yet recorded as succeeded, reports it again. So it is when the row's own run is the first to see the failure, in
 * Stripe's list: its door or another run may be about to close the row on that refund, so this run sends nothing and the next
 * report decides. A refund read back to its sender is read as refused, and that sender moves its own slice.
 */
function heldByRow(row: PaymentRecoveryOperation, refund: FailedLaterRefundInput, kind: FailedLaterKind): Decision {
  if (kind === "replayed") return { readAsRefused: true };
  throw new FailedLaterRefundHeldError(refund.id, row.id);
}

/** The failure of a refund an open row counted: that row owes it again, by its slice's next key, or (`raise`) it is held on a row of its own. */
async function owedOnOpenRow(
  tx: Prisma.TransactionClient,
  { owner, refund, kind, failure }: { owner: OpenOwner; refund: FailedLaterRefundInput; kind: FailedLaterKind; failure: Failure },
): Promise<Decision | { raise: RaisedOwner }> {
  const { row, sliceIndex, failed } = owner;
  if (sliceIndex === null) {
    // #4104 review (ML2): a superseded intent's plan-less row asks for what its
    // charge still holds, which the failure just raised. Its own replay - the
    // one writer that reads this refund back as counted - is told it failed,
    // so the row moves its key and asks again rather than closing on it.
    return kind === "replayed" ? { readAsRefused: true } : {};
  }
  if (isRowBeingWorked(row)) return heldByRow(row, refund, kind);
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
  const { plan: owing, paidBy } = await planOnceMarkReleased(tx, { paymentId: failure.paymentId, operation: row, stripeRefundId: refund.id, sliceIndex, released: replanned, by: "failure" });
  // #5535: where the freed slice would read as paid by a refund that may be spent, or this debt is owed on a row of its own
  // already, the failure is owed on its own row and held. This slice keeps, or is given, its mark: handed over from then.
  const undoneFrom = await undoneMatchRowIds(tx, failed.recoveryOperations, row.id);
  const raisedForThem = rowsRaisedFor(failed.recoveryOperations, [row.id, ...undoneFrom]);
  const paidAlready = await freedSlicePaidAlready(tx, { failed, operationId: row.id, sliceIndex, replanned: owing, raisedForThem, failure });
  if (paidAlready === "unclear") {
    // Counted by its amount, the slice has no mark yet: without one both rows would owe the debt.
    const marked = plan[sliceIndex]?.madeRefundId === refund.id ? null : markSlice(plan, sliceIndex, refund.id);
    if (marked && !(await writeAnsweredPlan(tx, row, marked))) throw new FailedLaterRefundHeldError(refund.id, row.id);
    return { raise: { madeBy: row.id, filledBy: row.id, senderIds: [], raisedForThem, answered: true, undoneFrom, movedDebt: null, stillPaid: "unclear", owingMore: [], recordedAt: null } };
  }
  // With tries left the runner finds the refund that pays it, before it sends. With none, a person is told to look for it.
  const exhausted = isPaymentRecoveryOperationExhausted(row);
  const outcome = !exhausted ? "re-planned" : owner.paidBy !== undefined || paidAlready === "paid" ? "re-planned-may-be-paid" : "re-planned-dead";
  // Nobody is told only where the refund that pays this slice had paid no other debt and no other row owes for the failed one.
  // Of two equal debts it may be the other row's own refund, counted here by its amount, so both rows are named.
  const stillPaidBy = paidAlready === "paid" && !owner.alsoOwing?.length ? owner.paidBy : undefined;
  const lastError = paidBy !== null
    ? failedLaterPaidByAnother(refund.id, paidBy.stripeRefundId)
    : stillPaidBy !== undefined && !exhausted ? failedLaterCheckedBeforeSending(refund.id, stillPaidBy) : failedLaterLastError(refund.id, outcome);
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
    data: { allocationPlan: owing as unknown as Prisma.InputJsonValue, lastError },
  });
  if (moved.count !== 1) throw new FailedLaterRefundHeldError(refund.id, row.id);
  if (paidBy !== null) {
    await auditFailedLaterNotResent(tx, { ...failure, why: `refund ${paidBy.stripeRefundId} had already paid the card refund it was recorded against, so nothing more is owed on that one` });
    // By amount alone that refund had counted on another debt, which nobody was told is owed.
    const [elsewhere] = paidBy.owedElsewhere;
    if (!elsewhere) return {};
    return { debt: { outcome: "owed-elsewhere", operationId: elsewhere.operationId, bookingId: row.bookingId, paymentIntentId: row.paymentIntentId, amountCents: owedElsewhereCents(paidBy), stripeRefundId: refund.id } };
  }
  if (stillPaidBy !== undefined) {
    await auditFailedLaterNotResent(tx, { ...failure, why: `refund ${stillPaidBy} counts toward the card refund it was made for, so nothing more is owed on that one` });
    return {};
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
    alsoFailing = new Set(),
  }: {
    paymentId: string;
    paymentTransactionId: string;
    refund: FailedLaterRefundInput;
    kind: FailedLaterKind;
    /** The refund's intent, where the writer has it; else the charge's own. */
    paymentIntentId: string | null;
    cutoffSeconds: number | null;
    /** #5535: the other refunds the same delivery reports failed, each decided on its own. */
    alsoFailing?: ReadonlySet<string>;
  },
): Promise<Decision> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, bookingId: true, status: true, amountCents: true, refundedAmountCents: true },
  });
  if (!payment) return {};
  const failure: Failure = { bookingId: payment.bookingId, stripeRefundId: refund.id, paymentId, paymentTransactionId, paymentIntentId, amountCents: refund.amount };
  // A dashboard refund recorded as the answer is undone before the owner
  // search. Its mark stays, so an open debt it marked is the one re-planned
  // below; a closed debt it named owes it on a row of its own (INV-PAY-176).
  const answersBefore = await liveDashboardAnswersOf(tx, paymentId);
  const answeredDebtIds = await releaseDashboardAnswersForFailedRefunds(tx, [refund.id], { clearMark: false });
  const found = await findOwner(tx, payment, refund, paymentTransactionId, answeredDebtIds, answersBefore, alsoFailing);
  if (found === "owed") return {};
  if ("sending" in found) return heldByRow(found.sending, refund, kind);

  const onOpenRow = "row" in found ? await owedOnOpenRow(tx, { owner: found, refund, kind, failure }) : { raise: found };
  const alsoOwing = "row" in found ? owedWhereCounted(found.alsoOwing ?? [], failure) : undefined;
  if (!("raise" in onOpenRow)) return onOpenRow.readAsRefused ? onOpenRow : { ...onOpenRow, alsoOwing };
  const owner = onOpenRow.raise;

  // #5535: one an officer said paid no debt (an Undo, or "paid none of these") owes nothing by failing, whatever it
  // names: the debt it was taken for is already owed again.
  const paidNoDebt = !owner.answered && refundsPlacedByMarkOnly(answersBefore).has(refund.id);
  const ours = !paidNoDebt && refund.metadata?.bookingId === payment.bookingId;
  // #4210 (`INV-PAY-142`): a refund a "Paid another way" close may already have paid back is held first -
  // a close on any row that may have made it (review F1: every sender, not only the one `madeBy` names,
  // which is always one of these two), or (#5535) on a row raised for an earlier failure of their debts, on one an
  // undone debt came off, or on the row a sender's debt has moved to since (`movedDebt`).
  const paidAnotherWay = async () =>
    owner.movedDebt === "paid-another-way" || (await closedPaidAnotherWay(tx, [owner.filledBy, ...owner.senderIds, ...owner.undoneFrom, ...owner.raisedForThem]));
  let countedWhileSized = false;
  if (ours && (owner.movedDebt === "still-owed" || (owner.stillPaid === "paid" && !(await paidAnotherWay())))) {
    // #5535: paid by another refund, or owed (or settled) on another row, so no row is raised. An open row that had counted
    // it by its amount owes that again by itself, and the officers are told once; with none, nobody has anything to do. The
    // audit log keeps why, on this transaction. Unless the booking's money was worked out while it counted: then the member
    // may be short of it all the same, and it is held for a person below.
    if (kind !== "transition") return {};
    const owing = owedWhereCounted(owner.owingMore, failure);
    countedWhileSized = !owing && (await moneySizedSince(tx, { paymentId, bookingId: payment.bookingId, stripeRefundId: refund.id, since: owner.recordedAt }));
    if (!countedWhileSized) {
      const elsewhere = owner.movedDebt === "still-owed" ? "had moved to another card refund on this booking" : "was paid by another refund, or is owed on another card refund on this booking";
      await auditFailedLaterNotResent(tx, {
        ...failure,
        why: `what it was made for ${elsewhere}, so ${owing ? "no new one is raised: the one that had counted it owes that amount again" : "nothing more is owed"}`,
      });
      return { debt: owing };
    }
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
  const outcome: FailedLaterCardRefundDebt["outcome"] = (await paidAnotherWay())
    ? "raised-after-paid-another-way"
    : owner.movedDebt === "unclear"
    ? "raised-debt-may-have-moved"
    : countedWhileSized || owner.stillPaid === "unclear"
    ? "raised-may-be-paid"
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
    alsoOwing,
  };
}

/** Each refund the ledger writer saw fail later, decided in its transaction. */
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
  const failing = new Set(seen.map(({ refund }) => refund.id));
  const alsoOwing: FailedLaterCardRefundDebt[] = [];
  for (const { refund, kind } of seen) {
    const paymentIntentId = stripeReferenceId(refund.payment_intent) ?? fallbackPaymentIntentId ?? null;
    const decided = await keepFailedLaterCardRefundOwed(tx, { paymentId, paymentTransactionId, refund, kind, paymentIntentId, cutoffSeconds, alsoFailing: failing });
    if (decided.debt) decisions.debts.push(decided.debt);
    if (decided.alsoOwing) alsoOwing.push(decided.alsoOwing);
    if (decided.readAsRefused) decisions.readAsRefused.push(refund.id);
  }
  // A row that its own refund's failure in this delivery already names is not told of twice.
  decisions.debts.push(...alsoOwing.filter(({ operationId }) => !decisions.debts.some((debt) => debt.operationId === operationId)));
  // #6010 (`INV-ADDPAY-069`): a refund answered "no credit note is needed" may be the one that failed, and that answer
  // must not hold back a later refund. A `replayed` one was settled when it first failed. A dynamic import: the hold's
  // readers reach back to `payment-transactions.ts`.
  const failedCents = seen.reduce((sum, { refund, kind }) => sum + (kind === "transition" ? refund.amount : 0), 0);
  const { settleNoneNeededAfterFailure } = await import("@/lib/card-refund-void-settle");
  await settleNoneNeededAfterFailure(tx, paymentId, failedCents);
  return decisions;
}

/**
 * The officers' alert, once per decision, after the commit that wrote it.
 * Never throws: the debt is already owed. Limit: no outcome is stored as an
 * alert owed, so a process that stops between the commit and this sends none.
 * For the two a row raised here does not show (`owed-elsewhere`,
 * `owed-where-counted`, #5535), the row that owes the money is then what says
 * so, and the audit log where the failed refund's own debt owes nothing.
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
          errorMessage: failedLaterAlertMessage(debt, formatCents(debt.amountCents, format)),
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
