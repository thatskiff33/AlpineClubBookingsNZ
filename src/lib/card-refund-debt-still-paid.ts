import type { PaymentRecoveryOperation } from "@prisma/client";

import { refundsPlacedByMarkOnly } from "@/lib/card-refund-live-answers";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import {
  attributeRecordedRefunds,
  cardRefundPaymentBeforeFailure,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  operationWindowTakes,
  parseRefundAllocationPlan,
  recordedAfterClose,
  stripeMadeAt,
  SUPERSEDED_REFUND_OPERATION_TYPE,
  type CardRefundOwedPaymentRow,
  openRowsOwingMore,
} from "@/lib/open-card-refund-owed";
import { isRowBeingWorked } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey, cardRefundStillOwedSource, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

/**
 * #5535 (`INV-PAY-184`): ONE CARD DEBT, TWO REFUNDS, AND ONE OF THEM FAILS.
 *
 * Stripe can make the app's own refund and lose its reply. An officer refunds the same amount in the Stripe dashboard,
 * and the debt closes on that one. The debt has then been paid twice, and it is owed again only once both have failed.
 * These readings say who else pays, or already owes, the debt a failed refund was made for, by the marks on the rows
 * and the attribution the owed figure runs. Pure: the failed-later writer (`card-refund-failed-later.ts`) decides.
 */
type Row = PaymentRecoveryOperation;
type Payment = Omit<CardRefundOwedPaymentRow, "recoveryOperations"> & { recoveryOperations: Row[] };
type Debt = { paymentTransactionId: string; amountCents: number };

const isOpen = (row: { status: string }) => isOpenCardRefundOperationStatus(row.status);
const at = (operationId: string, sliceIndex: number) => `${operationId}/${sliceIndex}`;

/** Whether Stripe made it no earlier than the row was raised, whenever the row closed. */
const madeSinceRaised = (row: Row, refund: Payment["refunds"][number]) => operationWindowTakes({ createdAt: row.createdAt, status: "PENDING", succeededAt: null }, refund);

/** The refund that fills each slice, by the owed figure's attribution. */
function refundBySlice(payment: Payment): Map<string, string> {
  const filled = new Map<string, string>();
  attributeRecordedRefunds(payment, (refund, operation, sliceIndex, cents) => {
    if (cents > 0) filled.set(at(operation.id, sliceIndex), refund.stripeRefundId);
  });
  return filled;
}

/** A slice a refund could have been made for; none on a superseded intent's row, which keeps no plan. */
type FitSlice = { row: Row; slice: RefundAllocationSlice | null; sliceIndex: number };

/**
 * Every slice a refund could have been made for, on the rows whose runner metadata it carries: the one its slice key names,
 * else each of its charge and amount. Two edits' refunds can carry the same metadata, so without that key it can be several.
 */
function slicesMadeFor(payment: Payment, senderIds: readonly string[], refund: Debt & { id: string; sliceKey: string | undefined }): FitSlice[] {
  const made = payment.refunds.find((each) => each.stripeRefundId === refund.id);
  const fits = payment.recoveryOperations
    // A row raised after Stripe made it did not send it.
    .filter((row) => senderIds.includes(row.id) && (made === undefined || madeSinceRaised(row, made)))
    .flatMap((row): Array<FitSlice & { keyed: boolean }> => {
      const plan = parseRefundAllocationPlan(row.allocationPlan);
      // A superseded intent's row keeps no plan: whatever its charge gave back paid it.
      if (plan === null) return row.type === SUPERSEDED_REFUND_OPERATION_TYPE && row.paymentTransactionId === refund.paymentTransactionId ? [{ row, slice: null, sliceIndex: 0, keyed: false }] : [];
      const { senderKeyPrefix } = recoveryRowSlices(row);
      return plan.flatMap((slice, sliceIndex) =>
        sameCardDebt(slice, refund) ? [{ row, slice, sliceIndex, keyed: refund.sliceKey !== undefined && isRefundSliceKeyOfAnyGeneration(refund.sliceKey, senderKeyPrefix, slice) }] : [],
      );
    });
  const keyed = fits.filter((fit) => fit.keyed);
  return keyed.length > 0 ? keyed : fits;
}

/**
 * The row that may be sending this refund now, or about to close on it: one a worker holds, or one its door may still be
 * working, with a slice the refund could have been made for, no other refund marked on it, and this failure not recorded
 * there already. Whatever slice the amounts counted the refund on, nothing is decided over that row: closed on a refund that
 * has failed, it would leave its debt unpaid and nobody told.
 */
export function rowSendingRefund(payment: Payment, senderIds: readonly string[], refund: Debt & { id: string; sliceKey: string | undefined }): Row | null {
  return (
    slicesMadeFor(payment, senderIds, refund).find(
      ({ row, slice }) => isRowBeingWorked(row) && (slice?.madeRefundId ?? refund.id) === refund.id && !(slice?.failedRefundIds ?? []).includes(refund.id),
    )?.row ?? null
  );
}

/**
 * The unmarked slice on an open row that this refund was made for, where it can be only that one. That row owes the failure,
 * whichever row the amounts counted the refund on: moved to its next key now, the slice cannot be closed on the failed
 * refund by a door that sent it and has not finished. `paidBy`: the refund that pays the slice by its amount without this one,
 * so nothing is owed on it.
 */
export function openSliceMadeFor(
  /** As it stands now, this refund failed. */
  payment: Payment,
  senderIds: readonly string[],
  refund: Debt & { id: string; sliceKey: string | undefined },
): { row: Row; sliceIndex: number; paidBy: string | undefined } | null {
  const [fit, another] = slicesMadeFor(payment, senderIds, refund);
  if (!fit?.slice || another || !isOpen(fit.row) || fit.slice.madeRefundId !== undefined) return null;
  return { row: fit.row, sliceIndex: fit.sliceIndex, paidBy: refundBySlice(payment).get(at(fit.row.id, fit.sliceIndex)) };
}

/** A slice's debt: `paid` by another refund that counts, or owed already on a row of its own; `owed` by nothing here; or the marks do not say. */
type Standing = "paid" | "owed" | "unclear";

/** What `failedRefundDebtStillPaid` answers. */
export type DebtStanding = { stillPaid: "paid" | "unclear" | null; owedOn: string[]; failingToo: string[] };

/**
 * Whether the debt a failed refund was made for is still paid, or owed, without it, where no closed row is marked with that
 * refund and no Undo or part close has moved the debt (`whereMovedDebtIs` answers first).
 *
 * - `"paid"`: every slice it could have been made for is on an open row, which owes what is still owed on it by itself; or
 *   is marked with another refund that counts, or one that failed and is owed by the row raised for it.
 * - `"unclear"`: only the amounts say another refund paid it, or two debts could each have made it and one is not paid: an
 *   officer checks, nothing is sent.
 * - null: nothing else pays it, so its failure is owed.
 *
 * `owedOn`: with `"paid"`, the open rows that debt is on, which owe what is still owed of it. One of them may have been held for
 * a person because this refund counted (`tellOfHeldRows`). `failingToo`: the refunds that had paid it and fail in this delivery,
 * whose own failures owe it.
 */
export function failedRefundDebtStillPaid({
  payment,
  senderIds,
  refund,
  alsoFailing,
}: {
  /** As it stands now, this refund failed. */
  payment: Payment;
  /** The rows whose runner metadata the refund carries exactly. */
  senderIds: readonly string[];
  refund: Debt & { id: string; sliceKey: string | undefined; recordedAt: Date | null };
  /** The other refunds the same delivery reports failed: each marked one is owed by its own decision, not yet made. */
  alsoFailing: ReadonlySet<string>;
}): DebtStanding {
  const answer = (stillPaid: DebtStanding["stillPaid"], owedOn: Iterable<string> = [], failingToo: Iterable<string> = []): DebtStanding => ({ stillPaid, owedOn: [...owedOn], failingToo: [...failingToo] });
  const rows = payment.recoveryOperations;
  const fits = slicesMadeFor(payment, senderIds, refund);
  if (fits.length === 0) return answer(null);

  const now = refundBySlice(payment);
  /** What refunds pay on the closed rows, and what this one pays on each. A superseded charge's row can take several. */
  const closed = new Map(rows.filter((row) => !isOpen(row)).map((row) => [row.id, row]));
  const paidOnClosed = (of: Payment) => {
    let cents = 0;
    const byThis = new Map<string, number>();
    attributeRecordedRefunds(of, (each, operation, _sliceIndex, paid) => {
      if (!closed.has(operation.id)) return;
      cents += paid;
      if (paid > 0 && each.stripeRefundId === refund.id) byThis.set(operation.id, paid);
    });
    return { cents, byThis };
  };
  // It had counted on a row that closed on it. That debt is owed again, unless a refund that had paid nothing takes its place.
  const was = paidOnClosed(cardRefundPaymentBeforeFailure(payment, refund.id) as Payment);
  const counted = [...was.byThis].filter(([id]) => !recordedAfterClose(closed.get(id)!, refund.recordedAt)).reduce((cents, [, paid]) => cents + paid, 0);
  if (counted > 0) return answer(was.cents - paidOnClosed(payment).cents >= counted ? null : "unclear");

  const counts = new Set(payment.refunds.filter(isCountedCardRefund).map((each) => each.stripeRefundId));
  const owedOn = new Set<string>();
  const failingToo = new Set<string>();
  const standing = (row: Row, slice: RefundAllocationSlice | null, sliceIndex: number, through: readonly string[]): Standing => {
    const by = slice?.madeRefundId;
    if (by !== undefined && by !== refund.id) {
      if (counts.has(by)) return "paid";
      const raised = rows.find((each) => each.idempotencyKey === buildCardRefundFailedLaterRecoveryKey(by));
      if (raised && !through.includes(raised.id)) {
        const [owing] = parseRefundAllocationPlan(raised.allocationPlan) ?? [];
        return owing && standing(raised, owing, 0, [...through, raised.id]) === "paid" ? "paid" : "unclear";
      }
      if (!alsoFailing.has(by)) return "unclear";
      failingToo.add(by);
      return "paid";
    }
    if (isOpen(row)) {
      owedOn.add(row.id);
      return "paid";
    }
    return now.has(at(row.id, sliceIndex)) ? "unclear" : "owed";
  };
  const standings = new Set(fits.map(({ row, slice, sliceIndex }) => standing(row, slice, sliceIndex, [])));
  if (standings.size > 1 || standings.has("unclear")) return answer("unclear");
  return standings.has("paid") ? answer("paid", owedOn, failingToo) : answer(null);
}

/**
 * An open row's slice, once the refund marked on it, or made for it, has failed (`replanned`): the refund that then pays it by
 * its amount or its note, and when the app first recorded that one. It may already have been used, on a debt that closed on it
 * or by something sized since, which the caller asks (`moneySizedSince`). Null where the slice reads as owed, or where that
 * refund had counted on another open debt and no row owes more for it. `owedInstead`: the open rows that owe the amount in its
 * place, where that refund had counted on another open debt until now. `undecided`: refunds the same delivery reports failed, decided
 * after this one. They count as before, as if reported after it, so that each failure names the row it leaves owing. Not where
 * the one that would pay this slice is among them.
 */
export function refundTakingFreedSlice(
  payment: Payment,
  { failedRefundId, undecided = [], operationId, sliceIndex, replanned }: { failedRefundId: string; undecided?: readonly string[]; operationId: string; sliceIndex: number; replanned: readonly RefundAllocationSlice[] },
): { stripeRefundId: string; recordedAt: Date; owedInstead: ReturnType<typeof openRowsOwingMore> } | null {
  const recoveryOperations = payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan: replanned as unknown as Row["allocationPlan"] } : row));
  const after = undecided.reduce(cardRefundPaymentBeforeFailure, { ...payment, recoveryOperations });
  const takes = refundBySlice(after).get(at(operationId, sliceIndex));
  if (takes !== undefined && undecided.includes(takes)) return refundTakingFreedSlice(payment, { failedRefundId, operationId, sliceIndex, replanned });
  const refund = payment.refunds.find((each) => each.stripeRefundId === takes);
  if (takes === undefined || !refund) return null;
  let paidOther = false;
  const before = undecided.reduce(cardRefundPaymentBeforeFailure, cardRefundPaymentBeforeFailure(payment, failedRefundId));
  attributeRecordedRefunds(before, (each, operation, index) => {
    if (each.stripeRefundId === takes && isOpen(operation) && at(operation.id, index) !== at(operationId, sliceIndex)) paidOther = true;
  });
  const owedInstead = openRowsOwingMore(before, after);
  return paidOther && owedInstead.length === 0 ? null : { stripeRefundId: takes, recordedAt: refund.createdAt, owedInstead };
}

/**
 * Whether a refund of this charge and amount that still counts, made since one of these rows was raised, pays nothing the
 * app knows of. It may have paid the failed refund's debt, or have been for something else, so an officer checks. One an
 * officer said paid none of the debts here is not one of them. It can have paid this debt in two ways:
 *
 * - An officer made it in the dashboard after the failed one, having seen that one fail, or heard the member had no money.
 * - The debt closed on the app's own refund (`ours`), whose reply had been lost, and the officer had refunded it first. A row
 *   its door closed in the request that raised it (no `attempts`) lost no reply, so an equal refund made before is another
 *   door's. Where a dashboard refund failed, the runner finds the app's own in Stripe's list before it sends, and names it for
 *   the officer (`earlierKeyRefundsToHold`).
 */
export function equalRefundPaysNothingKnown(
  payment: Payment,
  { rowIds, debt, failedRefundId, ours, alsoFailing }: { rowIds: readonly string[]; debt: Debt; failedRefundId: string; ours: boolean; alsoFailing: ReadonlySet<string> },
): boolean {
  const failed = payment.refunds.find((each) => each.stripeRefundId === failedRefundId);
  const madeAfterFailed = (refund: Payment["refunds"][number]) => failed !== undefined && stripeMadeAt(refund) > stripeMadeAt(failed);
  const raised = payment.recoveryOperations.filter((row) => rowIds.includes(row.id));
  const placed = new Set([...refundBySlice(payment).values(), ...refundsPlacedByMarkOnly(payment.dashboardRefundAnswers ?? []), ...alsoFailing]);
  return payment.refunds.some(
    (refund) =>
      isCountedCardRefund(refund) &&
      !placed.has(refund.stripeRefundId) &&
      sameCardDebt(refund, debt) &&
      raised.some((row) => madeSinceRaised(row, refund) && (madeAfterFailed(refund) || (ours && row.attempts > 0))),
  );
}

/** Whether one of these rows was raised for the same debt, by its charge and amount: another refund that paid it failed first. */
export function raisedForSameDebt(rows: readonly Row[], raisedIds: readonly string[], debt: Debt): boolean {
  return rows.some((row) => raisedIds.includes(row.id) && (parseRefundAllocationPlan(row.allocationPlan) ?? []).some((slice) => sameCardDebt(slice, debt)));
}

/**
 * #5535: every row raised because a refund of one of these rows failed
 * (`madeByOperationId`), and every row raised for one of those in turn. One debt
 * can have two refunds in Stripe - the app's own, whose reply was lost, and a
 * dashboard refund that answered it. When the second fails, its debt moves to a
 * row of its own, and an officer may pay THAT row by bank before the first fails
 * too. The close is then on the raised row, not on the row that made the refund.
 * Where an Undo moved a maker's own debt is `movedDebt`'s to say, slice by slice:
 * a row an Undo raised names its maker too, but only for the version before this
 * one, and following it would hold another part of that maker's refund that fails.
 * No Undo moves a debt off a raised row: a failed-later row refuses it (`closedMatchUndo`).
 */
export function rowsRaisedFor(rows: ReadonlyArray<Row>, makerIds: ReadonlyArray<string | null>): string[] {
  const makers = new Set(makerIds);
  const raised = new Set<string>();
  for (let before = -1; before !== raised.size; ) {
    before = raised.size;
    for (const row of rows) {
      if (cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer") continue;
      const madeBy = (parseRefundAllocationPlan(row.allocationPlan) ?? []).flatMap((slice) => slice.madeByOperationId ?? []);
      if (madeBy.some((id) => makers.has(id) || raised.has(id))) raised.add(row.id);
    }
  }
  return [...raised];
}
