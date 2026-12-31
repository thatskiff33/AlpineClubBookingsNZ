import {
  PAYMENT_PROCESSING_BODY,
  SUPERSEDED_PAYMENT_PROCESSING_BODY,
} from "@/lib/payment-recovery-contract";
import { staleIntentAction } from "@/lib/stale-intent-action";

/** ALP-1276: what every pay door answers while `openReviewBlocksNewPayment` (`INV-MOD-013`). */
export const OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE =
  "An officer needs to look at this booking before it can be paid. No money was taken.";

/** The coded body, so the pay page can tell a review from a fault (`BookingPaymentWrapper`). */
export const OPEN_REVIEW_BLOCKS_PAYMENT_BODY = Object.freeze({
  code: "OPEN_REVIEW_BLOCKS_PAYMENT",
  error: OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE,
});

/**
 * What an outside job gets from the saved-card charge while an officer has yet to
 * decide a child's nights with no adult (`INV-HOST-058`). Nothing was written and
 * nothing failed: the job records the booking as waiting and does not retry it as a
 * failure.
 */
export const WAITS_FOR_OFFICER_BODY = Object.freeze({
  code: "WAITS_FOR_OFFICER",
  error: "This booking waits for an officer's review. Nothing was charged or changed.",
});

export function isOpenReviewPaymentRefusal(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>).code === OPEN_REVIEW_BLOCKS_PAYMENT_BODY.code
  );
}

/**
 * A card door's 409 for a booking whose review is still open. "No money was
 * taken" is never said over an earlier card payment that is still going through,
 * or one that is on its way back to the card.
 */
export function openReviewPaymentRefusal(
  existingIntent: { status: string } | null,
  earlierPaymentGoingBack: boolean,
): { error: string; code?: string } {
  if (earlierPaymentGoingBack) return SUPERSEDED_PAYMENT_PROCESSING_BODY;
  if (existingIntent && staleIntentAction(existingIntent) === "in_flight") return PAYMENT_PROCESSING_BODY;
  return OPEN_REVIEW_BLOCKS_PAYMENT_BODY;
}
