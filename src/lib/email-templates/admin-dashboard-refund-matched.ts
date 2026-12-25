/**
 * #5535 (owner decision, 24 Dec 2026: "Email, plus a list with Undo"): the
 * officers' notice that the app matched a refund made in the Stripe dashboard
 * to a card refund a member was owed. Sent once per match by
 * `src/lib/email/admin-alerts-dashboard-refund-matched.ts`. Every value but the
 * page link comes from the records, so each is escaped.
 */
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { escapeHtml } from "./escape";
import { alertBox, button, heading, infoTable, layout, paragraph } from "./layout";

export function adminDashboardRefundMatchedTemplate(data: {
  bookingReference: string;
  memberName: string;
  refundAmount: string;
  stripeRefundId: string;
  correctionNote: string;
  reviewUrl: string;
}): string {
  return layout(`
    ${heading("Stripe Refund Matched")}
    ${paragraph("A refund was made in the Stripe dashboard, and the app matched it to a card refund this member was owed.")}
    ${infoTable([
      { label: "Booking", value: escapeHtml(data.bookingReference) },
      { label: "Member", value: escapeHtml(data.memberName) },
      { label: "Amount", value: escapeHtml(data.refundAmount) },
      { label: "Stripe refund", value: escapeHtml(data.stripeRefundId) },
    ])}
    ${paragraph(`The app now counts this ${escapeHtml(data.refundAmount)} as paid back and will not send it again. If this is right, nobody needs paying. If the card refund is still listed under "${DEAD_CARD_REFUNDS_TITLE}", close it there with Nothing left owed.`)}
    ${alertBox(escapeHtml(data.correctionNote), "info")}
    ${button("Open Stuck States", data.reviewUrl, { sameOrigin: true })}
  `);
}
