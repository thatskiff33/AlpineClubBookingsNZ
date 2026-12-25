/**
 * ALP-1102 (`INV-INT-055`, `INV-INT-029`): A FAILED CARD REFUND'S REVERSAL
 * INVOICE THAT XERO MADE AND THE APP COULD NOT RECORD, as its operation row
 * says it. Client-safe: the record writes these texts and the Xero panels'
 * explanation reads them back.
 *
 * The row carries `XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE`, this message,
 * and the invoice's Xero id in its response payload
 * (`namedReversalInvoiceId`). It is never put in `xeroObjectId`, which would
 * say the invoice IS recorded.
 *
 * The invoice is named by its Xero id and link only. The redactor every stored
 * error and alert goes through blanks the WHOLE text over a number of eight or
 * more digits (`redactSensitiveText`), and `INV-20260001` is one.
 */
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

/** The invoice as a row, an audit entry or an alert names it. */
export function nameReversalInvoice(invoiceId: string): string {
  return `(Xero id ${invoiceId}, ${buildXeroInvoiceUrl(invoiceId)})`;
}

const ANOTHER_REFUNDS_INVOICE = "is already on record for another failed refund";

/** What to do when the invoice reverses another failed refund already. */
export const NEEDS_ITS_OWN_REVERSAL_INVOICE = "One invoice reverses one refund, so make another in Xero for this one and record its number on this operation, or say that none was made.";

/** What the row says. `anotherRefunds`: the invoice is on record as another failed refund's reversal. */
export function unrecordedReversalInvoiceMessage(invoiceId: string, anotherRefunds: boolean): string {
  return anotherRefunds
    ? `Reversal invoice ${nameReversalInvoice(invoiceId)} ${ANOTHER_REFUNDS_INVOICE}. Do not retry. ${NEEDS_ITS_OWN_REVERSAL_INVOICE}`
    : `Xero made reversal invoice ${nameReversalInvoice(invoiceId)}, but the app has not recorded it. Do not retry. Record its number on this operation, or void it in Xero and say that none was made.`;
}

/** What that message says, read back for the explanation: the invoice's link, and whose it is. */
export function readUnrecordedReversalInvoiceMessage(message: string): { link: string | null; anotherRefunds: boolean } {
  const prefix = buildXeroInvoiceUrl("");
  const at = message.indexOf(prefix);
  const id = at === -1 ? null : /^[\w%.-]+/.exec(message.slice(at + prefix.length))?.[0];
  return { link: id ? `${prefix}${id}` : null, anotherRefunds: message.includes(ANOTHER_REFUNDS_INVOICE) };
}

/** What a Retry does once the close has a reversal invoice on record. */
export const RETRY_MAKES_NO_SECOND_INVOICE = "it makes no second invoice.";

/** Why Retry, Requeue and Retry all refuse the row: with the same key Xero returns the same invoice, and once it forgets the key it makes a second. */
export const UNRECORDED_REVERSAL_INVOICE_RETRY_REASON =
  "Xero made this operation's reversal invoice, but the app could not record it. Do not retry: a retry could make a second one. Resolve this operation by hand instead (its error message links to the invoice).";

/** The row itself names an unrecorded reversal invoice and nobody has resolved it: the one reading Retry goes by. */
export function holdsUnrecordedReversalInvoice(row: { lastErrorCode?: string | null; manuallyResolvedAt: Date | null }): boolean {
  return row.lastErrorCode === XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE && row.manuallyResolvedAt === null;
}

/**
 * A guard for the write that puts a row back in the queue: a code stamped after
 * the check above is not cleared by it. Null-safe: a plain `not` is SQL that
 * drops every row with no code, so none of them could be retried.
 */
export const NOT_AN_UNRECORDED_REVERSAL_INVOICE = {
  OR: [{ lastErrorCode: null }, { lastErrorCode: { not: XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } }],
};

/** Thrown when the record failed: the worker fails its row with this code and message, naming the invoice. */
export class ReversalInvoiceRecordFailedError extends Error {
  readonly code = XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE;
  constructor(readonly invoiceId: string, anotherRefunds: boolean, options?: ErrorOptions) {
    super(unrecordedReversalInvoiceMessage(invoiceId, anotherRefunds), options);
    this.name = "ReversalInvoiceRecordFailedError";
  }
}
