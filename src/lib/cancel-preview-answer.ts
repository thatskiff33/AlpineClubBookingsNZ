/**
 * The answer `GET /api/bookings/[id]/cancel-preview` sends: the one place its
 * fields are put together. The route works out every figure and flag; these
 * functions only name them, so `CANCEL_PREVIEW_CONNECTION_SHAPE`, what an AI
 * app connection is sent (ALP-718, `INV-MCP-006`), is checked against the
 * answer itself rather than a copy of it (`INV-SSOT`).
 */
import type { CancelRefundMethod, ForcedCancelRefundMethod } from "@/lib/cancel-refund-method";
import type { cancelPreviewCardShortfall } from "@/lib/cancel-card-refund-shortfall-preview";
import type { calculateCancellationPreview } from "@/lib/policies/booking-route-decisions";

/** Nothing captured to refund: only the credit given back, and whether the treasurer settles a recorded payment. */
export function unpaidCancelPreviewAnswer(input: { creditRestoredCents: number; paymentSettledByHand: boolean }) {
  return {
    refundAmountCents: 0,
    keptAmountCents: 0,
    changeFeeCents: 0,
    refundPercentage: 0,
    creditRefundAmountCents: 0,
    creditRefundPercentage: 0,
    creditRestoredCents: input.creditRestoredCents,
    totalPaidCents: 0,
    hasPayment: false,
    manualRefund: false,
    // DECISION 2: say that a recorded payment is left to the treasurer.
    paymentSettledByHand: input.paymentSettledByHand,
  };
}

/**
 * ALP-1230 (`INV-PAY-194`): the preview with part of its refund on hold, as the cancel sizes it (`moneyWithHeldRefund`):
 * the policy's own answer, less what the held cash would have paid. What is already on hold is said too.
 */
export function previewWithHeldRefund(
  held: { spokenForCents: number; heldCents: number; waiting: { cents: number } | null } | null,
  refundMethod: CancelRefundMethod,
  previewLeavingAlone: (cents: number) => ReturnType<typeof calculateCancellationPreview>,
): { preview: ReturnType<typeof calculateCancellationPreview>; heldForCheckCents: number } {
  const promisedCents = held?.waiting?.cents ?? 0;
  const whole = previewLeavingAlone(held?.spokenForCents ?? 0);
  if (!held || held.heldCents <= held.spokenForCents) return { preview: whole, heldForCheckCents: promisedCents };
  const paidNow = previewLeavingAlone(held.heldCents);
  const heldCardCents = Math.max(0, whole.refundAmountCents - paidNow.refundAmountCents);
  const heldCreditCents = Math.max(0, whole.creditRefundAmountCents - paidNow.creditRefundAmountCents);
  return {
    preview: { ...whole, refundAmountCents: whole.refundAmountCents - heldCardCents, creditRefundAmountCents: whole.creditRefundAmountCents - heldCreditCents },
    heldForCheckCents: promisedCents + (refundMethod === "credit" ? heldCreditCents : heldCardCents),
  };
}

/** A captured payment: the tiered preview, adjusted as the cancel will settle it. */
export function paidCancelPreviewAnswer(input: {
  preview: ReturnType<typeof calculateCancellationPreview>;
  /**
   * #3653: the organiser's cancellation of the group already owes this
   * child's refund, so the joiner's cancel returns nothing of its own and says
   * whose the refund is.
   */
  groupCancellationRefund: { amountCents: number; note: string } | null;
  cardShortfall: Awaited<ReturnType<typeof cancelPreviewCardShortfall>>;
  manualRefund: boolean;
  refundDisputed: boolean;
  refundMethodForced: ForcedCancelRefundMethod;
  /** ALP-1230 (`INV-PAY-194`): what will be on hold while the club checks a credit note, in the cancel's own sentence; null with none. */
  heldForCheck: { cents: number; note: string } | null;
}) {
  const { preview, groupCancellationRefund } = input;
  const groupCancellation = groupCancellationRefund
    ? {
        refundAmountCents: 0,
        refundPercentage: 0,
        creditRefundAmountCents: 0,
        creditRefundPercentage: 0,
        keptAmountCents: preview.keptAmountCents + preview.refundAmountCents,
        groupCancellationRefundCents: groupCancellationRefund.amountCents,
        groupCancellationRefundNote: groupCancellationRefund.note,
      }
    : {};
  return {
    ...preview,
    ...groupCancellation,
    ...input.cardShortfall,
    hasPayment: true,
    manualRefund: input.manualRefund,
    ...(input.refundDisputed ? { refundDisputed: true as const } : {}),
    refundMethodForced: input.refundMethodForced,
    ...(input.heldForCheck ? { heldForCheckCents: input.heldForCheck.cents, heldForCheckNote: input.heldForCheck.note } : {}),
  };
}

/** Every answer the route sends on success. */
export type CancelPreviewAnswer =
  | ReturnType<typeof unpaidCancelPreviewAnswer>
  | ReturnType<typeof paidCancelPreviewAnswer>;
