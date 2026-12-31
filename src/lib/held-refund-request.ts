/**
 * A REFUND REQUEST THE APP MADE ITSELF (ALP-1230, `INV-PAY-194`): money held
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

/** The two answers, as the officer's buttons and their confirmation say them. */
export const heldRefundSameLabel = (amount: string): string => `Same refund: pay ${amount}`;
export const HELD_REFUND_SECOND_LABEL = "Second refund: pay nothing";
