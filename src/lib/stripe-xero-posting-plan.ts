/**
 * THE STRIPE FEE AND PAYOUT POSTER'S PURE RULES (#4997, PR 2; the interim
 * poster after Ledger M8). No database, no Xero, no clock: the enqueue pass
 * and the handlers (`xero-stripe-provider-postings.ts`) read the facts and
 * call these, so every rule here is unit-tested on its own.
 *
 * - Which Stripe facts post: every fee on the club's Stripe balance in its
 *   currency and on or after the start date, dispute fees excepted (owner,
 *   11 Nov 2026), including a fee on a payment the app did not create and a fee
 *   Stripe charged on its own; and each automatic payout that is paid, in the
 *   club's currency and arriving on or after the start date. A manual payout is
 *   not posted (issue scope).
 * - Keys: one correlation key per Stripe fact, and a Xero idempotency key that
 *   adds the document date, so a fee re-dated after a definite lock refusal is a
 *   new request and an ambiguous retry is the same one.
 * - The reference, `<Stripe id> <Stripe date>`, is built from the evidence
 *   alone, so it is the same whether or not the document was re-dated, and a
 *   lookup by reference never depends on the document date.
 * - A fee dated on or before Xero's lock is re-dated to the first open day
 *   (`firstOpenXeroDocumentDate`); a payout or return is held instead, never
 *   re-dated (owner, 11 Nov 2026).
 * - A fee's GST comes only from Stripe's own `tax` components (or the journal's
 *   R16, when it holds one), never from a rate, under the club's tax categories
 *   (`INV-CONFIG-008`).
 */
import type { StripeBalanceClass } from "@/lib/stripe-balance-classification";
import type { StripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment";
import type { XeroSpendReceiveKind } from "@/lib/xero-bank-transactions";
import { formatCentsPlain } from "@/lib/utils";
import { firstOpenXeroDocumentDate } from "@/lib/xero-period-lock-guard";
import type { MappedXeroTaxCategory } from "@/lib/xero-tax-categories";

/** The stored evidence fields the poster reads. */
export interface StripeFeeFacts {
  id: string;
  type: string;
  reportingCategory: string;
  amountCents: number;
  feeCents: number;
  feeDetails: unknown;
}

/** Stripe's own name for the GST inside a fee, as `fee_details` stores it. */
const STRIPE_TAX_COMPONENT = "tax";

/**
 * The fee a balance transaction carries, in Stripe's sign: positive when Stripe
 * kept it, negative when it gave it back. A fee Stripe charged on its own (its
 * reporting category `fee`, with no `fee` of its own) is the money it took off
 * the balance. Zero means nothing to post.
 */
export function stripeFeeCentsOf(facts: Pick<StripeFeeFacts, "reportingCategory" | "amountCents" | "feeCents">): number {
  if (facts.reportingCategory === "fee" && facts.feeCents === 0) return -facts.amountCents;
  return facts.feeCents;
}

/** The sum of the fee's stored `tax` components, in Stripe's sign; null when the stored components are unreadable. */
export function stripeFeeTaxComponentCents(feeDetails: unknown): number | null {
  if (!Array.isArray(feeDetails)) return null;
  let cents = 0;
  for (const detail of feeDetails) {
    const { type, amount } = (detail ?? {}) as { type?: unknown; amount?: unknown };
    if (typeof type !== "string" || typeof amount !== "number" || !Number.isSafeInteger(amount)) return null;
    if (type === STRIPE_TAX_COMPONENT) cents += amount;
  }
  return cents;
}

export type StripeXeroIneligible = { eligible: false; reason: string };
export type StripeXeroEligibility = { eligible: true } | StripeXeroIneligible;

const sameCurrency = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** Whether one balance transaction's fee posts. Dates are club calendar days, `YYYY-MM-DD`. */
export function stripeFeeEligibility(input: {
  cls: StripeBalanceClass;
  feeCents: number;
  currency: string;
  baseCurrency: string;
  stripeDate: string;
  postFrom: string;
}): StripeXeroEligibility {
  if (input.feeCents === 0) return { eligible: false, reason: "it carries no fee" };
  // #4911: a dispute's balance transactions are never posted here.
  if (input.cls === "DISPUTE") return { eligible: false, reason: "it is a dispute" };
  if (!sameCurrency(input.currency, input.baseCurrency)) return { eligible: false, reason: `it is in ${input.currency}, not ${input.baseCurrency}` };
  if (input.stripeDate < input.postFrom) return { eligible: false, reason: `it is dated ${input.stripeDate}, before the start date ${input.postFrom}` };
  return { eligible: true };
}

/** Whether one payout's transfer posts. `arrivalDate` is Stripe's bank date, `YYYY-MM-DD`, or null. */
export function stripePayoutEligibility(input: {
  status: string;
  automatic: boolean;
  currency: string;
  baseCurrency: string;
  arrivalDate: string | null;
  postFrom: string;
}): StripeXeroEligibility {
  if (input.status !== "PAID") return { eligible: false, reason: `Stripe says it is ${input.status}, not paid` };
  if (!input.automatic) return { eligible: false, reason: "it is a manual payout, which Stripe cannot attribute" };
  if (!sameCurrency(input.currency, input.baseCurrency)) return { eligible: false, reason: `it is in ${input.currency}, not ${input.baseCurrency}` };
  if (input.arrivalDate === null) return { eligible: false, reason: "Stripe gave it no arrival date" };
  if (input.arrivalDate < input.postFrom) return { eligible: false, reason: `it arrived ${input.arrivalDate}, before the start date ${input.postFrom}` };
  return { eligible: true };
}

/** The app-side key of one Stripe fact: one per fact, never dated, so it never changes. */
export const stripeXeroCorrelationKeys = {
  fee: (balanceTransactionId: string) => `stripe-fee:${balanceTransactionId}:v1`,
  payout: (payoutId: string) => `stripe-payout:${payoutId}:v1`,
  payoutReturn: (payoutId: string, failureBalanceTransactionId: string) => `stripe-payout-return:${payoutId}:${failureBalanceTransactionId}:v1`,
};

/** The Xero idempotency key: the fact's key and the document date it is sent under. */
export function stripeXeroIdempotencyKey(correlationKey: string, documentDate: string): string {
  return `${correlationKey}:${documentDate}`;
}

/** The Xero reference: Stripe's id and the Stripe date, whatever date the document carries. */
export function stripeXeroReference(stripeId: string, stripeDate: string): string {
  return `${stripeId} ${stripeDate}`;
}

/** Generic wording, with no member data. A re-dated fee says so, so the treasurer can find it in Xero. */
export function stripeFeeLineDescription(input: { receive: boolean; redated: boolean; stripeDate: string }): string {
  const what = input.receive ? "Stripe fee refund" : "Stripe fee";
  return input.redated ? `${what}, re-dated after Xero lock, Stripe date ${input.stripeDate}` : what;
}

export type StripeFeeTaxPlan =
  | { ok: true; category: MappedXeroTaxCategory; taxAmountCents: number; claimsInputGst: boolean }
  | { ok: false; problem: string };

/**
 * The tax category and tax of a fee's one line (#4997, on M8's fee-tax setting,
 * `INV-CONFIG-008`). Input GST is claimed only when the club chose it and the
 * Stripe date is GST-registered (`stripeFeeTaxTreatmentOn`, applied by the
 * caller as `treatment`), and then only Stripe's own `tax` components, under
 * Sales tax on expenses. When the journal already holds the fee's R16, its
 * input-GST cents are the answer instead, so Xero and the journal never
 * disagree. Anything else is the whole fee with no tax, under Exempt. An
 * unregistered Stripe date sends no tax type at all (the wrapper's NoTax).
 */
export function planStripeFeeTax(input: {
  feeCents: number;
  /** The treatment in force on the Stripe date, already narrowed by registration. */
  treatment: StripeFeeTaxTreatment;
  registered: boolean;
  /** Stripe's `tax` components, in Stripe's sign; null when they cannot be read. */
  taxComponentCents: number | null;
  /** The input-GST cents the fee's R16 posted, or null when the journal holds no R16 for it. */
  journalInputGstCents: number | null;
}): StripeFeeTaxPlan {
  const fee = Math.abs(input.feeCents);
  let claimed: number;
  if (input.journalInputGstCents !== null) {
    claimed = input.journalInputGstCents;
  } else if (input.treatment === "INPUT_GST") {
    if (input.taxComponentCents === null) return { ok: false, problem: "its stored fee_details cannot be read, so its GST is unknown" };
    if (input.taxComponentCents !== 0 && Math.sign(input.taxComponentCents) !== Math.sign(input.feeCents)) {
      return { ok: false, problem: "Stripe's tax component runs the other way from its fee" };
    }
    claimed = Math.abs(input.taxComponentCents);
  } else {
    claimed = 0;
  }
  if (!Number.isSafeInteger(claimed) || claimed < 0 || claimed > fee) return { ok: false, problem: `its input GST of ${formatCentsPlain(claimed)} does not fit inside the fee of ${formatCentsPlain(fee)}` };
  if (claimed > 0 && !input.registered) return { ok: false, problem: "the journal claims input GST on a fee dated in a period the club is not GST-registered for" };
  return claimed > 0
    ? { ok: true, category: "SALES_TAX_ON_EXPENSES", taxAmountCents: claimed, claimsInputGst: true }
    : { ok: true, category: "EXEMPT", taxAmountCents: 0, claimsInputGst: false };
}

export interface StripeFeeDocumentPlan {
  kind: XeroSpendReceiveKind;
  /** The positive amount of the one line, tax included. */
  amountCents: number;
  documentDate: string;
  redated: boolean;
  description: string;
}

/**
 * A fee's Spend Money (Stripe kept it) or Receive Money (Stripe gave it back),
 * dated on its Stripe date or, when that is on or before `lockDay`, the first
 * open day after it. Never held, never any other date.
 */
export function planStripeFeeDocument(input: { feeCents: number; stripeDate: string; lockDay: string | null }): StripeFeeDocumentPlan {
  if (!Number.isSafeInteger(input.feeCents) || input.feeCents === 0) throw new Error("A Stripe fee posting needs a non-zero whole fee in cents.");
  const receive = input.feeCents < 0;
  const { date, redated } = firstOpenXeroDocumentDate(input.stripeDate, input.lockDay);
  return {
    kind: receive ? "RECEIVE" : "SPEND",
    amountCents: Math.abs(input.feeCents),
    documentDate: date,
    redated,
    description: stripeFeeLineDescription({ receive, redated, stripeDate: input.stripeDate }),
  };
}

/** A payout or return: sent on its own Stripe date, or held while that date is locked. Never re-dated. */
export function planStripePayoutSend(input: { stripeDate: string; lockDay: string | null }): { send: true; documentDate: string } | { send: false; hold: "HOLD_PERIOD_LOCKED" } {
  if (input.lockDay !== null && input.stripeDate <= input.lockDay) return { send: false, hold: "HOLD_PERIOD_LOCKED" };
  return { send: true, documentDate: input.stripeDate };
}
