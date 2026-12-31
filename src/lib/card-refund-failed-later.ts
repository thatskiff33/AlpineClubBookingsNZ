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
 * - **The open row that alone can have sent it** (`INV-PAY-185`, `openSliceMadeFor`),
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
 * - **The app's own refund of a card refund a bank payment closed** (ALP-1286, `shortOnceFailed`): what that card refund is still short of,
 *   in cents, after the bank, the refunds that still pay it and the rows raised for it: of two equal parts, nothing says which a refund
 *   paid. Short of nothing while an open row owes some of it, nothing new is raised, and the officers are told of that row. Short of
 *   nothing with no such row, it is HELD as below.
 * - **A debt that has moved** (#5535, `card-refund-moved-debt.ts`): an Undo of a
 *   closed match, or a part close, may have moved what the refund was sent for to
 *   another row since. While that row is open, or was settled on the card, it
 *   owes or owed the debt itself, so nothing new is raised (the audit log says
 *   why); a bank transfer on it, or two debts that could each have made the
 *   refund, is HELD for a person as below.
 * - **The row that may have sent it is being worked** (`INV-PAY-185`,
 *   `rowSendingRefund`): refused or read as refused, as for an open row that counted it, whichever row the amounts
 *   counted the refund on. That row would otherwise close on it.
 * - **A debt refunded twice** (`INV-PAY-185`, `card-refund-debt-still-paid.ts`):
 *   the app's own refund, whose reply was lost, and a dashboard refund that answered
 *   it. It is owed once both have failed, on one row. While one of them counts,
 *   or a row already owes the debt, the other's failure raises nothing. Where that row is
 *   held for a person, they are told, and so is the row (`card-refund-failed-later-held.ts`). HELD as
 *   below where only the amounts say another refund paid it, or where the
 *   booking was cancelled, edited or refunded while both counted
 *   (`card-refund-counted-while-sized.ts`): that used the second refund, so the
 *   member may be short of it.
 *
 * - **A refund an officer said repaid a debt** (ALP-1203, `card-refund-failed-after-answer.ts`): the app has acted on
 *   that answer, so what it had paid is owed again once, on a new row for a person as below, whatever its marked row is doing,
 *   less what another refund pays there instead: one an officer named for that closed row (`handMarksToOthersNamed`), or one
 *   they named for any other debt that came to more than it needed (`handMarksToSpare`). No row where that is all of it.
 *   The same money pays first for one the app had matched by itself, whose rest is owed as any other refund's is.
 *   So is what a "Paid another way" close left to a hand-made refund, whether or not an officer has said what that one was for (ALP-1286).
 *   So is one that paid the debts of a row a person had to pay in one sum (`card_refund_still_owed_…`) and was marked on
 *   them by "Nothing left owed": a slice for each.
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
 * now closed (INV-PAY-176), a bank close counted on it (ALP-1286), or a closed row is marked with it - "Nothing left
 * owed" marks the refund it closed on (#5535): that debt was paid by it, and it
 * is raised as above.
 *
 * The officers are alerted once per decision, after the commit that made it
 * (`alertFailedLaterCardRefunds`).
 */
import {
  type PaymentRecoveryOperation,
  type Prisma,
} from "@prisma/client";

import { freedSlicePaidAlready, moneySizedSince } from "@/lib/card-refund-counted-while-sized";
import { cardRefundFailureAlreadyOwed, liveDashboardAnswersOf, releaseDashboardAnswersForFailedRefunds } from "@/lib/card-refund-dashboard-answer-release";
import { equalRefundPaysNothingKnown, failedRefundDebtStillPaid, openSliceMadeFor, raisedForSameDebt, rowSendingRefund, rowsRaisedFor, type DebtStanding } from "@/lib/card-refund-debt-still-paid";
import { failedLaterCheckedBeforeSending, failedLaterLastError, failedLaterPaidByAnother, stillHeldLastError, type FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { handMarksToOthersNamed, inDecisionOrder, isAppsOwnRefund, owedAgainByDebt, readFailedAfterAnswer, type FailedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { handMarksToSpare } from "@/lib/card-refund-failed-spare";
import { auditFailedLaterNotResent, raiseFailedLaterRow, type Failure } from "@/lib/card-refund-failed-later-row";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { paymentBeforeFailures, tellOfHeldRows, whyNoRowIsRaised, type FailureDecided } from "@/lib/card-refund-failed-later-held";
import { refundsPlacedByMarkOnly, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { owedElsewhereCents } from "@/lib/card-refund-closed-match-undo";
import { markSlice, writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { planOnceMarkReleased, whereMovedDebtIs, type MovedDebt } from "@/lib/card-refund-moved-debt";
import { slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { closedRowsMadeFor, debtsOfShort, onlyRowMadeFor, shortOnceFailed } from "@/lib/card-refund-short-since-close";
import { debtsUnpaidSinceClose } from "@/lib/card-refund-told-since-close";
import { cardRefundCarriedTo, readCardRefundBankCloses, undoneMatchRowIds } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY, RECORDED_CARD_REFUND_ORDER_BY } from "@/lib/card-refund-tie-order";
import logger from "@/lib/logger";
import { cardRefundPaidAnotherWayClosesWhere } from "@/lib/manual-refund-task-settlement-rules";
import { readMigrationFinishedAt } from "@/lib/migration-finished-at";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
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
} from "@/lib/payment-recovery-constants";
import {
  CARD_REFUND_FAILED_LATER_REASON,
  isRowOfFailedCardRefund,
} from "@/lib/payment-recovery-keys";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { nextRefusedRefundSliceKeySuffix } from "@/lib/refund-slice-retry-key";
import { stripeReferenceId, type StripeReference } from "@/lib/stripe-references";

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
 * one (`failedRefundDebtStillPaid`), on which open rows (`owedOn`), or by which refunds that fail with it (`failingToo`). `recordedAt`: when the app first recorded it.
 * `severalDebts` (ALP-1203): what it is marked on where it paid a raised row's debts in one sum, one slice each; or (ALP-1286) what a bank-closed
 * card refund is short of. `isOwedInFull`: such a one is short of nothing, and open rows owe some of it (`moneySizedSince`).
 */
type RaisedOwner = DebtStanding & {
  madeBy: string | null;
  filledBy: string | null;
  senderIds: string[];
  raisedForThem: string[];
  answered: boolean;
  undoneFrom: string[];
  movedDebt: MovedDebt;
  owingMore: Array<{ operationId: string; cents: number }>;
  recordedAt: Date | null;
  severalDebts?: RefundAllocationSlice[];
  isOwedInFull?: true;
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
  const carriedTo = await cardRefundCarriedTo(tx, rows);
  const madeFor = isAppsOwnRefund(refund, payment.bookingId) ? closedRowsMadeFor(failed, senderIds, { ...debt, id: refundId, sliceKey }) : [];
  const countedOn = rows.find((each) => each.id === filled?.operation.id && !isOpenCardRefundOperationStatus(each.status));
  const sinceClose = madeFor.length > 0 ? shortOnceFailed(failed, debt, madeFor, countedOn, { carriedTo, ...(await readCardRefundBankCloses(tx, [...madeFor, ...(countedOn ? [countedOn] : [])].map(({ id }) => id))) }, alsoFailing) : null;
  if (!filled || !row || !sentByRow(row, refund) || sinceClose?.short.length) {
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
      equalRefundPaysNothingKnown(failed, { rowIds, debt, failedRefundId: refundId, ours: isAppsOwnRefund(refund, payment.bookingId), alsoFailing });
    if (answeredBy) {
      // The app's own refund for the same debt may have failed first, and be owed on a row of its own already.
      const owedTwice = raisedForSameDebt(rows, rowsRaisedFor(rows, [answeredBy.id, ...undoneFrom]), debt);
      const paid = slicesPaidBy(answeredBy.allocationPlan, refundId).map(({ slice }) => ({ row: answeredBy, slice }));
      return { ...(paid.length > 1 ? { severalDebts: owedAgainByDebt(paid) } : {}), madeBy: answeredBy.id, filledBy, senderIds, raisedForThem, answered: true, undoneFrom, movedDebt: null, stillPaid: owedTwice || equalStands([answeredBy.id, ...undoneFrom]) ? "unclear" : null, owedOn: [], failingToo: [], owingMore: [], recordedAt };
    }
    const sent = { ...debt, id: refundId, sliceKey, recordedAt };
    if (sinceClose) {
      const { short, owedOn } = sinceClose;
      const owes = short.length > 0
        ? { movedDebt: "paid-another-way" as const, severalDebts: owedAgainByDebt(short.flatMap(({ row: from, cents }) => debtsOfShort(cents, debtsUnpaidSinceClose(failed, from, refundId)).map((each) => ({ row: from, slice: { paymentTransactionId, amountCents: each.amountCents }, debt: each.debt })))) }
        : { movedDebt: "still-owed" as const, isOwedInFull: true as const };
      return { ...owes, madeBy: short[0]?.row.id ?? null, filledBy, senderIds, raisedForThem, answered: false, undoneFrom, stillPaid: null, owedOn, failingToo: [], owingMore: openRowsOwingMore(counted, failed), recordedAt };
    }
    const movedDebt = await whereMovedDebtIs({
      rows,
      carriedTo,
      senderIds,
      refund: sent,
      filled: filled && { operationId: filled.operation.id, sliceIndex: filled.sliceIndex },
      paidAnotherWay: (operationIds) => closedPaidAnotherWay(tx, operationIds),
    });
    const { stillPaid, ...on } = movedDebt === null ? failedRefundDebtStillPaid({ payment: failed, senderIds, refund: sent, alsoFailing }) : { stillPaid: null, owedOn: [], failingToo: [] };
    if (stillPaid === "paid" && sender) return sender;
    const owedUnlessSpare = movedDebt === null && stillPaid === null && equalStands([...senderIds, ...(filledBy ? [filledBy] : []), ...undoneFrom]) ? "unclear" : stillPaid;
    return { madeBy: madeByRow(senderIds, filled) ?? onlyRowMadeFor(failed, senderIds, sent), filledBy, senderIds, raisedForThem, answered: false, undoneFrom, movedDebt, stillPaid: owedUnlessSpare, ...on, owingMore: openRowsOwingMore(counted, failed), recordedAt };
  }
  if (sender) return sender;
  return { row, sliceIndex: parseRefundAllocationPlan(row.allocationPlan) ? filled.sliceIndex : null, failed };
}

/** The failed refund, as each decision's audit row names it. */
/** `alsoOwing`: a second card refund the same failure left owing, told of beside `debt`. `owedOn`: the open rows already owing what it was for. */
type Decision = { debt?: FailedLaterCardRefundDebt; alsoOwing?: FailedLaterCardRefundDebt; owedOn?: string[]; readAsRefused?: true };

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
      stripeKeySuffix: nextRefusedRefundSliceKeySuffix(slice, plan),
      failedRefundIds: [...(slice.failedRefundIds ?? []), refund.id],
      ...(slice.madeByOperationId === undefined ? {} : { madeByOperationId: slice.madeByOperationId }),
      // #5535: a debt an Undo raised stays that debt: its cash held on the other charges, and counted from when it was first raised.
      ...(slice.undoneRefundId === undefined ? {} : { undoneRefundId: slice.undoneRefundId }),
      ...(slice.owedSince === undefined ? {} : { owedSince: slice.owedSince }),
      // `INV-PAY-190`: what it was cut from, so a refund made under that request is still found.
      ...(slice.cutFrom === undefined ? {} : { cutFrom: slice.cutFrom }),
      ...(slice.carriedDebt === undefined ? {} : { carriedDebt: slice.carriedDebt }),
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
    return { raise: { madeBy: row.id, filledBy: row.id, senderIds: [], raisedForThem, answered: true, undoneFrom, movedDebt: null, stillPaid: "unclear", owedOn: [], failingToo: [], owingMore: [], recordedAt: null } };
  }
  // With tries left the runner finds the refund that pays it, before it sends. With none, a person is told to look for it.
  const exhausted = isPaymentRecoveryOperationExhausted(row);
  // Of equal debts, the refund that pays this one now may have counted on another until now, which is then named. So is this
  // one while either is still tried: a run of the other can find its own refund, and leave this one owing.
  const owedInstead = paidAlready?.owedInstead ?? [];
  // A row held on refunds keeps them, and why: where it owes again, `tellOfHeldRows` says that this one has failed (#5535).
  const heldOn = exhausted ? refundsToCheckIn(row.lastError) : [];
  const outcome = !exhausted ? "re-planned"
    : heldOn.length > 0 && !paidAlready ? "owed-on-held-row"
    : owner.paidBy !== undefined || paidAlready ? "re-planned-may-be-paid" : "re-planned-dead";
  // Nobody is told only where the refund that pays this slice had paid no other debt and no other row owes for the failed one.
  // Of two equal debts it may be the other row's own refund, counted here by its amount, so both rows are named.
  const stillPaidBy = paidAlready && !owner.alsoOwing?.length ? owner.paidBy : undefined;
  const lastError = paidBy !== null
    ? failedLaterPaidByAnother(refund.id, paidBy.stripeRefundId)
    : stillPaidBy !== undefined && !exhausted ? failedLaterCheckedBeforeSending(refund.id, stillPaidBy)
    : outcome === "owed-on-held-row" ? row.lastError
    : heldOn.length > 0 ? stillHeldLastError(failedLaterLastError(refund.id, outcome), row.lastError, paidAlready ? [paidAlready.paidBy] : []) : failedLaterLastError(refund.id, outcome);
  // Compare-and-set on what the plan and the outcome were read from (#4104
  // review, CL2): a write in between - a re-plan, a claim, a re-arm - means
  // this read is stale.
  const moved = await tx.paymentRecoveryOperation.updateMany({
    where: {
      id: row.id,
      status: row.status,
      attempts: row.attempts,
      nextRetryAt: row.nextRetryAt,
      lastError: row.lastError,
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
  const instead = { debt: owedWhereCounted(owedInstead, failure), owedOn: owedInstead.map(({ operationId }) => operationId) };
  if (exhausted && instead.debt && !failed.recoveryOperations.some((each) => instead.owedOn.includes(each.id) && !isPaymentRecoveryOperationExhausted(each))) return instead;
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
    alsoOwing: instead.debt, owedOn: outcome === "owed-on-held-row" ? [row.id] : instead.owedOn,
  };
}

/** The failure of a refund an officer had recorded as repaying a card refund here, or that a bank close had counted on (`failedAfterAnswer`). */
async function owedAfterAnswer(tx: Prisma.TransactionClient, failure: Failure, failed: Exclude<FailedAfterAnswer, { owes: "its-slice" }>): Promise<Decision> {
  if (failed.owes === "named-row") return { owedOn: [failed.operationId] };
  if (failed.owes === "own-row") {
    const debt = await raiseFailedLaterRow(tx, { failure, slices: failed.slices, outcome: failed.countedAtClose ? "raised-counted-at-close" : "raised-officer-answered" });
    return debt ? { debt } : {};
  }
  await auditFailedLaterNotResent(tx, { ...failure, why: "it was recorded as repaying a card refund that is paid without it, so nothing is owed for it" });
  const { bookingId, paymentIntentId, amountCents, stripeRefundId } = failure;
  return { debt: { outcome: "not-resent-answered", operationId: null, bookingId, paymentIntentId, amountCents, stripeRefundId } };
}

/** What the payment's card refunds are marked with this refund for, as a row raised for it would owe it. */
async function slicesMarkedWith(tx: Prisma.TransactionClient, paymentId: string, stripeRefundId: string): Promise<RefundAllocationSlice[]> {
  const rows = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  return owedAgainByDebt(rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ slice }) => ({ row, slice }))));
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
    before,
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
    /** The payment before any of them failed. */
    before?: CardRefundOwedPaymentRow;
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
  // `INV-PAY-190`: the app acted on an officer's answer, so what that refund had paid is an officer's to settle, never sent again by itself.
  if (!(await handMarksToOthersNamed(tx, payment, answersBefore, failure))) throw new FailedLaterRefundHeldError(refund.id, answeredDebtIds[0] ?? "");
  const readAnswered = () => readFailedAfterAnswer(tx, payment, answersBefore, { ...failure, isAppsOwn: isAppsOwnRefund(refund, payment.bookingId) }, before);
  let answered = await readAnswered();
  // One the app matched by itself is on the row that says so. What others leave of it is owed again as before: by the app, where it may send it.
  const isAutomatic = answered === null && answersBefore.some((each) => each.stripeRefundId === refund.id && each.answered && each.source === "automatic");
  const matched = isAutomatic ? await slicesMarkedWith(tx, paymentId, refund.id) : [];
  let leftOfIt = refund.amount;
  const spare = await handMarksToSpare(tx, { payment, answersBefore, stripeRefundId: refund.id, slices: answered && "slices" in answered ? answered.slices : matched });
  if (spare === "lost") throw new FailedLaterRefundHeldError(refund.id, answeredDebtIds[0] ?? "");
  if (spare === "handed" && isAutomatic) {
    leftOfIt = refundSliceCents(await slicesMarkedWith(tx, paymentId, refund.id));
    if (leftOfIt === 0) answered = { owes: "nothing" };
  } else if (spare === "handed") {
    answered = await readAnswered();
    // It pays nothing any more, so a card refund it was named for that is still open owes nothing by its failure.
    if (answered?.owes === "named-row") answered = { owes: "nothing" };
  }
  if (answered && answered.owes !== "its-slice") return owedAfterAnswer(tx, failure, answered);
  const found = await findOwner(tx, payment, refund, paymentTransactionId, answeredDebtIds, answersBefore, alsoFailing);
  if (found === "owed") return {};
  if ("sending" in found) return heldByRow(found.sending, refund, kind);

  const onOpenRow = "row" in found ? await owedOnOpenRow(tx, { owner: found, refund, kind, failure }) : { raise: found };
  const alsoOwing = "row" in found ? owedWhereCounted(found.alsoOwing ?? [], failure) : undefined;
  if (!("raise" in onOpenRow)) return onOpenRow.readAsRefused ? onOpenRow : { ...onOpenRow, alsoOwing: alsoOwing ?? onOpenRow.alsoOwing };
  const owner = onOpenRow.raise;

  // #5535: one an officer said paid no debt (an Undo, or "paid none of these") owes nothing by failing, whatever it
  // names: the debt it was taken for is already owed again.
  const paidNoDebt = !owner.answered && refundsPlacedByMarkOnly(answersBefore).has(refund.id);
  const ours = !paidNoDebt && isAppsOwnRefund(refund, payment.bookingId);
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
    countedWhileSized = !owing && (await moneySizedSince(tx, { paymentId, bookingId: payment.bookingId, stripeRefundId: refund.id, since: owner.recordedAt, isOwedInFull: owner.isOwedInFull }));
    if (!countedWhileSized) {
      await auditFailedLaterNotResent(tx, { ...failure, why: whyNoRowIsRaised(owner, owing !== undefined) });
      return { debt: owing, owedOn: owner.owedOn };
    }
  }
  if (paidNoDebt || (!owner.answered && !isAppsOwnRefund(refund, payment.bookingId))) {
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
  const outcome: FailedLaterCardRefundDebt["outcome"] = (await paidAnotherWay())
    ? "raised-after-paid-another-way"
    : owner.movedDebt === "unclear"
    ? "raised-debt-may-have-moved"
    : countedWhileSized || owner.stillPaid === "unclear"
    ? "raised-may-be-paid"
    : refund.metadata?.reason === CARD_REFUND_FAILED_LATER_REASON
      ? "raised-dead"
      : owner.severalDebts
      ? "raised-officer-answered"
      : cutoffSeconds !== null && typeof refund.created === "number" && refund.created < cutoffSeconds
        ? "raised-backlog"
        : "raised";
  const debt = await raiseFailedLaterRow(tx, { failure, outcome, ...(owner.severalDebts ? { slices: owner.severalDebts } : { amountCents: leftOfIt, madeBy: owner.madeBy }) });
  return debt ? { debt, alsoOwing, owedOn: owner.owedOn } : {};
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
  const failures: FailureDecided[] = [];
  const before = await paymentBeforeFailures(tx, paymentId, seen.filter(({ kind }) => kind === "transition").map(({ refund }) => refund.id));
  for (const { refund, kind } of await inDecisionOrder(tx, paymentId, seen)) {
    const paymentIntentId = stripeReferenceId(refund.payment_intent) ?? fallbackPaymentIntentId ?? null;
    const decided = await keepFailedLaterCardRefundOwed(tx, { paymentId, paymentTransactionId, refund, kind, paymentIntentId, cutoffSeconds, alsoFailing: failing, before: before?.payment });
    if (decided.debt) (decided.debt.outcome === "owed-where-counted" ? alsoOwing : decisions.debts).push(decided.debt);
    if (decided.alsoOwing) alsoOwing.push(decided.alsoOwing);
    // A replay re-plans a slice once, so a held row that owes for it is told of once too.
    if (kind === "transition" || decided.owedOn?.length) failures.push({ stripeRefundId: refund.id, owedOn: decided.owedOn ?? [] });
    if (decided.readAsRefused) decisions.readAsRefused.push(refund.id);
  }
  // A row that a failure in this delivery already names is not told of twice.
  for (const also of alsoOwing) if (!decisions.debts.some(({ operationId }) => operationId === also.operationId)) decisions.debts.push(also);
  // #5535: whoever was told to wait on one of these refunds is told that it has failed.
  const told = await tellOfHeldRows(tx, { paymentId, paymentTransactionId, before, failures, debts: decisions.debts });
  if ("lost" in told) throw new FailedLaterRefundHeldError(told.lost.stripeRefundId, told.lost.operationId);
  decisions.debts = told.debts;
  // #6010 (`INV-ADDPAY-069`): a refund answered "no credit note is needed" may be the one that failed, and that answer
  // must not hold back a later refund. A `replayed` one was settled when it first failed. A dynamic import: the hold's
  // readers reach back to `payment-transactions.ts`.
  const failedCents = seen.reduce((sum, { refund, kind }) => sum + (kind === "transition" ? refund.amount : 0), 0);
  const { settleNoneNeededAfterFailure } = await import("@/lib/card-refund-void-settle");
  await settleNoneNeededAfterFailure(tx, paymentId, failedCents);
  return decisions;
}
