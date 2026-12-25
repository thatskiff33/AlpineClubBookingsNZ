import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { reconcileXeroInvoice } from "@/lib/xero-inbound/invoice";
import { nameReversalInvoice } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * ALP-1102 (`INV-INT-054`, `INV-INT-055`): read a reversal invoice from Xero
 * once more after it was recorded, so a void that landed before its link did
 * retires that link at once (`retiredCardRefundReversalLink`): Xero sends no
 * later change for it. Called after the record commits, never inside it. For an
 * officer's own invoice, and for the app's own when its row had told the
 * officers they may void it. Never throws: a read that fails is alerted.
 */
export async function rereadRecordedReversalInvoice(invoiceId: string): Promise<void> {
  try {
    await reconcileXeroInvoice(invoiceId, await clubFormatValues());
  } catch (error) {
    logger.error({ err: error, invoiceId }, "Could not re-read a reversal invoice after recording it (ALP-1102)");
    await notifyXeroSyncError({
      errorType: "refund-ledger-divergence",
      operation: `xero-resolve-hand-made-reversal:${invoiceId}`,
      errorMessage: `Xero invoice ${nameReversalInvoice(invoiceId)} was recorded as a failed card refund's reversal, but the app could not read it again afterwards. Check it is still approved or paid in Xero.`,
    }).catch(() => undefined);
  }
}
