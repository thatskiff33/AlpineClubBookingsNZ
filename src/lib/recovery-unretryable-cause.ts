/**
 * #4081: A RECOVERY FAILURE A RETRY CANNOT FIX STOPS THE RECOVERY AT ONCE.
 *
 * The recovery runner retries a failed attempt on a backoff (5, 15, 60 and 240
 * minutes between five attempts, about 5h20m) and alerts an officer only when
 * the attempts run out. That suits a provider outage, which passes. It does not suit a refusal
 * the next attempt will meet again, which only burns the backoff before anyone
 * hears of it.
 *
 * Six such refusals today. The first: an edit's ask write that finds its intent already
 * recorded for another edit (`AdditionalAskAttributionConflictError`,
 * `INV-MOD-060`). Edit X's recovery adopted edit Y's intent, Y's write was
 * refused, and Y's retry that re-derives the same figure (the frozen fallback,
 * say) is handed the same intent by Stripe and refused again on every attempt.
 *
 * The second (#4217): an ask write that finds its intent's ledger row on a
 * different payment from the one it locked
 * (`IntentLedgerRowOnAnotherPaymentError`). The row write is pinned to its
 * payment, so every retry meets the same row and is refused again.
 *
 * The third (#4015 review): a replay that has waited its longest on a carried
 * ask Stripe is still taking money on (`CarriedAskPaymentWaitExpiredError`).
 *
 * The fourth (#4516, Ledger M4c): a card refund whose reservation the journal
 * refused (`isCardRefundReservationRefusal`): the slice's refund debt is already
 * reserved or paid from that card payment, so every retry is refused the same
 * way. Stripe was not asked for it; the row goes dead for the treasurer, who
 * checks the booking's refunds and closes it "Paid another way" if owed.
 *
 * The fifth (#4911, `INV-PAY-154`): a card refund of a capture the cardholder is
 * disputing, or has won back from the club (`disputedCaptureRefusal`). Stripe
 * refuses a refund of a disputed charge, and a lost dispute has already paid the
 * cardholder back, so every retry is refused the same way until a person acts.
 * Stripe was not asked for it; the row goes dead for the treasurer.
 *
 * The sixth (ALP-1129, `INV-PAY-186`): a card refund whose payment has another
 * card charge that Stripe says does not exist (`OtherCardChargeUnreadError`),
 * so the app cannot see whether a refund there already paid the debt.
 *
 * So the runner's failure path (`failPaymentRecoveryOperation`) ends the
 * recovery on the first such failure, through the one terminal transition
 * (`markPaymentRecoveryOperationFailed`, `INV-PAY-056`): FAILED with no retry,
 * at the attempt ceiling, the cause below on `lastError` and in the officers'
 * alert. The debt stays on the row, and the stuck-state page lists it with the
 * exhausted recoveries.
 */
import { PaymentRecoveryOperationType, type PaymentRecoveryOperation, type StripeDisputeStatus } from "@prisma/client";
import { namedDisputes } from "@/lib/stripe-dispute-note";

import { CARRIED_ASK_PAYMENT_WAIT_MAX_MS, CarriedAskPaymentWaitExpiredError } from "@/lib/additional-ask-recovery-replay";
import { bookingModificationTypeLabel } from "@/lib/booking-money-lines";
import { OtherCardChargeUnreadError } from "@/lib/card-refund-other-charge-unread";
import logger from "@/lib/logger";
import {
  AdditionalAskAttributionConflictError,
  IntentLedgerRowOnAnotherPaymentError,
} from "@/lib/payment-intent-ledger-row-write";
import { isCardRefundReservationRefusal } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { disputedCaptureRefusal } from "@/lib/stripe-dispute-hold";

/** #4516: what a stopped card refund's row says, and the officers' alert quotes. */
export const CARD_REFUND_RESERVATION_REFUSED_CAUSE = "The card refund was not sent: the refund it would pay is already reserved or paid from that card payment, so retrying would be refused the same way and the app stopped. Stripe was not asked for it. Check the booking's refunds against Stripe; if money is still owed, close this refund as paid another way.";

/** #4911: what a card refund stopped by a cardholder's dispute says on its row and in the officers' alert. */
export function disputedCaptureRefundCause(disputes: ReadonlyArray<{ stripeDisputeId: string; status: StripeDisputeStatus }>): string {
  return `The card refund was not sent: the cardholder has disputed this card payment with their bank (Stripe dispute ${namedDisputes(disputes)}), so the app pays nothing back from it by card or as account credit. Retrying would be refused the same way, so the app stopped. Stripe was not asked for it. If the dispute is lost the cardholder already has the money back; if it is won, check what is still owed and refund it, or close this refund as paid another way.`;
}

/** How the carried-ask wait's cause opens; the alert's wording keys on it (`recoveryFailureAlertMessage`). */
const CARRIED_ASK_WAIT_EXPIRED_CAUSE_OPENING = "Stopped waiting on a card request Stripe is still taking money on.";

/**
 * The officers' alert for a recovery that ended for good (#4015 review L-3, the
 * one wording). Its attempt count reads oddly after a wait, which hands its
 * attempts back, so the carried-ask wait's ending says it stopped instead.
 */
export function recoveryFailureAlertMessage(
  operation: Pick<PaymentRecoveryOperation, "type" | "attempts">,
  message: string,
): string {
  if (message.startsWith(CARRIED_ASK_WAIT_EXPIRED_CAUSE_OPENING)) {
    return `Stripe payment recovery ${operation.type} stopped: ${message}`;
  }
  return `Stripe payment recovery ${operation.type} failed after ${operation.attempts} attempt${operation.attempts === 1 ? "" : "s"}: ${message}`;
}

/**
 * The officer-facing cause when `error` ends `operation` now, else null (retry
 * as usual). It names the booking change by the label the booking's history
 * shows; never throws, since the runner's failure path calls it.
 */
export async function unretryableRecoveryCause(
  operation: Pick<PaymentRecoveryOperation, "type">,
  error: unknown,
): Promise<string | null> {
  if (isCardRefundReservationRefusal(error)) return CARD_REFUND_RESERVATION_REFUSED_CAUSE;
  const disputed = disputedCaptureRefusal(error);
  if (disputed) return disputedCaptureRefundCause(disputed.disputes);
  if (error instanceof OtherCardChargeUnreadError && error.permanent) return error.message;
  if (operation.type !== PaymentRecoveryOperationType.CREATE_ADDITIONAL_PAYMENT_INTENT) {
    return null;
  }
  if (error instanceof CarriedAskPaymentWaitExpiredError) {
    return `${CARRIED_ASK_WAIT_EXPIRED_CAUSE_OPENING} The booking's existing card request ${error.paymentIntentId} is still "${error.status}" at Stripe ${CARRIED_ASK_PAYMENT_WAIT_MAX_MS / 86_400_000} days after that payment began (or after this change's request was queued, if later), so the card request for this change was not raised: the app will not cancel a request Stripe may be taking money on. The money for this change is still owed: check card request ${error.paymentIntentId} in Stripe, record it if it was paid, and collect what is still owed for this change by hand.`;
  }
  if (error instanceof IntentLedgerRowOnAnotherPaymentError) {
    return `The card request ${error.paymentIntentId} for this booking could not be recorded: Stripe's record of it is already filed under a different payment. Retrying would be refused the same way, so the app stopped. The money for this change is still owed: check the card request in Stripe against the booking's payments and ask a developer to reconcile it.`;
  }
  if (!(error instanceof AdditionalAskAttributionConflictError)) {
    return null;
  }
  const change = await prisma.bookingModification
    .findUnique({ where: { id: error.bookingModificationId }, select: { modificationType: true } })
    .catch((err: unknown) => {
      logger.warn({ err, bookingModificationId: error.bookingModificationId }, "Could not read the booking change a stopped recovery names");
      return null;
    });
  const named = change?.modificationType ? `the "${bookingModificationTypeLabel(change.modificationType)}" change` : "a change";
  return `The card request for ${named} to this booking could not be recorded: Stripe returned card request ${error.paymentIntentId}, which is already recorded for another change to the same booking. Retrying would be refused the same way, so the app stopped. The money for this change is still owed: find it in the booking's history, check its card requests against Stripe, and collect what is missing by hand.`;
}
