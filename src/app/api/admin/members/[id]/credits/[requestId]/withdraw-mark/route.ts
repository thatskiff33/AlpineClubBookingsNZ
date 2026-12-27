import { NextRequest, NextResponse } from "next/server";
import { parseJsonRequestBody } from "@/lib/api-json";
import { requireAdmin } from "@/lib/session-guards";
import { overlapMarkWithdrawalSchema } from "@/lib/admin-credit-adjustment-schemas";
import { getClientIp } from "@/lib/rate-limit";
import logger from "@/lib/logger";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { OVERLAP_MARK_NOT_FOUND_MESSAGE, withdrawOverlapMark } from "@/lib/xero-cash-credit-overlap-mark";

/**
 * POST /api/admin/members/[id]/credits/[requestId]/withdraw-mark
 * Withdraw an approved mark that an overlap was sorted in Xero (#5682).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; requestId: string }> },
) {
  try {
    const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
    if (!guard.ok) return guard.response;
    const { id, requestId } = await params;
    const jsonBody = await parseJsonRequestBody(request);
    if (!jsonBody.ok) return jsonBody.response;
    const parsed = overlapMarkWithdrawalSchema.safeParse(jsonBody.body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Validation failed", details: parsed.error.flatten() }, { status: 400 });
    }
    await withdrawOverlapMark({
      memberId: id,
      requestId,
      adminId: guard.session.user.id,
      reason: parsed.data.reason,
      ipAddress: getClientIp(request),
    });
    return NextResponse.json({ success: true, message: "Mark withdrawn. The list asks for a deduction again while the credit may still be held twice." });
  } catch (error) {
    if (error instanceof MemberCreditValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.message === OVERLAP_MARK_NOT_FOUND_MESSAGE ? 404 : 409 });
    }
    logger.error({ err: error }, "Error withdrawing an overlap mark");
    return NextResponse.json({ error: "Failed to withdraw the mark" }, { status: 500 });
  }
}
