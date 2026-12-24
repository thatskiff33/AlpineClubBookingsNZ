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

/** Whether a row's last failure is that hold. */
export function heldOnAppRefund(lastError: string | null): boolean {
  return lastError?.includes(APP_REFUND_HOLD_REASON) ?? false;
}

/** The refunds a held row's last failure names; none when it failed any other way, or an older release held it. */
export function refundsToCheckIn(lastError: string | null): string[] {
  const named = /^Stripe refunds? to check: ([\w-]+(?:, [\w-]+)*)\./.exec(lastError ?? "");
  return named ? named[1]!.split(", ") : [];
}
