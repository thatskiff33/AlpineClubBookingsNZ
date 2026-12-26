/**
 * Why an approved school or member whole-lodge booking has to be invoiced by
 * hand (ALP-1143), and what the officer and the admins are told about it. "The
 * Xero module is off" is said only when the settings were read and said so. A
 * leaf module with no imports: the approvals panel, the admin emails and the
 * email registry's preview all take their words from here (`INV-SSOT-001`).
 */

/** Null, wherever an approval answers this, means it asked nobody to invoice by hand. */
export type ManualInvoiceReason = "xero_off" | "xero_unreadable";

const XERO_UNREADABLE_SENTENCE = "The Xero setting could not be read, so no Xero invoice was raised.";

/** The admins' emails: the sentence before "Please invoice ... manually". */
export function manualInvoiceEmailNote(reason: ManualInvoiceReason): string {
  return reason === "xero_unreadable"
    ? XERO_UNREADABLE_SENTENCE
    : "The Xero module is currently off, so no invoice was raised automatically.";
}

/** The officer's message after a school approval. */
export function schoolManualInvoiceSentence(reason: ManualInvoiceReason): string {
  return reason === "xero_unreadable"
    ? `${XERO_UNREADABLE_SENTENCE} One has to be made by hand. Check email delivery.`
    : "The Xero module is off, so manual invoicing is required. Check email delivery.";
}

/** The officer's message after a member whole-lodge approval. */
export function memberManualInvoiceSentence(reason: ManualInvoiceReason): string {
  return reason === "xero_unreadable"
    ? `${XERO_UNREADABLE_SENTENCE} One has to be made by hand, and admins have been emailed to do it. The member has been told an invoice is coming.`
    : "The Xero module is off, so admins have been emailed to invoice the member manually — the member has been told an invoice is coming.";
}
