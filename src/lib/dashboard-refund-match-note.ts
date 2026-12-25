/**
 * #5535 (`INV-PAY-176`): the words the officers' email and the Stuck States list share about a dashboard refund the app
 * matched by itself. A leaf: the email registry's preview, the sender and the client panel all read it.
 */
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";

/** How far back the list goes. The email leads there, so a match is listed long after its email. */
export const DASHBOARD_REFUND_MATCH_DAYS = 90;

/** The list's heading, which the email names. */
export const DASHBOARD_REFUND_MATCHES_TITLE = "Refunds matched automatically";

/** The heading of the list of refunds paid both by bank and by card. */
export const CARD_REFUNDS_PAID_TWICE_TITLE = "Card refunds paid back twice";

/** Said where a refund that also paid the match's debt may be on that list, which asks an officer to recover the same money. */
export const ALSO_PAID_TWICE_NOTE = `That refund may also be listed under "${CARD_REFUNDS_PAID_TWICE_TITLE}" for another card refund. If it paid this one, do not ask the member for that money. If they have already paid it back, it no longer counts as a payment of this debt.`;

/** Why a match waits while the runner holds its card refund: the list says it, and the Undo refuses with it. */
export const DASHBOARD_REFUND_BEING_SENT = "This card refund is being sent. Wait until that finishes, then refresh the list.";

/**
 * Two debts of one amount and one refund owe the same whichever it paid (`equalDebt`): the dialog and the email say so
 * before an Undo. It says what the two still need between them, not that the total the app shows is right: another refund
 * may have paid this one too, or the payment may hold nothing, and the other then reads as owed, or as $0.00, when it is not.
 */
export function equalCardRefundWarning(amount: string): string {
  return `This booking has another ${amount} card refund. If the Stripe refund was meant for that one, keep the match: beside that refund, the two need one ${amount} payment between them, and it may already have been made. Undo only if it paid neither.`;
}

/** What to do where an answer is refused: the refund is named by its id, as the reason before it may name another. */
export function dashboardRefundRefusedAdvice(stripeRefundId: string): string {
  return `Check Stripe and the bank for another payment of this debt, not counting Stripe refund ${stripeRefundId}. If there is none, the member is still out of pocket: pay them another way, not in Stripe, and record it in your accounts, because the app will not record it. If there is one, there is nothing to pay.`;
}

/**
 * The same, where the payment has another card refund of the amount. One instruction for each thing the refund can have
 * been for: after "do not pay this one", the general advice's "pay them another way" would pay the member a third time.
 */
function equalCardRefundRefusedAdvice(stripeRefundId: string, amount: string): string {
  return [
    `This booking has another ${amount} card refund. If Stripe refund ${stripeRefundId} was meant for that one, do not pay this one: the two need one more ${amount} payment between them.`,
    `Check Stripe and the bank for it, not counting Stripe refund ${stripeRefundId}. If you find it, pay nothing and tell whoever looks after the site: the app may still list the other card refund as owed, or send it.`,
    `If you don't, and the other card refund is listed under ${DEAD_CARD_REFUNDS_TITLE} as still owed, settle it from its row. If the row shows less than ${amount}, or can't be settled there, pay nothing yet and tell whoever looks after the site.`,
    "If it is not listed as still owed, pay nothing yet: the app may still be sending it, so tell whoever looks after the site.",
    `If Stripe refund ${stripeRefundId} was for something else altogether, check for a payment of this card refund, not counting Stripe refund ${stripeRefundId} or a payment of the other one. If there is one, pay nothing.`,
    `If there is none, pay the member ${amount} another way, not in Stripe, and record it in your accounts, because the app will not record it.`,
  ].join(" ");
}

/**
 * The whole of a refused Undo: the reason, what to check before paying, and how to close a card refund that is still
 * open. The list, the email and the Undo itself all say it.
 */
export function dashboardRefundUndoRefused({ refusal, stripeRefundId, equalDebtAmount, stillOpen }: {
  refusal: string;
  stripeRefundId: string;
  /** The amount, where the payment has another card refund of the same; null where it has none. */
  equalDebtAmount: string | null;
  /** Its card refund is still open. The email leaves this out: its body already says how to close one still listed. */
  stillOpen: boolean;
}): string {
  return [
    refusal,
    equalDebtAmount === null ? dashboardRefundRefusedAdvice(stripeRefundId) : equalCardRefundRefusedAdvice(stripeRefundId, equalDebtAmount),
    ...(stillOpen ? [`Then, once the card refund is listed under ${DEAD_CARD_REFUNDS_TITLE} and reads nothing left owed, close it there with Nothing left owed. If it is never listed, tell whoever looks after the site.`] : []),
  ].join(" ");
}

/**
 * The email's "if this is wrong" paragraph. It offers Undo only where the app would allow it, and never another refund
 * in Stripe: an Undo leaves the debt for a person to settle in the app, and sends nothing. It usually goes while the card
 * refund is still open, so a match it offers to undo may be one the list refuses by the time an officer looks.
 */
export function dashboardRefundCorrectionNote({ stripeRefundId, undoRefusal, equalDebtAmount }: {
  stripeRefundId: string;
  undoRefusal: string | null;
  /** As `dashboardRefundUndoRefused`'s. */
  equalDebtAmount: string | null;
}): string {
  const correction =
    undoRefusal === null
      ? `If this refund was for something else, open Stuck States, find it under "${DASHBOARD_REFUND_MATCHES_TITLE}" and choose Undo match. The app says what is then owed before you confirm, and nothing is sent by itself. If it can no longer be undone, the list says why and what to do. If it is not there within ${DASHBOARD_REFUND_MATCH_DAYS} days of this email, the match no longer stands: someone has undone it, or Stripe failed the refund.${equalDebtAmount === null ? "" : ` ${equalCardRefundWarning(equalDebtAmount)}`}`
      : `If this refund was for something else, the match can't be undone. ${dashboardRefundUndoRefused({ refusal: undoRefusal, stripeRefundId, equalDebtAmount, stillOpen: false })}`;
  return `${correction} Do not make another refund in Stripe.`;
}
