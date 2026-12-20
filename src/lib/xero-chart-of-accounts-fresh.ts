/**
 * THE CHART A DECISION IS TAKEN BY (#5235, #5917; owner decision of 28 Nov
 * 2026): the chart stored by the last read while it is still fresh (an hour),
 * else the chart asked of Xero now, which is stored for the next reader
 * (`fetchChartOfAccountsFromXero`). The account mapping save refuses by it
 * (`readChartForMappingSave`) and a goodwill line's tax is set by it
 * (`xero-mint-line-resolution.ts`), so both judge an account by the same chart.
 * Not the chart last stored however old (`readLastStoredChartOfAccounts`),
 * which only a check that warns may use.
 *
 * `enough` lets a caller that needs particular rows ask Xero when the stored
 * chart lacks them. A failed read of the stored chart is a database failure
 * and always throws. A failed ask of Xero is thrown as it was thrown, so a
 * sender fails and is retried, a cooldown refusal keeping the outbox's marker,
 * unless the caller passes `xeroFailed`, whose answer is returned instead: the
 * save reads that as "Xero could not be asked". Never inside a transaction
 * (`INV-LOCK-004`).
 */
import { prisma } from "@/lib/prisma";
import { readStoredChartOfAccountsWithTenant, type XeroAccount } from "@/lib/xero-admin-cache";
import { fetchChartOfAccountsFromXero } from "@/lib/xero-chart-of-accounts-fetch";

type FreshChart = { accounts: XeroAccount[]; tenantId: string | null };

export async function readFreshChartOfAccounts(enough?: (accounts: readonly XeroAccount[]) => boolean): Promise<FreshChart>;
export async function readFreshChartOfAccounts<Failed>(
  enough: ((accounts: readonly XeroAccount[]) => boolean) | undefined,
  options: { xeroFailed: (error: unknown) => Failed },
): Promise<FreshChart | Failed>;
export async function readFreshChartOfAccounts<Failed>(
  enough: (accounts: readonly XeroAccount[]) => boolean = () => true,
  options: { xeroFailed?: (error: unknown) => Failed } = {},
): Promise<FreshChart | Failed> {
  const stored = await readStoredChartOfAccountsWithTenant(prisma);
  if (stored && enough(stored.accounts)) return stored;
  try {
    const { accounts, tenantId } = await fetchChartOfAccountsFromXero();
    return { accounts, tenantId };
  } catch (error) {
    if (options.xeroFailed) return options.xeroFailed(error);
    throw error;
  }
}
