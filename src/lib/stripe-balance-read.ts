/**
 * Read-only Stripe balance and payout reads (#5069, Ledger M8 PR 1b).
 *
 * The provider evidence the clearing report and the later fee and payout
 * postings (R16/R17) stand on: the club's balance transactions and its payouts.
 * Every function here only reads. None creates, updates or cancels anything in
 * Stripe, and none carries an idempotency key or metadata, so the money-moving
 * wrappers in `@/lib/stripe` are untouched by construction.
 *
 * Each request is bounded with no retries (`boundedStripeRequest`): a cron
 * sweep must not wait stripe-node's default 80 seconds and its retries. Pages
 * are read one request at a time until Stripe says there are no more.
 *
 * The restricted key needs read access to "Balance transactions" and
 * "Payouts" (DEPLOYMENT.md); without it Stripe answers a permission error,
 * which the caller reports, never guesses around.
 */
import "server-only";

import type Stripe from "stripe";
import { boundedStripeRequest, getStripe } from "@/lib/stripe";
import { getOperationalStripeSecretKey } from "@/lib/stripe-config";
import { stripeTestClientOverride } from "@/lib/stripe-test-client-override";

/** One request's bound. A page of 100 balance transactions with their sources is a few hundred KB at most. */
export const STRIPE_BALANCE_READ_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;

/** Stripe's list shape, as far as paging needs it. */
type Page<T> = { data: T[]; has_more: boolean };

/**
 * Every item of a list, read page by page with `starting_after`, newest first as
 * Stripe returns it. A request that fails fails the whole read: a partial list
 * is never returned as if it were complete.
 */
async function readAllPages<T extends { id: string }>(
  fetchPage: (startingAfter: string | undefined) => Promise<Page<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await fetchPage(startingAfter);
    items.push(...page.data);
    const last = page.data.at(-1);
    if (!page.has_more || !last) return items;
    startingAfter = last.id;
  }
}

/** Unix seconds, as Stripe's `created` filter takes them, rounded down so the bound never skips the first second. */
export function stripeUnixSeconds(at: Date): number {
  return Math.floor(at.getTime() / 1000);
}

/**
 * Whether this club can read Stripe at all: a secret key is stored (or a test
 * has installed its client). A club with Stripe unconfigured runs nothing.
 */
export async function isStripeReadable(): Promise<boolean> {
  if (stripeTestClientOverride()) return true;
  return Boolean(await getOperationalStripeSecretKey());
}

/**
 * Every balance transaction created at or after `since` (and before `until`,
 * when given), each with its `source` expanded, so the charge, refund, payout or
 * dispute it moved money for is read from the same reply.
 */
export async function listBalanceTransactionsSince(
  since: Date,
  until?: Date,
): Promise<Stripe.BalanceTransaction[]> {
  const stripe = await getStripe();
  const created: Stripe.RangeQueryParam = { gte: stripeUnixSeconds(since) };
  if (until) created.lt = stripeUnixSeconds(until);
  return readAllPages((startingAfter) =>
    stripe.balanceTransactions.list(
      { created, limit: PAGE_SIZE, expand: ["data.source"], ...(startingAfter ? { starting_after: startingAfter } : {}) },
      boundedStripeRequest(STRIPE_BALANCE_READ_TIMEOUT_MS),
    ),
  );
}

/** What one payout carried, or why Stripe cannot say. */
export type PayoutBalanceTransactions =
  | { listable: true; transactions: Stripe.BalanceTransaction[] }
  | { listable: false; reason: string };

/**
 * The balance transactions one payout carried, its own `payout` transaction
 * among them. Stripe lists these only for an automatic payout: for a manual one
 * it refuses the filter, or lists nothing, and either is returned as not
 * listable with Stripe's reason, never as an empty payout. Any other failure
 * (permission, network) throws.
 */
export async function listPayoutBalanceTransactions(payoutId: string): Promise<PayoutBalanceTransactions> {
  const stripe = await getStripe();
  let transactions: Stripe.BalanceTransaction[];
  try {
    transactions = await readAllPages((startingAfter) =>
      stripe.balanceTransactions.list(
        { payout: payoutId, limit: PAGE_SIZE, expand: ["data.source"], ...(startingAfter ? { starting_after: startingAfter } : {}) },
        boundedStripeRequest(STRIPE_BALANCE_READ_TIMEOUT_MS),
      ),
    );
  } catch (error) {
    // Stripe refuses the payout filter for a manual payout with a 400 invalid request; any refusal of this one
    // filter means Stripe will not say what the payout carried, so it is reported, not retried another way.
    if (isInvalidRequest(error)) return { listable: false, reason: error.message };
    throw error;
  }
  if (transactions.length === 0) return { listable: false, reason: "Stripe lists no balance transactions for this payout." };
  return { listable: true, transactions };
}

/** Every payout created at or after `since`. */
export async function listPayoutsSince(since: Date): Promise<Stripe.Payout[]> {
  const stripe = await getStripe();
  return readAllPages((startingAfter) =>
    stripe.payouts.list(
      { created: { gte: stripeUnixSeconds(since) }, limit: PAGE_SIZE, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      boundedStripeRequest(STRIPE_BALANCE_READ_TIMEOUT_MS),
    ),
  );
}

/** One payout, as Stripe holds it now. */
export async function retrievePayout(payoutId: string): Promise<Stripe.Payout> {
  const stripe = await getStripe();
  return stripe.payouts.retrieve(payoutId, {}, boundedStripeRequest(STRIPE_BALANCE_READ_TIMEOUT_MS));
}

/**
 * The SDK puts its CLASS name in `type` (`stripe-errors.ts` explains why the API type is `rawType`); these two checks
 * want the class, which says what HTTP answer Stripe gave whatever the API type.
 */
function isInvalidRequest(error: unknown): error is Error & { type: string } {
  return error instanceof Error && (error as { type?: unknown }).type === "StripeInvalidRequestError";
}

/**
 * Whether a Stripe failure is the restricted key lacking a read permission:
 * Stripe answers 403 (`StripePermissionError`) for a restricted key without the
 * resource's read access. The sweep reports it as a warning for the operator to
 * grant, not as a failure every 15 minutes.
 */
export function isStripePermissionError(error: unknown): boolean {
  return error instanceof Error && (error as { type?: unknown }).type === "StripePermissionError";
}
