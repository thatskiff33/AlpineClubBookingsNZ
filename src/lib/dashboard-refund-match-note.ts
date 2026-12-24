/**
 * #5535 (`INV-PAY-176`): the words the officers' email and the Stuck States list share about a dashboard refund the app
 * matched by itself. A leaf: the email registry's preview, the sender and the client panel all read it.
 */

/** How far back the list goes. The email leads there, so a match is listed long after its email. */
export const DASHBOARD_REFUND_MATCH_DAYS = 90;

/** The list's heading, which the email names. */
export const DASHBOARD_REFUND_MATCHES_TITLE = "Refunds matched automatically";

/** Why a match waits while the runner holds its card refund: the list says it, and the Undo refuses with it. */
export const DASHBOARD_REFUND_BEING_SENT = "This card refund is being sent. Wait until that finishes, then refresh the list.";

/** What to do about a match that can't be undone: the list and the email both follow the reason with it. */
export const DASHBOARD_REFUND_NOT_UNDOABLE_ADVICE = "Check Stripe and the bank first, in case the member has already been paid. If they are still out of pocket, pay them another way and record it in your accounts: the app will not record it.";

/**
 * The email's "if this is wrong" paragraph. It offers Undo only where the app would allow it, and never another refund
 * in Stripe: an Undo leaves the debt for a person to settle in the app, and sends nothing.
 */
export function dashboardRefundCorrectionNote(undoRefusal: string | null): string {
  const correction =
    undoRefusal === null
      ? `If this refund was for something else, open Stuck States, find it under "${DASHBOARD_REFUND_MATCHES_TITLE}" and choose Undo match. The member is then owed the money again, and nothing is sent by itself.`
      : `If this refund was for something else, the match can't be undone. ${undoRefusal} ${DASHBOARD_REFUND_NOT_UNDOABLE_ADVICE}`;
  return `${correction} Do not make another refund in Stripe.`;
}
