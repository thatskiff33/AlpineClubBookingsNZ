import { isCreditNoteSpentOutsideAppError } from "@/lib/xero-credit-note-spent-outside-app";
import { isXeroCashCreditRefusalError } from "@/lib/xero-cash-credit-refusal";
import { RefundNoteDateLockedError } from "@/lib/xero-refund-note-date-locked";
import { isStripeXeroPostingStop } from "@/lib/stripe-xero-posting-payload";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { CardPaymentNotConfirmedError } from "@/lib/xero-card-payment-not-confirmed";
import { xeroWriteWentUnanswered } from "@/lib/xero-json";
import { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import type { StoredXeroInvoiceSendKey } from "@/lib/xero-booking-invoice-outcome";
import { BookingInvoiceUnsettledError } from "@/lib/xero-unrecorded-booking-invoice";
import { ReversalInvoiceRecordFailedError } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * #3462: THE text of a Xero sync failure, read from whatever was thrown. One
 * home, with one fallback, for the outbox's failure writer and the REQUEUE
 * row's operator message, so the two never describe the same throw
 * differently. Redaction is the writer's job, not this function's.
 */
export function xeroSyncErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown Xero sync failure";
}

/**
 * #4218: the `lastErrorCode` an error names for itself, in place of an HTTP
 * status. Null for every other error. The operation stays replayable: a retry
 * sends the allocation again, so it goes through once the credit is restored.
 * #5204: an overpayment spend or return that stopped for finance names its
 * reason the same way.
 */
export function namedXeroErrorCode(error: unknown): string | null {
  if (isCreditNoteSpentOutsideAppError(error)) return error.code;
  // #4997: a Stripe posting held for a Xero lock, or stopped for a reference conflict, names why.
  if (isStripeXeroPostingStop(error)) return error.code;
  // ALP-1102: a reversal invoice made in Xero and not recorded says so.
  if (error instanceof ReversalInvoiceRecordFailedError) return error.code;
  // ALP-1125: a stopped send, and a refused Retry, of an extra invoice. Read by its code: the two classes live beside the worker.
  if (error instanceof Error && (error as { code?: unknown }).code === XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE) return XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE;
  // ALP-1198: a write the app ended at its time limit, which Xero may have made.
  if (error instanceof XeroRequestTimedOutError && error.code) return error.code;
  // ALP-1294, ALP-1270: a booking's invoice Xero made whose id the app could not write down, or that may be there for a cancelled booking.
  if (error instanceof BookingInvoiceUnsettledError) return error.code;
  // ALP-1312: a Retry's card payment Xero answered for that the app did not find on the invoice.
  if (error instanceof CardPaymentNotConfirmedError) return error.code;
  if (isXeroCashCreditRefusalError(error)) return error.code;
  // #4391: a refund request's fresh note whose day Xero has locked.
  if (error instanceof RefundNoteDateLockedError) return error.code;
  // ALP-1270: a write that went out and got no clear answer: the connection dropped, or Xero answered 5xx.
  return xeroWriteWentUnanswered(error) ? XERO_WRITE_UNANSWERED_ERROR_CODE : null;
}

/**
 * ALP-1198 (`INV-INT-058`): what a PARTIAL row records when a later step of a
 * document Xero made, such as its payment, got no clear answer. The
 * payload holds each step's error as thrown. Null where no step ended that way.
 * The invoice's email is no such step: sent twice, it makes nothing twice.
 */
export function unansweredStepErrorFields(responsePayload: unknown): ReturnType<typeof xeroSyncErrorFields> | null {
  const unanswered = unansweredStepError(responsePayload);
  return unanswered ? xeroSyncErrorFields(unanswered) : null;
}

const EMAIL_STEP: StoredXeroInvoiceSendKey = "invoiceSendError";
function unansweredStepError(responsePayload: unknown): unknown {
  const unanswered = Object.entries(responsePayload ?? {}).filter(([step, error]) => step !== EMAIL_STEP && namedXeroErrorCode(error) === XERO_WRITE_UNANSWERED_ERROR_CODE).map(([, error]) => error);
  // ALP-1312: a payment Xero has since accepted says more than an earlier try's error the payload still holds.
  return unanswered.find((error) => error instanceof CardPaymentNotConfirmedError) ?? unanswered[0];
}

/**
 * ALP-1300: what a PARTIAL row says when a card payment was not recorded and a
 * step after it failed too. Where either got no clear answer it says so, in the
 * app's own words for it or in these, never in the raw text of a dropped connection.
 */
export function unfinishedStepsMessage(what: string, responsePayload: unknown): string {
  const unanswered = unansweredStepError(responsePayload);
  if (!unanswered) return `${what} Retry to finish both.`;
  return `${what} ${unanswered instanceof XeroRequestTimedOutError || unanswered instanceof CardPaymentNotConfirmedError ? unanswered.message : "Xero gave no clear answer to the last request. Xero may have received it."}`;
}

/**
 * #4256: the `lastErrorCode` and redacted `lastErrorMessage` a failure records.
 * One home for `failXeroSyncOperation` and the PARTIAL claim's give-back in
 * `xero-operation-retry`, so the two never record the same throw differently.
 */
export function xeroSyncErrorFields(
  error: unknown,
  lastErrorMessage?: string,
): { lastErrorCode: string | null; lastErrorMessage: string } {
  const statusCode = getXeroErrorStatusCode(error);
  return {
    lastErrorCode: namedXeroErrorCode(error) ?? (statusCode ? String(statusCode) : null),
    lastErrorMessage: redactSensitiveText(lastErrorMessage ?? xeroSyncErrorText(error)),
  };
}
