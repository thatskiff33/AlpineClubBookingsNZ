import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { reconcileXeroInvoice } from "@/lib/xero-inbound/invoice";
import { CARD_REFUND_REVERSAL_INVOICE_ROLE, CARD_REFUND_REVERSAL_PAYMENT_ROLE, reversalLinkOfClose } from "@/lib/xero-card-refund-reversal-outbox";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { unrecordedLateSuccessAlert } from "@/lib/xero-success-after-resolution-alert";
import { nameReversalInvoice } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * ALP-1102 (`INV-INT-054`, `INV-INT-055`): read a recorded reversal invoice
 * from Xero again, so a void that landed before its link did retires that link
 * at once (`retiredCardRefundReversalLink`): Xero sends no later change for it.
 * Called after an officer's number is recorded, and before every receipt
 * (`reversalVoidedBeforeReceipt`); never inside a transaction. Never throws: false when it could not
 * be read, which is logged.
 */
export async function rereadRecordedReversalInvoice(invoiceId: string): Promise<boolean> {
  try {
    await reconcileXeroInvoice(invoiceId, await clubFormatValues());
    return true;
  } catch (error) {
    logger.error({ err: error, invoiceId }, "Could not re-read a recorded reversal invoice (ALP-1102)");
    return false;
  }
}

/**
 * Whether the reversal invoice on record for a close was voided or deleted in
 * Xero before its Stripe receipt was recorded, read from Xero unless its link
 * says so already. The row may have told the officers to void it and make
 * another (`INV-INT-055`); this one is on record now, so another's number is
 * refused and that invoice would stand in Xero uncounted. They are told once.
 * False for a close with no invoice on record, one with its receipt, and one
 * that could not be read.
 */
export async function reversalVoidedBeforeReceipt(
  operationId: string,
  close: { paymentId: string; closeTaskId: string; bookingId: string },
  reread: (invoiceId: string) => Promise<unknown> = rereadRecordedReversalInvoice,
): Promise<boolean> {
  if (await reversalLinkOfClose(prisma, close, CARD_REFUND_REVERSAL_PAYMENT_ROLE)) return false;
  const onRecord = () => reversalLinkOfClose(prisma, close, CARD_REFUND_REVERSAL_INVOICE_ROLE);
  let invoice = await onRecord();
  if (invoice?.active) {
    await reread(invoice.xeroObjectId);
    invoice = await onRecord();
  }
  if (!invoice || invoice.active) return false;
  await reportVoided(operationId, invoice.xeroObjectId, close.bookingId);
  return true;
}

/** Never throws. */
async function reportVoided(operationId: string, invoiceId: string, bookingId: string): Promise<void> {
  try {
    const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } });
    await unrecordedLateSuccessAlert(
      row,
      { xeroObjectType: "INVOICE", xeroObjectId: invoiceId, xeroObjectNumber: null, bookingId },
      `The invoice the app made in Xero for a failed card refund, ${nameReversalInvoice(invoiceId)}, was voided or deleted there before its Stripe receipt was recorded. Open it in Xero: ${buildXeroInvoiceUrl(invoiceId)}. It stays on record for that refund, so the app makes no other and takes no other number, and the refund's credit note counts again. If you made another invoice in its place, void that one too.`,
      "Failed card refund's reversal invoice was voided in Xero before its receipt (ALP-1102)",
      "voided-before-receipt",
    )();
  } catch (error) {
    logger.error({ err: error, operationId, invoiceId }, "Could not report a reversal invoice voided before its receipt (ALP-1102)");
  }
}
