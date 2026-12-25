/**
 * The email registry's entries for the officers' notice of a dashboard refund
 * the app matched by itself (`admin-dashboard-refund-matched`, #5535): when it
 * goes, and its preview samples. Kept out of `email-message-registry.ts`, which
 * is past its size ceiling; `email-message-external-alerts.ts` combines it.
 */
import { dashboardRefundCorrectionNote } from "@/lib/dashboard-refund-match-note";
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

/** The default subject and body, typed by its own literal key (see `EMAIL_COMPLAINT_ALERT_DEFAULTS`). */
export const DASHBOARD_REFUND_MATCHED_ALERT_DEFAULTS = {
  "admin-dashboard-refund-matched": {
    "defaultSubject": "Stripe refund of {{refundAmount}} matched to booking {{bookingReference}}",
    "defaultBody": "Stripe Refund Matched\n\nA refund was made in the Stripe dashboard, and the app matched it to a card refund this member was owed.\n\nBooking: {{bookingReference}}\nMember: {{memberName}}\nAmount: {{refundAmount}}\nStripe refund: {{stripeRefundId}}\n\nThe app now counts this {{refundAmount}} as paid back and will not send it again. If this is right, nobody needs paying. If the card refund is still listed under \"Card refunds Stripe gave up on\", close it there with Nothing left owed.\n\n{{correctionNote}}\n\nOpen Stuck States: {{reviewUrl}}"
  },
} as const;

export const DASHBOARD_REFUND_MATCHED_ALERT_TRIGGER: Partial<
  Record<EmailAuditTemplateName, { triggerSummary: string; frequency: string }>
> = {
  "admin-dashboard-refund-matched": {
    triggerSummary:
      "A refund was made in the Stripe dashboard and the app matched it, by itself, to a card refund the member was owed (#5535, owner decision of 24 Dec 2026). A match an officer records sends nothing",
    frequency:
      "Once per match, guarded by a cross-instance claim. The alert is stored with the match, and the payments cron's sweep re-sends it until an admin has it or a copy is queued for the email retry cron, for up to 7 days (every 15 minutes after a failed send, a day later when nobody could receive it). A match undone before it goes withdraws it for good",
  },
};

const SAMPLE_STRIPE_REFUND_ID = "re_3PExampleRefund";

/** The sample for one of this alert's own tokens, or undefined for any other token. */
export function dashboardRefundMatchedAlertSampleValue(token: string): string | undefined {
  if (token === "stripeRefundId") return SAMPLE_STRIPE_REFUND_ID;
  if (token === "correctionNote") return dashboardRefundCorrectionNote({ stripeRefundId: SAMPLE_STRIPE_REFUND_ID, undoRefusal: null, equalDebtAmount: null });
  return undefined;
}

/** The tokens this alert adds to the registry's approved list. */
export const DASHBOARD_REFUND_MATCHED_ALERT_TOKENS = ["stripeRefundId", "correctionNote"] as const;

/** Which refund, on which booking, and what to do if it is wrong: an override must keep these. */
export const DASHBOARD_REFUND_MATCHED_ALERT_REQUIRED_TOKENS: Partial<Record<EmailAuditTemplateName, string[]>> = {
  "admin-dashboard-refund-matched": ["bookingReference", "refundAmount", "stripeRefundId", "correctionNote"],
};
