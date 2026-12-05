/**
 * The Xero side of the revenue reconciliation: hut-fee and subscription income
 * read from a stored profit-and-loss snapshot, net of hut-fee refunds (#5564).
 *
 * Pure: no database, no provider. `finance-revenue-reconciliation.ts` loads the
 * snapshots and the account mappings, and its module comment states the rule
 * for gross income versus refunds that this file implements.
 */

import {
  extractPnlLineItems,
  extractPnlSectionTotalCents,
  findPnlSection,
  findPnlSections,
  PNL_EXPENSE_SECTION_KEYWORDS,
  PNL_INCOME_SECTION_KEYWORDS,
  readPnlReportPayload,
  type PnlLineItem,
  type PnlReportRow,
} from "@/lib/finance-pnl-snapshot";

const INCOME_SUMMARY_KEYWORDS = ["total income", "total revenue"];
const HUT_FEE_LABEL_KEYWORDS = ["hut fee", "hut fees", "accommodation"];
const SUBSCRIPTION_LABEL_KEYWORDS = ["subscription", "membership"];

/** How a period's Xero income figures were matched to the booking categories. */
export type FinanceIncomeMatchStrategy = "GL_CODE" | "LABEL";

/**
 * Where the period's hut-fee refunds were looked for (#5564):
 * - `SAME_ACCOUNT_AS_INCOME`: the refund and income codes are the same, so the
 *   income line is already net of refunds;
 * - `SEPARATE_ACCOUNT`: refunds post to their own account, read from the
 *   profit and loss and taken off the income figure;
 * - `ITEM_ACCOUNT_UNKNOWN`: refund lines carry an item code and no account
 *   code, so Xero uses the item's own account, which the app cannot see;
 *   nothing is taken off the income figure;
 * - `NOT_IDENTIFIED`: label matching, or no refund code, so no separate refund
 *   account could be read.
 */
export type FinanceHutFeeRefundAccount =
  | "SAME_ACCOUNT_AS_INCOME"
  | "SEPARATE_ACCOUNT"
  | "ITEM_ACCOUNT_UNKNOWN"
  | "NOT_IDENTIFIED";

/** Resolved GL codes + AccountID-to-code map used for GL-code matching. */
export interface ChartOfAccountsContext {
  /** Xero AccountID -> GL code, from the latest chart-of-accounts snapshot. */
  accountCodeById: Map<string, string>;
  /** Configured GL code for hut-fee income (default 200). */
  hutFeesCode: string | null;
  /**
   * The GL code refund lines are posted to, from the posting rule (default
   * 200, shared with income); null when there is none.
   */
  hutFeeRefundsCode: string | null;
  /** True when refund lines take the Xero item's own account (no code sent). */
  hutFeeRefundsOnItemAccount: boolean;
  /** Configured GL code for subscription income (default 203). */
  subscriptionCode: string | null;
}

function sumMatchingLineItems(
  lineItems: PnlLineItem[],
  keywords: string[]
): number | null {
  const matched = lineItems.filter((item) =>
    keywords.some((keyword) => item.label.toLowerCase().includes(keyword))
  );
  if (matched.length === 0) {
    return null;
  }
  return matched.reduce((total, item) => total + item.amountCents, 0);
}

/** Sum income lines whose AccountID resolves to the target GL code. */
function sumByGlCode(
  lineItems: PnlLineItem[],
  accountCodeById: Map<string, string>,
  targetCode: string | null
): number | null {
  if (!targetCode) {
    return null;
  }

  const matched = lineItems.filter((item) => {
    if (!item.accountId) {
      return false;
    }
    return accountCodeById.get(item.accountId) === targetCode;
  });
  if (matched.length === 0) {
    return null;
  }
  return matched.reduce((total, item) => total + item.amountCents, 0);
}

interface XeroHutFeeIncome {
  hutFeesCents: number | null;
  refundsCents: number | null;
  netHutFeesCents: number | null;
  refundAccount: FinanceHutFeeRefundAccount;
  subscriptionCents: number | null;
  totalCents: number | null;
  strategy: FinanceIncomeMatchStrategy;
}

const NO_XERO_INCOME: XeroHutFeeIncome = {
  hutFeesCents: null,
  refundsCents: null,
  netHutFeesCents: null,
  refundAccount: "NOT_IDENTIFIED",
  subscriptionCents: null,
  totalCents: null,
  strategy: "LABEL",
};

/**
 * Refunds on a separate hut-fee refund account, positive for money given back,
 * or null when that account has no row this period. A revenue (contra-income)
 * row is reported negative, so it is negated; an expense row is already the
 * positive cost. The reconciliation module comment says why the side comes
 * from the section.
 */
function sumSeparateRefunds(
  incomeLines: PnlLineItem[],
  expenseLines: PnlLineItem[],
  accountCodeById: Map<string, string>,
  refundsCode: string
): number | null {
  const onIncome = sumByGlCode(incomeLines, accountCodeById, refundsCode);
  const onExpense = sumByGlCode(expenseLines, accountCodeById, refundsCode);
  if (onIncome === null && onExpense === null) {
    return null;
  }
  return (onExpense ?? 0) - (onIncome ?? 0);
}

/** Hut-fee income by GL code, net of any separate refund account (#5564). */
function matchByGlCode(
  rows: PnlReportRow[],
  chart: ChartOfAccountsContext,
  totalCents: number | null
): XeroHutFeeIncome {
  // Every income section, not only the first: a mapping may name an
  // other-income account, which Xero lists under "Other Income".
  const incomeLines = findPnlSections(rows, PNL_INCOME_SECTION_KEYWORDS).flatMap(
    extractPnlLineItems
  );
  const hutFeesCents = sumByGlCode(
    incomeLines,
    chart.accountCodeById,
    chart.hutFeesCode
  );
  const subscriptionCents = sumByGlCode(
    incomeLines,
    chart.accountCodeById,
    chart.subscriptionCode
  );
  const base = { subscriptionCents, totalCents, strategy: "GL_CODE" as const };

  if (chart.hutFeeRefundsOnItemAccount) {
    // Refunds land on the item's own account, which the app cannot see: compare
    // the income account as reported, and net nothing on a guess.
    return {
      ...base,
      hutFeesCents,
      refundsCents: null,
      netHutFeesCents: hutFeesCents,
      refundAccount: "ITEM_ACCOUNT_UNKNOWN",
    };
  }

  const refundsCode = chart.hutFeeRefundsCode;
  if (!refundsCode || refundsCode === chart.hutFeesCode) {
    return {
      ...base,
      hutFeesCents,
      refundsCents: null,
      netHutFeesCents: hutFeesCents,
      refundAccount: refundsCode ? "SAME_ACCOUNT_AS_INCOME" : "NOT_IDENTIFIED",
    };
  }

  const expenseLines = findPnlSections(rows, PNL_EXPENSE_SECTION_KEYWORDS).flatMap(
    extractPnlLineItems
  );
  const refundsCents = sumSeparateRefunds(
    incomeLines,
    expenseLines,
    chart.accountCodeById,
    refundsCode
  );
  // A month with refunds but no new hut-fee income still has a Xero figure: the
  // refunds alone. Only when neither account has a row is Xero unavailable.
  const netHutFeesCents =
    hutFeesCents === null && refundsCents === null
      ? null
      : (hutFeesCents ?? 0) - (refundsCents ?? 0);
  return {
    ...base,
    hutFeesCents,
    refundsCents,
    netHutFeesCents,
    refundAccount: "SEPARATE_ACCOUNT",
  };
}

export function parseXeroIncome(
  snapshotPayload: unknown,
  chart: ChartOfAccountsContext
): XeroHutFeeIncome {
  const payload = readPnlReportPayload(snapshotPayload);
  if (!payload) {
    return NO_XERO_INCOME;
  }

  const incomeSection = findPnlSection(payload.rows, PNL_INCOME_SECTION_KEYWORDS);
  const lineItems = incomeSection ? extractPnlLineItems(incomeSection) : [];
  const totalCents = incomeSection
    ? extractPnlSectionTotalCents(incomeSection, INCOME_SUMMARY_KEYWORDS)
    : null;

  // Prefer deterministic GL-code matching when the chart-of-accounts snapshot is
  // available and the P&L rows carry account ids. Otherwise fall back to label
  // keyword matching (older snapshots, or no chart snapshot synced yet). A month
  // with no income section is still read by code, so refunds on an expense
  // account are not dropped: a refund-only month.
  const accountRows = incomeSection
    ? lineItems
    : findPnlSections(payload.rows, PNL_EXPENSE_SECTION_KEYWORDS).flatMap(
        extractPnlLineItems
      );
  const canUseGlCodes =
    chart.accountCodeById.size > 0 && accountRows.some((item) => item.accountId);

  if (canUseGlCodes) {
    return matchByGlCode(payload.rows, chart, totalCents);
  }
  if (!incomeSection) {
    return NO_XERO_INCOME;
  }

  const hutFeesCents = sumMatchingLineItems(lineItems, HUT_FEE_LABEL_KEYWORDS);
  return {
    hutFeesCents,
    refundsCents: null,
    netHutFeesCents: hutFeesCents,
    refundAccount: "NOT_IDENTIFIED",
    subscriptionCents: sumMatchingLineItems(lineItems, SUBSCRIPTION_LABEL_KEYWORDS),
    totalCents,
    strategy: "LABEL",
  };
}

/** Read the latest chart-of-accounts snapshot into an AccountID -> GL code map. */
export function parseChartOfAccountsMap(payload: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return map;
  }

  const accounts = (payload as { accounts?: unknown }).accounts;
  if (!Array.isArray(accounts)) {
    return map;
  }

  for (const entry of accounts) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const accountId = (entry as { accountId?: unknown }).accountId;
    const code = (entry as { code?: unknown }).code;
    if (typeof accountId === "string" && accountId && typeof code === "string" && code) {
      map.set(accountId, code);
    }
  }

  return map;
}
