/**
 * What one Stripe balance transaction is, to the member-money journal (#5069,
 * Ledger M8 PR 1b). The ONE home of the classification (`INV-SSOT`): the
 * clearing report reads it, and M8 PR 2's fee and payout postings are to read
 * it, never a copy.
 *
 * Pure, and by Stripe id only: a transaction is matched to the journal through
 * the event key its own ids name (`capture:<intent>` for an R06 capture,
 * `refund:<refund>` for an R12 refund, from `memberMoneyEventKeys`), to a
 * payment the app did not create through an `UnrecognisedStripePayment` row's
 * intent or charge id, and to a dispute through Stripe's reporting category or
 * a `StripeDispute` row's id. Never by amount or time: two transactions of the
 * same size on the same day are never confused.
 *
 * Classes:
 * - `MEMBER_CAPTURE_JOURNALLED` / `MEMBER_CAPTURE_NOT_JOURNALLED`: a card
 *   capture of a payment the app created, with or without its R06.
 * - `MEMBER_REFUND_JOURNALLED` / `MEMBER_REFUND_NOT_JOURNALLED`: a refund with or
 *   without its R12; a refund Stripe failed later, with or without the reversal
 *   of that R12.
 * - `UNRECOGNISED_PAYMENT`: a payment the app did not create, or a refund of one,
 *   that the journal does not hold (a journal match wins: an intent first
 *   recorded unrecognised and later matched and journalled is the member's).
 * - `DISPUTE` (#4911 handles disputes), `PAYOUT`, `PAYOUT_FAILURE` (a payout
 *   the bank returned or Stripe cancelled), `ADJUSTMENT`, and `OTHER` (a Stripe
 *   fee charged on its own, or anything else).
 */
import { memberMoneyEventKeys } from "@/lib/member-money";
import type { StripeBalanceEvidenceRow } from "@/lib/stripe-balance-evidence";

export const STRIPE_BALANCE_CLASSES = [
  "MEMBER_CAPTURE_JOURNALLED",
  "MEMBER_CAPTURE_NOT_JOURNALLED",
  "MEMBER_REFUND_JOURNALLED",
  "MEMBER_REFUND_NOT_JOURNALLED",
  "UNRECOGNISED_PAYMENT",
  "DISPUTE",
  "PAYOUT",
  "PAYOUT_FAILURE",
  "ADJUSTMENT",
  "OTHER",
] as const;
export type StripeBalanceClass = (typeof STRIPE_BALANCE_CLASSES)[number];

/** The stored fields classification reads: types and Stripe ids, never money or time. */
export type StripeBalanceFacts = Pick<StripeBalanceEvidenceRow, "type" | "reportingCategory" | "sourceId" | "paymentIntentId" | "stripeRefundId">;

/** What the database knows, by id. Each set holds only Stripe ids or journal event keys. */
export interface StripeBalanceClassificationContext {
  /** Event keys of journals that moved Stripe clearing. */
  journalledEventKeys: ReadonlySet<string>;
  /** Event keys of journals a reversal journal reversed (a failed refund's R12, reversed). */
  reversedEventKeys: ReadonlySet<string>;
  /** `UnrecognisedStripePayment` intent ids and charge ids, in one set. */
  unrecognisedPaymentIds: ReadonlySet<string>;
  /** `StripeDispute.stripeDisputeId`s. */
  disputeIds: ReadonlySet<string>;
}

/**
 * The journal entry a journalled transaction is matched to: the event key, and
 * whether the match is the reversal OF that event rather than the event itself.
 */
export type StripeBalanceJournalMatch = { eventKey: string; reversal: boolean };

export type StripeBalanceClassification = { class: StripeBalanceClass; journal: StripeBalanceJournalMatch | null };

const CHARGE_TYPES = new Set(["charge", "payment"]);
const REFUND_TYPES = new Set(["refund", "payment_refund"]);
const REFUND_FAILURE_TYPES = new Set(["refund_failure", "payment_failure_refund"]);
const PAYOUT_FAILURE_TYPES = new Set(["payout_failure", "payout_cancel"]);
const DISPUTE_CATEGORIES = new Set(["dispute", "dispute_reversal"]);

/** A key builder refuses an id it could not tell apart from another; such an id matches no journal event. */
function keyOf(build: (id: string) => string, id: string | null | undefined): string | null {
  if (!id) return null;
  try {
    return build(id);
  } catch {
    return null;
  }
}

export function classifyStripeBalanceTransaction(
  facts: StripeBalanceFacts,
  context: StripeBalanceClassificationContext,
): StripeBalanceClassification {
  const is = (cls: StripeBalanceClass, journal: StripeBalanceJournalMatch | null = null): StripeBalanceClassification => ({ class: cls, journal });
  const { type, reportingCategory, sourceId, paymentIntentId, stripeRefundId } = facts;

  if (DISPUTE_CATEGORIES.has(reportingCategory) || (sourceId && context.disputeIds.has(sourceId))) return is("DISPUTE");
  if (type === "payout") return is("PAYOUT");
  if (PAYOUT_FAILURE_TYPES.has(type)) return is("PAYOUT_FAILURE");
  if (type === "adjustment") return is("ADJUSTMENT");

  // A journal match wins over an `UnrecognisedStripePayment` row: an intent the app created but could not match at
  // first (APP_INTENT_NO_TRANSACTION, APP_INTENT_NOT_PRIMARY) keeps its row after it is matched and journalled.
  const unrecognised = [paymentIntentId, sourceId].some((id) => id && context.unrecognisedPaymentIds.has(id));
  if (CHARGE_TYPES.has(type)) {
    const capture = keyOf(memberMoneyEventKeys.capture, paymentIntentId);
    if (capture && context.journalledEventKeys.has(capture)) return is("MEMBER_CAPTURE_JOURNALLED", { eventKey: capture, reversal: false });
    if (unrecognised) return is("UNRECOGNISED_PAYMENT");
    return is(capture ? "MEMBER_CAPTURE_NOT_JOURNALLED" : "OTHER");
  }
  if (REFUND_TYPES.has(type) || REFUND_FAILURE_TYPES.has(type)) {
    const refund = keyOf(memberMoneyEventKeys.refund, stripeRefundId);
    const failed = REFUND_FAILURE_TYPES.has(type);
    const journalled = refund !== null && (failed ? context.reversedEventKeys.has(refund) : context.journalledEventKeys.has(refund));
    if (journalled) return is("MEMBER_REFUND_JOURNALLED", { eventKey: refund, reversal: failed });
    if (unrecognised) return is("UNRECOGNISED_PAYMENT");
    return is(refund ? "MEMBER_REFUND_NOT_JOURNALLED" : "OTHER");
  }
  return is("OTHER");
}
