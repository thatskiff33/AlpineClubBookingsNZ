/**
 * WHAT KIND OF ACCOUNT A CODE IS, BY THE CLUB'S XERO CHART (#5917, `INV-SSOT`).
 * The class of the chart row an account code names, found by the one lookup
 * (`chartAccountNamed`). The account mapping save, the Xero health check and
 * the goodwill line's tax all ask it, so "is this an expense account?" has one
 * answer. The class itself is `normalizeXeroAccountClass`'s reading.
 *
 * Pure: the caller reads the chart (`xero-admin-cache.ts`,
 * `xero-chart-of-accounts-fetch.ts`) and passes it in.
 */
import { normalizeXeroAccountClass, type XeroAccountClass } from "@/lib/xero-account-class";
import { chartAccountNamed } from "@/lib/xero-mapping-code";

/** What a chart row must carry to be found by code and classified. */
type ChartRow = { code: string; class?: string | null };

/** The class the chart gives an account code, or null when the chart does not list the code or does not say. */
export function chartAccountClass(
  chart: readonly ChartRow[],
  accountCode: string | null | undefined,
): XeroAccountClass | null {
  return normalizeXeroAccountClass(chartAccountNamed(chart, accountCode)?.class);
}

/** The chart's row for an account code when it is an expense account; null for no code, an unlisted one, or another class. */
export function expenseChartAccountNamed<Row extends ChartRow>(
  chart: readonly Row[],
  accountCode: string | null | undefined,
): Row | null {
  const account = chartAccountNamed(chart, accountCode);
  return account && normalizeXeroAccountClass(account.class) === "EXPENSE" ? account : null;
}
