/**
 * ALP-1294, ALP-1270 (`INV-INT-058`): what a run says of a booking's invoice only
 * an officer can settle. First, one Xero made, whose id could not be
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
import { BOOKING_INVOICE_OWN_WORDS } from "@/lib/xero-unanswered-exit";

/** The redactor blanks a whole text over a long run of digits, which an invoice number can be: the link then names it alone. */
function nameInvoice(invoiceId: string, invoiceNumber: string | null): string {
  const url = buildXeroInvoiceUrl(invoiceId);
  const numbered = `Invoice ${invoiceNumber} (${url})`;
  return invoiceNumber && redactSensitiveText(numbered) === numbered ? numbered : `The invoice at ${url}`;
}

/** The row stays one Xero never answered for, whatever this run met: it is held until an officer settles it. */
export class BookingInvoiceUnsettledError extends Error {
  readonly code = XERO_WRITE_UNANSWERED_ERROR_CODE;
}

export class BookingInvoiceNotRecordedError extends BookingInvoiceUnsettledError {
  constructor(readonly invoiceId: string, invoiceNumber: string | null, options?: ErrorOptions) {
    super(`${nameInvoice(invoiceId, invoiceNumber)} ${BOOKING_INVOICE_OWN_WORDS.notRecorded}, so it put no payment on it and did not email it. Use Resolve (fixed in Xero) and give its number: the app then links it.`, options);
    this.name = "BookingInvoiceNotRecordedError";
  }
}

/**
 * ALP-1270: a cancelled booking that owes nothing, whose earlier send may have
 * left an invoice in Xero. `found` lists the ones there; null where Xero could
 * not be asked. The row asks for the number, or for a Retry, which looks again.
 */
export class CancelledBookingInvoiceInDoubtError extends BookingInvoiceUnsettledError {
  constructor(reference: string, found: string[] | null, options?: ErrorOptions) {
    const exit = found
      ? `Xero holds an invoice with the reference "${reference}" (${found.join(", ")}). Use Resolve (fixed in Xero) and give its number: the app then links it, and tells the treasurer what to clear. Or void it in Xero, then press Retry in background.`
      : `The app could not ask Xero for an invoice with the reference "${reference}". Press Retry in background in a few minutes: it looks again, and closes this operation if there is none.`;
    super(`${BOOKING_INVOICE_OWN_WORDS.cancelled}, because Xero never answered an earlier try. ${exit}`, options);
    this.name = "CancelledBookingInvoiceInDoubtError";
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
