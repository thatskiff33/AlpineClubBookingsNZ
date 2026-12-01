import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/session-guards";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";
import { parseJsonRequestBody } from "@/lib/api-json";
import { createAuditLog } from "@/lib/audit";
import { getXeroApiErrorInfo } from "@/lib/xero-api-errors";
import { XERO_SYNC_NOW_RATE_LIMIT, XeroSyncNowError } from "@/lib/xero-sync-now";
import { REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { missingRefundNoteOrganisation, retireRefundNoteXeroCannotFind, RefundNoteRetirementError } from "@/lib/xero-refund-note-not-found";
import { transactionContendedResponse, TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE } from "@/lib/transaction-contended-response";

const schema = z.object({
  bookingId: z.string().min(1).max(200), paymentId: z.string().min(1).max(200), creditNoteId: z.string().min(1).max(200),
  role: z.enum(REFUND_NOTE_LINK_ROLES), confirmedTenantId: z.string().min(1).max(200), confirmed: z.literal(true),
});

// Its own bucket, allowing the dialog's organisation read and its retire for each sync-now.
const RETIRE_RATE_LIMIT = { ...XERO_SYNC_NOW_RATE_LIMIT, id: "xero-refund-note-retire", limit: 2 * XERO_SYNC_NOW_RATE_LIMIT.limit };

function refusal(error: unknown) {
  const info = getXeroApiErrorInfo(error, "Retirement could not finish. Retry to check its status and finish the recount.");
  if (error instanceof XeroSyncNowError) return { message: error.message, status: error.status };
  return { message: info.clientMessage, status: info.handled ? info.status : 500 };
}

export async function GET() {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const limit = await checkRateLimit(RETIRE_RATE_LIMIT, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);
  try {
    return NextResponse.json(await missingRefundNoteOrganisation());
  } catch (error) {
    const result = refusal(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

export async function POST(request: Request) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const limit = await checkRateLimit(RETIRE_RATE_LIMIT, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);
  const json = await parseJsonRequestBody(request, { error: "Invalid JSON." });
  if (!json.ok) return json.response;
  const parsed = schema.safeParse(json.body);
  if (!parsed.success) return NextResponse.json({ error: "Confirm the Xero organisation and choose a refund-note link." }, { status: 400 });
  // `confirmed` is checked by the schema; the rest is what the retirement acts on and the audit records.
  const { bookingId, paymentId, creditNoteId, role, confirmedTenantId } = parsed.data;
  const input = { bookingId, paymentId, creditNoteId, role, confirmedTenantId };
  try {
    const result = await retireRefundNoteXeroCannotFind({ ...input, actorId: guard.session.user.id });
    await createAuditLog({
      action: "xero.refund_note.retired_not_found", category: "xero", severity: "important", memberId: guard.session.user.id,
      entityType: "Booking", entityId: bookingId, targetId: bookingId, summary: result.message, metadata: { ...input, ...result },
    });
    return NextResponse.json(result);
  } catch (caught) {
    const error = caught instanceof RefundNoteRetirementError ? caught.original : caught;
    const result = refusal(error);
    await createAuditLog({
      action: "xero.refund_note.retired_not_found", category: "xero", severity: "important", memberId: guard.session.user.id,
      entityType: "Booking", entityId: bookingId, targetId: bookingId, outcome: "failure", summary: result.message,
      metadata: { ...input, ...(caught instanceof RefundNoteRetirementError ? caught.audit : {}) },
    });
    const contended = transactionContendedResponse(error, "Refund-note retirement contended for the recount lock", {
      message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE, context: { bookingId, paymentId },
    });
    if (contended) return contended;
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
