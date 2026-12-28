import type { Invoice } from "xero-node";

import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import logger from "@/lib/logger";

/**
 * ALP-1198 (`INV-INT-058`): money a member paid on an invoice before the app knew
 * of it, taken up now that it is linked, just as the invoice's own notice from
 * Xero would. Those notices came when nothing here matched them. Called with no
 * transaction open. A failure is logged and answered false, never thrown: the
 * link stands, and the next notice for this invoice, or an officer's sync of the
 * booking from Xero, takes the money up.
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

/** The same for an invoice found by its reference and adopted: paid before this run found it, so no later notice from Xero need come. Nothing paid, nothing read. */
export async function takeUpPaymentsOnAdopted(invoice: Invoice | null, context: Record<string, unknown>): Promise<void> {
  if (!invoice?.invoiceID || (invoice.amountPaid ?? 0) <= 0) return;
  await takeUpPaymentsOnInvoice(invoice.invoiceID, await getClubFormat(), context);
}
