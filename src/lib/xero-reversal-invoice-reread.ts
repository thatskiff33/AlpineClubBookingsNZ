import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { reconcileXeroInvoice } from "@/lib/xero-inbound/invoice";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { unrecordedLateSuccessAlert } from "@/lib/xero-success-after-resolution-alert";
import { nameReversalInvoice } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * ALP-1102 (`INV-INT-054`, `INV-INT-055`): read a recorded reversal invoice
 * from Xero again, so a void that landed before its link did retires that link
 * at once (`retiredCardRefundReversalLink`): Xero sends no later change for it.
 * Called after an officer's number is recorded, and by the worker before every
 * receipt; never inside a transaction. Never throws: false when it could not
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
 * Tell the officers, once, that the worker found its invoice voided before the
 * receipt. The row may have told them to void it and make another
 * (`INV-INT-055`); this one is on record now, so another's number is refused
 * and that invoice would stand in Xero uncounted. Never throws.
 */
export async function reportReversalVoidedBeforeReceipt({ operationId, invoiceId, bookingId }: { operationId: string; invoiceId: string; bookingId: string }): Promise<void> {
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
