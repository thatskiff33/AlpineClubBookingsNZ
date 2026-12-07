/**
 * Stripe balance transactions and payouts, turned into the rows the evidence
 * tables hold (#5069, Ledger M8 PR 1b; tables from #5014).
 *
 * Pure: no Stripe call, no database. One home for the mapping (`INV-SSOT`), so
 * the cron sweep and any later back-fill (M9) store the same row for the same
 * Stripe object.
 *
 * What a row may say is limited to what Stripe said about that transaction:
 *
 * - Money is integer cents as Stripe sent it, within the 32-bit columns, and
 *   must add up the way Stripe's does: `amount - fee = net`, and the
 *   `fee_details` components, each in the transaction's currency, sum to `fee`.
 *   A transaction that breaks either is refused, never stored.
 * - The currency is stored as sent (lower case), never normalised.
 * - `paymentIntentId`, `stripeRefundId` and `payoutId` come only from the
 *   transaction's OWN expanded `source`. So `payoutId` is set only on a payout's
 *   own transactions (`payout`, `payout_failure`, `payout_cancel`), never on the
 *   charges a payout swept: which payout carried a charge is Stripe's answer,
 *   read live when the report needs it, not something stored here.
 *
 * A payout's status is stored only when it is one of the five the schema knows;
 * an unknown status is refused, so a new Stripe status is never read as one of
 * ours.
 */
import type { Prisma, StripePayoutStatus } from "@prisma/client";
import type Stripe from "stripe";

export type StripeBalanceEvidenceRow = Prisma.StripeBalanceTransactionEvidenceCreateManyInput;
export type StripePayoutHead = Omit<Prisma.StripePayoutCreateManyInput, "updatedAt">;

/** A Stripe object the evidence tables refuse, and why. Counted by the sweep; never stored. */
export type StripeEvidenceRefusal = { id: string; problem: string };

export type StripeEvidenceMapping<T> = { ok: true; value: T } | ({ ok: false } & StripeEvidenceRefusal);

/**
 * Stripe's payout statuses and the schema's. stripe-node types a payout's status as a plain string, so a status
 * missing here is one the app does not know, and is refused.
 */
const STRIPE_PAYOUT_STATUSES: Readonly<Record<string, StripePayoutStatus>> = {
  pending: "PENDING",
  in_transit: "IN_TRANSIT",
  paid: "PAID",
  failed: "FAILED",
  canceled: "CANCELED",
};

/** The frozen `fee_details` component as stored: Stripe's own fields, the application named by id. */
export type StoredFeeDetail = { type: string; amount: number; currency: string; description: string | null; application: string | null };

/** The cents columns are PostgreSQL `integer`: a value outside 32 bits is refused here, not failed at the insert. */
const INT32_MAX = 2_147_483_647;
const isCents = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= INT32_MAX;
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.trim() === value;
const isCurrency = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z]{3}$/.test(value);
const isUnixSeconds = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const idOf = (value: string | { id: string } | null | undefined): string | null =>
  typeof value === "string" ? value : value && typeof value === "object" ? value.id : null;

/** The ids a transaction's own expanded source names. A source left unexpanded (a bare id) names nothing more. */
function sourceIdentities(source: Stripe.BalanceTransaction["source"]) {
  const none = { sourceId: idOf(source), paymentIntentId: null, stripeRefundId: null, payoutId: null };
  if (!source || typeof source === "string") return none;
  switch (source.object) {
    case "charge":
    case "dispute":
      return { ...none, paymentIntentId: idOf(source.payment_intent) };
    case "refund":
      return { ...none, paymentIntentId: idOf(source.payment_intent), stripeRefundId: source.id };
    case "payout":
      return { ...none, payoutId: source.id };
    default:
      return none;
  }
}

/** One balance transaction as its evidence row, or why it is refused. */
export function balanceTransactionEvidence(txn: Stripe.BalanceTransaction): StripeEvidenceMapping<StripeBalanceEvidenceRow> {
  const id = isId(txn.id) ? txn.id : String(txn.id);
  const refuse = (problem: string) => ({ ok: false as const, id, problem });
  if (!isId(txn.id)) return refuse("it has no Stripe id");
  if (!isId(txn.type) || !isId(txn.reporting_category)) return refuse("it has no type or reporting category");
  if (!isCents(txn.amount) || !isCents(txn.fee) || !isCents(txn.net)) return refuse("its amount, fee or net is not integer cents");
  if (txn.amount - txn.fee !== txn.net) return refuse(`amount ${txn.amount} less fee ${txn.fee} is not net ${txn.net}`);
  if (!isCurrency(txn.currency)) return refuse("its currency is not a three-letter code");
  if (!isUnixSeconds(txn.created)) return refuse("it has no creation time");
  if (!Array.isArray(txn.fee_details)) return refuse("it has no fee_details");
  const feeDetails: StoredFeeDetail[] = [];
  for (const detail of txn.fee_details) {
    if (!isCents(detail.amount) || !isId(detail.type) || !isCurrency(detail.currency)) return refuse("a fee_details component is malformed");
    if (detail.currency.toLowerCase() !== txn.currency.toLowerCase()) return refuse(`a fee_details component is in ${detail.currency}, not the transaction's ${txn.currency}`);
    feeDetails.push({ type: detail.type, amount: detail.amount, currency: detail.currency, description: detail.description ?? null, application: idOf(detail.application) });
  }
  const feeSum = feeDetails.reduce((sum, detail) => sum + detail.amount, 0);
  if (feeSum !== txn.fee) return refuse(`its fee_details sum to ${feeSum}, not its fee ${txn.fee}`);
  return {
    ok: true,
    value: {
      id: txn.id,
      type: txn.type,
      reportingCategory: txn.reporting_category,
      amountCents: txn.amount,
      feeCents: txn.fee,
      netCents: txn.net,
      currency: txn.currency,
      feeDetails,
      ...sourceIdentities(txn.source),
      stripeCreatedAt: new Date(txn.created * 1000),
    },
  };
}

/** One payout as its stored head, or why it is refused. */
export function payoutHead(payout: Stripe.Payout): StripeEvidenceMapping<StripePayoutHead> {
  const id = isId(payout.id) ? payout.id : String(payout.id);
  const refuse = (problem: string) => ({ ok: false as const, id, problem });
  if (!isId(payout.id)) return refuse("it has no Stripe id");
  const status = typeof payout.status === "string" && Object.hasOwn(STRIPE_PAYOUT_STATUSES, payout.status) ? STRIPE_PAYOUT_STATUSES[payout.status] : undefined;
  if (!status) return refuse(`its status ${String(payout.status)} is not one the app knows`);
  if (!isCents(payout.amount)) return refuse("its amount is not integer cents");
  if (!isCurrency(payout.currency)) return refuse("its currency is not a three-letter code");
  if (typeof payout.automatic !== "boolean") return refuse("it does not say whether it is automatic");
  if (!isUnixSeconds(payout.created)) return refuse("it has no creation time");
  if (payout.arrival_date !== null && payout.arrival_date !== undefined && !isUnixSeconds(payout.arrival_date)) return refuse("its arrival date is malformed");
  return {
    ok: true,
    value: {
      id: payout.id,
      amountCents: payout.amount,
      currency: payout.currency,
      status,
      automatic: payout.automatic,
      // Stripe's `arrival_date` is a bank date sent as that date's midnight UTC, and a `@db.Date` keeps the UTC date
      // of the instant it is given, so this stores Stripe's date as Stripe wrote it. No club-time conversion: it is
      // already a civil date, not an instant in the club's day.
      arrivalDate: isUnixSeconds(payout.arrival_date) ? new Date(payout.arrival_date * 1000) : null,
      failureBalanceTransactionId: idOf(payout.failure_balance_transaction),
      stripeCreatedAt: new Date(payout.created * 1000),
    },
  };
}
