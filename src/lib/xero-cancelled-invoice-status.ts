import { asRecord, readString } from "@/lib/xero-json";

/** The Xero statuses of an invoice that bills nothing any more. Xero never reverses either. */
const CANCELLED_INVOICE_STATUSES: readonly string[] = ["VOIDED", "DELETED"];

/**
 * `invoiceStatus` in upper case when Xero has voided or deleted the invoice,
 * else null. The one test (`INV-SSOT`) for a card refund reversal's link
 * (`INV-PAY-151`) and a supplementary invoice's (`INV-PAY-180`).
 */
export function cancelledInvoiceStatus(invoiceStatus: unknown): string | null {
  const status = typeof invoiceStatus === "string" ? invoiceStatus.trim().toUpperCase() : "";
  return CANCELLED_INVOICE_STATUSES.includes(status) ? status : null;
}

/**
 * What an inbound read of a voided or deleted invoice records on its
 * supplementary-invoice link (#5561, `INV-PAY-180`): the status, and nothing
 * else. The link stays ACTIVE, because the writers that must not bill an edit
 * twice read an active link as "already invoiced". Two readers leave it out: the
 * one that adds up what the invoices bill (`supplementaryBilledCents`), and an
 * officer's Retry, which may bill the change again (`INV-PAY-183`).
 */
export function cancelledSupplementaryInvoiceStamp(
  role: string,
  invoiceStatus: unknown,
): { metadata: { status: string }; mergeMetadata: true } | null {
  if (role !== "SUPPLEMENTARY_INVOICE") return null;
  const status = cancelledInvoiceStatus(invoiceStatus);
  return status ? { metadata: { status }, mergeMetadata: true } : null;
}

/** Whether an invoice link records that Xero voided or deleted its invoice. */
export function isInvoiceLinkCancelledInXero(metadata: unknown): boolean {
  return cancelledInvoiceStatus(readString(asRecord(metadata)?.status)) !== null;
}
