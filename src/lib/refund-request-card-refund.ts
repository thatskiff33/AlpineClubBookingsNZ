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
 * the row here, as the cancellation does:
 *
 * - every slice made: the row is closed `SUCCEEDED`, only on the plan sent
 *   (`closeDoorRow`, `closePrePersistedRefundRow`), each slice marked with the
 *   refund that made it in the same write (#5877 review M1), so that refund is
 *   never read as another, newer appeal's of the same amount;
 * - a slice refused: the row stays open, re-planned on the refused slices'
 *   next keys, and the officers are alerted once
 *   (`keepRefusedPrePersistedRefundOwed`);
 * - a throw: the slices made before it are marked on the row
 *   (`markPrePersistedRefundAttempt`) and the error recorded on it; the runner
 *   replays the rest under the same keys, so a refund Stripe made unrecorded is
 *   answered, never repeated.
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
import { closeDoorRow, closePrePersistedRefundRow, recordPrePersistedRefundInlineError } from "@/lib/pre-persisted-refund-close";
import {
  type InlineRefundRead,
  keepRefusedPrePersistedRefundOwed,
  markPrePersistedRefundAttempt,
  type RefundAttempt,
  refundSliceCents,
} from "@/lib/refused-card-refund-retry";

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
 * made, kept owed otherwise. Never throws: a write lost here leaves the row
 * open, and the runner replays the same keys.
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
  const idempotencyKey = buildRefundRequestRefundRecoveryIdempotencyKey(refundRequestId);
  try {
    const refused = await keepRefusedPrePersistedRefundOwed({ bookingId, idempotencyKey, plan, attempt, format });
    if ("error" in attempt) {
      if (!refused) await markPrePersistedRefundAttempt({ bookingId, idempotencyKey, plan, error: attempt.error });
      const message = attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
      await recordPrePersistedRefundInlineError({ idempotencyKey, message });
      return;
    }
    if (refused) {
      logger.error({ refundRequestId, bookingId }, "Stripe refused part of an approved appeal's card refund - its recovery row stays owed on the next key");
      return;
    }
    const [first] = attempt.refunds;
    await closeDoorRow(
      {
        door: "refund-request",
        idempotencyKey,
        bookingId,
        paymentIntentId: first?.paymentIntentId ?? "",
        amountCents: refundSliceCents(plan),
        refundId: first?.refundId ?? null,
        format,
        context: { refundRequestId },
      },
      // #5877 review M1: each slice marked with the refund that made it, in the close's own compare-and-set.
      async (key) => (await closePrePersistedRefundRow({ idempotencyKey: key, sentPlan: plan, madeBy: attempt.refunds })).count === 1,
    );
  } catch (err) {
    logger.error({ err, refundRequestId, bookingId }, "Failed to settle an approved appeal's card refund row after its inline attempt; the recovery runner replays it");
  }
}
