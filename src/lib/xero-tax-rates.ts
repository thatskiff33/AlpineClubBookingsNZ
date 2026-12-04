import { TaxRate } from "xero-node";
import { percentToBasisPoints } from "@/lib/club-tax-settings";
import logger from "@/lib/logger";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { readXeroConnection } from "@/lib/xero-connection";
import { isXeroMockActive } from "@/lib/xero-mock-endpoint";
import type { XeroTaxRateOption } from "@/lib/xero-tax-rate-options";

/**
 * THE CONNECTED XERO ORGANISATION'S TAX RATES (#4632). One reader of
 * `getTaxRates`, and the one test of whether a club tax period's Xero code can
 * be used: the writer refuses a period that fails it
 * (`club-tax-settings-write.ts`), and the Xero health checks flag the period in
 * force when it starts failing (`xero-tax-health.ts`).
 *
 * Read OUTSIDE any transaction (`INV-LOCK-004`): a provider call is never made
 * under a database transaction. Cached in-process for a short while, because
 * the admin card and the health page read it on every render; the writer always
 * reads fresh, so a save is judged on what Xero says now. What a rate may be
 * used for is `xero-tax-rate-options.ts`, which the card shares.
 *
 * THE CACHE BELONGS TO ONE XERO ORGANISATION (#5209). It records the tenant it
 * was read from, and a cached read checks the connection first: after a
 * reconnect to another organisation the old organisation's rates are a miss,
 * never an answer about the new one.
 *
 * A CALLER JUDGING A STORED MAPPING READS THROUGH `readXeroTaxRatesForMappings`
 * (#5368). The mapping read and this read each read the connection, so a
 * reconnect between them could judge one organisation's mapping against
 * another's rates. That reader takes the mappings it judges, and rates read
 * from any other organisation, cached or fresh, are refused with
 * `XeroTaxRatesOrganisationMismatchError`, never returned. The check lives
 * here only (`INV-SSOT`); `readXeroTaxRates` itself names no organisation and
 * is kept for the callers that judge no mapping (see its docblock).
 */

const CACHE_TTL_MS = 15 * 60 * 1000;
let cached: { rates: XeroTaxRateOption[]; fetchedAt: number; tenantId: string } | null = null;

/** The cached rates, when they are recent and were read from the organisation connected now. */
async function cachedRatesForConnectedTenant(): Promise<{ rates: XeroTaxRateOption[]; tenantId: string } | null> {
  if (!cached || Date.now() - cached.fetchedAt >= CACHE_TTL_MS) return null;
  const entry = cached;
  let connectedTenantId: string | null;
  try {
    connectedTenantId = (await readXeroConnection())?.tenantId ?? null;
  } catch {
    return null; // Unknown organisation: read Xero again rather than trust the cache.
  }
  return connectedTenantId === entry.tenantId ? entry : null;
}
/**
 * The degrading reader's last failure. For a minute after one it answers null
 * without asking Xero again, so a health poll during an outage (or under the
 * mock harness, which serves no rates) neither adds API calls nor a warning per
 * poll. The writer's fresh read never consults it.
 */
const FAILURE_TTL_MS = 60 * 1000;
let failedAt: number | null = null;

function rateOf(rate: TaxRate): XeroTaxRateOption | null {
  if (!rate.taxType) return null;
  const percent = rate.effectiveRate ?? rate.displayTaxRate;
  return {
    taxType: rate.taxType,
    name: rate.name ?? rate.taxType,
    rateBasisPoints: percentToBasisPoints(percent),
    active: rate.status === TaxRate.StatusEnum.ACTIVE,
    revenue: rate.canApplyToRevenue === true,
    expenses: rate.canApplyToExpenses === true,
  };
}

/** Thrown when the rates were read from another Xero organisation than the one the caller named. */
export class XeroTaxRatesOrganisationMismatchError extends Error {
  constructor() {
    super("Xero's tax rates were read from a different Xero organisation from the one the tax category mapping was read for.");
    this.name = "XeroTaxRatesOrganisationMismatchError";
  }
}

/**
 * Every tax rate in the connected organisation. Throws when Xero cannot be read
 * (not connected, rate-limited, down): a caller decides what an unknown answer
 * means, and the writer refuses rather than guess.
 *
 * FOR CALLERS THAT JUDGE NO TAX CATEGORY MAPPING. Today those are the club tax
 * settings writer (`club-tax-settings-write.ts`, a period's own code, which
 * records no organisation) and the account-mapping save's Hut Fee Refunds check
 * (`xero-account-mapping-save.ts`, the period codes a refund note can carry).
 * Neither has a stored organisation to compare with, so neither can mix two.
 * A caller that judges a mapping uses `readXeroTaxRatesForMappings` instead.
 */
export async function readXeroTaxRates(options: { fresh?: boolean } = {}): Promise<XeroTaxRateOption[]> {
  return (await readRatesWithTenant(options)).rates;
}

/**
 * The rates for judging `mappings` (#5368): the same read, refused with
 * `XeroTaxRatesOrganisationMismatchError` when the rates came from any other
 * organisation than the one the mappings were read for. `mappings` is the
 * `loadXeroTaxCategoryMappings` result, or for the writer the organisation it
 * is about to stamp on a mapping.
 */
export async function readXeroTaxRatesForMappings(
  mappings: { readonly tenantId: string },
  options: { fresh?: boolean } = {},
): Promise<XeroTaxRateOption[]> {
  const read = await readRatesWithTenant(options);
  if (read.tenantId !== mappings.tenantId) throw new XeroTaxRatesOrganisationMismatchError();
  return read.rates;
}

async function readRatesWithTenant(options: { fresh?: boolean }): Promise<{ rates: XeroTaxRateOption[]; tenantId: string }> {
  if (!options.fresh) {
    const hit = await cachedRatesForConnectedTenant();
    if (hit) return hit;
  }
  // The E2E mock harness serves no tax rates; production-inert.
  if (isXeroMockActive()) throw new Error("The Xero mock harness serves no tax rates.");
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(() => xero.accountingApi.getTaxRates(tenantId), {
    operation: "getTaxRates",
    resourceType: "TAX_RATE",
    workflow: "clubTaxTreatment",
    context: "xero-tax-rates readXeroTaxRates",
    // A settings read: one attempt, and it never arms the breaker invoicing relies on.
    maxRetries: 0,
    maxTransientRetries: 0,
    armTransientBreaker: false,
  });
  const rates = (response.body.taxRates ?? [])
    .map(rateOf)
    .filter((rate): rate is XeroTaxRateOption => rate !== null)
    .sort((a, b) => a.taxType.localeCompare(b.taxType));
  cached = { rates, fetchedAt: Date.now(), tenantId };
  return cached;
}

/**
 * The same read, or null with the failure logged: for a screen or a health
 * check that degrades and judges no mapping (the club tax card,
 * `club-tax-admin-state.ts`).
 */
export async function readXeroTaxRatesOrNull(): Promise<XeroTaxRateOption[] | null> {
  return degrading(() => readXeroTaxRates());
}

/**
 * `readXeroTaxRatesForMappings`, or null: for a screen or health check that
 * judges `mappings` (`xero-tax-category-admin-state.ts`, `xero-tax-health.ts`).
 * Not connected, there is no organisation to read for, so null. A reconnect
 * between the two reads is null too, "not checked" for one render, but it is
 * not a Xero failure and does not start the minute's back-off.
 */
export async function readXeroTaxRatesForMappingsOrNull(mappings: {
  readonly tenantId: string | null;
}): Promise<XeroTaxRateOption[] | null> {
  const { tenantId } = mappings;
  if (tenantId === null) return null;
  return degrading(() => readXeroTaxRatesForMappings({ tenantId }));
}

async function degrading(read: () => Promise<XeroTaxRateOption[]>): Promise<XeroTaxRateOption[] | null> {
  if (failedAt !== null && Date.now() - failedAt < FAILURE_TTL_MS) return null;
  try {
    const rates = await read();
    failedAt = null;
    return rates;
  } catch (error) {
    if (error instanceof XeroTaxRatesOrganisationMismatchError) return null;
    failedAt = Date.now();
    logger.warn({ err: error }, "Could not read the Xero organisation's tax rates (#4632)");
    return null;
  }
}

export function resetXeroTaxRatesCacheForTests(): void {
  cached = null;
  failedAt = null;
}
