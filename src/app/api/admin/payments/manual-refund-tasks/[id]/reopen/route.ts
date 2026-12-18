import { revalidatePath } from "next/cache";
import { revalidateAdminPage } from "@/lib/admin-page-revalidation";
import { parseJsonRequestBody } from "@/lib/api-json";
import { BOOKING_DETAIL_ROUTE_PATTERN } from "@/lib/page-route-patterns";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import logger from "@/lib/logger";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { clubFormatValues } from "@/lib/club-format-server";
import { REOPENED_MESSAGE, reopenedForLessMessage } from "@/lib/manual-refund-task-copy";
import {
  MANUAL_PAYMENT_NOTE_MAX,
  reopenManualRefundTask,
} from "@/lib/manual-refund-task-reopen";
import { requireRecentAuth } from "@/lib/require-recent-auth";

/**
 * POST /api/admin/payments/manual-refund-tasks/[id]/reopen
 *
 * #3498 (owner decision D2): put a DISMISSED money task back on the finance
 * queue. Gated `finance:edit`, the same permission as closing one — undoing a
 * decision is not a lesser act than taking it — and audited either way.
 *
 * It takes and pays no money and calls no provider; it does undo the journal
 * record its dismissal posted (#5355). Every rule about WHICH closures may
 * be reopened, why a completion may never be, and when a cancellation refund
 * goes back for less than it was dismissed at (ALP-907), lives in
 * `manual-refund-task-reopen.ts` rather than here.
 *
 * The note is REQUIRED and is validated there, not by this schema, so the
 * officer is answered with the sentence that names what to do rather than with
 * a field dump — the same correction #3195 made to the sibling route's $0.00
 * refusal.
 */
const bodySchema = z
  .object({
    // Explicit confirmation so putting a money question back in front of the
    // club is never a single-click accident, matching the settle route.
    confirmed: z.literal(true),
    note: z.string().max(MANUAL_PAYMENT_NOTE_MAX).optional().nullable(),
  })
  .strict();

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin({
    permission: { area: "finance", level: "edit" },
  });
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
    return NextResponse.json(
      { error: "Invalid reopen request.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  // The club's format (#3565), resolved once per request, before the transaction.
  const format = await clubFormatValues();
  try {
    const task = await reopenManualRefundTask({
      taskId: id,
      actingMemberId: guard.session.user.id,
      note: parsed.data.note ?? null,
    });
    revalidateAdminPage("payments");
    revalidatePath(BOOKING_DETAIL_ROUTE_PATTERN, "page");
    return NextResponse.json({
      success: true,
      task,
      // ALP-907: a cancellation refund that went back for less says so, with both amounts and why.
      message: task.reopenedForLess ? reopenedForLessMessage(task.reopenedForLess, format) : REOPENED_MESSAGE,
    });
  } catch (error) {
    if (error instanceof ManualBookingPaymentError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    }
    const contended = transactionContendedResponse(
      error,
      "Manual refund task reopen contended for the lock(1) budget",
      { context: { taskId: id } },
    );
    if (contended) return contended;
    logger.error({ err: error, taskId: id }, "Manual refund task reopen failed");
    return NextResponse.json(
      { error: "Could not put this item back on the queue." },
      { status: 500 },
    );
  }
}
