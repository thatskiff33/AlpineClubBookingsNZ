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
  "If Stuck States does not offer Paid another way on this row, waiting will not bring it back: work out what the member is still short, pay only that by bank transfer if it is anything, write what you paid in Comments on the member's record, and tell whoever looks after the site. The row then stays on Stuck States until a later release can close it: do not pay it a second time because it is still listed.";

/** #4492: what a plan-less superseded refund (`isSizedOnLedger`) waits for once a refund on its charge has failed later. */
export const REFUSED_UNTIL_FAILED_REFUND_IS_BACK =
  "the app refuses Paid another way on this row until the failed refund has gone back to the card (#4492)";

/** Whether a row's last failure is that hold. */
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
