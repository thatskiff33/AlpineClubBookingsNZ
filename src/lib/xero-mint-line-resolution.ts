/**
 * WHAT A MINTED CREDIT NOTE'S LINES NEED READ BEFORE THEY CAN BE SENT (#4988,
 * #5917). The coding policy is `xero-applied-credit-mint-accounts.ts`, pure;
 * this is its reads, shared by both senders of a minted line so they cannot
 * drift (`INV-SSOT`): a grant's own note (`xero-admin-grant-credit-note.ts`)
 * and a booking's applied-credit remainder note
 * (`xero-applied-credit-allocation.ts`).
 *
 * Every read here runs outside any transaction (`INV-LOCK-004`), and the
 * senders call it BEFORE their first provider write, so a line that cannot be
 * coded sends nothing.
 */
import type { XeroAccountClass } from "@/lib/xero-account-class";
import type { AccountMappingKey } from "@/lib/xero-account-mapping-keys";
import {
  codeMintLine,
  mintLineAccountToClassify,
  type MintLineAccountClassOf,
  type MintLineCategoryTaxes,
  type MintLineCoding,
  type MintLineTaxCategory,
} from "@/lib/xero-applied-credit-mint-accounts";
import { chartAccountClass } from "@/lib/xero-chart-account-class";
import { readFreshChartOfAccounts } from "@/lib/xero-chart-of-accounts-fresh";
import type { ResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";
import { resolveXeroTaxRendering, type XeroTaxAnchor } from "@/lib/xero-tax-anchors";
import {
  assertXeroLineTaxSentToJudgedOrganisation,
  resolveXeroCategoryLineTax,
  type ResolvedXeroCategoryLineTax,
} from "@/lib/xero-tax-category-mappings";
import type { XeroTaxRendering } from "@/lib/xero-tax-rendering";

/** One mapping's share of a minted note: the key it asked for, how that key resolved, and its cents. */
interface MintLineShare {
  mappingKey: AccountMappingKey;
  mapping: ResolvedAccountMappingWithFallback;
  amountCents: number;
}

/** A minted note's lines, ready for `mintLineItems`, and what the send must check. */
export interface ResolvedMintLines {
  codings: MintLineCoding[];
  /** The note's tax treatment, from its anchor (#4632). */
  taxRendering: XeroTaxRendering;
  /** The tax of each non-income category a coding carries, and of no other. */
  categoryTaxes: MintLineCategoryTaxes;
  /** Each category tax as resolved, for `assertMintLinesSentToJudgedOrganisation`. */
  resolvedCategories: ResolvedXeroCategoryLineTax[];
  /**
   * The organisation whose chart classed a goodwill line's account, when one
   * was read (#5917); absent when no chart was asked. Null when the chart's
   * organisation is not known, which the send refuses as it refuses another.
   */
  chartTenantId?: string | null;
}

/**
 * THE CHART A SENDER CLASSES A LINE'S ACCOUNT BY (#5917). Asked only for the
 * codes `mintLineAccountToClassify` names, and only for a note that carries tax.
 *
 * Why this source: `readFreshChartOfAccounts`, the chart the account mapping
 * save refuses by, asking Xero when the stored chart cannot class one of the
 * codes. Not the chart last stored however old, which the health check may use
 * because it only warns: this answer sets the tax on a document, and an
 * account whose class changed in Xero would otherwise be refused by Xero on
 * every retry until someone opened an account screen. With the fresh rule a
 * refused send is classed again within the hour.
 *
 * A failed Xero read throws as it was thrown, so the send fails, and a
 * cooldown refusal keeps the marker the outbox reads. A code neither chart can
 * class reads as null, which `codeMintLine` refuses. The organisation the
 * chart was read for is returned for the send's check. Never inside a
 * transaction (`INV-LOCK-004`).
 */
async function readMintLineAccountClasses(
  codes: readonly string[],
): Promise<{ accountClassOf: MintLineAccountClassOf; tenantId: string | null }> {
  const { accounts, tenantId } = await readFreshChartOfAccounts((chart) =>
    codes.every((code) => chartAccountClass(chart, code) !== null),
  );
  return { accountClassOf: (code): XeroAccountClass | null => chartAccountClass(accounts, code), tenantId };
}

/**
 * Code a minted note's shares and resolve every tax its lines carry, for the
 * note's anchor. Reads, in order and only as needed:
 *
 * - the note's tax treatment;
 * - the chart, for a goodwill share whose line names an account, while the
 *   treatment carries tax (`readMintLineAccountClasses`). An untaxed note's
 *   lines carry no tax in any category, so the class would decide nothing and
 *   is not asked: such a note is coded exactly as before #5917;
 * - each non-income category a coding carries, through the one resolver
 *   (`resolveXeroCategoryLineTax`): the Exempt line (#4988) and the goodwill
 *   line on an expense account (#5917). A category Xero cannot carry throws
 *   `XeroTaxCategoryUnavailableError`, never a fallback code.
 *
 * With no goodwill account to class and no such category, the result is what
 * the senders built before #5917, read for read.
 */
export async function resolveMintLines(
  anchor: XeroTaxAnchor,
  shares: readonly MintLineShare[],
): Promise<ResolvedMintLines> {
  const taxRendering = await resolveXeroTaxRendering(anchor);
  const codes = [
    ...new Set(
      shares
        .map((share) => mintLineAccountToClassify(share.mappingKey, share.mapping))
        .filter((code): code is string => code !== null),
    ),
  ];
  const chart =
    codes.length === 0 || taxRendering.taxType === undefined ? null : await readMintLineAccountClasses(codes);
  const codings = shares.map((share) =>
    codeMintLine(share.mappingKey, share.mapping, share.amountCents, chart?.accountClassOf ?? null),
  );
  const categories = [
    ...new Set(
      codings
        .map((coding) => coding.taxCategory)
        .filter((category): category is MintLineTaxCategory => category !== undefined),
    ),
  ];
  const categoryTaxes: MintLineCategoryTaxes = {};
  const resolvedCategories: ResolvedXeroCategoryLineTax[] = [];
  for (const category of categories) {
    const resolved = await resolveXeroCategoryLineTax(anchor, category);
    categoryTaxes[category] = resolved.lineTax;
    resolvedCategories.push(resolved);
  }
  return { codings, taxRendering, categoryTaxes, resolvedCategories, ...(chart ? { chartTenantId: chart.tenantId } : {}) };
}

/**
 * The send half of the same-organisation check (#5368) for every category tax
 * `resolveMintLines` resolved, and for the chart a goodwill line's account was
 * classed by (#5917): after a reconnect between the resolve and the send, the
 * note would carry one organisation's code, or a tax chosen by its chart, to
 * another, so nothing is sent. Called after authenticating, before the first
 * provider write.
 */
export function assertMintLinesSentToJudgedOrganisation(
  resolved: Pick<ResolvedMintLines, "resolvedCategories" | "chartTenantId">,
  sendingTenantId: string,
): void {
  for (const category of resolved.resolvedCategories) {
    assertXeroLineTaxSentToJudgedOrganisation(category, sendingTenantId);
  }
  if (resolved.chartTenantId !== undefined && resolved.chartTenantId !== sendingTenantId) {
    throw new Error(MINT_CHART_OTHER_ORGANISATION);
  }
}

/** The send's refusal when the chart that classed a goodwill line belongs to another organisation than the one sent to. */
const MINT_CHART_OTHER_ORGANISATION =
  "Xero was reconnected to a different organisation after the goodwill line's account was classed from the chart of accounts, so nothing was sent. The operation can be retried from the Xero Operations list.";
