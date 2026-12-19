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
 *   adds the document date and a short hash of the body's material fields, so a
 *   fee re-dated after a definite lock refusal, or a body remapped after a
 *   refusal, is a new request and an ambiguous retry is the same one.
 * - What the handler does with what Xero holds under a reference
 *   (`judgeStripeXeroAdoption`), whether it cancels, and when an earlier send
 *   must be looked up first (`planStripeXeroCancel`).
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
import { createHash } from "node:crypto";
import { clubTaxPeriodOn, type ClubTaxPeriod, type ClubTaxSchedule } from "@/lib/club-tax-settings";
import { compareCalendarDates, type CalendarDate } from "@/lib/club-time";
import type { StripeBalanceClass } from "@/lib/stripe-balance-classification";
import type { StripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment";
import {
  STRIPE_XERO_POSTING_CODES,
  XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_TYPE,
  type StripeXeroPostingCode,
  type StripeXeroQueueType,
} from "@/lib/stripe-xero-posting-payload";
import type { XeroBankTransferInput, XeroBankTransferRecord, XeroSpendReceiveKind, XeroSpendReceiveRecord } from "@/lib/xero-bank-transactions";
import { formatCentsPlain } from "@/lib/utils";
import { firstOpenXeroDocumentDate, isOnOrBeforeXeroLock } from "@/lib/xero-period-lock-guard";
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

/** The body fields that decide what Xero records: accounts, contact, tax, amount. The date is keyed on its own. */
export type StripeXeroKeyedBody = Readonly<Record<string, string | number | null>>;

/**
 * The Xero idempotency key: the fact's key, the document date it is sent under
 * and a short hash of the body's material fields. The same body under the same
 * date is the same request (a lost reply is replayed); a remapped account or
 * contact after a refusal that created nothing is a new one, so Xero never sees
 * one key with two bodies. An unanswered earlier send is still found by its
 * reference before any create.
 */
export function stripeXeroIdempotencyKey(correlationKey: string, documentDate: string, body: StripeXeroKeyedBody): string {
  const fields = Object.keys(body).sort().map((name) => [name, body[name]]);
  const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 12);
  return `${correlationKey}:${documentDate}:${digest}`;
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
  /** The input-GST cents the fee's R16 posted, in Stripe's sign, or null when the journal holds no R16 for it. */
  journalInputGstCents: number | null;
}): StripeFeeTaxPlan {
  const fee = Math.abs(input.feeCents);
  let signed: number;
  if (input.journalInputGstCents !== null) {
    signed = input.journalInputGstCents;
  } else if (input.treatment === "INPUT_GST") {
    if (input.taxComponentCents === null) return { ok: false, problem: "its stored fee_details cannot be read, so its GST is unknown" };
    signed = input.taxComponentCents;
  } else {
    signed = 0;
  }
  // One line carries the tax, so it must run the same way as the fee, whether it came from Stripe or the journal.
  if (signed !== 0 && Math.sign(signed) !== Math.sign(input.feeCents)) {
    return { ok: false, problem: "its input GST runs the other way from its fee" };
  }
  const claimed = Math.abs(signed);
  if (!Number.isSafeInteger(claimed) || claimed < 0 || claimed > fee) return { ok: false, problem: `its input GST of ${formatCentsPlain(claimed)} does not fit inside the fee of ${formatCentsPlain(fee)}` };
  if (claimed > 0 && !input.registered) return { ok: false, problem: "the journal claims input GST on a fee dated in a period the club is not GST-registered for" };
  return claimed > 0
    ? { ok: true, category: "SALES_TAX_ON_EXPENSES", taxAmountCents: claimed, claimsInputGst: true }
    : { ok: true, category: "EXEMPT", taxAmountCents: 0, claimsInputGst: false };
}

/**
 * The tax categories the club must map before any fee is queued (#4997): a fee
 * on a GST-registered Stripe date on or after the start needs Exempt, and under
 * input GST also Sales tax on expenses (`planStripeFeeTax`). A schedule with no
 * registered period from the start on needs none. Checked at enqueue so fees
 * are not queued only to wait in the outbox; the send still holds a fee whose
 * mapping is cleared later, or whose journal R16 claims GST under STRIPE_FEES.
 */
export function stripeFeeTaxCategoriesNeeded(schedule: ClubTaxSchedule, postFrom: CalendarDate, treatment: StripeFeeTaxTreatment): MappedXeroTaxCategory[] {
  // The period in force on the start comes from the one rule (`clubTaxPeriodOn`); a schedule that begins after
  // the start has none then. Every later period is in force from its own start.
  const startsLater = (period: ClubTaxPeriod) => compareCalendarDates(period.effectiveFrom, postFrom) > 0;
  const inForceAtStart = schedule.length > 0 && !startsLater(schedule[0]!) ? clubTaxPeriodOn(schedule, postFrom) : null;
  const registeredFromStart = Boolean(inForceAtStart?.gstRegistered) || schedule.some((period) => period.gstRegistered && startsLater(period));
  if (!registeredFromStart) return [];
  return treatment === "INPUT_GST" ? ["EXEMPT", "SALES_TAX_ON_EXPENSES"] : ["EXEMPT"];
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
  if (isOnOrBeforeXeroLock(input.stripeDate, input.lockDay)) return { send: false, hold: "HOLD_PERIOD_LOCKED" };
  return { send: true, documentDate: input.stripeDate };
}

/** What a fee's adopted Spend or Receive Money must carry to be this fee: its type, bank, total and tax. */
export interface StripeFeeDocumentExpectation {
  kind: XeroSpendReceiveKind;
  bankAccountCode: string;
  amountCents: number;
  taxAmountCents: number;
}

/** Whether a document Xero holds under a fee's reference is that fee as this run would send it. Tax Xero did not report never matches. */
export function stripeFeeDocumentMatches(
  doc: Pick<XeroSpendReceiveRecord, "type" | "bankAccountCode" | "totalCents" | "totalTaxCents">,
  expected: StripeFeeDocumentExpectation,
): boolean {
  return doc.type === expected.kind && doc.bankAccountCode === expected.bankAccountCode
    && doc.totalCents === expected.amountCents && doc.totalTaxCents === expected.taxAmountCents;
}

/** Whether a transfer Xero holds under a payout's or return's reference is that transfer. */
export function stripeTransferMatches(
  doc: Pick<XeroBankTransferRecord, "amountCents" | "fromBankAccountCode" | "toBankAccountCode">,
  transfer: Pick<XeroBankTransferInput, "amountCents" | "fromBankAccountCode" | "toBankAccountCode">,
): boolean {
  return doc.amountCents === transfer.amountCents && doc.fromBankAccountCode === transfer.fromBankAccountCode && doc.toBankAccountCode === transfer.toBankAccountCode;
}

export type StripeXeroAdoption<T> =
  | { outcome: "none" }
  | { outcome: "adopt"; doc: T }
  | { outcome: "conflict"; code: StripeXeroPostingCode; message: string };

/**
 * Of the documents Xero holds under one exact reference, the one live document
 * that is this fact, nothing, or why none can be adopted: only deleted or
 * voided ones (someone removed it, so the app sends no other), more than one
 * live one, or one whose accounts, amount or tax differ.
 */
export function judgeStripeXeroAdoption<T extends { status: string }>(found: readonly T[], matches: (doc: T) => boolean, reference: string): StripeXeroAdoption<T> {
  const conflict = (message: string): StripeXeroAdoption<T> => ({ outcome: "conflict", code: STRIPE_XERO_POSTING_CODES.referenceConflict, message });
  const live = found.filter((doc) => doc.status !== "DELETED" && doc.status !== "VOIDED");
  if (live.length === 0 && found.length > 0) {
    return conflict(`Xero holds a deleted or voided document with the reference "${reference}", so the app did not send another. If it should stand, use Resolve in Xero.`);
  }
  if (live.length > 1) {
    return conflict(`Xero holds ${live.length} documents with the reference "${reference}", so the app adopted none and sent none. Remove the extra one in Xero, then press Retry, or use Resolve in Xero.`);
  }
  const [doc] = live;
  if (!doc) return { outcome: "none" };
  if (!matches(doc)) {
    return conflict(`Xero holds a document with the reference "${reference}" whose accounts, amount or tax differ from this Stripe fact, so the app adopted none and sent none. Check it in Xero, then use Resolve in Xero.`);
  }
  return { outcome: "adopt", doc };
}

export interface StripeXeroCancel {
  code: StripeXeroPostingCode;
  message: string;
}

/**
 * Why a claimed posting must send nothing now, or null to go on. Switched off,
 * it stays cancelled: switching on again never re-sends it (issue #4997,
 * section 5). A start date moved past it (the treasurer entered that period by
 * hand) sends nothing; a return follows its payout. A payout Stripe failed or
 * cancelled before its transfer was sent sends nothing, and gets no return.
 */
export function stripeXeroCancelReason(input: {
  queueType: StripeXeroQueueType;
  /** The start date, or null when posting is switched off. */
  postFrom: string | null;
  stripeDate: string;
  /** The payout's status as re-read now; only a payout's transfer reads it. */
  payoutStatus: string | null;
}): StripeXeroCancel | null {
  if (input.postFrom === null) {
    return { code: STRIPE_XERO_POSTING_CODES.switchedOff, message: "Stripe fee and payout posting was switched off before this was sent, so nothing was sent to Xero. Switching it on again does not send it: enter it in Xero by hand." };
  }
  if (input.queueType !== XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE && input.stripeDate < input.postFrom) {
    return { code: STRIPE_XERO_POSTING_CODES.beforeStartDate, message: `This Stripe item is dated ${input.stripeDate}, before the posting start date ${input.postFrom}, so nothing was sent to Xero. Enter it in Xero by hand if it is not already there.` };
  }
  if (input.queueType === XERO_OUTBOX_STRIPE_PAYOUT_TYPE && (input.payoutStatus === "FAILED" || input.payoutStatus === "CANCELED")) {
    return { code: STRIPE_XERO_POSTING_CODES.payoutFailed, message: `Stripe reports this payout as ${input.payoutStatus.toLowerCase()} before its transfer was sent, so nothing was sent to Xero.` };
  }
  return null;
}

/**
 * What a run does before any create. With no reason to cancel it goes on. With
 * one, and no earlier send (no `sentDocumentDate` checkpoint), it cancels
 * without calling Xero. With one after an earlier send whose answer was lost,
 * Xero may hold the document, so it looks the reference up first: a match is
 * adopted (so a payout's return can still be queued), and only "Xero holds
 * nothing" cancels.
 */
export function planStripeXeroCancel(cancel: StripeXeroCancel | null, sentDocumentDate: string | undefined):
  | { action: "proceed" }
  | { action: "cancel"; cancel: StripeXeroCancel }
  | { action: "look-up-first"; cancel: StripeXeroCancel } {
  if (cancel === null) return { action: "proceed" };
  return sentDocumentDate === undefined ? { action: "cancel", cancel } : { action: "look-up-first", cancel };
}

/**
 * The fee document a run sends first. A date an earlier run already sent
 * under, whose answer proved nothing, is sent again with its key and the lock
 * day it was chosen against; otherwise today's plan stands.
 */
export function resumeStripeFeeDocument(input: {
  planned: StripeFeeDocumentPlan;
  stripeDate: string;
  lockDay: string | null;
  sentDocumentDate: string | undefined;
  sentLockDay: string | undefined;
}): { plan: StripeFeeDocumentPlan; lockDay: string | null } {
  const { planned, sentDocumentDate } = input;
  if (!sentDocumentDate || sentDocumentDate === planned.documentDate) return { plan: planned, lockDay: input.lockDay };
  const redated = sentDocumentDate !== input.stripeDate;
  return {
    plan: { ...planned, documentDate: sentDocumentDate, redated, description: stripeFeeLineDescription({ receive: planned.kind === "RECEIVE", redated, stripeDate: input.stripeDate }) },
    lockDay: redated ? input.sentLockDay ?? null : input.lockDay,
  };
}

/** How many times one run re-dates a fee after Xero's lock refusal before it stops and says so. */
export const MAX_STRIPE_FEE_REDATES = 3;

/**
 * After Xero definitely refused a fee's date as locked: the next date, from the
 * lock re-read past the cache, or a stop when that lock does not explain the
 * refusal or the run has re-dated `MAX_STRIPE_FEE_REDATES` times already.
 */
export function redateStripeFeeAfterLockRefusal(input: {
  redates: number;
  refusedDate: string;
  refreshedLockDay: string | null;
  feeCents: number;
  stripeDate: string;
}): { stop: true; code: StripeXeroPostingCode; message: string } | { stop: false; plan: StripeFeeDocumentPlan; lockDay: string | null } {
  if (input.redates >= MAX_STRIPE_FEE_REDATES || !isOnOrBeforeXeroLock(input.refusedDate, input.refreshedLockDay)) {
    return {
      stop: true,
      code: STRIPE_XERO_POSTING_CODES.lockUnexplained,
      message: `Xero refused this Stripe fee dated ${input.refusedDate} as in a locked period, and its lock date (${input.refreshedLockDay ?? "none read"}) does not explain it after ${input.redates} re-date(s). Check the lock dates in Xero, then press Retry.`,
    };
  }
  return { stop: false, plan: planStripeFeeDocument({ feeCents: input.feeCents, stripeDate: input.stripeDate, lockDay: input.refreshedLockDay }), lockDay: input.refreshedLockDay };
}
