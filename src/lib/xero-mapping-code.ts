/**
 * HOW A MAPPING CODE IS READ, AND FOUND IN A CHART (#2717, #5917; `INV-SSOT`).
 * A leaf: it imports nothing, so the registry (`xero-account-mapping-keys.ts`)
 * and the chart class lookup (`xero-chart-account-class.ts`) can both build on
 * it without importing each other.
 */

/**
 * A stored mapping code, or `null` when there is not one (#2717).
 *
 * BLANK IS NOT A CHOICE. A row whose code is an empty string used to read as
 * explicitly configured, which disengaged the fallback and sent an empty
 * `accountCode` to Xero — which rejects it, so the outbox retried for ever.
 * That was true of every key; normalising here fixes all of them at once, and
 * repairs rows already stored that way rather than only new writes.
 */
export function normalizeMappingCode(
  code: string | null | undefined,
): string | null {
  const trimmed = code?.trim();
  return trimmed ? trimmed : null;
}

/**
 * The chart's row for an account code, compared as mapping codes are; undefined
 * for no code or one the chart does not list. The one lookup of a chart row by
 * the code a mapping or a line names: the mapping save's class and listing
 * checks and the chart class lookup all find the row here.
 */
export function chartAccountNamed<Row extends { code: string }>(
  chart: readonly Row[],
  accountCode: string | null | undefined,
): Row | undefined {
  const code = normalizeMappingCode(accountCode);
  return code ? chart.find((row) => normalizeMappingCode(row.code) === code) : undefined;
}
