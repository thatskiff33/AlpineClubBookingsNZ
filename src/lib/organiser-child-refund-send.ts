/**
 * What a sender of money out of a group's combined card payment settles before it asks Stripe: whether Stripe already
 * made the refund (`INV-PAY-114`), and the journal's reservation of it (`INV-MONEY-058`). The provider call and its
 * record stay with each sender (`organiser-child-refund-executor.ts`, `group-cancel.ts`).
 */
import { cardRefundObligationOfRecoveryKey, type BookingJournalContext, type CardRefundRecoveryRow } from "@/lib/member-money/doors";
import { isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { reserveCardRefundAttempt } from "@/lib/payment-transactions";
import type { listRefundsForPaymentIntent } from "@/lib/stripe";

/**
 * A refund Stripe already made under this key. Read on every attempt, including
 * the first (#4851): a re-arm sets attempts back to 0, the runner's claim makes
 * the next run attempt 1, and skipping the lookup then would send a second
 * refund once Stripe's key window has closed. One that Stripe later reported
 * failed or cancelled is not it: the debt was reopened for exactly that refund
 * (`recordOrganiserChildRefundStatus`), so a replay past Stripe's 24-hour
 * key window asks again rather than re-reading the failure for ever.
 */
export async function findProviderRefundForKey(
  stripe: { listRefundsForPaymentIntent: typeof listRefundsForPaymentIntent },
  paymentIntentId: string,
  key: string,
) {
  const refunds = await stripe.listRefundsForPaymentIntent(paymentIntentId);
  return (
    refunds.find(
      (refund) =>
        refund.metadata?.organiserChildRefundKey === key && !isRefusedRefundStatus(refund.status),
    ) ?? null
  );
}

/**
 * M6b (#4518, `INV-MONEY-058`): THE ONE STEP before each group sender asks Stripe for money out of the organiser's
 * combined card payment. The refund is reserved in the journal against the child's share of that receipt. A broken
 * cap throws, so nothing is sent and the recovery runner stops the row for the treasurer. Asked only once Stripe
 * has shown no live refund under the key, so a generation whose refund Stripe has since failed frees it
 * (`failedRefundFreesKey`): a reopened debt re-sends the same key. A combined refund frozen before #3653
 * (`group-cancel.ts`) pays no one child's debt, so it reserves nothing and is sent as it always was (M9, #4521).
 */
export async function reserveGroupCardRefundAttempt(journal: BookingJournalContext,
  operation: CardRefundRecoveryRow & { paymentId: string | null }): Promise<void> {
  const mapped = cardRefundObligationOfRecoveryKey(operation);
  if (mapped?.kind !== "door" || operation.paymentId === null) return;
  const key = operation.idempotencyKey;
  await reserveCardRefundAttempt(journal, {
    paymentId: operation.paymentId,
    obligation: mapped.ref,
    attemptKey: key,
    senderKeyPrefix: key,
    paymentTransactionId: null,
    heldByIntent: operation.paymentIntentId,
    amountCents: operation.amountCents,
    planAttemptKeys: [key],
    failedRefundFreesKey: true,
  });
}
