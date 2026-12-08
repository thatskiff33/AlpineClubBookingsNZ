/**
 * The note routing shared by charge.refunded and the recovery preflight.
 *
 * #4322 (`INV-PAY-110`): a refund of a capture the booking's invoice never
 * received (`findCapturesXeroNeverReceived`) queues nothing. A note's
 * Stripe-account refund payment would take out of Xero money that never went
 * in. An `important` entry names the refund instead, and the note-eligible
 * cash leaves it out, so the nightly self-heal raises nothing for it either.
 */
import type { Payment } from "@prisma/client";
import { logAudit } from "@/lib/audit";
import { findCapturesXeroNeverReceived } from "@/lib/captures-xero-never-received";
import logger from "@/lib/logger";
import { invoiceACardRefundCredits, queueWebhookCardRefundNotes } from "@/lib/card-refund-own-note";
import { queueLateCaptureRefundCreditNote } from "@/lib/late-capture-refund-credit-note";
import { readUnrecordedLateCaptureRefund } from "@/lib/late-capture-unrecorded-refunds";
import { findLateCapturePaymentIntents } from "@/lib/late-capture-xero-receipt";

/** Keeps the webhook's existing boundary between routing and enqueue failures. */
export class RecordedCardRefundNoteEnqueueError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export async function queueRecordedCardRefundNotes(params: {
  payment: Payment;
  paymentIntentId: string;
  deltaCents: number;
  refunds: Parameters<typeof queueWebhookCardRefundNotes>[0]["refunds"];
  newlyCountedRefundIds: readonly string[];
}): Promise<{ queueOperationId: string | null }> {
  if (params.deltaCents <= 0 && params.newlyCountedRefundIds.length === 0) return { queueOperationId: null };
  if ((await findLateCapturePaymentIntents([params.paymentIntentId])).has(params.paymentIntentId)) {
    await queueLateCaptureRefundCreditNote({ paymentId: params.payment.id, paymentIntentId: params.paymentIntentId });
    return { queueOperationId: null };
  }
  if ((await readUnrecordedLateCaptureRefund({
    paymentId: params.payment.id,
    paymentIntentId: params.paymentIntentId,
    refundedCents: params.deltaCents,
    refunds: params.refunds,
  })) !== "none") return { queueOperationId: null };
  const neverReceived = (await findCapturesXeroNeverReceived(params.payment, [params.paymentIntentId])).get(params.paymentIntentId);
  if (neverReceived) {
    noteUnreceivedCaptureRefunded({ ...params, reason: neverReceived });
    return { queueOperationId: null };
  }
  try {
    // #4493: the capture's own receipt, else the invoice the sweep recorded (`invoiceACardRefundCredits`).
    const creditsInvoiceId = await invoiceACardRefundCredits(params.paymentIntentId);
    return await queueWebhookCardRefundNotes({
      payment: params.payment,
      deltaCents: params.deltaCents,
      refunds: params.refunds,
      newlyCountedRefundIds: params.newlyCountedRefundIds,
      ...(creditsInvoiceId ? { creditsInvoiceId } : {}),
    });
  } catch (error) {
    throw new RecordedCardRefundNoteEnqueueError(error);
  }
}

/** The entry and log line for a refund no note is queued for (#4322); one per newly recorded delta, so a replay writes none. */
function noteUnreceivedCaptureRefunded(params: {
  payment: Pick<Payment, "id" | "bookingId">;
  paymentIntentId: string;
  deltaCents: number;
  refunds: ReadonlyArray<{ id: string }>;
  newlyCountedRefundIds: readonly string[];
  reason: string;
}): void {
  const { bookingId, id: paymentId } = params.payment;
  const newly = new Set(params.newlyCountedRefundIds);
  const refundIds = params.refunds.map((refund) => refund.id).filter((id) => newly.size === 0 || newly.has(id));
  logAudit({
    action: "booking.payment.unreceived_capture_refunded",
    category: "payment",
    severity: "important",
    entityType: "Booking",
    entityId: bookingId,
    targetId: bookingId,
    details: JSON.stringify({
      paymentIntentId: params.paymentIntentId,
      refundIds,
      refundedCents: params.deltaCents,
      reason: params.reason,
      creditNoteQueued: false,
    }),
  });
  logger.warn(
    { bookingId, paymentId, paymentIntentId: params.paymentIntentId, refundedCents: params.deltaCents, reason: params.reason },
    "A refund of a card capture the booking's Xero invoice never received was recorded: no refund credit note is queued for it (#4322)",
  );
}
