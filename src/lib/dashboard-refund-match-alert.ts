/**
 * #5535 (owner decision, 24 Dec 2026: "Email, plus a list with Undo"; `INV-PAY-176`, `INV-INT-042`): THE OFFICERS ARE
 * TOLD ONCE OF EACH DASHBOARD REFUND THE APP MATCHED BY ITSELF. The match's own transaction stores the alert as owed, so
 * a match never commits without it. The refund webhook sends it once its Xero note is queued; a match the refund runner
 * makes just before it sends, and any send that fails or never starts, are the payments cron's sweep's. It is keyed by the answer, so a redelivered webhook, which matches nothing new,
 * sends nothing. Only the answer's id is stored: the names and amount are read when it is sent.
 */
import type { Prisma } from "@prisma/client";

import { onceEverOwedKey, sendReplayableAdminAlertOnceEver, type StoredReplayableAlert } from "@/lib/admin-alert-once-replayable";
import { markAlertOwed } from "@/lib/alert-cooldown";

const LABEL = "dashboard refund matched alert";

/** The one place the alert's once-only key is made. */
function dashboardRefundMatchedKey(answerId: string): string {
  return `dashboard-refund-matched:${answerId}`;
}

function storedAlert(answerId: string): StoredReplayableAlert & { alert: { kind: "dashboard-refund-matched" } } {
  return { label: LABEL, alert: { kind: "dashboard-refund-matched", answerId } };
}

/** In the match's transaction. Each answer was just written, so its key is new and the insert cannot collide. */
export async function oweDashboardRefundMatchedAlerts(tx: Pick<Prisma.TransactionClient, "alertCooldown">, answerIds: readonly string[]): Promise<void> {
  for (const answerId of answerIds) {
    await markAlertOwed({
      key: onceEverOwedKey(dashboardRefundMatchedKey(answerId)),
      due: "after-retry",
      retryAfterMs: 0,
      replayAlert: storedAlert(answerId),
      store: tx,
    });
  }
}

/** Once the match has committed, and after the caller's own money work: a slow mail provider must hold up neither. Never throws. */
export async function sendDashboardRefundMatchedAlerts(answerIds: readonly string[]): Promise<void> {
  for (const answerId of answerIds) {
    await sendReplayableAdminAlertOnceEver({
      key: dashboardRefundMatchedKey(answerId),
      ...storedAlert(answerId),
      context: { answerId },
    });
  }
}
