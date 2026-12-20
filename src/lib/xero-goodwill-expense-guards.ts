import type { Prisma } from "@prisma/client";
import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { clubToday } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { MAPPING_LABELS, type AccountMappingKey } from "@/lib/xero-account-mapping-keys";
// Type only: the write checks import this module for the import's warning.
import type { MappingWriteChart } from "@/lib/xero-account-mapping-write-checks";
import { readStoredChartOfAccounts, type XeroAccount } from "@/lib/xero-admin-cache";
import { mintLineAccountToClassify } from "@/lib/xero-applied-credit-mint-accounts";
import { chartAccountClass } from "@/lib/xero-chart-account-class";
import { readFreshChartOfAccounts } from "@/lib/xero-chart-of-accounts-fresh";
import { readGoodwillNoteTaxTypes } from "@/lib/xero-refund-expense-tax";
import { resolveAccountMappingFromRows, type ResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";
import { xeroTaxCategoryLabel } from "@/lib/xero-tax-categories";
import { loadXeroTaxCategoryMappings, mappedTaxTypeFor } from "@/lib/xero-tax-category-mappings";
import { categoryPrerequisiteProblem } from "@/lib/xero-tax-category-prerequisites";
import { readCategoryPrerequisiteProblem, readRegisteredNowOrLater } from "@/lib/xero-tax-category-prerequisite-read";

/**
 * WHAT THE SETTINGS SCREENS REFUSE SO A GOODWILL LINE CAN ALWAYS BE CODED
 * (#5917; owner, 20 Dec 2026; `INV-CONFIG-010`). A goodwill line on an expense
 * account carries the Sales tax on expenses category (`codeMintLine`), and a
 * line whose account the chart cannot class is refused at the send. The same
 * prerequisite rule the Exempt line has (`xero-opening-credits-exempt-guards.ts`),
 * in both directions and for the import:
 *
 * 1. The account mapping save refuses to leave the goodwill line on an expense
 *    account while a registered period is in force or scheduled and the
 *    category has no usable rate, or on an account the chart cannot class
 *    (`goodwillMappingSaveRefusal`).
 * 2. Clearing the category is refused while the goodwill line is on an expense
 *    account and the club is, or is scheduled to be, registered
 *    (`salesTaxOnExpensesClearRefusal`). Remapping it to an unusable rate is
 *    already refused by the category writer's own rate check.
 * 3. The configuration import warns, and still applies, as it does for Exempt
 *    (`goodwillImportWarning`).
 *
 * THE ACCOUNT JUDGED IS THE ONE THE LINE WILL NAME: goodwill's own code, or,
 * while it is unset, the Hut Fee Refunds one it falls back to (`INV-INT-021`),
 * by the senders' own rule over the rows as the write would leave them
 * (`resolveAccountMappingFromRows`, `mintLineAccountToClassify`). A line whose
 * account comes from a Xero item names no account and is not judged. Each check
 * runs only when the write changes that account, so a club can still save its
 * other mappings while the state stands; the health check reports it.
 *
 * Reads run outside any transaction (`INV-LOCK-004`), except the import's,
 * which uses the plan's own client and never asks Xero. The sender's refusal,
 * held by the outbox, stays the backstop for a rate changed in Xero, a
 * reconnect, or two writes racing.
 */

type MappingRow = { key: string; code: string | null; itemCode?: string | null };
type MappingUpdates = Readonly<Record<string, { code?: string | null; itemCode?: string | null } | undefined>>;

const EXPENSES = xeroTaxCategoryLabel("SALES_TAX_ON_EXPENSES");

/** The account a goodwill line would name over these rows, and the mapping that supplies it; null when an item carries the account. */
export function goodwillLineAccount(
  rows: readonly MappingRow[],
): { code: string; mapping: ResolvedAccountMappingWithFallback } | null {
  const mapping = resolveAccountMappingFromRows("goodwillWriteOffs", rows);
  const code = mintLineAccountToClassify("goodwillWriteOffs", mapping);
  return code === null ? null : { code, mapping };
}

/** The stored rows as they would read once `updates` is saved over them, item codes included. */
export function mappingRowsAfterSave(stored: readonly MappingRow[], updates: MappingUpdates): MappingRow[] {
  const rows = new Map(stored.map((row) => [row.key, { ...row }]));
  for (const [key, update] of Object.entries(updates)) {
    if (update === undefined) continue;
    const row = rows.get(key) ?? { key, code: null, itemCode: null };
    if (update.code !== undefined) row.code = update.code;
    if (update.itemCode !== undefined) row.itemCode = update.itemCode;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** The account the goodwill line names after the write, when the write changes it; null otherwise. */
function changedGoodwillLineAccount(before: readonly MappingRow[], after: readonly MappingRow[]) {
  const next = goodwillLineAccount(after);
  return next === null || next.code === goodwillLineAccount(before)?.code ? null : next;
}

/** "The account chosen for Goodwill & Write-Offs", or the fallback account it names while unset. Never the bare code. */
function goodwillAccountSubject(mapping: ResolvedAccountMappingWithFallback): string {
  const goodwill = MAPPING_LABELS.goodwillWriteOffs;
  return mapping.usingFallback
    ? `The ${MAPPING_LABELS[mapping.sourceKey]} account, which goodwill credit notes use while ${goodwill} has no account chosen,`
    : `The account chosen for ${goodwill}`;
}

/** On a card booking the legacy goodwill share mints inside the invoice operation, which fails its own row. */
const CARD_BOOKING_FAILS_INSTEAD = `On a card booking, the booking's Xero invoice operation fails instead; retry it from the Xero Operations list once ${EXPENSES} is mapped.`;

const NOTHING_SAVED = "No account mapping was saved.";

/**
 * Why the account mapping save may not leave the goodwill line where it would,
 * or null. Judged on the account the line names after the save, when the save
 * changes it: setting or clearing goodwill, or changing Hut Fee Refunds while
 * goodwill is unset. `readChart` is the save's own chart reader
 * (`readChartForMappingSave`): not connected, nothing is judged; unavailable,
 * `"chart-unavailable"`, which the save answers with its 503. Nothing is
 * judged, and the chart is not read, for a club neither registered nor
 * scheduled to be: its line carries no tax, so the account's class decides
 * nothing. With the chart:
 *
 * - an account it cannot class: refused, because the sender could not decide
 *   the line's tax (`codeMintLine`);
 * - an expense account: the Sales tax on expenses prerequisite
 *   (`readCategoryPrerequisiteProblem`), 503 when Xero's rates could not be read.
 */
export async function goodwillMappingSaveRefusal({
  stored,
  updates,
  readChart,
}: {
  stored: readonly MappingRow[];
  updates: MappingUpdates;
  readChart: () => Promise<MappingWriteChart>;
}): Promise<{ status: 409 | 503; key: AccountMappingKey; error: string } | "chart-unavailable" | null> {
  const account = changedGoodwillLineAccount(stored, mappingRowsAfterSave(stored, updates));
  if (account === null) return null;
  const key = account.mapping.sourceKey;
  if (!(await readRegisteredNowOrLater())) return null;
  const chart = await readChart();
  if (chart.kind === "not-connected") return null;
  if (chart.kind === "unavailable") return "chart-unavailable";
  const subject = goodwillAccountSubject(account.mapping);
  const accountClass = chartAccountClass(chart.accounts, account.code);
  if (accountClass === null) {
    return {
      status: 409,
      key,
      error: `${subject} is not listed with a class in the connected Xero organisation's chart of accounts, so whether a goodwill line on it is income or an expense, and so its tax, cannot be decided. Refresh the chart of accounts and choose an account it lists. ${NOTHING_SAVED}`,
    };
  }
  if (accountClass !== "EXPENSE") return null;
  const { problem, ratesUnreadable } = await readCategoryPrerequisiteProblem("SALES_TAX_ON_EXPENSES");
  if (problem === null) return null;
  return {
    status: ratesUnreadable ? 503 : 409,
    key,
    error: `${subject} is an expense account, so a goodwill line on it needs the ${EXPENSES} tax category. ${problem} ${NOTHING_SAVED}`,
  };
}

/**
 * Whether the account the goodwill line would name after this save differs
 * between the rows the first pass judged and the rows re-read under the lock:
 * the save's drift check (`writeUnderImportLock`) for an account a key the
 * save does not write can move, Hut Fee Refunds while goodwill is unset.
 */
export function goodwillLineAccountDrifted(
  judged: readonly MappingRow[],
  locked: readonly MappingRow[],
  updates: MappingUpdates,
): boolean {
  const codeOf = (rows: readonly MappingRow[]) => goodwillLineAccount(mappingRowsAfterSave(rows, updates))?.code ?? null;
  return codeOf(judged) !== codeOf(locked);
}

/**
 * Why the Sales tax on expenses mapping may not be cleared, or null when it
 * may (`clearXeroTaxCategory`): the reverse of the save's refusal. While the
 * goodwill line names an expense account and a goodwill note can still carry
 * tax, every such note needs the category; without it each one would wait in
 * the Xero queue, or fail its card booking's invoice operation. "Can still
 * carry tax" is the health check's reach (`readGoodwillNoteTaxTypes`): a
 * registration in force or scheduled, or one a refundable booking or an unsent
 * goodwill grant was made under, so the clear and the warning agree.
 *
 * Judged by the decision chart (`readFreshChartOfAccounts`); one that cannot be
 * read refuses, since whether the account is an expense one cannot be told. A
 * mapping chosen in another organisation than the one connected now is not in
 * use and clears. Unlike Exempt, a clear while Xero is disconnected is not
 * refused: there is no chart of the organisation to class the account by, and
 * refusing on "cannot tell" would hold every club's mapping, since the
 * goodwill line falls back to the refund account. The sender's hold covers a
 * club that reconnects without it.
 */
export async function salesTaxOnExpensesClearRefusal(): Promise<string | null> {
  const [rows, mappings] = await Promise.all([
    prisma.xeroAccountMapping.findMany({ select: { key: true, code: true, itemCode: true } }),
    loadXeroTaxCategoryMappings(),
  ]);
  const account = goodwillLineAccount(rows);
  if (account === null || (await readGoodwillNoteTaxTypes()).length === 0) return null;
  if (mappings.tenantId === null || mappedTaxTypeFor(mappings, "SALES_TAX_ON_EXPENSES") === null) return null;
  let accounts: readonly XeroAccount[];
  try {
    ({ accounts } = await readFreshChartOfAccounts((chart) => chartAccountClass(chart, account.code) !== null));
  } catch {
    return `Xero's chart of accounts could not be read, so the app cannot tell whether the account goodwill credit notes use is an expense account, which needs the ${EXPENSES} tax category. Nothing was cleared; check the Xero connection and try again.`;
  }
  if (chartAccountClass(accounts, account.code) !== "EXPENSE") return null;
  return `The ${EXPENSES} tax category is in use: ${goodwillAccountSubject(account.mapping).replace(/^The /, "the ")} is an expense account, and goodwill credit notes can still carry GST, so each one is sent to Xero with this rate. Map ${MAPPING_LABELS.goodwillWriteOffs} to a revenue account under Account Mappings first, or map ${EXPENSES} to another rate Xero allows on expenses.`;
}

/**
 * WHAT THE CONFIG IMPORT'S PLAN SAYS ABOUT THE GOODWILL LINE
 * (`accountMappingImportFindings`): a warning, which does not block the apply,
 * at the Exempt rule's severity (`openingCreditsImportFindings`). The bundle
 * changes the account the goodwill line names, the stored chart shows an
 * expense account, the club is, or is scheduled to be, registered, and no
 * Sales tax on expenses mapping exists in the connected organisation.
 *
 * As for Exempt, the plan runs again inside the apply's transaction, so every
 * read but the club's time zone goes through the plan's client and Xero is
 * never asked (`INV-LOCK-004`); a mapped rate Xero has since changed is the
 * health check's to report. The rows are judged as the apply writes them,
 * codes and item codes alike (`xero-config.ts`).
 */
export async function goodwillImportWarning(
  db: Pick<Prisma.TransactionClient, "clubTaxSettings" | "xeroConnection" | "xeroTaxCategoryMapping" | "xeroAdminCache">,
  storedRows: readonly MappingRow[],
  after: ReadonlyMap<string, string | null>,
  itemCodesAfter: ReadonlyMap<string, string | null>,
): Promise<string | null> {
  const updates: Record<string, { code?: string | null; itemCode?: string | null }> = {};
  for (const [key, code] of after) updates[key] = { ...updates[key], code };
  for (const [key, itemCode] of itemCodesAfter) updates[key] = { ...updates[key], itemCode };
  const account = changedGoodwillLineAccount(storedRows, mappingRowsAfterSave(storedRows, updates));
  if (account === null) return null;
  // The chart first: an account that is not an expense one reads nothing more.
  const chart = await readStoredChartOfAccounts(db);
  if (!chart || chartAccountClass(chart, account.code) !== "EXPENSE") return null;
  const [schedule, mappings, zone] = await Promise.all([
    loadClubTaxSchedule(db),
    loadXeroTaxCategoryMappings(db),
    readClubTimeZoneOutsideRequest(),
  ]);
  if (mappedTaxTypeFor(mappings, "SALES_TAX_ON_EXPENSES") !== null) return null;
  const problem = categoryPrerequisiteProblem("SALES_TAX_ON_EXPENSES", {
    schedule,
    today: clubToday(zone),
    taxType: null,
    rates: null,
  });
  return problem === null
    ? null
    : `${goodwillAccountSubject(account.mapping)} is an expense account, so a goodwill line on it needs the ${EXPENSES} tax category. ${problem} The import still sets the account; until ${EXPENSES} is mapped, goodwill credit notes wait in the Xero queue. ${CARD_BOOKING_FAILS_INSTEAD}`;
}

/**
 * The Xero health check's lines for a goodwill line that cannot be coded
 * (`readXeroTaxHealth`), for a state no refusal rules out: a registration
 * scheduled later, a rate changed in Xero, a reconnect, a chart that changed,
 * or two writes racing. Asked only while a goodwill note can still carry tax
 * (`readGoodwillNoteTaxTypes`), with the chart last stored however old,
 * since a warning must not clear itself an hour after anyone opened an account
 * screen. Each line or null:
 *
 * - the account the line names is not in the chart with a class, so the send
 *   is refused (`codeMintLine`);
 * - it is an expense account and `expensesProblem` says why Sales tax on
 *   expenses cannot carry the line (unmapped, or a rate Xero refuses for it).
 */
export function goodwillLineHealthProblems({
  goodwill,
  chart,
  expensesProblem,
}: {
  goodwill: ResolvedAccountMappingWithFallback;
  chart: readonly XeroAccount[];
  expensesProblem: string | null;
}): string[] {
  const code = mintLineAccountToClassify("goodwillWriteOffs", goodwill);
  if (code === null) return [];
  const label = MAPPING_LABELS.goodwillWriteOffs;
  const lead = goodwill.usingFallback
    ? `${label} has no account chosen, so goodwill credit notes use the ${MAPPING_LABELS[goodwill.sourceKey]} account, ${code},`
    : `${label} is mapped to account ${code},`;
  const accountClass = chartAccountClass(chart, code);
  if (accountClass === null) {
    return [
      `${lead} which the stored Xero chart of accounts does not list with a class, so whether a goodwill line on it is income or an expense, and so its tax, cannot be decided, and goodwill credit notes are not sent to Xero. Refresh the chart of accounts on the Xero setup screen, and choose an account it lists if this one has gone.`,
    ];
  }
  if (accountClass !== "EXPENSE" || expensesProblem === null) return [];
  return [
    `${lead} which is an expense account. A goodwill line on an expense account carries the ${EXPENSES} tax category, which has no usable Xero tax rate. ${expensesProblem} Until a Full Admin maps ${EXPENSES} to a rate Xero allows on expenses, on the Xero setup screen, goodwill credit notes cannot be sent to Xero.`,
  ];
}
