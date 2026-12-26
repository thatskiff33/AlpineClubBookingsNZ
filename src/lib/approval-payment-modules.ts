/**
 * The payment modules a school or member whole-lodge approval reads (ALP-1143).
 *
 * NEVER THROWS. The school approval reads this after its commit, where a throw
 * would report a saved approval as failed and skip its emails and audits; the
 * member approval reads it before its transaction, where a throw would refuse an
 * approval that can go ahead. Settings that cannot be read act as both modules
 * off, so nothing is invoiced through Xero, but the reason says which it was:
 * `isEffectiveModuleEnabled` answers "off" to both.
 */
import logger from "@/lib/logger";
import type { ManualInvoiceReason } from "@/lib/manual-invoice-reason";
import { loadEffectiveModuleFlagsStrict } from "@/lib/module-settings";

export type ApprovalPaymentModules =
  | { xeroIntegration: true; internetBankingPayments: boolean; manualInvoiceReason: null }
  | { xeroIntegration: false; internetBankingPayments: boolean; manualInvoiceReason: ManualInvoiceReason };

export async function readApprovalPaymentModules(requestId: string): Promise<ApprovalPaymentModules> {
  try {
    const { xeroIntegration, internetBankingPayments } = await loadEffectiveModuleFlagsStrict();
    return xeroIntegration
      ? { xeroIntegration, internetBankingPayments, manualInvoiceReason: null }
      : { xeroIntegration, internetBankingPayments, manualInvoiceReason: "xero_off" };
  } catch (err) {
    logger.error(
      { err, bookingRequestId: requestId },
      "Failed to read the Xero setting for a booking-request approval; no Xero invoice is raised and admins are asked to invoice by hand"
    );
    return { xeroIntegration: false, internetBankingPayments: false, manualInvoiceReason: "xero_unreadable" };
  }
}
