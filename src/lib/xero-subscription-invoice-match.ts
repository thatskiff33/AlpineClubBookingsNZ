/**
 * Which Xero invoice is a membership subscription for a season (#2109): the
 * matching rule, the choice between several matches, and the settings both
 * read. Pure but for `buildSubscriptionInvoiceMatchOptions`. The membership
 * check (`xero-membership-sync.ts`), the inbound invoice reconciler and the
 * cover check on a voided charge share it (`INV-SSOT`).
 */
import { Invoice } from "xero-node";
import { seasonYearOfCalendarDate } from "@/lib/financial-year";
import { loadMembershipLockoutSettings } from "@/lib/membership-lockout-settings";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";
import { getResolvedAccountMapping, getSubscriptionItemCodes } from "./xero-mappings";

function invoiceTextSuggestsMembershipSubscription(
  value: string | null | undefined
): boolean {
  const normalized = (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  return normalized.includes("subscription") && normalized.includes("member");
}

export interface SubscriptionInvoiceMatchOptions {
  /**
   * The club's financial year-end month (1-12), RESOLVED by the caller.
   *
   * Required and never defaulted: see the note in
   * {@link collectSubscriptionInvoiceMatches}. Build these options with
   * {@link buildSubscriptionInvoiceMatchOptions}, which resolves it.
   */
  yearEndMonth: number;
  /** Chart-of-account code that marks a line as a membership subscription. */
  accountCode: string;
  /**
   * Xero item codes that also mark a line as a subscription (#2109). Off =
   * the single configured `subscriptionIncome.itemCode` (or empty); on = that
   * flat code UNION every distinct fee-schedule component code. Build with
   * {@link buildSubscriptionInvoiceMatchOptions}.
   */
  itemCodes?: readonly string[];
  /**
   * The single flat "fallback" item code — always included in `itemCodes`. A
   * line matched via this code (or via the account code) is a STRONG match and
   * outranks a line matched only via a union-only fee-schedule code when
   * choosing between several candidate invoices (#2109 prefer-paid selection).
   */
  primaryItemCode?: string | null;
  /**
   * When true (default), an invoice whose reference/description text reads like
   * a membership subscription also matches, in addition to account/item code.
   */
  textFallbackEnabled?: boolean;
}

interface SubscriptionInvoiceMatch {
  invoice: Invoice;
  /** Original list position — the stable tie-break, preserving first-seen order. */
  index: number;
  /** PAID/settled invoice; the SECOND selection tier, below strength (#2109). */
  isPaid: boolean;
  /**
   * A STRONG (distinguishing) match — account code, the flat primary/fallback
   * item code, OR the text fallback — rather than ONLY a union-only fee-schedule
   * code shared with hut/joining/promo fees. Strong matches outrank union-only
   * ones in selection (#2109 FIX-1) and gate the member-less inbound path
   * (#2109 FIX-3).
   */
  isStrong: boolean;
}

/** What an invoice, or a bill the app remembers raising, says it is for. */
interface BillText {
  reference?: string | null;
  lineItems?: readonly { accountCode?: string | null; itemCode?: string | null; description?: string | null }[];
}

/** Whether what a bill says marks it as a membership subscription, and how surely; null when nothing does. Its season is the caller's to check. */
function subscriptionSignals(bill: BillText, options: SubscriptionInvoiceMatchOptions): { isStrong: boolean } | null {
  const {
    accountCode,
    itemCodes = [],
    primaryItemCode = null,
    textFallbackEnabled = true,
  } = options;
  const itemCodeSet = new Set(itemCodes.filter((code): code is string => Boolean(code)));

  // Match on the configured chart-of-account code (e.g. 203 "Annual Subs").
  const hasAccountCode = Boolean(
    bill.lineItems?.some((li) => li.accountCode === accountCode)
  );

  // Match on the flat primary item code (a strong signal) versus a union-only
  // fee-schedule code (a weaker signal shared with hut/joining/promo fees).
  const hasPrimaryItemCode = Boolean(
    primaryItemCode &&
      bill.lineItems?.some((li) => li.itemCode === primaryItemCode)
  );
  const hasUnionItemCode =
    itemCodeSet.size > 0 &&
    Boolean(
      bill.lineItems?.some(
        (li) => li.itemCode != null && itemCodeSet.has(li.itemCode)
      )
    );

  let hasTextMatch = false;
  if (textFallbackEnabled) {
    const hasRefMatch = invoiceTextSuggestsMembershipSubscription(
      bill.reference
    );
    const hasDescriptionMatch = bill.lineItems?.some((lineItem) =>
      invoiceTextSuggestsMembershipSubscription(lineItem.description)
    );
    hasTextMatch = Boolean(hasRefMatch || hasDescriptionMatch);
  }

  // "Strong" = matched by a DISTINGUISHING signal (the account code, the
  // flat primary/fallback item code, or the text fallback) rather than ONLY
  // a union-only fee-schedule code shared with hut/joining/promo fees. A
  // union-only match is the sole weak signal; every strong signal outranks
  // it in selection (#2109 FIX-1) and qualifies the member-less inbound path
  // (#2109 FIX-3).
  const isStrong = hasAccountCode || hasPrimaryItemCode || hasTextMatch;
  return isStrong || hasUnionItemCode ? { isStrong } : null;
}

/** Whether a bill known to be for the season carries a STRONG match, as {@link hasStrongSubscriptionInvoiceMatch} means it: for one Xero does not list (ALP-1445). */
export function isStrongSubscriptionBill(bill: BillText, options: SubscriptionInvoiceMatchOptions): boolean {
  return subscriptionSignals(bill, options)?.isStrong === true;
}

/**
 * Collect EVERY invoice in the season window whose lines mark it as a membership
 * subscription (#2109). An invoice matches if any line uses the configured
 * account code OR any configured item code, or (when the text fallback is
 * enabled) its reference/description reads like a subscription. Each match is
 * tagged paid/strong so the caller can apply prefer-paid selection instead of
 * returning the first match over a widened item-code set (which could return an
 * earlier UNPAID hut-fee invoice sharing a code and falsely mark a paid member
 * unpaid). Exported for testing.
 */
export function collectSubscriptionInvoiceMatches(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): SubscriptionInvoiceMatch[] {
  // The club's configured financial year-end, taken from the options so it is
  // read once for the whole sweep and a single batch cannot classify two
  // invoices against two different windows.
  //
  // IT IS RESOLVED BY THE CALLER AND REQUIRED, never defaulted (#3116). This ran
  // `getFinancialYearEndMonth()` - the `financial-year.ts` process cache - and
  // the membership sweep's caller is `xero-cron-runner.ts`, a background path
  // that never calls `refreshFinancialYearConfig()`. On a cold process that
  // answered March regardless of the club's setting, so for a non-March club
  // this classified invoices into the WRONG SEASON and drove a paid member's
  // status from a season row that is not theirs - the same failure
  // `subscription-lockout-enforcement.ts` records for the diagnostics path, and
  // worse here than a wrong label because it decides who reads as unfinancial.
  const { yearEndMonth } = options;

  const matches: SubscriptionInvoiceMatch[] = [];

  invoices.forEach((invoice, index) => {
    // `Invoice.date` is a CALENDAR DATE, so the season window is decided on the
    // calendar and never on the host's clock (#2869). The previous form built
    // `new Date(seasonYear, startMonth - 1, 1)` — host-LOCAL midnight — and
    // compared it against `new Date(invoice.date)`, whose meaning depends on
    // which of the four Xero wire shapes arrived. On a container west of
    // Greenwich the two disagreed by the offset, so an invoice dated the first
    // day of a season fell OUTSIDE it and a paid member read as unpaid. Comparing
    // the invoice's own season year against the one asked for removes the host
    // from the question entirely; plain `CalendarDate` string ordering would work
    // too, and this spelling also says what the window MEANS.
    const invoiceDate = xeroCalendarDate(invoice.date);
    if (!invoiceDate) return;

    if (seasonYearOfCalendarDate(invoiceDate, yearEndMonth) !== seasonYear) return;

    const signals = subscriptionSignals(invoice, options);
    if (!signals) return;

    matches.push({
      invoice,
      index,
      // A settled invoice, decided by STATUS alone. This used to ask
      // `determineSubscriptionStatus(invoice).status === "PAID"`, which computes
      // the identical answer — only that function's PAID branch can return
      // "PAID" — while also dragging the due-date comparison, and therefore the
      // club's calendar, into a ranking that has no use for either (#2869).
      isPaid: invoice.status === Invoice.StatusEnum.PAID,
      isStrong: signals.isStrong,
    });
  });

  return matches;
}

/**
 * Find THE subscription invoice for a season from a list of Xero invoices
 * (#2109). Collects every match, then — WHEN fee-schedule look-through is on
 * (the effective options carry union codes BEYOND the single flat primary) —
 * applies strong-first selection:
 *   (1) a STRONG match (account code, the flat primary/fallback item code, or
 *       the text fallback) outranks a union-only fee-schedule match, then
 *   (2) a PAID/settled invoice outranks an UNPAID/OVERDUE one, then
 *   (3) earliest/first-seen order breaks remaining ties (stable).
 * Strong-first is deliberate (#2109 FIX-1): a PAID union-only match must never
 * outrank an UNPAID strong match, or the lockout would unlock exactly the member
 * it should hold. In the motivating scenario (a paid subscription plus an
 * earlier unpaid overlapping hut invoice) the paid subscription is ALSO strong,
 * so it still wins and a genuinely paid member is never marked unpaid.
 * When look-through is OFF (no union codes beyond the primary) selection is
 * skipped entirely and the legacy first-match-in-list-order invoice is returned,
 * byte-for-byte with the pre-#2109 behaviour (#2109 FIX-2). VOIDED/DELETED
 * invoices stay in the collection as unpaid, union-only losers — pre-existing
 * and benign. Exported for testing.
 */
export function findSubscriptionInvoice(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): Invoice | null {
  // The first match is read here rather than after the code-set branch: it is
  // both the legacy single-code answer and the ranking's starting point, so
  // reading it once is what says there is a match at all (#2800).
  const [firstMatch, ...laterMatches] = collectSubscriptionInvoiceMatches(
    invoices,
    seasonYear,
    options
  );
  if (firstMatch === undefined) return null;

  // Look-through is ON only when the item-code set carries codes BEYOND the
  // single flat primary. With an off (single-code) set, reproduce the legacy
  // first-match-in-list-order semantics exactly — no re-ranking.
  const unionCodes = new Set(
    (options.itemCodes ?? []).filter((code): code is string => Boolean(code))
  );
  if (options.primaryItemCode) unionCodes.delete(options.primaryItemCode);
  if (unionCodes.size === 0) return firstMatch.invoice;

  let best = firstMatch;
  for (const candidate of laterMatches) {
    // (1) strong-first: a strong match always outranks a union-only one,
    // regardless of paid status.
    if (candidate.isStrong !== best.isStrong) {
      if (candidate.isStrong) best = candidate;
      continue;
    }
    // (2) then prefer a PAID/settled invoice.
    if (candidate.isPaid !== best.isPaid) {
      if (candidate.isPaid) best = candidate;
      continue;
    }
    // (3) equal on strength + paid: keep the earliest (stable first-seen) match.
  }

  return best.invoice;
}

/**
 * Does ANY of these invoices carry a STRONG subscription match for the season
 * (#2109 FIX-3)? "Strong" = matched by the account code, the flat
 * primary/fallback item code, or the text fallback — never ONLY a union-only
 * fee-schedule code shared with hut/joining/promo fees. The member-less inbound
 * reconciler uses this (not `findSubscriptionInvoice`) so a single invoice
 * matched only via a union-only code is NOT treated as a subscription: that
 * would otherwise write SUBSCRIPTION_INVOICE audit links and fan out a
 * per-member `checkMembershipStatus` refresh (a recurring per-webhook Xero API
 * cost) for what is really a fee invoice. Union-only inbound invoices are simply
 * not treated as subscriptions here; per-member detection still sees them when a
 * member's full invoice set is evaluated. Exported for testing.
 */
export function hasStrongSubscriptionInvoiceMatch(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): boolean {
  return collectSubscriptionInvoiceMatches(invoices, seasonYear, options).some(
    (match) => match.isStrong
  );
}

/** What credit notes took off an invoice; null when an amount cannot be read. Xero counts applied overpayments and prepayments in `amountCredited` too: those are money paid. */
function creditedByNotesCents(invoice: Invoice): number | null {
  const cash = [...(invoice.overpayments ?? []), ...(invoice.prepayments ?? [])].map((applied) => applied.appliedAmount);
  const cents = [invoice.amountCredited, ...cash].map(providerAmountToCents);
  if (cents.some((one) => one === null)) return null;
  const [credited, ...paid] = cents as number[];
  return credited! - paid.reduce((sum, one) => sum + one, 0);
}

/**
 * ALP-1396: whether credit notes took the whole of an invoice off, or it was for
 * nothing at all; null when an amount cannot be read. Xero shows one credited in full
 * as PAID. The membership check and the cover check on a voided bill
 * share it.
 */
export function isCreditedInFull(invoice: Invoice): boolean | null {
  const [total, credited] = [providerAmountToCents(invoice.total), creditedByNotesCents(invoice)];
  return total === null || credited === null ? null : credited >= total;
}

/** Whether credit notes took some of an invoice off, and not all of it (ALP-1462). False when an amount cannot be read. */
export const isCreditedInPart = (invoice: Invoice): boolean => isCreditedInFull(invoice) === false && creditedByNotesCents(invoice)! > 0;

/**
 * Build the shared subscription detection options from configuration (#2109),
 * used by both `checkMembershipStatus` (member-scoped, single contact) and the
 * inbound invoice reconciler (member-less, single invoice). Reads the frozen
 * `subscriptionIncome` mapping for the account/flat item code and the lockout
 * settings for the text fallback and the fee-schedule look-through toggle. The
 * flat primary item code is ALWAYS folded into `itemCodes` so it participates in
 * matching regardless of the fee-schedule read.
 */
export async function buildSubscriptionInvoiceMatchOptions(
  yearEndMonth: number,
): Promise<SubscriptionInvoiceMatchOptions> {
  const [subscriptionMapping, lockoutSettings] = await Promise.all([
    getResolvedAccountMapping("subscriptionIncome"),
    loadMembershipLockoutSettings(),
  ]);
  const primaryItemCode = subscriptionMapping.itemCode;
  const feeScheduleCodes = lockoutSettings.useFeeScheduleItemCodes
    ? await getSubscriptionItemCodes()
    : [];
  const itemCodes = Array.from(
    new Set([
      ...(primaryItemCode ? [primaryItemCode] : []),
      ...feeScheduleCodes,
    ])
  ).sort();
  return {
    yearEndMonth,
    accountCode: subscriptionMapping.code ?? "203",
    itemCodes,
    primaryItemCode,
    textFallbackEnabled: lockoutSettings.textFallbackEnabled,
  };
}
