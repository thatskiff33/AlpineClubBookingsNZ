import { NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import { createAuditLog } from "@/lib/audit";
import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse, TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE } from "@/lib/transaction-contended-response";
import { UndoRetirementError, undoRefundNoteRetirement } from "@/lib/xero-refund-note-undo-retirement";
import { XERO_SYNC_NOW_RATE_LIMIT, xeroSyncNowRefusal } from "@/lib/xero-sync-now";

const id = z.string().trim().min(1).max(200);
const confirmation = { tenantId: id, reason: z.string().trim().min(1).max(MANUAL_PAYMENT_NOTE_MAX) };
const schema = z.union([
  z.object({ linkId: id, ...confirmation }).strict(),
  z.object({ taskId: id, ...confirmation }).strict(),
]);
const UNDO_RATE_LIMIT = { ...XERO_SYNC_NOW_RATE_LIMIT, id: "xero-refund-note-undo-retirement" };
const UNDO_FALLBACK = "Undo could not finish. Refresh to check its status, then try again if it is still needed.";

/** #5678, decision C: Finance can undo a retirement after a fresh proof (`INV-AUTH-010`). */
export async function POST(request: Request) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  const limit = await checkRateLimit(UNDO_RATE_LIMIT, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);
  const json = await parseJsonRequestBody(request, { error: "Invalid JSON." });
  if (!json.ok) return json.response;
  const parsed = schema.safeParse(json.body);
  if (!parsed.success) return NextResponse.json({ error: "Choose one retired refund-note link or item, confirm the Xero organisation and give a reason." }, { status: 400 });

  const { tenantId, reason } = parsed.data;
  const target = "linkId" in parsed.data ? { linkId: parsed.data.linkId } : { taskId: parsed.data.taskId };
  const input = { ...target, tenantId, reason };
  const actorId = guard.session.user.id;
  let result: Awaited<ReturnType<typeof undoRefundNoteRetirement>>;
  try {
    result = await undoRefundNoteRetirement({ target, confirmedTenantId: tenantId, reason, actorId, format: await clubFormatValues() });
  } catch (caught) {
    const error = caught instanceof UndoRetirementError ? caught.original : caught;
    const audit = caught instanceof UndoRetirementError ? caught.audit : null;
    const refusal = error instanceof ManualBookingPaymentError
      ? { message: error.message, status: error.status }
      : xeroSyncNowRefusal(error, UNDO_FALLBACK);
    // Earlier steps may have committed; an audit outage must preserve the operation's honest response.
    try {
      await createAuditLog({
        action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: actorId,
        entityType: "Booking", entityId: audit?.bookingId ?? undefined, targetId: audit?.bookingId ?? undefined,
        outcome: "failure", summary: refusal.message, metadata: { ...input, ...audit },
      });
    } catch (err) {
      logger.error({ err, ...target }, "Could not write the audit row for a refund-note retirement undo that did not finish");
    }
    const contended = transactionContendedResponse(error, "Refund-note retirement undo contended for the recount lock", {
      message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE, context: target,
    });
    if (contended) return contended;
    return NextResponse.json({ error: refusal.message }, { status: refusal.status });
  }
  // The undo has committed: an audit outage must never report it as a failed undo.
  try {
    await createAuditLog({
      action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: actorId,
      entityType: "Booking", entityId: result.bookingId ?? undefined, targetId: result.bookingId ?? undefined,
      summary: result.message, metadata: { ...input, ...result },
    });
  } catch (err) {
    logger.error({ err, ...target }, "Could not write the audit row for a committed refund-note retirement undo");
  }
  return NextResponse.json(result);
}
