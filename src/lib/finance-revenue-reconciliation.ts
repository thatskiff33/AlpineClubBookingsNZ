/**
 * Revenue reconciliation between Xero and the booking system.
 *
 * For each recent month we compare the hut-fee income recognised in Xero (from
 * the stored profit-and-loss snapshot) against the hut-fee revenue the booking
 * system recorded over the same period (summed from per-guest-night prices).
 * The two are expected to be close; a material gap is surfaced so finance can
 * investigate. Membership income is reported from Xero only, because the app
 * does not store a membership fee amount locally (only the paid count).
 *
 * Matching P&L income lines to hut-fee / subscription income is done by GL code
 * when possible: each P&L row carries the account's Xero AccountID, and the
 * stored chart-of-accounts snapshot maps that AccountID to a GL code, which is
 * compared against the configured hutFeesIncome / subscriptionIncome account
 * codes. This is deterministic, unlike matching by account label (e.g. "Annual
 * Subs" matches neither "subscription" nor "membership"). Label keyword matching
 * is kept as a fallback for when the chart-of-accounts snapshot is unavailable or
 * a profit-and-loss snapshot predates account-id capture.
 *
 * GROSS INCOME VERSUS REFUNDS (#5564). The booking figure is NET of refunds:
 * a cancelled booking's nights leave the sum when its status leaves the realised
 * list, and an edit that removes nights deletes or reprices them. So the Xero
 * side is compared net as well: hut-fee income less hut-fee refunds. Where the
 * refunds land depends on the `hutFeeRefunds` mapping, which a club may point
 * at a revenue or an expense account (#5235):
 *
 * - SAME CODE AS INCOME (the default, both `200`). Xero nets each refund credit
 *   note into the income account's balance, so that one line is already net
 *   and nothing further is subtracted. Subtracting it again would count every
 *   refund twice.
 * - A SEPARATE REVENUE ACCOUNT (a contra-income line such as "Hut Fee Refunds").
 *   Its row sits in an income section, usually negative, and is added as
 *   reported.
 * - A SEPARATE EXPENSE ACCOUNT. Its row sits in a cost or expense section as a
 *   positive cost and is subtracted.
 *
 * Which account a refund line names is decided once, by the posting rule
 * `hutFeeRefundLineCodes` (`INV-SSOT-002`). When that rule sends no account
 * code (an item code is set and the account is left on its default), Xero
 * codes the line to the item's own account, which the app cannot see: nothing
 * is netted on a guess, and the period says so (`ITEM_ACCOUNT_UNKNOWN`).
 *
 * A separate refund account normally holds money given back. When it shows a
 * net CREDIT for the period (refunds read as negative), something other than
 * refunds is on it, and adding that credit could cancel a genuine gap. Such a
 * period never ties: it is reported as not tying and flagged
 * (`refundAccountHasCredit`) so the reader checks the account.
 *
 * The side is read from the profit and loss section the row sits in, which is
 * Xero's own statement of how that account was reported for the period. The
 * gross income and the separate refunds are reported alongside the net figure,
 * so the reader can see which account each part came from. Nothing here reads
 * the booking total, so a genuine gap (a missing invoice, an
 * unrecorded refund, goodwill or a kept cancellation fee) still shows as
 * variance in every case. The refund account must hold hut-fee refunds only;
 * any other entry coded to it reads as a refund (a net credit is flagged, as
 * above, but a smaller debit-side entry is not). Label matching, the fallback
 * below, cannot identify the refund account, so it compares what the hut-fee
 * label keywords find in the first income section, as before: a revenue line
 * named like "Hut Fee Refunds" is netted in, an expense one is not.
 *
 * Other reconciling items to expect: stay-night recognition vs Xero
 * invoice/accrual timing, goodwill coded to the income or refund account
 * (which reduces Xero income but not the booking nights), and any non-NZD lines.
 */

import { FinanceSnapshotType, SubscriptionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { FINANCE_REALIZED_BOOKING_STATUSES } from "@/lib/finance-booking-metrics";
import { buildBookingDeletedWhere } from "@/lib/booking-delete-visibility";
import { getAccountMapping, getResolvedAccountMapping } from "@/lib/xero-mappings";
import { hutFeeRefundLineCodes } from "@/lib/xero-hut-fee-line-codes";
import {
  DEFAULT_FINANCE_SNAPSHOT_SCOPE,
  listFinanceSnapshots,
} from "@/lib/finance-sync-storage";
import {
  extractPnlLineItems,
  extractPnlSectionTotalCents,
  findPnlSection,
  findPnlSections,
  PNL_EXPENSE_SECTION_KEYWORDS,
  PNL_INCOME_SECTION_KEYWORDS,
  readPnlPeriodLabel,
  readPnlReportPayload,
  type PnlLineItem,
  type PnlReportRow,
} from "@/lib/finance-pnl-snapshot";
import {
  calendarDateOfDateOnlyInstant,
  type ClubDateFormat,
  formatClubMonthYear,
  requireStoredCalendarDay,
} from "@/lib/club-time";
import { formatDateOnly, formatMonthOnly } from "@/lib/date-only";

const INCOME_SUMMARY_KEYWORDS = ["total income", "total revenue"];
const HUT_FEE_LABEL_KEYWORDS = ["hut fee", "hut fees", "accommodation"];
const SUBSCRIPTION_LABEL_KEYWORDS = ["subscription", "membership"];

/** How a period's Xero income figures were matched to the booking categories. */
type FinanceIncomeMatchStrategy = "GL_CODE" | "LABEL";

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
type FinanceHutFeeRefundAccount =
  | "SAME_ACCOUNT_AS_INCOME"
  | "SEPARATE_ACCOUNT"
  | "ITEM_ACCOUNT_UNKNOWN"
  | "NOT_IDENTIFIED";

/** Resolved GL codes + AccountID-to-code map used for GL-code matching. */
interface ChartOfAccountsContext {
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

const DEFAULT_RECONCILIATION_PERIODS = 6;
const MAX_RECONCILIATION_PERIODS = 24;
const DEFAULT_TOLERANCE_PCT = 0.01; // 1%
const DEFAULT_TOLERANCE_CENTS = 5000; // $50
const MILLISECONDS_PER_DAY = 86_400_000;

type FinanceReconciliationStatus =
  | "TIES"
  | "DOES_NOT_TIE"
  | "XERO_UNAVAILABLE";

interface FinanceReconciliationPeriod {
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  /** What the hut-fee income account holds for the period, as Xero reports it. */
  xeroHutFeesIncomeCents: number | null;
  /**
   * Refunds on a SEPARATE hut-fee refund account, positive for money given
   * back; null when there is none (`refundAccount` says why).
   */
  xeroHutFeeRefundsCents: number | null;
  /** Income less separate refunds: the figure compared with the bookings. */
  xeroNetHutFeesCents: number | null;
  refundAccount: FinanceHutFeeRefundAccount;
  /**
   * The separate refund account shows a net credit (refunds read negative):
   * something other than refunds is on it, so the period never ties.
   */
  refundAccountHasCredit: boolean;
  xeroSubscriptionIncomeCents: number | null;
  xeroTotalIncomeCents: number | null;
  bookingHutFeesCents: number;
  bookingMemberHutFeesCents: number;
  bookingNonMemberHutFeesCents: number;
  paidSubscriptionCount: number;
  varianceCents: number | null;
  variancePct: number | null;
  status: FinanceReconciliationStatus;
  incomeMatchStrategy: FinanceIncomeMatchStrategy;
}

export interface FinanceRevenueReconciliation {
  generatedAt: string;
  overallStatus: FinanceReconciliationStatus;
  toleranceCents: number;
  tolerancePct: number;
  periods: FinanceReconciliationPeriod[];
}

type FinanceSnapshotRecord = Awaited<
  ReturnType<typeof listFinanceSnapshots>
>[number];

function clampPeriods(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_RECONCILIATION_PERIODS;
  }
  return Math.min(Math.max(Math.trunc(value), 1), MAX_RECONCILIATION_PERIODS);
}

function startOfMonthUtc(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0)
  );
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MILLISECONDS_PER_DAY);
}

function resolvePeriodBounds(snapshot: FinanceSnapshotRecord): {
  start: Date;
  end: Date;
} {
  const end = snapshot.periodEnd ?? snapshot.asOfDate;
  const start = snapshot.periodStart ?? startOfMonthUtc(end);
  return { start, end };
}

/**
 * The fallback period heading, when the stored payload carries none of its own.
 *
 * A CALENDAR MONTH, SO IT TAKES NO ZONE (#3123; `INV-DATE-019`). The value is
 * {@link resolvePeriodBounds}'s `end`, which is `FinanceSnapshot.periodEnd` or
 * `FinanceSnapshot.asOfDate` — both `@db.Date` columns, round-tripping as UTC
 * midnight. `formatNZMonthYear` projected them through `APP_TIME_ZONE`, so for a
 * club west of Greenwich the first of a month rolled back and the revenue
 * reconciliation table named the PREVIOUS month against that month's figures.
 * The club's persisted zone would be just as wrong here: the question has no
 * zone to answer it with. Composed rather than wrapped, per
 * `docs/CLUB_TIME_KERNEL.md`.
 */
function formatSnapshotPeriodMonth(value: Date, format: ClubDateFormat): string {
  return formatClubMonthYear(
    calendarDateOfDateOnlyInstant(
      requireStoredCalendarDay(value, {
        subject: "A revenue-reconciliation period heading",
        instead:
          "A real timestamp rendered as a bare month is a projection, and both " +
          "FinanceSnapshot.periodEnd and FinanceSnapshot.asOfDate are @db.Date columns.",
      }),
    ),
    format,
  );
}

/** Key a snapshot by its calendar month so we keep one row per month. */
function periodKey(snapshot: FinanceSnapshotRecord): string {
  const { start } = resolvePeriodBounds(snapshot);
  return formatMonthOnly(start);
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
 * positive cost. See the module comment for why the side comes from the section.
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

function parseXeroIncome(
  snapshot: FinanceSnapshotRecord,
  chart: ChartOfAccountsContext
): XeroHutFeeIncome {
  const payload = readPnlReportPayload(snapshot.payload);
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
  // account are not dropped: the module comment's refund-only month.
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
function parseChartOfAccountsMap(payload: unknown): Map<string, string> {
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

async function loadChartOfAccountsContext(): Promise<ChartOfAccountsContext> {
  const snapshots = await listFinanceSnapshots({
    snapshotType: FinanceSnapshotType.CHART_OF_ACCOUNTS,
    scope: DEFAULT_FINANCE_SNAPSHOT_SCOPE,
    limit: 1,
  });

  const accountCodeById = parseChartOfAccountsMap(snapshots[0]?.payload);
  if (accountCodeById.size === 0) {
    return {
      accountCodeById,
      hutFeesCode: null,
      hutFeeRefundsCode: null,
      hutFeeRefundsOnItemAccount: false,
      subscriptionCode: null,
    };
  }

  const [hutFeesCode, refundMapping, subscriptionCode] = await Promise.all([
    getAccountMapping("hutFeesIncome"),
    getResolvedAccountMapping("hutFeeRefunds"),
    getAccountMapping("subscriptionIncome"),
  ]);
  // The account a refund line is posted to, by the same rule posting uses
  // (INV-SSOT-002); no account code means Xero takes the item's own account.
  const refundLine = hutFeeRefundLineCodes(refundMapping);

  return {
    accountCodeById,
    hutFeesCode,
    hutFeeRefundsCode: refundLine.accountCode ?? null,
    hutFeeRefundsOnItemAccount: !refundLine.accountCode,
    subscriptionCode,
  };
}

/**
 * The hut-fee revenue this system can price for the window, from its own night
 * rows.
 *
 * #3170: A NIGHT WHOSE STORED PRICE IS `NULL` IS EXCLUDED, NOT COUNTED AS ZERO,
 * and the difference is the whole reason the column is nullable. SQL `SUM`
 * skips NULLs, so such a night contributes nothing here — which is the honest
 * answer, because its amount is genuinely not known: it was written by a parked
 * edit that committed a structural change and held the money as an OPEN
 * `EDIT_FINANCIAL_REVIEW` task for a person to price (epic #2797). Treating it
 * as `$0` of revenue would be a financial statement nobody made.
 *
 * IT DOES NOT VANISH. The guest's stored total still carries the money, and
 * `buildInvoiceLineItems` bills that whole total for a guest with any unknown
 * night, so Xero holds the amount this sum leaves out. It therefore appears as
 * a positive VARIANCE against Xero — exactly what this report exists to raise
 * to a person — rather than as a silently balanced pair of wrong numbers. The
 * OPEN review task is the system's own record of the same fact.
 *
 * THE `?? 0` BELOW IS NOT A PRICE DEFAULT. `_sum.priceCents` is null only when
 * the WHERE clause matched no rows at all, and the sum of no rows is zero. It
 * never stands in for an unpriced night, which is filtered out by SQL before
 * the aggregate is formed.
 *
 * THIS SUM IS WINDOWED BY NIGHT, so anything that rewrites a stay's night
 * prices can move a figure this report has already produced. #3214's officer
 * reconcile did (retired by #4344): re-apportioning a strand moved income ACROSS
 * a month end while the booking's total was unchanged, so an earlier period's
 * figure stopped reproducing. Its audit entries keep what each night held
 * before, so those moves stay traceable.
 */
async function loadBookingHutFees(
  start: Date,
  end: Date
): Promise<{ total: number; member: number }> {
  // #3745: a soft-deleted booking is not revenue, as on every Finance figure.
  const realizedBooking = {
    status: { in: [...FINANCE_REALIZED_BOOKING_STATUSES] },
    ...buildBookingDeletedWhere("hide"),
  };
  const dateWindow = { gte: start, lte: end };

  const [total, member] = await Promise.all([
    prisma.bookingGuestNight.aggregate({
      _sum: { priceCents: true },
      where: {
        stayDate: dateWindow,
        bookingGuest: { booking: realizedBooking },
      },
    }),
    prisma.bookingGuestNight.aggregate({
      _sum: { priceCents: true },
      where: {
        stayDate: dateWindow,
        bookingGuest: {
          isMember: true,
          booking: realizedBooking,
        },
      },
    }),
  ]);

  return {
    total: total._sum.priceCents ?? 0,
    member: member._sum.priceCents ?? 0,
  };
}

function resolveStatus(
  xeroNetHutFeesCents: number | null,
  varianceCents: number | null,
  refundAccountHasCredit: boolean,
  toleranceCents: number,
  tolerancePct: number
): FinanceReconciliationStatus {
  if (xeroNetHutFeesCents === null || varianceCents === null) {
    return "XERO_UNAVAILABLE";
  }
  // A credit on the refund account is not a refund; netting it in could cancel
  // a genuine gap, so the period never ties (see the module comment).
  if (refundAccountHasCredit) {
    return "DOES_NOT_TIE";
  }

  // Tolerance scales with the figure compared, the net one, so a large gross
  // income cannot widen the band enough to hide a refund-sized gap.
  const allowed = Math.max(
    toleranceCents,
    Math.round(Math.abs(xeroNetHutFeesCents) * tolerancePct)
  );
  return Math.abs(varianceCents) <= allowed ? "TIES" : "DOES_NOT_TIE";
}

async function buildPeriod(
  snapshot: FinanceSnapshotRecord,
  chart: ChartOfAccountsContext,
  toleranceCents: number,
  tolerancePct: number,
  format: ClubDateFormat,
): Promise<FinanceReconciliationPeriod> {
  const { start, end } = resolvePeriodBounds(snapshot);
  const payload = readPnlReportPayload(snapshot.payload);
  const periodLabel =
    (payload ? readPnlPeriodLabel(payload) : null) ??
    formatSnapshotPeriodMonth(end, format);

  const xero = parseXeroIncome(snapshot, chart);
  const bookingHutFees = await loadBookingHutFees(start, end);
  const paidSubscriptionCount = await prisma.memberSubscription.count({
    where: {
      status: SubscriptionStatus.PAID,
      paidAt: { gte: start, lt: addUtcDays(end, 1) },
    },
  });

  const xeroNet = xero.netHutFeesCents;
  const refundAccountHasCredit = (xero.refundsCents ?? 0) < 0;
  const varianceCents =
    xeroNet === null ? null : xeroNet - bookingHutFees.total;
  const variancePct =
    xeroNet === null || xeroNet === 0
      ? null
      : Number(((varianceCents ?? 0) / xeroNet).toFixed(4));

  return {
    periodLabel,
    periodStart: formatDateOnly(start),
    periodEnd: formatDateOnly(end),
    xeroHutFeesIncomeCents: xero.hutFeesCents,
    xeroHutFeeRefundsCents: xero.refundsCents,
    xeroNetHutFeesCents: xeroNet,
    refundAccount: xero.refundAccount,
    refundAccountHasCredit,
    xeroSubscriptionIncomeCents: xero.subscriptionCents,
    xeroTotalIncomeCents: xero.totalCents,
    bookingHutFeesCents: bookingHutFees.total,
    bookingMemberHutFeesCents: bookingHutFees.member,
    bookingNonMemberHutFeesCents: bookingHutFees.total - bookingHutFees.member,
    paidSubscriptionCount,
    varianceCents,
    variancePct,
    status: resolveStatus(
      xeroNet,
      varianceCents,
      refundAccountHasCredit,
      toleranceCents,
      tolerancePct
    ),
    incomeMatchStrategy: xero.strategy,
  };
}

function resolveOverallStatus(
  periods: FinanceReconciliationPeriod[]
): FinanceReconciliationStatus {
  if (periods.length === 0) {
    return "XERO_UNAVAILABLE";
  }
  if (periods.some((period) => period.status === "DOES_NOT_TIE")) {
    return "DOES_NOT_TIE";
  }
  if (periods.every((period) => period.status === "XERO_UNAVAILABLE")) {
    return "XERO_UNAVAILABLE";
  }
  return "TIES";
}

export async function buildFinanceRevenueReconciliation(
  format: ClubDateFormat,
  input?: {
    periods?: number;
    toleranceCents?: number;
    tolerancePct?: number;
    now?: Date;
  },
): Promise<FinanceRevenueReconciliation> {
  const periodsRequested = clampPeriods(input?.periods);
  const toleranceCents = input?.toleranceCents ?? DEFAULT_TOLERANCE_CENTS;
  const tolerancePct = input?.tolerancePct ?? DEFAULT_TOLERANCE_PCT;

  const [snapshots, chart] = await Promise.all([
    listFinanceSnapshots({
      snapshotType: FinanceSnapshotType.PROFIT_AND_LOSS_MONTHLY,
      scope: DEFAULT_FINANCE_SNAPSHOT_SCOPE,
      limit: 100,
    }),
    loadChartOfAccountsContext(),
  ]);

  // Snapshots are newest-first; keep the latest one per calendar month so a
  // daily sync of the current month does not crowd out earlier months.
  const latestByMonth = new Map<string, FinanceSnapshotRecord>();
  for (const snapshot of snapshots) {
    const key = periodKey(snapshot);
    if (!latestByMonth.has(key)) {
      latestByMonth.set(key, snapshot);
    }
  }

  const selected = Array.from(latestByMonth.values()).slice(0, periodsRequested);
  const periods = await Promise.all(
    selected.map((snapshot) =>
      buildPeriod(snapshot, chart, toleranceCents, tolerancePct, format)
    )
  );

  return {
    generatedAt: (input?.now ?? new Date()).toISOString(),
    overallStatus: resolveOverallStatus(periods),
    toleranceCents,
    tolerancePct,
    periods,
  };
}
