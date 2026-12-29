import { revalidateAdminPage } from "@/lib/admin-page-revalidation";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import logger from "@/lib/logger";
import { requireAdmin } from "@/lib/session-guards";
import { nonNegativeCentsSchema } from "@/lib/cents-schema";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { answerOutcomes, type AnswerOutcome } from "@/lib/card-refund-answer-options";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import { requireRecentAuth } from "@/lib/require-recent-auth";

const answerFields = { confirmed: z.literal(true), stripeRefundId: z.string().min(1) };
const bodySchema = z.discriminatedUnion("answer", [
  // What the officer was told the app would send goes with the answer, so a stale page never sends more or other money (INV-PAY-190).
  z.object({ ...answerFields, answer: z.literal("this-debt"), debtOperationId: z.string().min(1), expectedOwedCents: nonNegativeCentsSchema, expectedSendCents: nonNegativeCentsSchema }).strict(),
  z.object({ ...answerFields, answer: z.literal("pays-none"), expectedOwedCents: nonNegativeCentsSchema, expectedSendCents: nonNegativeCentsSchema }).strict(),
  // An Undo names the record shown, so a later one is never undone from a stale page; it needs no owed figure: the list of automatic matches (#5535) shows none.
  z.object({ ...answerFields, answer: z.literal("undo"), answerId: z.string().min(1), expectedOwedCents: nonNegativeCentsSchema.optional() }).strict(),
]);

/**
 * POST /api/admin/payments/card-refunds/[id]/dashboard-answer
 *
 * An officer records which card refund a Stripe dashboard refund paid, or that
 * it paid none, or undoes that record (INV-PAY-176). An answer settles every
 * card refund held on that refund, and sends to the card what it leaves owed
 * (INV-PAY-190); the response says what became of each. An Undo sends nothing.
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
    let rows: AnswerOutcome[] = [];
    if (parsed.data.answer === "undo") {
      await undoDashboardRefundAnswer({
        operationId: id,
        stripeRefundId: parsed.data.stripeRefundId,
        answerId: parsed.data.answerId,
        actingMemberId: guard.session.user.id,
      });
    } else {
      rows = answerOutcomes(await answerDashboardRefund({
        operationId: id,
        stripeRefundId: parsed.data.stripeRefundId,
        actingMemberId: guard.session.user.id,
        expectedOwedCents: parsed.data.expectedOwedCents,
        expectedSendCents: parsed.data.expectedSendCents,
        paysNone: parsed.data.answer === "pays-none",
        ...(parsed.data.answer === "this-debt" ? { debtOperationId: parsed.data.debtOperationId } : {}),
      }), new Date());
    }
    revalidateAdminPage("stuck-states");
    revalidateAdminPage("payments");
    revalidateAdminPage("dashboard");
    return NextResponse.json({ success: true, rows });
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
