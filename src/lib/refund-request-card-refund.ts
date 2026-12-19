/**
 * #4102, #4117 (`INV-PAY-128`), ALP-921 (`INV-PAY-118`, `INV-PAY-130`): AN
 * APPROVED REFUND REQUEST'S CARD REFUND, AFTER ITS INLINE ATTEMPT.
 *
 * The approval is a pre-persisted door: its claim writes the card refund's
 * recovery row, keyed by the request, with the frozen plan, in the transaction
 * that claims the request (`enqueueRefundRequestRefundRecovery`). So from the
 * claim's commit the refund is owed on that row, and every capped reader - a
 * second appeal's approval, the reopen of a dismissed hand-back - counts it
 * before Stripe has answered (`openCardRefundOwedCents`). A row that cannot be
 * written rolls the whole claim back, so Stripe is never asked for a refund no
 * row records.
 *
 * The route then sends the plan inline, outside any transaction, and settles
 * the row with the one settle the cancellation and the edit share
 * (`settlePrePersistedCardRefundRow`, ALP-1006): closed when every slice was
 * made, each slice marked with the refund that made it (#5877 review M1), so
 * that refund is never read as another, newer appeal's of the same amount;
 * kept owed on a refusal or a throw.
 *
 * The answer (`refundRequestCardRefundAnswer`) is what the approve response
 * carries to the officer's screen: what is still owed, split into refused and
 * unanswered. The audit row, written in the claim, records the planned card
 * amount, not this answer (#5877 review M2).
 */
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { buildRefundRequestRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import type { InlineRefundRead, RefundAttempt } from "@/lib/refused-card-refund-retry";

/** What the approve route answers about its card refund (#4117). */
export interface RefundRequestCardRefundAnswer {
  /** Not made: owed on the request's recovery row, which the runner retries. */
  cardRefundOwedCents: number;
  /**
   * Always true since ALP-921: the row is written with the claim. An approval
   * before it that could not write one audited false (`readApprovedAppealOutcomes`
   * still reads those rows).
   */
  cardRefundQueued: true;
  /** Of that, refused by Stripe: certainly not made. */
  cardRefundRefusedCents: number;
  /** Of that, with no answer from Stripe: it may have been made. */
  cardRefundUnansweredCents: number;
}

export const NO_CARD_REFUND_OWED: RefundRequestCardRefundAnswer = {
  cardRefundOwedCents: 0,
  cardRefundQueued: true,
  cardRefundRefusedCents: 0,
  cardRefundUnansweredCents: 0,
};

export function refundRequestCardRefundAnswer(read: InlineRefundRead): RefundRequestCardRefundAnswer {
  return {
    cardRefundOwedCents: read.unmadeCents,
    cardRefundQueued: true,
    cardRefundRefusedCents: read.refusedCents,
    cardRefundUnansweredCents: read.unansweredCents,
  };
}

/**
 * Settle the request's pre-persisted row after the inline attempt over `plan`
 * (the slices the claim froze and the row holds): closed when every slice was
 * made, each marked with its refund, kept owed otherwise
 * (`settlePrePersistedCardRefundRow`, the one settle every pre-persisted door
 * shares). Never throws: a write lost here leaves the row open, and the runner
 * replays the same keys.
 */
export async function settleRefundRequestCardRefundRow({
  bookingId,
  refundRequestId,
  plan,
  attempt,
  format,
}: {
  bookingId: string;
  refundRequestId: string;
  plan: ReadonlyArray<RefundAllocationSlice>;
  attempt: RefundAttempt;
  format: ClubFormat;
}): Promise<void> {
  const settled = await settlePrePersistedCardRefundRow({
    door: "refund-request",
    bookingId,
    idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(refundRequestId),
    plan,
    attempt,
    format,
    context: { refundRequestId },
  });
  if (settled.outcome === "refused") {
    logger.error({ refundRequestId, bookingId }, "Stripe refused part of an approved appeal's card refund - its recovery row stays owed on the next key");
  }
}
