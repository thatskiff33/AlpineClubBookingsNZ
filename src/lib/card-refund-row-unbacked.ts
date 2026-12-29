/**
 * ALP-1200 (`INV-PAY-118`): WHAT OF A CARD REFUND ROW NOTHING STANDS BEHIND, so that a refund appeal counts a closed row
 * only for what went back. SUCCEEDED says a row has nothing more to send, which is not the same as paid: a row can close
 * because the payment had nothing left to give, or on a refund that Stripe then failed.
 *
 * What the records show missing is counted, never what they merely do not say. A row closed before slices were marked,
 * or with an incomplete history, keeps its whole amount: telling a member that money they have was not refunded is as
 * wrong as the opposite. So a closed row loses only:
 *
 * - on a close that says it sent nothing itself ("Nothing left owed", and a developer's repair B), each slice no
 *   standing refund fills. Those two doors close on refunds alone, so with none behind it the slice was not paid;
 * - on any other close, a slice whose own refund is recorded as failed and is owed on no other row: the one it is marked
 *   with, or one of exactly its charge and amount made in its time (a failure recorded before #4104 raised no debt);
 * - on a row whose stored plan is smaller than its amount, the difference (a plan made late, once other refunds had used
 *   up the payment);
 * - on a row with no plan at all, only what the payment's own refunded total proves was never sent. STATED LIMIT: where
 *   that total holds money no refund record explains, or an unrelated refund was made in the row's own time, the row
 *   keeps that much of its amount.
 *
 * A standing refund of exactly the missing amount that nothing else has used, made since the debt was raised, pays it, as
 * the owed figure's own attribution reads one (`attributeRecordedRefunds`). STATED LIMIT, that attribution's too: an
 * unrelated refund of exactly that amount on that charge (on any charge, for a row with no plan) cannot be told apart
 * from it, and of two equal unmarked debts on one charge the total is right though which of them was paid may not be.
 *
 * NOT READ HERE: a group organiser's card row (`isOrganiserChildRefundKey`). Its refund is one on the combined payment
 * and names no transaction on this one, so nothing here could find it. It is closed only by its executor or by a bank
 * payment of the whole amount, both really paid, and a refund that fails later reopens it: it counts whole. Nor a row
 * closed as "Paid another way", whose own record says what was paid. Pure: no read, no write.
 */
import { closedMarkerOf } from "@/lib/card-refund-hold-refunds";
import { refundsPlacedByMarkOnly } from "@/lib/card-refund-live-answers";
import { DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import {
  attributeRecordedRefunds,
  cardRefundRowFailedRefundIds,
  isCountedCardRefund,
  isOpenCardRefundOperationStatus,
  madeSince,
  operationWindowTakes,
  parseRefundAllocationPlan,
  sliceTakes,
  unsentSliceCents,
  type CardRefundOperationRow,
  type CardRefundOwedPaymentRow,
  type RecordedCardRefundRow,
} from "@/lib/open-card-refund-owed";
import { isOrganiserChildRefundKey } from "@/lib/payment-recovery-keys";
import { isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

/** One row to read, with what is already known to account for part of it. */
export interface CardRefundRowToBack {
  row: CardRefundOperationRow & { lastError: string | null };
  /** When its debt was first asked of Stripe, where that was before the row was written. */
  askedAt: Date;
  /** Refunds Stripe made of it before the row was written: of its own slices, and of what its plan leaves out. */
  within: readonly RecordedCardRefundRow[];
  short: readonly RecordedCardRefundRow[];
  /** What moved to rows of their own, and is counted there: refunds that failed later, and debts carried off it. */
  movedCents: number;
}

/** What nothing stands behind (`unbackedCents`), and what the row is still taken to have paid with no refund to show for it. */
export interface CardRefundRowBacking {
  unbackedCents: number;
  presumedCents: number;
}

/** The two closes that send nothing: what paid the row is refunds already recorded, or nothing. */
const CLOSED_SENDING_NOTHING: ReadonlySet<string | null> = new Set([NOTHING_LEFT_OWED_MARKER, DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER]);

const sumOf = (refunds: readonly RecordedCardRefundRow[]) => refunds.reduce((sum, refund) => sum + refund.amountCents, 0);

/** The first refund of a pool that fits, taken out of it: each stands behind one debt only. */
function takeFrom(pool: RecordedCardRefundRow[], fits: (refund: RecordedCardRefundRow) => boolean): RecordedCardRefundRow | null {
  const index = pool.findIndex(fits);
  return index < 0 ? null : (pool.splice(index, 1)[0] ?? null);
}

/** Each row's backing, by row id. The rows share the payment's refunds, newest first, as the attribution does. */
export function backingOfCardRefundRows(
  payment: CardRefundOwedPaymentRow,
  rows: readonly CardRefundRowToBack[],
  /** Refunds a row's attribution or an approval has already counted. */
  usedRefundIds: ReadonlySet<string>,
): Map<string, CardRefundRowBacking> {
  const madeCents = new Map<string, number>();
  const { operations } = attributeRecordedRefunds(payment, (_refund, { id }, _slice, cents) => madeCents.set(id, (madeCents.get(id) ?? 0) + cents));
  const slicesOf = new Map(operations.map(({ operation, slices }) => [operation.id, slices]));
  const placedByMarkOnly = refundsPlacedByMarkOnly(payment.dashboardRefundAnswers);
  const spare = payment.refunds.filter((refund) => isCountedCardRefund(refund) && !usedRefundIds.has(refund.stripeRefundId) && !placedByMarkOnly.has(refund.stripeRefundId));
  // A failed refund some row is sent again for is that row's to owe; one a slice is marked with is that slice's.
  const owedOnARow = new Set(payment.recoveryOperations.flatMap(cardRefundRowFailedRefundIds));
  const marked = new Set(operations.flatMap(({ slices }) => slices.flatMap((slice) => slice.madeRefundId ?? [])));
  const failed = payment.refunds.filter((refund) => isRefusedRefundStatus(refund.status) && !owedOnARow.has(refund.stripeRefundId));
  const failedUnmarked = failed.filter((refund) => !marked.has(refund.stripeRefundId));
  // Money the payment says went back that no standing refund record explains.
  let unexplainedCents = Math.max(0, (payment.refundedAmountCents ?? 0) - sumOf(payment.refunds.filter(isCountedCardRefund)));

  const backing = new Map<string, CardRefundRowBacking>();
  for (const { row, askedAt, within, short, movedCents } of [...rows].sort((left, right) => compareCardRefundOperations(right.row, left.row))) {
    const isClosed = !isOpenCardRefundOperationStatus(row.status);
    const restCents = Math.max(0, row.amountCents - (madeCents.get(row.id) ?? 0) - sumOf(within) - sumOf(short) - movedCents);
    const plan = parseRefundAllocationPlan(row.allocationPlan);
    const sentNothing = CLOSED_SENDING_NOTHING.has(closedMarkerOf(row.lastError));
    let missingCents = 0;
    if (restCents > 0 && !isOrganiserChildRefundKey(row.idempotencyKey)) {
      if (isClosed && (plan || sentNothing)) {
        const madeBefore = [...within];
        for (const slice of slicesOf.get(row.id) ?? []) {
          // A row with no plan has one slice, of no charge: what is left of the row, whichever charge gave it back.
          const unsentCents = plan ? unsentSliceCents(slice) : restCents;
          const isItsOwn = (refund: RecordedCardRefundRow) =>
            sameCardDebt(refund, { paymentTransactionId: slice.paymentTransactionId || refund.paymentTransactionId, amountCents: unsentCents });
          // One whose debt moved to a row of its own (#5535) is read there.
          if (unsentCents <= 0 || slice.owedAgain || (plan && takeFrom(madeBefore, isItsOwn))) continue;
          const isMissing = sentNothing || (slice.madeRefundId
            ? failed.some((refund) => refund.stripeRefundId === slice.madeRefundId)
            : takeFrom(failedUnmarked, (refund) => sliceTakes(slice, refund, refund.amountCents) && operationWindowTakes({ ...row, createdAt: askedAt }, refund)) !== null);
          if (isMissing && !takeFrom(spare, (refund) => isItsOwn(refund) && madeSince(row.createdAt, refund))) missingCents += unsentCents;
        }
      } else if (isClosed) {
        missingCents = restCents;
        while (missingCents > 0) {
          const refund = takeFrom(spare, (each) => operationWindowTakes(row, each));
          if (!refund) break;
          missingCents = Math.max(0, missingCents - refund.amountCents);
        }
        const unsaidCents = Math.min(missingCents, unexplainedCents);
        unexplainedCents -= unsaidCents;
        missingCents -= unsaidCents;
      }
      const unplannedCents = plan ? row.amountCents - plan.reduce((sum, slice) => sum + slice.amountCents, 0) - sumOf(short) : 0;
      if (unplannedCents > 0 && !takeFrom(spare, (refund) => refund.amountCents === unplannedCents && madeSince(row.createdAt, refund))) missingCents += unplannedCents;
    }
    const unbackedCents = Math.min(restCents, missingCents);
    backing.set(row.id, { unbackedCents, presumedCents: isClosed ? restCents - unbackedCents : 0 });
  }
  return backing;
}
