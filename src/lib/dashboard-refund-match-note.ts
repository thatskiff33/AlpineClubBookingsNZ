/**
 * #5535 (`INV-PAY-176`): the words the officers' email and the Stuck States list share about a dashboard refund the app
 * matched by itself. A leaf: the email registry's preview, the sender and the client panel all read it.
 */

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

/** What to do about a match that can't be undone: the list and the email both follow the reason with it. */
export const DASHBOARD_REFUND_NOT_UNDOABLE_ADVICE = "Check Stripe and the bank for another payment of this debt, not counting this refund. If there is none, the member is still out of pocket: pay them another way, not in Stripe, and record it in your accounts, because the app will not record it. If there is one, there is nothing to pay.";

/** Two debts of one amount and one refund owe the same whichever it paid (`equalDebt`): the dialog and the email say so before an Undo. */
export function equalCardRefundWarning(amount: string): string {
  return `This booking has another ${amount} card refund. If the Stripe refund was meant for that one, keep the match: the total owed is already right. Undo only if it paid neither.`;
}

/**
 * The email's "if this is wrong" paragraph. It offers Undo only where the app would allow it, and never another refund
 * in Stripe: an Undo leaves the debt for a person to settle in the app, and sends nothing. It usually goes while the card
 * refund is still open, so a match it offers to undo may be one the list refuses by the time an officer looks.
 */
export function dashboardRefundCorrectionNote({ undoRefusal, equalDebtAmount }: {
  undoRefusal: string | null;
  /** The amount, where the payment has another card refund of the same; null where it has none. */
  equalDebtAmount: string | null;
}): string {
  const correction =
    undoRefusal === null
      ? `If this refund was for something else, open Stuck States, find it under "${DASHBOARD_REFUND_MATCHES_TITLE}" and choose Undo match. The list says what is then owed, and nothing is sent by itself. If it can no longer be undone, the list says why and what to do. If it is not there within ${DASHBOARD_REFUND_MATCH_DAYS} days of this email, the match no longer stands: someone has undone it, or Stripe failed the refund.${equalDebtAmount === null ? "" : ` ${equalCardRefundWarning(equalDebtAmount)}`}`
      : `If this refund was for something else, the match can't be undone. ${undoRefusal} ${DASHBOARD_REFUND_NOT_UNDOABLE_ADVICE}`;
  return `${correction} Do not make another refund in Stripe.`;
}
