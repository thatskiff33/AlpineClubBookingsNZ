import { revalidateAdminPage } from "@/lib/admin-page-revalidation";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import logger from "@/lib/logger";
import { requireAdmin } from "@/lib/session-guards";
import { nonNegativeCentsSchema } from "@/lib/cents-schema";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import { requireRecentAuth } from "@/lib/require-recent-auth";

const answerFields = { confirmed: z.literal(true), stripeRefundId: z.string().min(1) };
const bodySchema = z.discriminatedUnion("answer", [
  z.object({ ...answerFields, answer: z.enum(["this-debt", "pays-none"]), expectedOwedCents: nonNegativeCentsSchema }).strict(),
  // An Undo names the record shown, so a later one is never undone from a stale page; it needs no owed figure: the list of automatic matches (#5535) shows none.
  z.object({ ...answerFields, answer: z.literal("undo"), answerId: z.string().min(1), expectedOwedCents: nonNegativeCentsSchema.optional() }).strict(),
]);

/**
 * POST /api/admin/payments/card-refunds/[id]/dashboard-answer
 *
 * An officer records which Stripe dashboard refund paid this card-refund debt,
 * or that it paid none, or undoes that record (INV-PAY-176). Sends nothing.
 * Gated `finance:edit`, the same as Try the card again.
 */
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
  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON." });
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = bodySchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request.", details: parsed.error.flatten() }, { status: 400 });
  }

  try {
    if (parsed.data.answer === "undo") {
      await undoDashboardRefundAnswer({
        operationId: id,
        stripeRefundId: parsed.data.stripeRefundId,
        answerId: parsed.data.answerId,
        actingMemberId: guard.session.user.id,
      });
    } else {
      await answerDashboardRefund({
        operationId: id,
        stripeRefundId: parsed.data.stripeRefundId,
        actingMemberId: guard.session.user.id,
        expectedOwedCents: parsed.data.expectedOwedCents,
        paysNone: parsed.data.answer === "pays-none",
      });
    }
    revalidateAdminPage("stuck-states");
    revalidateAdminPage("payments");
    revalidateAdminPage("dashboard");
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof DeadCardRefundActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const contended = transactionContendedResponse(
      error,
      "Card refund dashboard answer contended for the payment row",
      { context: { operationId: id } },
    );
    if (contended) return contended;
    logger.error({ err: error, operationId: id }, "Recording which Stripe refund paid a card refund failed");
    return NextResponse.json({ error: "Could not record the Stripe refund." }, { status: 500 });
  }
}
