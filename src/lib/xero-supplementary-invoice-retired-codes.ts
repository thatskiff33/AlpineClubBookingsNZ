/**
 * The codes on a supplementary invoice that was retired while it waited for its
 * card payment (#3641, `INV-PAY-104`). A leaf with no imports (ALP-1328): the
 * card receipt's recorder reads them too, and the rules beside them
 * (`xero-supplementary-invoice-capture-rules.ts`) reach that recorder.
 */

/**
 * The code the reaper stamps on an operation it retires, and the ONLY code the
 * late-success re-queue will revive. An operation CANCELLED for any other reason (an
 * officer withdrew the ask, the booking was settled by hand) stays retired
 * whatever happens to its PaymentIntent afterwards.
 */
export const STALE_WAITING_PAYMENT_ERROR_CODE = "STALE_WAITING_PAYMENT";

/**
 * The payment was captured and this invoice was deliberately NOT issued, and an
 * officer was told. The stamp IS the alert's claim: it is written by a
 * status-and-code guarded `updateMany`, so a replayed webhook, or the confirm
 * route racing it, finds nothing to claim and alerts nobody a second time.
 */
export const CAPTURED_NOT_ISSUED_ERROR_CODE = "STALE_WAITING_PAYMENT_CAPTURED";

/**
 * Which retired rows a capture may still revive, or was alerted about.
 * `STALE_WAITING_PAYMENT_COVERED` is absent: that stamp is terminal. One list
 * for the release, the keep and what other changes' invoices claim of a carried
 * payment (`INV-PAY-191`).
 */
export const RETIRED_INVOICE_CANDIDATE_CODES = [
  STALE_WAITING_PAYMENT_ERROR_CODE,
  CAPTURED_NOT_ISSUED_ERROR_CODE,
] as const;
