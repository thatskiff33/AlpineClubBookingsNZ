import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { reconcileXeroInvoice } from "@/lib/xero-inbound/invoice";
import { CARD_REFUND_REVERSAL_INVOICE_ROLE, CARD_REFUND_REVERSAL_PAYMENT_ROLE, reversalLinkOfClose } from "@/lib/xero-card-refund-reversal-outbox";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { NO_LIVE_REVERSAL_ADVICE, REPLACE_REVERSAL_LABEL } from "@/lib/xero-resolve-reversal-copy";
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
 * another (`INV-INT-055`), which stands in Xero uncounted until its number is
 * recorded, so they are told once where to record it (ALP-1160).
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
  await reportVoided({ operationId, invoiceId: invoice.xeroObjectId, bookingId: close.bookingId });
  return true;
}

/**
 * Read a recorded invoice from Xero again where no later run will. An officer
 * is told, once, of one that could not be read: a void made before its link
 * would go on counting as cover.
 */
export async function rereadTellingOfficers({ operationId, invoiceId, bookingId }: RecordedReversalInvoice): Promise<void> {
  if (await rereadRecordedReversalInvoice(invoiceId)) return;
  await tellOfficersOnce({ operationId, invoiceId, bookingId }, {
    later: "unread",
    message: `The invoice on record as a failed card refund's reversal, ${nameReversalInvoice(invoiceId)}, could not be read again from Xero. Open it there and check it is still approved or paid: ${buildXeroInvoiceUrl(invoiceId)}. If it was voided, the app still counts it: replay its notice under Inbound Events. If another was made in its place, then press "${REPLACE_REVERSAL_LABEL}" on the operation.`,
    warning: "Failed card refund's reversal invoice could not be read again (ALP-1102)",
  });
}

interface RecordedReversalInvoice { operationId: string; invoiceId: string; bookingId: string }

const reportVoided = (invoice: RecordedReversalInvoice) =>
  tellOfficersOnce(invoice, {
    later: "voided-before-receipt",
    message: `The invoice the app made in Xero for a failed card refund, ${nameReversalInvoice(invoice.invoiceId)}, was voided or deleted there before its Stripe receipt was recorded. Open it in Xero: ${buildXeroInvoiceUrl(invoice.invoiceId)}. The app makes no other, and the refund's credit note counts again, unless it was voided too. If you made another invoice in its place, open the operation under Xero operations and press "${REPLACE_REVERSAL_LABEL}". ${NO_LIVE_REVERSAL_ADVICE}`,
    warning: "Failed card refund's reversal invoice was voided in Xero before its receipt (ALP-1102)",
  });

/** One alert ever for each thing said of an invoice (`later`), stored and sent again if it fails. Never throws. */
async function tellOfficersOnce({ operationId, invoiceId, bookingId }: RecordedReversalInvoice, { later, message, warning }: { later: string; message: string; warning: string }): Promise<void> {
  try {
    const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } });
    await unrecordedLateSuccessAlert(row, { xeroObjectType: "INVOICE", xeroObjectId: invoiceId, xeroObjectNumber: null, bookingId }, message, warning, later)();
  } catch (error) {
    logger.error({ err: error, operationId, invoiceId, later }, "Could not tell the officers of a recorded reversal invoice (ALP-1102)");
  }
}
