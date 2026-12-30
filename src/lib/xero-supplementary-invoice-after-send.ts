/**
 * What follows a supplementary invoice once Xero has it and its operation has
 * completed with its link stored (`createXeroSupplementaryInvoice`), on its
 * first send and on an officer's Retry alike. Nothing here fails the send: the
 * invoice is in Xero, so a failure is logged and has its own way back.
 */
import { returnReceiptsOnceGapInvoiceIsInXero } from "@/lib/additional-capture-receipt-requeue";
import logger from "@/lib/logger";
import { recordCaptureReceiptManifest } from "@/lib/member-money/doors";
import { queueWaitingPaidAnotherWayNote } from "@/lib/paid-another-way-receipt-note";

export async function finishSentSupplementaryInvoice(input: {
  bookingId: string;
  invoiceId: string;
  /** The capture this row's queued payload names. */
  queuedForIntent: string | null;
  /** The capture the caller names, where the payload does not survive. */
  captureIntentId: string | null;
  /** The Stripe payment the send recorded on the invoice, once Xero returned its id. */
  sentPayment: { paymentId: string; key: string; reference: string; bankCode: string } | null;
  amountCents: number;
}): Promise<void> {
  const { bookingId, invoiceId, queuedForIntent, sentPayment } = input;

  // ALP-1328 (`INV-PAY-191`): this may be the shortfall's invoice a card payment
  // was refused for want of. After the send, never at a Retry's claim, when it may
  // still fail. A crash before this leaves the refusal, which told an officer.
  await returnReceiptsOnceGapInvoiceIsInXero({ bookingId }).catch((error: unknown) =>
    logger.error({ err: error, bookingId, invoiceId }, "Sent a supplementary invoice but could not put back the card receipts that waited for it; an officer can retry them"),
  );

  // #4525 (Ledger M13): the payment's capture receipt, after the row stored its link; a capture neither the queued payload nor the caller names is a conflict.
  if (sentPayment) {
    await recordCaptureReceiptManifest({
      bookingId,
      paymentIntentId: queuedForIntent ?? (input.captureIntentId || null),
      paymentKey: sentPayment.key,
      amountCents: input.amountCents,
      providerPaymentId: sentPayment.paymentId,
      invoiceId,
      reference: sentPayment.reference,
      bankCode: sentPayment.bankCode,
    });
  }

  // #3924 round 8 (owner, 8 Oct 2026: "Raise a refund note for all";
  // `INV-PAY-122`): this invoice may be the receipt of a late card charge
  // whose approved refund was closed as paid another way while it was still
  // on its way to Xero. That close's bank-transfer note waits for it, and is
  // queued now that it is here. A failure is logged; the nightly credit check
  // runs the step again (`queueWaitingPaidAnotherWayNotesForPayment`, round 9),
  // and the repair tool raises the note (`PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED`).
  // Read off the row's queued payload, so only the outbox path runs it - an
  // officer's retry of a FAILED one goes back through the outbox (round 9).
  if (queuedForIntent) {
    await queueWaitingPaidAnotherWayNote(queuedForIntent).catch((error: unknown) =>
      logger.error(
        { err: error, bookingId, paymentIntentId: queuedForIntent, invoiceId },
        "Sent a late card charge's change invoice but could not queue the refund note a paid-another-way close waits for",
      ),
    );
  }
}
