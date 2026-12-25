import { z } from "zod";

import { nonNegativeCentsSchema } from "@/lib/cents-schema";

/**
 * ALP-1117: HOW A `ManualRefundTask` SAYS A BANK TRANSFER CAME AFTER THE CANCEL.
 * The key a later transfer's own hand-back carries, and the cash noted on a
 * part-payment review. Beside `manual-refund-task-settlement-rules.ts`, which
 * has no room for them.
 */

/**
 * `INV-PAY-025`: THE OCCURRENCE-KEY PREFIX of a hand-back raised for a LATER
 * bank transfer on a cancelled booking's invoice, once an earlier one was
 * credited or owed back (`later-cash-hand-back.ts`). A cancellation's OWN
 * hand-back, so it is deliberately not a non-cancellation prefix.
 */
export const LATER_CASH_HAND_BACK_KEY_PREFIX = "later-cash-hand-back:";

/**
 * One per payment and cash total: the same total reported again, by a repeated
 * delivery or after an officer closed the task, finds this key and raises nothing.
 */
export function laterCashHandBackOccurrenceKey(paymentId: string, invoiceCashCents: number): string {
  return `${LATER_CASH_HAND_BACK_KEY_PREFIX}${paymentId}:${invoiceCashCents}`;
}

/** The late cash a part-payment review says Xero reported (`INV-PAY-108`). */
export type LateCashNote = { partPaymentReviewXeroPaidAt?: Date | null; partPaymentReviewXeroPaidCents?: number | null };

/**
 * That note as one value, to compare two reads of it. A dismissal is refused when
 * the review carries another note than the officer's screen showed.
 */
export function lateCashNoted(review: LateCashNote | null): string {
  return `${review?.partPaymentReviewXeroPaidAt?.getTime() ?? ""}:${review?.partPaymentReviewXeroPaidCents ?? ""}`;
}

/** The note as the queue's screen sends it back, `partPaymentReviewXeroPaid` of its payload. */
export const shownLateCashSchema = z
  .object({ reportedAt: z.string().datetime(), cashCents: nonNegativeCentsSchema })
  .strict()
  .transform((shown): LateCashNote => ({ partPaymentReviewXeroPaidAt: new Date(shown.reportedAt), partPaymentReviewXeroPaidCents: shown.cashCents }));
