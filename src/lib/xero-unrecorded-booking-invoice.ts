/**
 * ALP-1294 (`INV-INT-058`): a booking's invoice Xero made, whose id could not be
 * written on its operation. The run stops there, before the card payment and the
 * email, and its row fails under the code of a create Xero never answered: the
 * app cannot find the invoice again, so nothing sends it a second time until an
 * officer gives its number or says it is not there. A leaf, so the one reader of
 * an error's code can know it.
 */
import { isTransactionContention } from "@/lib/prisma-errors";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

/** The redactor blanks a whole text over a long run of digits, which an invoice number can be: the link then names it alone. */
function nameInvoice(invoiceId: string, invoiceNumber: string | null): string {
  const url = buildXeroInvoiceUrl(invoiceId);
  const numbered = `Invoice ${invoiceNumber} (${url})`;
  return invoiceNumber && redactSensitiveText(numbered) === numbered ? numbered : `The invoice at ${url}`;
}

export class BookingInvoiceNotRecordedError extends Error {
  readonly code = XERO_WRITE_UNANSWERED_ERROR_CODE;

  constructor(readonly invoiceId: string, invoiceNumber: string | null, options?: ErrorOptions) {
    super(`${nameInvoice(invoiceId, invoiceNumber)} is in Xero for this booking, but the app could not record it, so it put no payment on it and did not email it. Use Resolve (fixed in Xero) and give its number: the app then links it.`, options);
    this.name = "BookingInvoiceNotRecordedError";
  }
}

/**
 * The invoice's id is on its operation, but every save of the booking's link lost
 * its wait for the database (ALP-1294). It says so in words of its own: the
 * redactor blanks the database's whole text. No code: the app knows the invoice,
 * so a Retry finishes it and asks an officer for nothing.
 */
class BookingInvoiceNotLinkedError extends Error {
  constructor(invoiceId: string, invoiceNumber: string | null, options?: ErrorOptions) {
    super(`${nameInvoice(invoiceId, invoiceNumber)} is in Xero for this booking, but the database was busy, so the app could not link the booking to it. Press Retry in background: the app then links this invoice and makes no second invoice.`, options);
    this.name = "BookingInvoiceNotLinkedError";
  }
}

/** What a failed save of the link is told as: a lost wait in those words, any other failure as it is. */
export function linkSaveFailure(error: unknown, invoiceId: string, invoiceNumber: string | null): unknown {
  return isTransactionContention(error) ? new BookingInvoiceNotLinkedError(invoiceId, invoiceNumber, { cause: error }) : error;
}
