import { revalidateAdminPage } from "@/lib/admin-page-revalidation";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import { handMadeNoteNumberSchema } from "@/lib/bank-refund-void-answer";
import { BankRefundVoidAnswerRefusal } from "@/lib/bank-refund-void-follow-up";
import { answerVoidedCardRefundNote } from "@/lib/card-refund-void-answer";
import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { isPostgresLockNotAvailable } from "@/lib/prisma-errors";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";

const expectedHeldCents = z.number().int().positive();
const bodySchema = z.discriminatedUnion("answer", [
  z.object({ answer: z.literal("fresh-note"), expectedHeldCents }).strict(),
  z.object({ answer: z.literal("recorded-in-xero"), expectedHeldCents, creditNoteNumber: handMadeNoteNumberSchema }).strict(),
  z.object({ answer: z.literal("none-needed"), expectedHeldCents, reason: z.string().trim().min(1).max(MANUAL_PAYMENT_NOTE_MAX) }).strict(),
]);

/**
 * POST /api/admin/payments/card-refund-voids/[id]/answer
 *
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): an officer answers
 * once about a card refund whose Xero credit note was voided or retired
 * (`[id]` is that note's link): make a new credit note, the number of the one
 * they already made, or that none is needed and why
 * (`answerVoidedCardRefundNote`). `expectedHeldCents` is the amount the screen
 * showed. Gated `finance:edit`, and not by
 * `XERO_ENABLE_BANK_REFUND_VOID_WRITES`: nothing here undoes a refund. Refused
 * (409) once answered, when the amount moved, and while the payment is busy.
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
  const parsed = bodySchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Choose an answer. The one you already made needs its number, and none needed needs a reason.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const answer = parsed.data.answer === "recorded-in-xero" ? { ...parsed.data, format: await clubFormatValues() } : parsed.data;
    const result = await answerVoidedCardRefundNote({ ...answer, linkId: id, actingMemberId: guard.session.user.id });
    revalidateAdminPage("stuck-states");
    revalidateAdminPage("payments");
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof BankRefundVoidAnswerRefusal || error instanceof ManualBookingPaymentError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (isPostgresLockNotAvailable(error)) {
      return NextResponse.json({ error: "This payment is being updated right now. Try again in a minute." }, { status: 409 });
    }
    const contended = transactionContendedResponse(
      error,
      "Card refund void answer contended for the lock(1) budget",
      { context: { linkId: id } },
    );
    if (contended) return contended;
    logger.error({ err: error, linkId: id }, "Answering a voided card refund note failed");
    return NextResponse.json({ error: "Could not record the answer." }, { status: 500 });
  }
}
