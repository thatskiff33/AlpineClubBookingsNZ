/**
 * THE CAPTURE GATE FOR THE STRIPE FEE AND PAYOUT POSTER (#4997 PR 2b).
 *
 * The poster's Xero documents were built against expected provider behaviour
 * (the bank-transaction scope, the idempotency-key window, the lock refusal's
 * wording: `docs/TESTING.md`, "Contract fixtures and sandbox captures"). Until
 * the owner's Xero sandbox capture is recorded and reviewed, no club may switch
 * posting on, and a start date set by any other route posts nothing.
 *
 * `STRIPE_XERO_SANDBOX_CAPTURE` is `null` until then. Only the pull request
 * that commits the recorded capture
 * (`src/test/providers/fixtures/provider-contracts.recorded-sandbox.json`) sets
 * it, to that file's own `reviewedIn` and `capturedOn`;
 * `provider-contracts.test.ts` fails a value that the recorded file does not
 * back. Two places read it, and nothing else decides the release:
 *
 * - `readStripeXeroPostingSwitch` answers "off" while it is `null`, so neither
 *   the enqueue pass nor the outbox handler posts;
 * - `saveStripeXeroPostingSettings` refuses a start date while it is `null`.
 */
export interface StripeXeroSandboxCapture {
  /** The pull request that reviewed the recorded capture, as `#1234`. */
  reviewedIn: string;
  /** The day the capture was recorded, `YYYY-MM-DD`. */
  capturedOn: string;
}

export const STRIPE_XERO_SANDBOX_CAPTURE = null as StripeXeroSandboxCapture | null;

/** Whether the recorded sandbox capture has released Stripe fee and payout posting. */
export function stripeXeroPostingReleased(): boolean {
  return STRIPE_XERO_SANDBOX_CAPTURE !== null;
}

export const STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE =
  "Posting cannot be switched on in this release. These Xero documents have not yet been checked against a recorded Xero sandbox.";
