import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { readXeroConnection } from "@/lib/xero-connection";
import {
  XeroTaxCategoryUnavailableError,
  xeroTaxCategoryRateFault,
  type MappedXeroTaxCategory,
  type XeroTaxCategoryKey,
} from "@/lib/xero-tax-categories";
import { resolveXeroTaxRendering, type XeroTaxAnchor } from "@/lib/xero-tax-anchors";
import { readXeroTaxRatesForMappings, XeroTaxRatesOrganisationMismatchError } from "@/lib/xero-tax-rates";
import { xeroCategoryLineTax } from "@/lib/xero-tax-rendering";

/**
 * THE CLUB'S TAX CATEGORY MAPPINGS, READ (#5209; `INV-CONFIG-008`). Each of
 * Sales tax on expenses, Exempt and Zero rated maps to a tax rate in the club's
 * own Xero organisation; Sales tax on income is the dated schedule and is never
 * stored here (`xero-tax-categories.ts`). The one writer is
 * `xero-tax-category-write.ts`.
 *
 * A MAPPING BELONGS TO ONE XERO ORGANISATION. A row chosen while another tenant
 * was connected names a code that organisation had, not necessarily this one's,
 * so it reads as unmapped here and is reported as from the wrong organisation.
 *
 * Read OUTSIDE any transaction (`INV-LOCK-004`), through the module client.
 */

export interface XeroTaxCategoryMappingRow {
  category: MappedXeroTaxCategory;
  taxType: string;
  /** Whether the row was chosen in the Xero organisation connected now. */
  currentTenant: boolean;
}

export interface XeroTaxCategoryMappings {
  /** The connected Xero organisation, or null when Xero is not connected. */
  tenantId: string | null;
  rows: XeroTaxCategoryMappingRow[];
}

export async function loadXeroTaxCategoryMappings(
  // #4988: a caller already inside a transaction passes its client (`INV-LOCK-004`).
  db: Pick<Prisma.TransactionClient, "xeroConnection" | "xeroTaxCategoryMapping"> = prisma,
): Promise<XeroTaxCategoryMappings> {
  const [connection, rows] = await Promise.all([readXeroConnection(db), readMappingRows(db)]);
  const tenantId = connection?.tenantId ?? null;
  return {
    tenantId,
    rows: rows.map((row) => ({
      category: row.category,
      taxType: row.taxType,
      currentTenant: tenantId !== null && row.xeroTenantId === tenantId,
    })),
  };
}

// Its own async function so a read that fails at once still rejects, and
// Promise.all handles it alongside the connection read: never an unhandled
// rejection left behind by a sibling that was already running.
async function readMappingRows(db: Pick<Prisma.TransactionClient, "xeroTaxCategoryMapping">) {
  return db.xeroTaxCategoryMapping.findMany({
    select: { category: true, taxType: true, xeroTenantId: true },
    orderBy: { category: "asc" },
  });
}

/** The tax type a category is mapped to in the connected organisation, or null when it is not. */
export function mappedTaxTypeFor(mappings: XeroTaxCategoryMappings, category: MappedXeroTaxCategory): string | null {
  const row = mappings.rows.find((candidate) => candidate.category === category);
  return row?.currentTenant ? row.taxType : null;
}

/** A category line's tax field, and the Xero organisation whose rates judged it. */
export interface ResolvedXeroCategoryLineTax {
  /** What the line spreads in: `{ taxType }`, or `{}` for no tax type. */
  lineTax: { taxType?: string };
  /**
   * The mapping that was judged and the organisation it was judged in, or null
   * when no mapping was needed (Sales tax on income, an unregistered club), so
   * the line names no organisation's code.
   */
  judged: { category: MappedXeroTaxCategory; tenantId: string } | null;
}

/**
 * The tax field a line in `category` carries, under the treatment its anchor
 * fixes (`xero-tax-anchors.ts`). Sales tax on income, and every line of an
 * unregistered club, need no mapping. Otherwise the category must be mapped in
 * the connected organisation to a rate `xeroTaxCategoryRateFault` accepts (Xero
 * still has it, active, and of the right kind for the category); when it is not,
 * or Xero's rates cannot be read, this throws `XeroTaxCategoryUnavailableError`
 * and the caller sends nothing. The rates come from the reader's short cache,
 * and only from the organisation the mapping was read for (#5368): rates from
 * another, after a reconnect between the two reads, are refused.
 *
 * The sender must then send to that same organisation: it passes the result and
 * its authenticated client's tenant to `assertXeroLineTaxSentToJudgedOrganisation`
 * before its first provider write.
 */
export async function resolveXeroCategoryLineTax(
  anchor: XeroTaxAnchor,
  category: XeroTaxCategoryKey,
): Promise<ResolvedXeroCategoryLineTax> {
  const rendering = await resolveXeroTaxRendering(anchor);
  if (category === "SALES_TAX_ON_INCOME" || rendering.taxType === undefined) {
    return { lineTax: xeroCategoryLineTax(rendering, category, null), judged: null };
  }
  const mappings = await loadXeroTaxCategoryMappings();
  const taxType = mappedTaxTypeFor(mappings, category);
  // A mapped tax type implies a connected tenant; the second test only narrows it.
  if (taxType === null || mappings.tenantId === null) {
    const stored = mappings.rows.some((candidate) => candidate.category === category);
    throw new XeroTaxCategoryUnavailableError(category, stored ? "wrong-tenant" : "unmapped");
  }
  const { tenantId } = mappings;
  let rates;
  try {
    rates = await readXeroTaxRatesForMappings({ tenantId });
  } catch (error) {
    const reason = error instanceof XeroTaxRatesOrganisationMismatchError ? "rates-other-organisation" : "rates-unreadable";
    throw new XeroTaxCategoryUnavailableError(category, reason);
  }
  // The same test the writer, picker and health check apply (`INV-SSOT`).
  const fault = xeroTaxCategoryRateFault(rates, category, taxType);
  if (fault) throw new XeroTaxCategoryUnavailableError(category, fault.reason);
  return { lineTax: xeroCategoryLineTax(rendering, category, taxType), judged: { category, tenantId } };
}

/**
 * THE SEND HALF OF THE SAME-ORGANISATION CHECK (#5368), for every sender of a
 * line `resolveXeroCategoryLineTax` resolved. The sender authenticates after
 * resolving, and that reads the connection again: after a reconnect in between,
 * the line would carry one organisation's code on a document sent to another.
 * Throws the same `XeroTaxCategoryUnavailableError` ("rates-other-organisation")
 * when `sendingTenantId` is not the organisation the line was judged in, so
 * the sender writes nothing. A line that judged no mapping names no code and
 * passes.
 */
export function assertXeroLineTaxSentToJudgedOrganisation(
  resolved: Pick<ResolvedXeroCategoryLineTax, "judged">,
  sendingTenantId: string,
): void {
  const { judged } = resolved;
  if (judged !== null && judged.tenantId !== sendingTenantId) {
    throw new XeroTaxCategoryUnavailableError(judged.category, "rates-other-organisation");
  }
}
