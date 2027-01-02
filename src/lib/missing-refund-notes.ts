import { readLateCaptureNoteGaps, sumCents } from "@/lib/late-capture-note-gap";
/**
 * Queues the refund credit notes one card payment is still missing (`INV-SSOT`):
 * for the nightly self-heal (`reconcileCreditBalances`), and as soon as a
 * cancelled booking's invoice, which its notes waited for, is in Xero
 * (`xero-cancelled-booking-invoice.ts`, ALP-1294).
 *
 * What it asks for is a CARD note, settled from the Stripe account. Bank cash a
 * "Paid another way" close sent back is answered only by that close's own note
 * (#3924, `INV-PAY-122`), queued here too where it waits. Nothing is queued
 * beside a note Xero holds that the app could not record (#4688, `INV-INT-035`)
 * or one Xero never answered for (ALP-1198, `INV-INT-058`): either may BE the
 * gap, and its own operation asks an officer. Nor while a late capture's lost
 * record could not be checked (#4149, `INV-PAY-106`); one recovered has taken
 * its refund out of the gap, which is then read again. What a voided note holds
 * back is already out of `cardNoteRaisableCents` (#6010, `INV-ADDPAY-069`).
 *
 * The enqueue sizes the note again from the same evidence, and answers a second
 * ask with the row already queued, so asking twice never raises two notes.
 */
import logger from "@/lib/logger";
import { recoverLostLateCaptureRecordsForPayment } from "@/lib/late-capture-record-recovery";
import { queueWaitingPaidAnotherWayNotesForPayment } from "@/lib/paid-another-way-receipt-note";
import { enqueueXeroRefundCreditNoteOperation } from "@/lib/xero-operation-outbox";
import { readRefundCreditNoteGap, type RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { findUnrecordedRefundNoteOperation } from "@/lib/xero-refund-note-in-flight";
import { findUnansweredRefundNote } from "@/lib/xero-unanswered-write";

type MissingRefundNotes = { paymentId: string; bookingId: string; refundedAmountCents: number } & Pick<RefundCreditNoteGap, "paidAnotherWayUncoveredCents" | "cardNoteRaisableCents">;
type LostRecords = Awaited<ReturnType<typeof recoverLostLateCaptureRecordsForPayment>>;

/** `refusedCents`: a note the enqueue would not queue, so a person must raise it. A failed enqueue throws; the caller logs it or fails its own row. */
export async function queueMissingRefundNotes(
  missing: MissingRefundNotes,
  options: { lostRecords?: LostRecords; createdByMemberId?: string } = {},
): Promise<{ queued: number; refusedCents: number }> {
  const { paymentId, bookingId, refundedAmountCents } = missing;
  const result = { queued: 0, refusedCents: 0 };
  const lostRecords = options.lostRecords ?? (await recoverLostLateCaptureRecordsForPayment(paymentId));
  const unrecordedNote = await findUnrecordedRefundNoteOperation(paymentId);
  if (unrecordedNote) {
    logger.warn(
      { paymentId, unrecordedOperationId: unrecordedNote.id },
      "Self-heal queued no refund credit note: Xero holds a note on this payment the app could not record; resolve its operation by hand first (#4688)"
    );
    return result;
  }
  const unansweredNote = await findUnansweredRefundNote(paymentId);
  if (unansweredNote) {
    logger.warn(
      { paymentId, unansweredOperationId: unansweredNote.id },
      "Self-heal queued no refund credit note: Xero never answered for a note on this payment, which may be there; check Xero, then retry or resolve its operation first (ALP-1198)"
    );
    return result;
  }
  if (missing.paidAnotherWayUncoveredCents > 0) {
    try {
      result.queued += await queueWaitingPaidAnotherWayNotesForPayment(paymentId);
    } catch (err) {
      logger.error({ err, paymentId }, "Failed to queue the refund note a paid-another-way close waits for");
    }
  }
  if (lostRecords.unresolved) return result;
  // A recovered record took its refund out of the gap read before it (#4149).
  const { cardNoteRaisableCents } =
    lostRecords.recovered.length > 0 ? await readRefundCreditNoteGap({ id: paymentId, bookingId, refundedAmountCents }) : missing;
  const late = await readLateCaptureNoteGaps(paymentId);
  for (const gap of late) {
    const { noteLateCaptureRefunds, resumeNotesWaitingForReceipt } = await import("@/lib/late-capture-refund-credit-note");
    result.queued += await resumeNotesWaitingForReceipt(gap.paymentIntentId);
    if ((await noteLateCaptureRefunds({ paymentId, paymentIntentId: gap.paymentIntentId })) === "queued") result.queued += 1;
  }
  const ordinaryCents = cardNoteRaisableCents - sumCents(late);
  if (ordinaryCents <= 0) return result;
  const note = options.createdByMemberId
    ? await enqueueXeroRefundCreditNoteOperation(paymentId, ordinaryCents, { createdByMemberId: options.createdByMemberId })
    : await enqueueXeroRefundCreditNoteOperation(paymentId, ordinaryCents);
  if (note.queueOperationId) result.queued += 1;
  // Another run's note may have been recorded since the gap was read: then nothing was refused.
  else result.refusedCents = (await readRefundCreditNoteGap({ id: paymentId, bookingId, refundedAmountCents })).cardNoteRaisableCents;
  return result;
}
