/**
 * #5528 review (`INV-SSOT`): what a member is shown for a Xero invoice. Its
 * number, which is what the member quotes and Xero searches by; else its Xero
 * id in full, as Xero numbers every invoice it creates and a missing number is
 * an edge an officer can still look up by id. One rule for the change's
 * invoice email (`sendSupplementaryInvoiceNotices`) and the booking page's
 * Internet Banking card, for its primary and its change invoices alike.
 */
export function xeroInvoiceDisplayName(invoice: { number: string | null | undefined; id: string }): string {
  return invoice.number?.trim() || invoice.id;
}
