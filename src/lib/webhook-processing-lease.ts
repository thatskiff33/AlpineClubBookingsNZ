/**
 * The one webhook processing lease (`INV-INT-039`; F16, #1887). Every "claim
 * before you work" marker on an inbound provider event expires after this
 * window, and an expired claim is a crashed prior attempt that a later attempt
 * takes over, fenced so exactly one racer wins:
 *
 * - the Stripe and SES/SNS `ProcessedWebhookEvent` claim
 *   (`webhook-claim-lease.ts`): a PROCESSING claim older than this is taken
 *   over on redelivery; a fresher one forces a provider retry;
 * - a stored Xero inbound event left PROCESSING
 *   (`STALE_PROCESSING_XERO_INBOUND_EVENT_MINUTES` in `xero-stale-operations.ts`
 *   is this value): the automatic worker takes it over.
 *
 * Sized well above a live attempt's usual runtime (seconds) and far below
 * Stripe's redelivery backoff, so a live attempt is not normally pre-empted. A
 * Xero reconcile makes a few calls. Each request is ended at
 * `XERO_REQUEST_TIME_LIMIT_MS` (ALP-1198), so one call, with every retry and
 * rate-limit wait, takes ten minutes at the very most
 * (`xero-request-time-limit-windows.test.ts`). Several such calls in a row can
 * still outlast the lease: a pre-empted attempt is replay-safe (every handler
 * behind a lease is idempotent), though a still-live one can overlap its successor.
 *
 * SNS's default HTTP/S delivery policy gives up within about a minute, before
 * this lease expires, so an SES/SNS takeover only happens under the longer
 * subscription delivery policy `CONFIGURATION.md` documents. Xero's
 * `STALE_RUNNING_XERO_OPERATION_MINUTES` must not exceed this value, or a
 * takeover's reprocess would find the dead attempt's operation still live.
 *
 * A leaf module (#4647), so a handler that sizes its own window from the lease
 * (`unrecognised-stripe-payment.ts`) reads the one value without importing the
 * webhook service that imports it.
 */
export const WEBHOOK_PROCESSING_LEASE_MINUTES = 15;
