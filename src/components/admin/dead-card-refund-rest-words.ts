import type { ClubFormat } from "@/lib/club-format";
import type { PaidBackRestChoice } from "@/lib/card-refund-paid-back";
import { formatCents } from "@/lib/utils";

/**
 * What a part "Paid another way" close leaves of a card refund, as the close will settle it. Where the row warned that a Stripe refund may
 * have paid `mayBePaidCents`, what the officer leaves out is that refund's first, and recorded as paid by it; the club keeps only the rest
 * (`leaveToWarnedRefunds`, INV-PAY-190). `beyondPaymentCents`: what the card refund is short of beyond the owed figure, which stops at what
 * the payment still holds. The refund paid that as well.
 */
export interface WarnedRest {
  mayBePaidCents: number;
  beyondPaymentCents: number;
  /** How many Stripe refunds the row warns of. */
  refundCount: number;
}

/** How each sentence names them. */
export const warnedRefunds = (refundCount: number) => (refundCount > 1 ? "the Stripe refunds" : "the Stripe refund");

export function keptRest(restCents: number, { mayBePaidCents, beyondPaymentCents }: Pick<WarnedRest, "mayBePaidCents" | "beyondPaymentCents">) {
  const ofRestCents = Math.min(restCents, mayBePaidCents);
  return { byRefundCents: ofRestCents > 0 ? ofRestCents + beyondPaymentCents : 0, keptCents: restCents - ofRestCents };
}

/** What a part close will say of the rest, as the treasurer chose it. */
export function restOutcome(rest: PaidBackRestChoice | null, restCents: number | null, warned: WarnedRest, format: ClubFormat): string {
  if (rest === null || restCents === null) return "";
  if (rest === "still-owed") return `${formatCents(restCents, format)} stays owed to the member, on this list, until it is closed.`;
  const { byRefundCents, keptCents } = keptRest(restCents, warned);
  return [
    byRefundCents > 0 ? `${formatCents(byRefundCents, format)} will be recorded as paid by ${warnedRefunds(warned.refundCount)} this row warns of. ${warned.refundCount > 1 ? "If one of them fails, what it paid" : "If that refund fails, it"} is owed again on this list.` : "",
    keptCents > 0 ? `${formatCents(keptCents, format)} will no longer be owed to the member: the club keeps it, as this close records.` : "",
  ].filter(Boolean).join(" ");
}

/** The same once it has closed, after what was paid back. */
export function restSettled(rest: PaidBackRestChoice | null, restCents: number, warned: WarnedRest, format: ClubFormat): string {
  if (rest === "still-owed") return `the other ${formatCents(restCents, format)} is still owed to the member and stays on this list.`;
  const { byRefundCents, keptCents } = keptRest(restCents, warned);
  const kept = `${formatCents(keptCents, format)} is kept by the club and no longer owed.`;
  if (byRefundCents === 0) return `the other ${kept}`;
  return `${formatCents(byRefundCents, format)} is recorded as paid by ${warned.refundCount > 1 ? "Stripe refunds" : "a Stripe refund"}${keptCents > 0 ? `, and ${kept}` : "."}`;
}
