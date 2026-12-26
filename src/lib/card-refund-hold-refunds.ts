/**
 * The Stripe refunds a held card refund names (INV-PAY-145, INV-PAY-147, #5535).
 * One home (`INV-SSOT`) for the sentence that starts every hold's message, which
 * is all a held row stores of them (`lastError`), and for reading them back out
 * of it: officers must be told which refund to check in the email and on Stuck
 * States alike, not left to take another one for it. Pure.
 */

export function refundsToCheckSentence(stripeRefundIds: readonly string[]): string {
  return `Stripe ${stripeRefundIds.length === 1 ? "refund" : "refunds"} to check: ${stripeRefundIds.join(", ")}.`;
}

/** #5535: what only the hold for the app's own refund says; its message carries it, and `heldOnAppRefund` reads it back. */
export const APP_REFUND_HOLD_REASON =
  "The app made a refund that may already have paid this debt, or may have been counted toward another one, and the app cannot tell which (INV-PAY-147, #5535).";

/** #5535: what an officer does with a held row Stuck States cannot close as paid another way (`paidAnotherWayRefusal`). */
export const HELD_ROW_NO_BANK_CLOSE_ADVICE =
  "If Stuck States does not offer Paid another way on this row, waiting will not bring it back: work out what the member is still short, pay only that by bank transfer if it is anything, write what you paid in Comments on the member's record, and tell whoever looks after the site. If a transfer already made is not in Comments, write it there too, and do not pay it again. The row then stays on Stuck States until a later release can close it: do not pay it a second time because it is still listed.";

/** #4492: what a plan-less superseded refund (`isSizedOnLedger`) waits for once a refund on its charge has failed later. */
export const REFUSED_UNTIL_FAILED_REFUND_IS_BACK =
  "the app refuses Paid another way on this row until the failed refund has gone back to the card (#4492)";

/**
 * #3924 round 4 (M7): whether a refund's last failure looks like a timeout, a
 * network error, a Stripe server error, or Stripe saying the money is already
 * back - the failures where the refund may have gone through with its answer
 * lost. The panel then tells the treasurer to check the Stripe dashboard before
 * paying the member again. A hint only: it reads the worker's wording, and
 * decides nothing.
 *
 * #3924 round 5 (money F5, concurrency F3): a 5xx is matched only beside a
 * status word ("status 502", "statusCode: 503"), never any three digits
 * starting with 5 - "$500.00" is an amount, not a server error.
 *
 * #4101: Stripe refusing a reused idempotency key ("Keys for idempotent requests
 * can only be used with the same parameters...", `idempotency_error`) means an
 * earlier request under that key reached Stripe, and a refund replay's earlier
 * request is the refund itself. A guest-acceptance re-price refund's replay
 * died this way before #4101 although Stripe had made the refund.
 */
export function lastErrorSuggestsStripeMayHaveRefunded(lastError: string | null): boolean {
  if (!lastError) return false;
  return /time[- ]?out|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network|connection (?:error|reset|closed|refused)|StripeConnectionError|StripeAPIError|status(?:Code)?\D{0,3}5\d\d\b|has already been refunded|greater than (?:the )?unrefunded amount|idempotent requests can only be used with the same parameters|idempotency_error/i.test(
    lastError,
  );
}

/** #5535: that warning, kept where a held row's words are rewritten. `lastErrorSuggestsStripeMayHaveRefunded` reads it back, so the card is still not tried again. */
export const STRIPE_MAY_HAVE_REFUNDED_BEFORE =
  "An earlier request to Stripe for this card refund timed out or lost its answer, so Stripe may have refunded it: check the Stripe dashboard first.";

/** Whether a row's last failure is the hold for the app's own refund. */
export function heldOnAppRefund(lastError: string | null): boolean {
  return lastError?.includes(APP_REFUND_HOLD_REASON) ?? false;
}

/** Whether its own words tell an officer not to wait for the card: that hold, or one whose refund has failed since (#5535). */
export function saysWaitingWillNotHelp(lastError: string | null): boolean {
  return heldOnAppRefund(lastError) || (lastError?.includes(HELD_ROW_NO_BANK_CLOSE_ADVICE) ?? false);
}

/** The refunds a held row's last failure names; none when it failed any other way, or an older release held it. */
export function refundsToCheckIn(lastError: string | null): string[] {
  const named = /^Stripe refunds? to check: ([\w-]+(?:, [\w-]+)*)\./.exec(lastError ?? "");
  return named ? named[1]!.split(", ") : [];
}
