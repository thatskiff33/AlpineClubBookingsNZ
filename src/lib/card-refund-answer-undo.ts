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
import { otherPiecesOfCut, requestOfSlice, type CutRow } from "@/lib/card-refund-part-repaid";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { type ClubFormat } from "@/lib/club-format";
import { isOpenCardRefundOperationStatus } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted, isPaymentRecoveryOperationNotTried } from "@/lib/payment-recovery-constants";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { formatCents } from "@/lib/utils";

const alreadyGone = (cents: number, format: ClubFormat) => `${formatCents(cents, format)} has already gone back to the card, so this answer cannot be undone.`;
const CLOSED_ANOTHER_WAY = "An officer has closed the rest of this card refund, so this answer cannot be undone.";
const RESULT_UNKNOWN = "The app has asked Stripe to send the rest of this card refund and does not yet know whether it did, so this answer cannot be undone now. Wait for the next try, then refresh the list.";
const REST_UNREADABLE = "Stripe's refunds on this card could not be read just now, so the app cannot check that the rest of this card refund was not sent. Try again in a few minutes.";

const centsOf = (slices: readonly RefundAllocationSlice[]) => slices.reduce((sum, slice) => sum + slice.amountCents, 0);

type AnsweredRow = CutRow & Pick<PaymentRecoveryOperation, "status" | "attempts" | "lastError" | "allocationPlan">;

/**
 * What the row alone says of it: why this row's part of the answer cannot be undone, or null. `askStripe` is what of the rest an earlier
 * try may have sent, which only Stripe can say. `madeByHand`: the refunds a live answer is about.
 */
export function restByItsRow(row: AnsweredRow, stripeRefundId: string, { madeByHand, format }: { madeByHand: ReadonlySet<string>; format: ClubFormat }): { refusal: string | null; askStripe: RefundAllocationSlice[] } {
  const says = (refusal: string | null) => ({ refusal, askStripe: [] });
  const rest = otherPiecesOfCut(row.allocationPlan, stripeRefundId).filter((slice) => !slice.owedAgain && !(slice.madeRefundId && madeByHand.has(slice.madeRefundId)));
  if (rest.length === 0) return says(null);
  const sent = rest.filter((slice) => slice.madeRefundId);
  if (!isOpenCardRefundOperationStatus(row.status)) return says(sent.length < rest.length && closedMarkerOf(row.lastError) ? CLOSED_ANOTHER_WAY : alreadyGone(centsOf(rest), format));
  if (sent.length > 0) return says(alreadyGone(centsOf(sent), format));
  if (isPaymentRecoveryOperationNotTried(row)) return says(null);
  if (!isPaymentRecoveryOperationExhausted(row)) return says(RESULT_UNKNOWN); // another try is coming, and will say
  // Stopped, so no try is coming: an earlier one may have asked, its reply lost.
  return { refusal: null, askStripe: rest };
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
  return made.length > 0 ? alreadyGone(centsOf(made), format) : null;
}
