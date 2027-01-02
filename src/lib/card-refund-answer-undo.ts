/**
 * ALP-1203 (`INV-PAY-190`): WHETHER AN ANSWER THAT CUT A CARD REFUND CAN STILL BE UNDONE. Until the app has sent the rest it can, and the
 * slice is put back as it stood (`planWithoutRefund`). Once the rest has gone, or may have, it cannot: the whole amount owed again beside
 * it would pay the member twice. A slice the refund paid whole has no rest, so this says nothing of it: the match's own rules do
 * (`card-refund-closed-match-undo.ts`). Pure: `listed` was read from Stripe before the locks.
 */
import type { PaymentRecoveryOperation } from "@prisma/client";

import type { ListedRefund } from "@/lib/card-refund-answer-plan";
import { madeUnderFormerRequest } from "@/lib/card-refund-earlier-key-refund";
import { closedMarkerOf } from "@/lib/card-refund-hold-refunds";
import { otherPiecesOfCut, requestOfSlice, slicesPaidBy, type CutRow } from "@/lib/card-refund-part-repaid";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { type ClubFormat } from "@/lib/club-format";
import { isOpenCardRefundOperationStatus } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted, isUntouchedPrePersistedRow } from "@/lib/payment-recovery-constants";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { isUnmadeSlice, parseRefundAllocationPlan, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { formatCents } from "@/lib/utils";

const alreadyGone = (cents: number, format: ClubFormat) => `${formatCents(cents, format)} has already gone back to the card, so this answer cannot be undone.`;
export const CLOSED_ANOTHER_WAY = "An officer has closed the rest of this card refund, so this answer cannot be undone. If it is wrong about another card refund, undo it from that one. If this Stripe refund did not pay this one, tell whoever looks after the site.";
/** The answer paid nothing that can be given back: all it still stands for is on a card refund an officer has closed. */
export const ONLY_A_CLOSED_ONE_KEEPS_IT = "An officer has closed another card refund on this booking, and this Stripe refund is recorded as paying part of that one. Nothing else is recorded as paid by it, so there is nothing to undo here. If that record is wrong, tell whoever looks after the site.";
const RESULT_UNKNOWN = "The app has asked Stripe to send the rest of this card refund and does not yet know whether it did, so this answer cannot be undone now. Wait for the next try, then refresh the list.";
const REST_UNREADABLE = "Stripe's refunds on this card could not be read just now, so the app cannot check that the rest of this card refund was not sent. Try again in a few minutes.";

type AnsweredRow = CutRow & Pick<PaymentRecoveryOperation, "status" | "attempts" | "lastError" | "allocationPlan">;

/**
 * What the row alone says of it: why this row's part of the answer cannot be undone, or null. `askStripe` is what of the rest an earlier
 * try may have sent, which only Stripe can say. `madeByHand`: the refunds an answer was ever about
 * (`refundsMadeByHand`), one that failed since too.
 */
export function restByItsRow(row: AnsweredRow, stripeRefundId: string, { madeByHand, format }: { madeByHand: ReadonlySet<string>; format: ClubFormat }): { refusal: string | null; askStripe: RefundAllocationSlice[] } {
  const says = (refusal: string | null) => ({ refusal, askStripe: [] });
  const rest = otherPiecesOfCut(row.allocationPlan, stripeRefundId).filter((slice) => !slice.owedAgain && !(slice.madeRefundId && madeByHand.has(slice.madeRefundId)));
  if (rest.length === 0) return says(null);
  const sent = rest.filter((slice) => slice.madeRefundId);
  if (!isOpenCardRefundOperationStatus(row.status)) return says(sent.length < rest.length && closedMarkerOf(row.lastError) ? CLOSED_ANOTHER_WAY : alreadyGone(refundSliceCents(rest), format));
  if (sent.length > 0) return says(alreadyGone(refundSliceCents(sent), format));
  if (isUntouchedPrePersistedRow(row)) return says(null);
  if (!isPaymentRecoveryOperationExhausted(row)) return says(RESULT_UNKNOWN); // another try is coming, and will say
  // Stopped, so no try is coming: an earlier one may have asked, its reply lost.
  return { refusal: null, askStripe: rest };
}

/**
 * ALP-1347: whether an officer has closed the rest of this row by bank since, counting the refund as paying its part (`leaveToWarnedRefunds`).
 * Its mark stays, or the member would be owed what that close says they have had; what the answer paid elsewhere can still be undone. The
 * part may be a piece of a slice, or a whole one beside another that neither was made nor is owed again, as the bank paid it. A match the app
 * made by itself of this very row is a whole slice too, and can be undone after the row closed (#5535).
 */
export function keepsItsMark(
  row: AnsweredRow,
  { stripeRefundId, source, paymentRecoveryOperationId }: { stripeRefundId: string; source: string; paymentRecoveryOperationId: string | null },
  options: { madeByHand: ReadonlySet<string>; format: ClubFormat },
): boolean {
  if (restByItsRow(row, stripeRefundId, options).refusal === CLOSED_ANOTHER_WAY) return true;
  if (isOpenCardRefundOperationStatus(row.status) || !closedMarkerOf(row.lastError) || (source === "automatic" && paymentRecoveryOperationId === row.id)) return false;
  return slicesPaidBy(row.allocationPlan, stripeRefundId).length > 0 && (parseRefundAllocationPlan(row.allocationPlan) ?? []).some(isUnmadeSlice);
}

/** Why this row's part of the answer cannot be undone, or null. */
export function restNotUndoable(
  row: AnsweredRow,
  stripeRefundId: string,
  { madeByHand, listed, format }: { madeByHand: ReadonlySet<string>; listed: readonly ListedRefund[] | null; format: ClubFormat },
): string | null {
  const { refusal, askStripe } = restByItsRow(row, stripeRefundId, { madeByHand, format });
  if (refusal !== null || askStripe.length === 0) return refusal;
  if (listed === null) return REST_UNREADABLE;
  const prefix = cardRefundOperationStripeKeyPrefix(row);
  const made = askStripe.filter((slice) =>
    listed.some((refund) =>
      refund.paymentTransactionId === slice.paymentTransactionId && isRecordedRefundStatus(refund.status ?? "unknown") && !madeByHand.has(refund.id) &&
      madeUnderFormerRequest(row, requestOfSlice(prefix, slice), refund)));
  return made.length > 0 ? alreadyGone(refundSliceCents(made), format) : null;
}
