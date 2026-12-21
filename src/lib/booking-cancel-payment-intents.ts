import { isPaymentIntentCancelConfirmed } from "@/lib/card-intent-retirement";
import logger from "@/lib/logger";
import { markPaymentIntentTransactionFailed } from "@/lib/payment-transactions";
import { cancelPaymentIntentIfCancellableWithResult } from "@/lib/stripe";

/**
 * Cancel a cancelled booking's outstanding Stripe PaymentIntents (the primary,
 * the additional ask's, or both), marking each local row FAILED only once
 * Stripe confirms the intent is dead. A provider call: callers run it outside
 * any transaction. #4927 moved it out of `booking-cancel.ts` unchanged.
 */
export async function cancelOutstandingPaymentIntents({
  primaryPaymentIntentId,
  additionalPaymentIntentId,
  cancelPrimary,
  cancelAdditional,
}: {
  primaryPaymentIntentId?: string | null;
  additionalPaymentIntentId?: string | null;
  cancelPrimary: boolean;
  cancelAdditional: boolean;
}) {
  const paymentIntentIds = new Set<string>();

  if (cancelPrimary && primaryPaymentIntentId) {
    paymentIntentIds.add(primaryPaymentIntentId);
  }

  if (cancelAdditional && additionalPaymentIntentId) {
    paymentIntentIds.add(additionalPaymentIntentId);
  }

  for (const paymentIntentId of paymentIntentIds) {
    try {
      // #3638: the local row is marked FAILED only when Stripe confirms the
      // intent is dead. An intent Stripe will not cancel has usually just
      // succeeded with the webhook still in flight; writing FAILED over it
      // was a lie the webhook then had to overwrite (booking-delete refuses
      // the same write for the same reason). The row is left for the
      // webhook's cancelled-booking late-capture handler, which records the
      // capture and refunds it in full.
      const result =
        await cancelPaymentIntentIfCancellableWithResult(paymentIntentId);
      if (isPaymentIntentCancelConfirmed(result)) {
        await markPaymentIntentTransactionFailed({ paymentIntentId });
      } else {
        logger.warn(
          { paymentIntentId, status: result.paymentIntent.status },
          "Cancelled booking: Stripe would not cancel the PaymentIntent, so its row is left for the late-capture handler (#3638)"
        );
      }
    } catch (err) {
      logger.error(
        { err, paymentIntentId },
        "Failed to cancel Stripe PaymentIntent for cancelled booking"
      );
      throw err;
    }
  }
}
