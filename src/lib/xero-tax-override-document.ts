import type { MemberMoneyExportDocumentRole } from "@prisma/client";

/**
 * THE XERO DOCUMENTS THAT CARRY THE JOURNAL'S GST (#5208, #5473): a new primary
 * booking invoice, a supplementary invoice and an edit's credit note. Each one
 * is compared with what Xero returns, and a difference pauses all three. Pure,
 * so the finance card can name a flagged document's kind without the server.
 */
export type XeroTaxOverrideDocumentRole = Extract<
  MemberMoneyExportDocumentRole,
  "PRIMARY_BOOKING_INVOICE" | "SUPPLEMENTARY_BOOKING_INVOICE" | "MODIFICATION_CREDIT_NOTE"
>;

/**
 * What a flagged document is called on every screen. A row written before
 * #5473, or by the release before it, names no role: it was a primary invoice.
 */
export function xeroTaxOverrideDocumentLabel(role: XeroTaxOverrideDocumentRole | null): string {
  if (role === "SUPPLEMENTARY_BOOKING_INVOICE") return "Supplementary invoice";
  if (role === "MODIFICATION_CREDIT_NOTE") return "Edit credit note";
  return "Invoice";
}
