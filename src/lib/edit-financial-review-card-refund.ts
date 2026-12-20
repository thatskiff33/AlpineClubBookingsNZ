import "server-only";

import { BookingEventType } from "@prisma/client";

import { recordBookingEvent } from "@/lib/booking-events";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import {
  buildBookingModificationRefundMetadata,
  markEditFinancialReviewRefundRecoverySucceeded,
} from "@/lib/payment-recovery";
import { buildEditFinancialReviewRefundStripeKeyPrefix } from "@/lib/payment-recovery-keys";
import { refundPaymentTransactions, type RefundAllocationSlice } from "@/lib/payment-transactions";
import { settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import type { RefundAttempt } from "@/lib/refused-card-refund-retry";

/**
 * #3032: a completed edit financial review's card refund, AFTER its transaction
 * committed - the provider round trip the locking guide keeps outside it.
 * Moved out of `edit-financial-review-settlement.ts` whole (#4103), which
 * decides the route and calls this for its `stripe-refund` arm.
 *
 * The refund debt - the frozen slices and the task-scoped Stripe key prefix -
 * was persisted inside the completion's transaction, so a crash here loses
 * nothing: the recovery cron replays exactly what this sends.
 *
 * ALP-1012 (`INV-PAY-130`): the row is settled by the one shared settle
 * (`settlePrePersistedCardRefundRow`): closed on the plan sent with each slice
 * marked with the refund that made it, so an equal appeal raised on the same
 * charge while this refund is in flight never reads it as its own. #4103: a
 * slice Stripe answers `failed` or `canceled` is a refusal, not a refund. The
 * row stays open, re-planned on fresh keys, and no refund id is returned, so no
 * REFUNDED event and no receipt. A throw marks the slices made before it and
 * records its error on the row.
 *
 * Returns the Stripe refund id when the refund was made, and null otherwise,
 * which the caller turns into an honest message rather than a receipt.
 */
export async function executeEditReviewCardRefund({
  bookingId,
  taskId,
  actingMemberId,
  route,
  format,
}: {
  bookingId: string;
  taskId: string;
  actingMemberId: string;
  route: { paymentId: string; allocation: RefundAllocationSlice[]; refundCents: number };
  format: ClubFormat;
}): Promise<string | null> {
  const refundAmountCents = route.refundCents;
  let attempt: RefundAttempt;
  try {
    attempt = await refundPaymentTransactions({
      format,
      paymentId: route.paymentId,
      amountCents: refundAmountCents,
      // #1507: the body is rebuilt byte-identically by a recovery replay from
      // the stored key prefix, so the reason is a fixed discriminator, never
      // prose. `bookingModificationRefundReasonForKeyPrefix` maps this task's
      // prefix back to exactly this string.
      metadata: buildBookingModificationRefundMetadata(
        bookingId,
        "edit_financial_review",
      ),
      // TASK-scoped, not modification-scoped. Owner decision D-3032-1 settles a
      // review against the ORIGINAL edit's `BookingModification`, and one edit
      // can raise TWO review tasks - two unpriceable strands, one modification
      // row. A modification-scoped prefix would give both the same per-slice
      // key, Stripe would answer the second with the FIRST refund, and the
      // caller would take the replayed id as success and tell the member their
      // money came back when half of it never left.
      idempotencyKeyPrefix:
        buildEditFinancialReviewRefundStripeKeyPrefix(taskId),
      // The slices frozen inside the transaction, so an inline attempt and a
      // cron replay send byte-identical requests.
      allocation: route.allocation,
      obligation: { scope: "review", id: taskId }, // #4516: the R05 the completion posted
    });
  } catch (err) {
    // The debt is already durable, so there is nothing to enqueue here and
    // nothing is lost: the operation stays PENDING and the cron replays it.
    attempt = { error: err };
  }
  // Best-effort close, exactly as #1349's is: a lost close leaves the
  // operation open and the cron replays the identical frozen slices, which
  // Stripe answers with the original refunds. #4144: only on the plan sent.
  const settled = await settlePrePersistedCardRefundRow({
    door: "edit-review", bookingId, rowKeyOf: taskId, plan: route.allocation, attempt, format,
    amountCents: refundAmountCents, context: { taskId }, closeRow: markEditFinancialReviewRefundRecoverySucceeded,
  });
  const err = "error" in attempt ? attempt.error : settled.outcome === "refused" ? settled.refused : null;
  if (err) {
    logger.error(
      { err, bookingId, taskId, amountCents: refundAmountCents },
      "Stripe refund failed after an edit financial review was completed - the persisted recovery operation will replay it",
    );
  }
  const stripeRefundId = settled.outcome === "made" && "refunds" in attempt ? (attempt.refunds[0]?.refundId ?? null) : null;
  if (stripeRefundId) {
    // Only on a refund that actually issued. A failure records NO event: a
    // REFUNDED row is member-facing through `booking-narrative.ts`, so writing
    // one for money still sitting in the club's account would tell the member
    // their refund had happened.
    await recordBookingEvent({
      bookingId,
      type: BookingEventType.REFUNDED,
      actorMemberId: actingMemberId,
      amountCents: refundAmountCents,
      reason: "edit_financial_review_completed",
    });
  }
  return stripeRefundId;
}
