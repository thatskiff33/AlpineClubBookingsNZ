import { z } from "zod";

import { nonNegativeCentsSchema } from "@/lib/cents-schema";

/**
 * ALP-1117: HOW A `ManualRefundTask` SAYS A BANK TRANSFER CAME AFTER THE CANCEL.
 * The key a later transfer's own hand-back carries, the words in an
 * organisation's, and the cash noted on a part-payment review. Beside `manual-refund-task-settlement-rules.ts`, which
 * has no room for them.
 */

/**
 * `INV-PAY-025`: THE OCCURRENCE-KEY PREFIX of a hand-back raised for a LATER
 * bank transfer on a cancelled booking's invoice, once an earlier payment was
 * dealt with (`later-cash-hand-back.ts`). A cancellation's OWN
 * hand-back, so it is deliberately not a non-cancellation prefix.
 */
export const LATER_CASH_HAND_BACK_KEY_PREFIX = "later-cash-hand-back:";

/** What a key says when its task was raised after another was closed because its money never arrived. */
export const LATE_CASH_AFTER_NEVER_ARRIVED_MARK = ":after:";
/**
 * What a key says when the task that held this total was raised for other payments than the invoice lists now, or before
 * the latest close as never arrived whose payments have left it. A mark of its own: that task still counts, so the newer
 * one never stops it being put back.
 */
const LATE_CASH_PAYMENTS_CHANGED_MARK = ":changed:";

/** Whether an invoice's listed payments include every one a task recorded. False when the task recorded none. */
export const listsEveryPaymentOf = (task: { lateCashXeroPaymentIds: readonly string[] }, listedIds: readonly string[]): boolean =>
  task.lateCashXeroPaymentIds.length > 0 && task.lateCashXeroPaymentIds.every((id) => listedIds.includes(id));

/** The task a key names, and why. */
export type LateCashKeyAfter = { neverArrived: string } | { paymentsChanged: string };

/**
 * One per payment and cash total: the same total reported again, by a repeated
 * delivery or after an officer closed the task, finds this key and raises nothing.
 * Once a task was closed because its money never arrived (`INV-PAY-188`), the
 * same total can be real money: the key then also names a task (`nextLaterCashOccurrenceKey`).
 */
export function laterCashHandBackOccurrenceKey(paymentId: string, invoiceCashCents: number, after: LateCashKeyAfter | null): string {
  const key = `${LATER_CASH_HAND_BACK_KEY_PREFIX}${paymentId}:${invoiceCashCents}`;
  if (after === null) return key;
  return "neverArrived" in after ? `${key}${LATE_CASH_AFTER_NEVER_ARRIVED_MARK}${after.neverArrived}` : `${key}${LATE_CASH_PAYMENTS_CHANGED_MARK}${after.paymentsChanged}`;
}

/**
 * The words in every organisation's late-cash task, and only those: what says a payment settled after its booking could
 * not be kept (`organisation-hand-back.ts`). Tasks raised before ALP-1111 (v0.15.0 and older) say it in another sentence
 * that also holds these words, so they are matched, never the whole sentence. Never change them.
 */
export const ORGANISATION_LATE_CASH_MARK = "by hand (#3369)";

/** A later transfer's own task: an earlier payment was dealt with before it came. */
export const isLaterTransfersTask = (task: { occurrenceKey: string | null }) => task.occurrenceKey?.startsWith(LATER_CASH_HAND_BACK_KEY_PREFIX) ?? false;

/** A task raised because a transfer arrived too late: a later one's, by its key, or an organisation's first, by its words. */
export function isLateCashTask(task: { occurrenceKey: string | null; reason: string | null }): boolean {
  return isLaterTransfersTask(task) || (task.reason?.includes(ORGANISATION_LATE_CASH_MARK) ?? false);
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
