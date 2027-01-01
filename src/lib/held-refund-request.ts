/**
 * A REFUND REQUEST THE APP MADE ITSELF (ALP-1230, `INV-PAY-196`): money held
 * back because a Xero credit note may be the paperwork for a refund already on
 * record, or a second one, until an officer says which. It is never the
 * member's appeal, so every page, timeline and email that words a refund
 * request asks here first (`INV-SSOT-001`). Pure and import-free, so a client
 * component can read it.
 */

/** No other writer sets this prefix: a member's own request takes a generated id. */
export const HELD_REFUND_REQUEST_ID_PREFIX = "held_";

/** The booking's nth held request. The id makes filing one twice a single row. */
export const heldRefundRequestId = (bookingId: string, nth: number): string => `${heldRefundRequestIdPrefixOf(bookingId)}${nth}`;

/** What every held request of one booking starts with, for a query. */
export const heldRefundRequestIdPrefixOf = (bookingId: string): string => `${HELD_REFUND_REQUEST_ID_PREFIX}${bookingId}_`;

export const isHeldRefundRequestId = (id: string): boolean => id.startsWith(HELD_REFUND_REQUEST_ID_PREFIX);

/** The reason stored on the request, which the member can read on their booking and in their data export. */
export const HELD_REFUND_REQUEST_REASON = "Held by the app while the club checks whether this money has already been refunded.";

/** What it is called wherever a member's request is called an appeal. */
export const HELD_REFUND_TITLE = "Refund on hold";
export const HELD_REFUND_PAID_TITLE = "Held refund approved";
export const HELD_REFUND_PAID_DETAIL = "The club found this money was still owed, and refunds it by bank transfer.";
export const HELD_REFUND_CLOSED_TITLE = "Held refund closed";
export const HELD_REFUND_CLOSED_DETAIL = "The club found this money had already been refunded.";

/** Why a member cannot appeal while the club is still checking. */
export const HELD_REFUND_BLOCKS_APPEAL_MESSAGE =
  "Part of your refund is on hold while the club checks whether it has already been refunded to you. The club will let you know. You can appeal after that.";

/** Why a member cannot appeal for money a credit note shows has gone back already. */
export const ALREADY_REFUNDED_BLOCKS_APPEAL_MESSAGE =
  "The club's records show that what was left on this booking has already been refunded, so there is nothing further to appeal for. If you have not received it, contact the club.";

/** The two answers, as the officer's buttons and their confirmation say them. */
export const heldRefundSameLabel = (amount: string): string => `Same refund: pay ${amount}`;
export const HELD_REFUND_SECOND_LABEL = "Second refund: pay nothing";

/**
 * A REFUND WITH PART OF IT ON HOLD (ALP-1230, `INV-PAY-196`), split one way for the cancel, its preview and an edit
 * (`INV-SSOT-001`). `refundLeavingAlone` is the caller's own refund with that much of the cash left alone, asked once
 * with only what is already gone or promised and once with everything in doubt, so what is newly held is exactly what
 * the policy would have paid of the doubted cash. Where an officer's task pays, nothing is held.
 */
export function splitHeldRefund(
  held: { spokenForCents: number; heldCents: number; leftAloneIfSecondCents: number } | null,
  refundLeavingAlone: (cents: number) => number,
): { wholeCents: number; owedIfSecondCents: number; newlyHeldCents: number } {
  const wholeCents = refundLeavingAlone(held?.spokenForCents ?? 0);
  const owedIfSecondCents = held ? Math.min(wholeCents, refundLeavingAlone(held.leftAloneIfSecondCents)) : wholeCents;
  const holds = held !== null && held.heldCents > held.spokenForCents;
  return { wholeCents, owedIfSecondCents, newlyHeldCents: holds ? wholeCents - owedIfSecondCents : 0 };
}

/**
 * What "the same refund" pays now: what is on hold, or what the payment can still give back where another refund has taken
 * some of it since (a card refund Stripe failed later is owed again). One figure for the page and the approval.
 */
export const heldRefundPayableCents = (heldCents: number, ceilingCents: number): number => Math.max(0, Math.min(heldCents, ceilingCents));

/** Why less than the whole cannot be paid yet: the answer to that Stripe refund decides how much is left. */
export const HELD_REFUND_WAITS_FOR_STRIPE =
  "A refund made in Stripe on this booking has not been matched to the card refund it may have paid. Answer it in Stuck States if it is listed there, or wait for the app to match it. That decides how much of this can be refunded.";

/** Why either answer is refused once a later cancel or edit has added to the request. */
export const heldRefundAmountMovedMessage = (amount: string): string =>
  `The amount on hold is now ${amount}, and it can only be answered in full. Reload the page, check what it asks about, and answer it again.`;

/** Added to an approval's refusal where a credit note lowers what can still be refunded. */
export const APPEAL_CEILING_NOTE_REASON =
  ". A credit note in Xero shows money already refunded on this booking. If it repeats a refund already recorded here, void it in Xero, wait for the app to read it, then try again.";
