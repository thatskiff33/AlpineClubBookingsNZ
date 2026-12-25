/**
 * WHAT EVERY CHECK OF A DOCUMENT AN OFFICER MADE BY HAND IN XERO SHARES
 * (`INV-SSOT-001`): a refund credit note (`verifyHandMadeRefundNote`) or a
 * failed card refund's reversal invoice (`verifyHandMadeReversalInvoice`). The
 * number is searched for as typed, never trimmed or repaired, so what is
 * recorded is the text Xero was asked for (`xero-where.ts`).
 */
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { XeroDailyLimitError } from "@/lib/xero-api-client";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { xeroWhereEquals, XeroWhereValueError } from "@/lib/xero-where";

/** The refusal when Xero's daily call limit is spent: nothing to retry until it resets (final review, security low 1). */
const XERO_DAILY_LIMIT_MESSAGE = "Xero's daily limit has been reached; try again tomorrow.";

/** The refusal when Xero is rate-limiting this minute. */
const XERO_BUSY_MESSAGE = "Xero is busy, try again in a minute.";

/** What the officer is told when Xero could not be read: its daily limit, its per-minute limit, or unreachable. */
export function xeroReadFailureMessage(error: unknown, document: "credit note" | "invoice"): string {
  if (error instanceof XeroDailyLimitError) return XERO_DAILY_LIMIT_MESSAGE;
  if (getXeroErrorStatusCode(error) === 429) return XERO_BUSY_MESSAGE;
  return `The app could not reach Xero to check that ${document}. Check Xero is connected, then try again.`;
}

/** The short-retry Xero reads behind an officer's answer: a person waits on them (review, security 4). */
export const HAND_MADE_DOCUMENT_READ = { maxRetries: 1, maxWaitSec: 5, armTransientBreaker: false } as const;

/** The statuses a hand-made document may carry: approved or paid (review, money 3). */
export const HAND_MADE_DOCUMENT_LIVE_STATUSES: readonly string[] = ["AUTHORISED", "PAID"];

/**
 * Xero's filter for the typed number, or the 400 the officer reads when the
 * number cannot be searched for exactly. Nothing has been asked of Xero yet.
 */
export function handMadeDocumentNumberWhere(
  field: "CreditNoteNumber" | "InvoiceNumber",
  number: string,
  refusals: { maxLength: number; invalid: string; edgeSpace: string },
): string {
  if (number.length > refusals.maxLength) throw new ManualBookingPaymentError(refusals.invalid, 400);
  try {
    return xeroWhereEquals(field, number);
  } catch (error) {
    if (!(error instanceof XeroWhereValueError)) throw error;
    // A pasted number often carries a space the officer cannot see, so that case says what to fix.
    throw new ManualBookingPaymentError(error.code === "edge-space" ? refusals.edgeSpace : refusals.invalid, 400);
  }
}
