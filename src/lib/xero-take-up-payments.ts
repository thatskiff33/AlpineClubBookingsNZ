import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";

/**
 * ALP-1198 (`INV-INT-058`): money a member paid on an invoice before the app knew
 * of it, taken up now that it is linked, just as the invoice's own notice from
 * Xero would. Those notices came when nothing here matched them. Called with no
 * transaction open. A failure is logged and answered false, never thrown: the
 * link stands, and the next notice or the nightly read takes the money up.
 */
export async function takeUpPaymentsOnInvoice(invoiceId: string, format: ClubFormat, context: Record<string, unknown>): Promise<boolean> {
  try {
    const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
    await reconcileXeroInvoice(invoiceId, format);
    return true;
  } catch (error) {
    logger.error({ err: error, invoiceId, ...context }, "Linked an invoice Xero had already made, but could not read its payments (ALP-1198)");
    return false;
  }
}
