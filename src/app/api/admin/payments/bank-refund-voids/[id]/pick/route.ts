import { revalidateAdminPage } from "@/lib/admin-page-revalidation";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import logger from "@/lib/logger";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { isPostgresLockNotAvailable } from "@/lib/prisma-errors";
import {
  BankRefundVoidAnswerRefusal,
  pickRefundForUnmatchedVoid,
} from "@/lib/bank-refund-void-follow-up";
import { requireRecentAuth } from "@/lib/require-recent-auth";

const bodySchema = z.object({ lineId: z.string().min(1).max(64), confirmed: z.literal(true) }).strict();

/**
 * POST /api/admin/payments/bank-refund-voids/[id]/pick
 *
 * #4162 (owner decision 18 Oct 2026, comment 6247741127): a person picks the
 * bank refund an unmatched voided note recorded (`[id]` is the note's link,
 * `lineId` the refund's live `BANK_REFUND` line), and the nightly follow-up's
 * own undo runs (`pickRefundForUnmatchedVoid`). Gated `finance:edit`, the
 * permission that completes a refund paid back by hand. Refused (409) while
 * that kind of note is report-only (`mayWriteBankRefundVoid`), and when the note or line moved.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON.",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Pick one refund.", details: parsed.error.flatten() }, { status: 400 });
  }
  try {
    const result = await pickRefundForUnmatchedVoid({ linkId: id, lineId: parsed.data.lineId, actingMemberId: guard.session.user.id });
    revalidateAdminPage("stuck-states");
    revalidateAdminPage("payments");
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof BankRefundVoidAnswerRefusal) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (isPostgresLockNotAvailable(error)) {
      return NextResponse.json({ error: "This payment is being updated right now. Try again in a minute." }, { status: 409 });
    }
    const contended = transactionContendedResponse(
      error,
      "Bank refund void pick contended for the lock(1) budget",
      { context: { linkId: id } },
    );
    if (contended) return contended;
    logger.error({ err: error, linkId: id }, "Picking the refund of a voided bank-transfer refund note failed");
    return NextResponse.json({ error: "Could not take the refund back." }, { status: 500 });
  }
}
