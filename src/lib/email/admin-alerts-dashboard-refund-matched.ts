import { ALERT_WITHDRAWN, type DashboardRefundMatchedReplayAlert } from "@/lib/admin-alert-once-replayable";
import { adminHref } from "@/lib/admin-hubs";
import { getAppBaseUrl } from "@/lib/app-url";
import { clubFormatValues } from "@/lib/club-format-server";
import { dashboardRefundCorrectionNote } from "@/lib/dashboard-refund-match-note";
import { readDashboardRefundMatch } from "@/lib/dashboard-refund-matches";
import { adminDashboardRefundMatchedTemplate } from "@/lib/email-templates/admin-dashboard-refund-matched";
import { renderEmailHtml } from "@/lib/email-theme";
import { formatCents as formatMoneyCents } from "@/lib/utils";
import type { AdminAlertRecipientsResult } from "./admin-alert-send-result";
import { sendToAdmins } from "./admin-alerts-shared";

/**
 * #5535 (`INV-PAY-176`): tell the officers who fix payments that the app matched a Stripe dashboard refund to a card
 * refund a member was owed. Built from the stored answer id, on the first attempt and on every re-send by the sweep. A
 * match undone since (or whose refund failed) would make every sentence false, so its alert is withdrawn for good.
 */
export async function sendAdminDashboardRefundMatchedAlert(
  alert: DashboardRefundMatchedReplayAlert,
): Promise<AdminAlertRecipientsResult | typeof ALERT_WITHDRAWN> {
  const match = await readDashboardRefundMatch(alert.answerId);
  if (!match) return ALERT_WITHDRAWN;

  const refundAmount = formatMoneyCents(match.amountCents, await clubFormatValues());
  const data = {
    bookingReference: match.bookingReference,
    memberName: match.memberName,
    refundAmount,
    stripeRefundId: match.stripeRefundId,
    correctionNote: dashboardRefundCorrectionNote({ stripeRefundId: match.stripeRefundId, undoRefusal: match.undoRefusal, equalDebtAmount: match.equalDebt ? refundAmount : null }),
    reviewUrl: `${getAppBaseUrl()}${adminHref("stuck-states")}`,
  };
  return sendToAdmins({
    subject: `Stripe refund of ${data.refundAmount} matched to booking ${data.bookingReference}`,
    html: await renderEmailHtml(() => adminDashboardRefundMatchedTemplate(data)),
    templateName: "admin-dashboard-refund-matched",
    templateData: data,
    preferenceKey: "adminPaymentFailure",
  });
}
