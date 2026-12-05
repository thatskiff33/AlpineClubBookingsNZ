import type { MemberMoneyExportDocumentRole } from "@prisma/client";

/**
 * THE XERO DOCUMENTS THAT CARRY THE JOURNAL'S GST (#5208, #5473): a new primary
 * booking invoice, a supplementary invoice and an edit's credit note. Each one
 * is compared with what Xero returns, and a difference pauses all three. The
 * one list: the type, the stored-role check and the finance card's words all
 * come from it. Pure, so the card can name a flagged document's kind without
 * the server.
 */
export const XERO_TAX_OVERRIDE_DOCUMENT_ROLES = [
  "PRIMARY_BOOKING_INVOICE",
  "SUPPLEMENTARY_BOOKING_INVOICE",
  "MODIFICATION_CREDIT_NOTE",
] as const satisfies readonly MemberMoneyExportDocumentRole[];

export type XeroTaxOverrideDocumentRole = (typeof XERO_TAX_OVERRIDE_DOCUMENT_ROLES)[number];

/** Whether a stored role is one the safeguard writes. */
export function isXeroTaxOverrideDocumentRole(role: string | null): role is XeroTaxOverrideDocumentRole {
  return (XERO_TAX_OVERRIDE_DOCUMENT_ROLES as readonly string[]).includes(role ?? "");
}

/** Every role's words: a role added to the list above does not compile until it is named here. */
const LABELS: Record<XeroTaxOverrideDocumentRole, string> = {
  PRIMARY_BOOKING_INVOICE: "Invoice",
  SUPPLEMENTARY_BOOKING_INVOICE: "Supplementary invoice",
  MODIFICATION_CREDIT_NOTE: "Edit credit note",
};

/**
 * What a flagged document is called on every screen. A row written before
 * #5473, or by the release before it, names no role: it was a primary invoice.
 */
export function xeroTaxOverrideDocumentLabel(role: XeroTaxOverrideDocumentRole | null): string {
  return LABELS[role ?? "PRIMARY_BOOKING_INVOICE"];
}
