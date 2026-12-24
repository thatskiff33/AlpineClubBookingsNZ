/**
 * The app's own refunds that may already have paid the debt a card refund row
 * is about to send (#5535, INV-PAY-147). A refund Stripe made whose reply was
 * lost is found by its slice key before the slice is sent again. But when
 * another refund answers the debt meanwhile and fails later, the debt moves to a
 * new key: the next generation on an open row, or a row of its own
 * (`madeByOperationId`) after a closed one. The preflight's search by the
 * slice's present key then misses the refund already made, and the member would
 * be paid twice.
 *
 * NEVER TAKEN, ONLY HELD. Such a refund counted as money sent back from the
 * moment the app recorded it, so a cancellation, a price change or another
 * row's close may already have used it, and nothing records every such use.
 * Taking it here as well could leave the member short with nothing owed, so
 * each one found holds the row for an officer.
 *
 * Pure: the preflight reads the rows and the ledger under the Payment row lock.
 */
import type { PaymentRecoveryOperation } from "@prisma/client";
import type Stripe from "stripe";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import {
  attributeRecordedRefunds,
  carriesCardRefundOperationMetadata,
  isOpenCardRefundOperationStatus,
  isOwnUnstampedCardRefund,
  parseRefundAllocationPlan,
  type CardRefundAttributionRow,
} from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

export type CardRefundSenderRow = Pick<PaymentRecoveryOperation, "id" | "type" | "idempotencyKey" | "stripeKeyPrefix" | "bookingId" | "allocationPlan">;

/**
 * The rows a slice's debt has been sent by, and the failed refunds that moved it
 * without proof of which row's debt they paid.
 */
type DebtSenders = { rows: ReadonlySet<CardRefundSenderRow>; unproved: string[] };

const sliceKeyOf = (refund: Stripe.Refund | undefined) => refund?.metadata?.[REFUND_SLICE_KEY_METADATA];

/** Not the app's: no app door's metadata (`cardRefundDoorOf`), and no slice key, which only the app stamps. */
export const madeOutsideApp = (refund: Stripe.Refund) => sliceKeyOf(refund) === undefined && cardRefundDoorOf(refund.metadata) === "outside-app";

const rowMarks = (row: CardRefundSenderRow) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan));

/**
 * The rows this slice's debt has been sent by: its own, the row whose refund's
 * failure raised it, that row's own maker, and so on back. The recorded maker
 * (`madeByOperationId`) can be a guess where two rows send the same metadata
 * (`madeByRow`), and an open row can have been re-planned for another row's
 * refund, so the failed refund itself is asked first: the row marked with it, or
 * whose slice key it carries. Failing both, a refund the app did not make can
 * only have answered the debt it moved (INV-PAY-176); one it did make, or one
 * Stripe does not list, proves nothing.
 */
function rowsThatSentSlice(
  operationId: string,
  slice: RefundAllocationSlice,
  rows: ReadonlyMap<string, CardRefundSenderRow>,
  listed: ReadonlyMap<string, Stripe.Refund>,
): DebtSenders {
  const makersOf = (refundId: string) =>
    [...rows.values()].filter((row) => {
      const key = sliceKeyOf(listed.get(refundId));
      return rowMarks(row).includes(refundId) || (key !== undefined && isRefundSliceKeyOfAnyGeneration(key, cardRefundOperationStripeKeyPrefix(row), slice));
    });
  const provedOutsideApp = (refundId: string) => {
    const refund = listed.get(refundId);
    return refund !== undefined && madeOutsideApp(refund);
  };
  const senders = new Set<CardRefundSenderRow>();
  const replannedFor: string[] = [];
  const unproved: string[] = [];
  const next = [rows.get(operationId)];
  while (next.length > 0) {
    const row = next.pop();
    if (!row || senders.has(row)) continue;
    senders.add(row);
    const sent = parseRefundAllocationPlan(row.allocationPlan)?.find(
      (each) => each.paymentTransactionId === slice.paymentTransactionId && each.amountCents === slice.amountCents,
    );
    replannedFor.push(...(sent?.failedRefundIds ?? []));
    const raisedFor = cardRefundFailedLaterRefundId(row.idempotencyKey);
    if (!raisedFor) continue;
    const makers = makersOf(raisedFor);
    if (makers.length === 0) {
      if (!provedOutsideApp(raisedFor)) unproved.push(raisedFor);
      if (sent?.madeByOperationId) makers.push(...[rows.get(sent.madeByOperationId)].filter((maker) => maker !== undefined));
    }
    next.push(...makers);
  }
  for (const refundId of replannedFor) {
    const makers = makersOf(refundId);
    if (!(makers.length === 0 ? provedOutsideApp(refundId) : makers.some((maker) => senders.has(maker)))) unproved.push(refundId);
  }
  return { rows: senders, unproved };
}

/**
 * The refunds on one charge that hold this row: each counted refund that may
 * have paid an unmade slice of the plan before the debt moved to its present
 * key. For each such slice:
 *
 * - one made under any key, of any generation, of the row or a row before it
 *   (`rowsThatSentSlice`), one or several, marked on a slice or not;
 * - one of the slice's cents that carries no slice key and exactly the metadata
 *   a row before it sends (`isOwnUnstampedCardRefund`), marked on no slice;
 * - and, where a move of the debt is not proved, one of the slice's cents marked
 *   on no slice whose key no known row explains. A row explains a key it builds
 *   unless it may itself have made the refund that moved the debt: then its debt
 *   may be this one.
 */
export function earlierKeyRefundsToHold({
  operationId,
  plan,
  paymentTransactionId,
  rows,
  listed,
  counted,
}: {
  operationId: string;
  /** The row's plan, with the refunds found under its present keys marked. */
  plan: readonly RefundAllocationSlice[];
  paymentTransactionId: string;
  /** Every card refund row of the payment. */
  rows: readonly CardRefundSenderRow[];
  /** Every refund Stripe lists on this charge, failed ones too. */
  listed: readonly Stripe.Refund[];
  /** Those of them that count as made, by Stripe's list and the app's ledger. */
  counted: readonly Stripe.Refund[];
}): string[] {
  const onThisPlan = new Set(madeRefundIdsOfPlan(plan));
  const candidates = counted.filter((refund) => !onThisPlan.has(refund.id));
  const unmade = plan.filter((slice) => !slice.madeRefundId && slice.paymentTransactionId === paymentTransactionId);
  if (candidates.length === 0 || unmade.length === 0) return [];

  const byId = new Map(rows.map((row) => [row.id, row]));
  const marked = new Set(rows.flatMap(rowMarks));
  const listedById = new Map(listed.map((refund) => [refund.id, refund]));
  const hold = new Set<string>();
  for (const slice of unmade) {
    const senders = rowsThatSentSlice(operationId, slice, byId, listedById);
    // The row itself sent the slice before only once a failure moved it on.
    const earlier = [...senders.rows].filter((row) => row.id !== operationId || (slice.failedRefundIds?.length ?? 0) > 0);
    const buildsKey = (row: CardRefundSenderRow, key: string) => isRefundSliceKeyOfAnyGeneration(key, cardRefundOperationStripeKeyPrefix(row), slice);
    const mayHaveMoved = (row: CardRefundSenderRow) =>
      senders.unproved.some((refundId) => {
        const failed = listedById.get(refundId);
        return failed === undefined || carriesCardRefundOperationMetadata(row, failed.metadata);
      });
    for (const refund of candidates) {
      const key = sliceKeyOf(refund);
      if (key !== undefined && [...senders.rows].some((row) => buildsKey(row, key))) {
        hold.add(refund.id);
        continue;
      }
      if (refund.amount !== slice.amountCents || marked.has(refund.id)) continue;
      if (key === undefined) {
        if (earlier.some((row) => isOwnUnstampedCardRefund(row, refund.metadata))) hold.add(refund.id);
      } else if (senders.unproved.length > 0) {
        const builders = rows.filter((row) => buildsKey(row, key));
        if (builders.length === 0 || builders.some(mayHaveMoved)) hold.add(refund.id);
      }
    }
  }
  return [...hold];
}

/**
 * Whether marking this row's slice with a refund made under its own present key
 * would use money another debt has already used: another row's slice is marked
 * with it, or a closed row counted it when it closed and nothing else recorded
 * fills that row. An older release's "Nothing left owed" closed a row on such a
 * refund and marked nothing. An OPEN row the attribution gives it to is not
 * asked: that row still owes, and the refund's own key says whose it is.
 */
export function refundSpentOnAnotherRow({
  payment,
  operationId,
  plan,
  markedPlan,
  refundId,
}: {
  payment: CardRefundAttributionRow;
  operationId: string;
  /** This row's plan as stored, and as it would be with the mark. */
  plan: readonly RefundAllocationSlice[];
  markedPlan: readonly RefundAllocationSlice[];
  refundId: string;
}): boolean {
  const others = payment.recoveryOperations.filter((row) => row.id !== operationId);
  if (others.some((row) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan)).includes(refundId))) return true;
  const withPlan = (allocationPlan: readonly RefundAllocationSlice[]): CardRefundAttributionRow => ({
    ...payment,
    recoveryOperations: payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan } : row)),
  });
  const countedAtClose = new Map<string, number>();
  attributeRecordedRefunds(withPlan(plan), (refund, row, _sliceIndex, cents) => {
    if (row.id === operationId || isOpenCardRefundOperationStatus(row.status)) return;
    if (row.succeededAt !== null && refund.createdAt.getTime() > row.succeededAt.getTime()) return;
    countedAtClose.set(row.id, (countedAtClose.get(row.id) ?? 0) + cents);
  });
  const filledAfter = new Map<string, number>();
  attributeRecordedRefunds(withPlan(markedPlan), (_refund, row, _sliceIndex, cents) => {
    filledAfter.set(row.id, (filledAfter.get(row.id) ?? 0) + cents);
  });
  return [...countedAtClose].some(([rowId, cents]) => (filledAfter.get(rowId) ?? 0) < cents);
}
