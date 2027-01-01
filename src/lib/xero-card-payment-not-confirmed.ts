/**
 * ALP-1312 (`INV-INT-058`): an officer's Retry sent a booking invoice's missing
 * card payment, Xero answered, and the look at the invoice that follows did not
 * find it there. Nothing is linked and the row stays open. A leaf, so the one
 * reader of an error's code (`xero-sync-error-text.ts`) can know it.
 */
import { XERO_CARD_PAYMENT_GONE_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

export class CardPaymentNotConfirmedError extends Error {
  constructor(readonly code: typeof XERO_CARD_PAYMENT_GONE_CODE | typeof XERO_WRITE_UNANSWERED_ERROR_CODE, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CardPaymentNotConfirmedError";
  }
}

/**
 * The invoice was read and the payment is not on it. Xero repeats its first
 * answer to a request for about 6 minutes, so this can be one deleted since:
 * once that has passed, a Retry makes a new one.
 */
export const cardPaymentGone = () =>
  new CardPaymentNotConfirmedError(
    XERO_CARD_PAYMENT_GONE_CODE,
    "Xero answered with a card payment that is no longer on the invoice, so the app did not record it. The payment was probably deleted in Xero a few minutes ago. Press Retry on the invoice's own operation again after ten minutes: Xero should then record a new one.",
  );

/** What a row says then. Its code is an unanswered write's, so the panel knows this one, whose Retry is safe, by its words. */
export const CARD_PAYMENT_NOT_CHECKED_MESSAGE =
  "Xero accepted the card payment, but the app could not read the invoice afterwards to check it is there, so it may already be in Xero. Press Retry on the invoice's own operation: the app looks for the payment there first, and does not send it again if it finds it.";

/** The invoice could not be read, so the payment may be on it: the row says so, as for a write Xero never answered, and its next Retry looks there first. */
export const cardPaymentNotChecked = (cause: unknown) => new CardPaymentNotConfirmedError(XERO_WRITE_UNANSWERED_ERROR_CODE, CARD_PAYMENT_NOT_CHECKED_MESSAGE, { cause });
