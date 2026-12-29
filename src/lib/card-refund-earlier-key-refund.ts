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
import { refundIdsMarkedOnRows, slicesCountedAtClose } from "@/lib/card-refund-marks";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { cardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import {
  attributeRecordedRefunds,
  carriesCardRefundOperationMetadata,
  isOpenCardRefundOperationStatus,
  isOwnUnstampedCardRefund,
  parseRefundAllocationPlan,
  recordedAfterClose,
  type CardRefundAttributionRow,
} from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, isRefundSliceKeyOfAnyGeneration } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import type { FormerRefundRequest } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan, REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

export type CardRefundSenderRow = Pick<PaymentRecoveryOperation, "id" | "type" | "idempotencyKey" | "stripeKeyPrefix" | "bookingId" | "allocationPlan">;

/**
 * The rows a slice's debt has been sent by, each with the slice it was sent as,
 * and the failed refunds that moved it without proof of which row's debt they paid.
 */
type SentSlice = { row: CardRefundSenderRow; slice: RefundAllocationSlice };
type DebtSenders = { sent: readonly SentSlice[]; unproved: string[] };

const sliceKeyOf = (refund: Pick<Stripe.Refund, "metadata"> | undefined) => refund?.metadata?.[REFUND_SLICE_KEY_METADATA];

/** Not the app's: no app door's metadata (`cardRefundDoorOf`), and no slice key, which only the app stamps. */
export const madeOutsideApp = (refund: Pick<Stripe.Refund, "metadata">) => sliceKeyOf(refund) === undefined && cardRefundDoorOf(refund.metadata) === "outside-app";

const buildsKey = ({ row, slice }: SentSlice, key: string) => isRefundSliceKeyOfAnyGeneration(key, cardRefundOperationStripeKeyPrefix(row), slice);

const rowMarks = (row: CardRefundSenderRow) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan));

const unpaidOnCharge = (row: CardRefundSenderRow, paymentTransactionId: string) =>
  (parseRefundAllocationPlan(row.allocationPlan) ?? []).filter((each) => each.paymentTransactionId === paymentTransactionId && !each.madeRefundId);

/**
 * The rows this slice's debt has been sent by: its own, the row whose refund's
 * failure raised it, that row's own maker, and so on back. The recorded maker
 * (`madeByOperationId`) can be a guess where two rows send the same metadata
 * (`madeByRow`), and an open row can have been re-planned for another row's
 * refund, so the failed refund itself is asked first: the row marked with it, or
 * whose slice key it carries. Failing both, a refund the app did not make can
 * only have answered the debt it moved (INV-PAY-176); one it did make, or one
 * Stripe does not list, proves nothing.
 *
 * A row that owes a debt AGAIN (`cardRefundStillOwedSource`) was raised by an
 * officer's Undo or a part "Paid another way" close, not by a failure, so its
 * debt was also sent by the row it came off (`carriedFrom`). An Undo moves the
 * slice whole. A part close leaves a rest of other cents, so there the row's own
 * unpaid slices on the charge are what it sent.
 */
function rowsThatSentSlice(
  operationId: string,
  slice: RefundAllocationSlice,
  rows: ReadonlyMap<string, CardRefundSenderRow>,
  carriedFrom: ReadonlyMap<string, string>,
  listed: ReadonlyMap<string, Stripe.Refund>,
): DebtSenders {
  const makersOf = (refundId: string, slice: RefundAllocationSlice) =>
    [...rows.values()].filter((row) => {
      const key = sliceKeyOf(listed.get(refundId));
      return rowMarks(row).includes(refundId) || (key !== undefined && buildsKey({ row, slice }, key));
    });
  const provedOutsideApp = (refundId: string) => {
    const refund = listed.get(refundId);
    return refund !== undefined && madeOutsideApp(refund);
  };
  const senders: SentSlice[] = [];
  const replannedFor: { refundId: string; slice: RefundAllocationSlice }[] = [];
  const unproved: string[] = [];
  const next = [{ row: rows.get(operationId), slice }];
  while (next.length > 0) {
    const { row, slice } = next.pop() ?? {};
    if (!row || !slice || senders.some((sender) => sender.row === row && sender.slice.amountCents === slice.amountCents)) continue;
    senders.push({ row, slice });
    const onCharge = (parseRefundAllocationPlan(row.allocationPlan) ?? []).filter((each) => each.paymentTransactionId === slice.paymentTransactionId);
    const sent = onCharge.find((each) => each.amountCents === slice.amountCents);
    replannedFor.push(...(sent?.failedRefundIds ?? []).map((refundId) => ({ refundId, slice })));
    const cameOff = rows.get(carriedFrom.get(row.idempotencyKey) ?? "");
    if (cameOff) {
      const undone = cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer";
      next.push(...(undone ? [slice] : unpaidOnCharge(cameOff, slice.paymentTransactionId)).map((each) => ({ row: cameOff, slice: each })));
    }
    const raisedFor = cardRefundFailedLaterRefundId(row.idempotencyKey);
    if (!raisedFor) continue;
    const makers = makersOf(raisedFor, slice);
    if (makers.length === 0) {
      if (!provedOutsideApp(raisedFor)) unproved.push(raisedFor);
      if (sent?.madeByOperationId) makers.push(...[rows.get(sent.madeByOperationId)].filter((maker) => maker !== undefined));
    }
    next.push(...makers.map((maker) => ({ row: maker, slice })));
  }
  for (const { refundId, slice } of replannedFor) {
    const makers = makersOf(refundId, slice);
    if (!(makers.length === 0 ? provedOutsideApp(refundId) : makers.some((maker) => senders.some(({ row }) => row === maker)))) unproved.push(refundId);
  }
  return { sent: senders, unproved };
}

/**
 * ALP-1203 (`INV-PAY-190`): whether the app made this refund by a request the row sent before its slice was cut: under that request's
 * key, or with the row's own metadata, no slice key and exactly those cents. It paid the whole debt, so the rest is not owed.
 */
export const madeUnderFormerRequest = (row: CardRefundSenderRow, former: FormerRefundRequest, refund: Pick<Stripe.Refund, "metadata" | "amount">): boolean => {
  const key = sliceKeyOf(refund);
  return key === undefined ? refund.amount === former.amountCents && isOwnUnstampedCardRefund(row, refund.metadata) : key === former.stripeKey || buildsKey({ row, slice: former }, key);
};

/**
 * The refunds on one charge that hold this row: each counted refund that may
 * have paid an unmade slice of the plan before the debt moved to its present
 * key. For each such slice:
 *
 * - one made under any key, of any generation, of the row or a row before it
 *   (`rowsThatSentSlice`), one or several, marked on a slice or not;
 * - one of the cents it was sent as that carries no slice key and exactly the metadata
 *   a row before it sends (`isOwnUnstampedCardRefund`), marked on no slice;
 * - and, where a move of the debt is not proved, one of the slice's cents marked
 *   on no slice whose key no known row explains. A row explains a key it builds
 *   unless it may itself have made the refund that moved the debt: then its debt
 *   may be this one;
 * - and one made under a request the slice was cut from (`cutFrom`, ALP-1203): the whole amount, sent before an officer
 *   recorded that a hand-made refund had paid part of it (`madeUnderFormerRequest`).
 */
export function earlierKeyRefundsToHold({
  operationId,
  plan,
  paymentTransactionId,
  rows,
  carriedFrom,
  listed,
  counted,
}: {
  operationId: string;
  /** The row's plan, with the refunds found under its present keys marked. */
  plan: readonly RefundAllocationSlice[];
  paymentTransactionId: string;
  /** Every card refund row of the payment. */
  rows: readonly CardRefundSenderRow[];
  /** For each of them that owes a debt again, by its key, the row the debt came off (`readCardRefundCarriedFrom`). */
  carriedFrom: ReadonlyMap<string, string>;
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
  const marked = refundIdsMarkedOnRows(rows);
  const listedById = new Map(listed.map((refund) => [refund.id, refund]));
  const hold = new Set<string>();
  const itself = byId.get(operationId);
  for (const slice of unmade) {
    const senders = rowsThatSentSlice(operationId, slice, byId, carriedFrom, listedById);
    // The row itself sent the slice before only once a failure moved it on.
    const earlier = senders.sent.filter(({ row }) => row.id !== operationId || (slice.failedRefundIds?.length ?? 0) > 0);
    const mayHaveMoved = (row: CardRefundSenderRow) =>
      senders.unproved.some((refundId) => {
        const failed = listedById.get(refundId);
        return failed === undefined || carriesCardRefundOperationMetadata(row, failed.metadata);
      });
    for (const refund of candidates) {
      const key = sliceKeyOf(refund);
      if (itself && (slice.cutFrom ?? []).some((former) => madeUnderFormerRequest(itself, former, refund) && (key !== undefined || !marked.has(refund.id)))) {
        hold.add(refund.id);
        continue;
      }
      if (key !== undefined && senders.sent.some((sender) => buildsKey(sender, key))) {
        hold.add(refund.id);
        continue;
      }
      if (marked.has(refund.id)) continue;
      if (key === undefined) {
        if (earlier.some(({ row, slice: sent }) => refund.amount === sent.amountCents && isOwnUnstampedCardRefund(row, refund.metadata))) hold.add(refund.id);
      } else if (refund.amount === slice.amountCents && senders.unproved.length > 0) {
        const builders = rows.filter((row) => buildsKey({ row, slice }, key));
        if (builders.length === 0 || builders.some(mayHaveMoved)) hold.add(refund.id);
      }
    }
  }
  return [...hold];
}

/**
 * Whether marking this row's slice with a refund made under its own present key
 * would use money another debt has already used: another row's slice is marked
 * with it, a bank payment's close names it (`countedAtClose`), or a closed row
 * counted it when it closed and nothing else recorded fills that row. An older release's "Nothing left owed" closed a row on such a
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
  if (refundIdsMarkedOnRows(others).has(refundId)) return true;
  // A bank payment closed that row for less by this refund, and says so (`planAtBankClose`); any other close is worked out below.
  if (others.some((row) => slicesCountedAtClose(row, refundId).length > 0)) return true;
  const withPlan = (allocationPlan: readonly RefundAllocationSlice[]): CardRefundAttributionRow => ({
    ...payment,
    recoveryOperations: payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan } : row)),
  });
  const countedOnClosed = new Map<string, number>();
  attributeRecordedRefunds(withPlan(plan), (refund, row, _sliceIndex, cents) => {
    if (row.id === operationId || isOpenCardRefundOperationStatus(row.status)) return;
    if (recordedAfterClose(row, refund.createdAt)) return;
    countedOnClosed.set(row.id, (countedOnClosed.get(row.id) ?? 0) + cents);
  });
  const filledAfter = new Map<string, number>();
  attributeRecordedRefunds(withPlan(markedPlan), (_refund, row, _sliceIndex, cents) => {
    filledAfter.set(row.id, (filledAfter.get(row.id) ?? 0) + cents);
  });
  return [...countedOnClosed].some(([rowId, cents]) => (filledAfter.get(rowId) ?? 0) < cents);
}
