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
 *   (`closeDoorRow`, `closePrePersistedRefundRow`);
 * - a slice refused: the row stays open, re-planned on the refused slices'
 *   next keys, and the officers are alerted once
 *   (`keepRefusedPrePersistedRefundOwed`);
 * - a throw: the slices made before it are marked on the row
 *   (`markPrePersistedRefundAttempt`) and the error recorded on it; the runner
 *   replays the rest under the same keys, so a refund Stripe made unrecorded is
 *   answered, never repeated.
 *
 * The answer (`refundRequestCardRefundAnswer`) is what the officer's screen and
 * the audit row read: what is still owed, split into refused and unanswered.
 */
import { PaymentRecoveryOperationStatus } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { buildRefundRequestRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { closeDoorRow, closePrePersistedRefundRow } from "@/lib/pre-persisted-refund-close";
import { prisma } from "@/lib/prisma";
import {
  type InlineRefundRead,
  keepRefusedPrePersistedRefundOwed,
  markPrePersistedRefundAttempt,
  type RefundAttempt,
} from "@/lib/refused-card-refund-retry";

/** What the approve route answers, and audits, about its card refund (#4117). */
export interface RefundRequestCardRefundAnswer {
  /** Not made: owed on the request's recovery row, which the runner retries. */
  cardRefundOwedCents: number;
  /**
   * Always true since ALP-921: the row is written with the claim. An approval
   * before it that could not write one audited false (`readApprovedAppealOutcomes`
   * still reads those rows).
   */
  cardRefundQueued: boolean;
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
      // Why it failed, for the health surfaces: only on a row still PENDING, as the cancellation's recorder writes
      // it. Once the runner holds or has settled the row, its own lifecycle owns `lastError`.
      await prisma.paymentRecoveryOperation.updateMany({
        where: { idempotencyKey, status: PaymentRecoveryOperationStatus.PENDING },
        data: { lastError: message },
      });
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
        amountCents: plan.reduce((sum, slice) => sum + slice.amountCents, 0),
        refundId: first?.refundId ?? null,
        format,
        context: { refundRequestId },
      },
      async (key) => (await closePrePersistedRefundRow({ idempotencyKey: key, sentPlan: plan })).count === 1,
    );
  } catch (err) {
    logger.error({ err, refundRequestId, bookingId }, "Failed to settle an approved appeal's card refund row after its inline attempt; the recovery runner replays it");
  }
}
