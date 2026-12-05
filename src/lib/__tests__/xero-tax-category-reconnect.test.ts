/**
 * #5368 (owner decision of 22 Nov 2026 on #5375): a mapped category's line is
 * judged only against tax rates read from the SAME Xero organisation as its
 * mapping. The mapping read and the rates read each read the connection, so a
 * reconnect to another organisation between them must refuse the line, never
 * send it on the other organisation's rate. The mapping module and the rates
 * reader (with its 15-minute cache) run for real; only the stores, the
 * connection and the Xero client are stubbed. The frozen clock's club today is
 * 2026-07-01.
 */
import { TaxRate } from "xero-node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_TAX_SETTINGS_DEFAULTS } from "@/lib/club-tax-settings";
import { requireInstant } from "@/lib/club-time";

const h = vi.hoisted(() => ({
  rows: vi.fn(),
  connection: vi.fn(),
  getTaxRates: vi.fn(),
  clientTenantId: "tenant-a",
}));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroTaxCategoryMapping: { findMany: h.rows } } }));
vi.mock("@/lib/booking-tax-anchor", () => ({ readBookingTaxAnchorInstant: vi.fn() }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/club-tax-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-tax-settings")),
  loadClubTaxSchedule: async () => [CLUB_TAX_SETTINGS_DEFAULTS],
}));
vi.mock("@/lib/xero-connection", () => ({ readXeroConnection: h.connection }));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getTaxRates: h.getTaxRates } }, tenantId: h.clientTenantId }),
  callXeroApi: (fn: () => unknown) => fn(),
}));
vi.mock("@/lib/xero-mock-endpoint", () => ({ isXeroMockActive: () => false }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { XeroTaxCategoryUnavailableError } from "@/lib/xero-tax-categories";
import { resolveXeroCategoryLineTax } from "@/lib/xero-tax-category-mappings";
import { readXeroTaxRates, resetXeroTaxRatesCacheForTests } from "@/lib/xero-tax-rates";

const ANCHOR = { kind: "instant", at: requireInstant(new Date("2026-06-15T00:00:00.000Z")) } as const;
// Both organisations have a usable 0% rate under the mapped code, so only the organisation check can refuse.
const EXEMPT_RATE = { taxType: "EXEMPTCODE", effectiveRate: 0, status: TaxRate.StatusEnum.ACTIVE, canApplyToRevenue: true, canApplyToExpenses: true };
const connectedTo = (tenantId: string) => ({ tenantId, expiresAt: new Date() });

async function exemptLine(): Promise<unknown> {
  return resolveXeroCategoryLineTax(ANCHOR, "EXEMPT").catch((caught: unknown) => caught);
}

describe("a mapped category's rate is read from the mapping's own Xero organisation (#5368)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetXeroTaxRatesCacheForTests();
    h.rows.mockResolvedValue([{ category: "EXEMPT", taxType: "EXEMPTCODE", xeroTenantId: "tenant-a" }]);
    h.getTaxRates.mockResolvedValue({ body: { taxRates: [EXEMPT_RATE] } });
    h.clientTenantId = "tenant-a";
  });

  it("sends the mapped code when both reads see the mapping's organisation", async () => {
    h.connection.mockResolvedValue(connectedTo("tenant-a"));
    await expect(resolveXeroCategoryLineTax(ANCHOR, "EXEMPT")).resolves.toEqual({
      lineTax: { taxType: "EXEMPTCODE" },
      judged: { category: "EXEMPT", tenantId: "tenant-a" },
    });
  });

  it("refuses the line when Xero is reconnected to another organisation between the mapping read and a fresh rates read", async () => {
    // The mapping read sees organisation A; by the rates read, B is connected and answers.
    h.connection.mockResolvedValueOnce(connectedTo("tenant-a")).mockResolvedValue(connectedTo("tenant-b"));
    h.clientTenantId = "tenant-b";

    const error = await exemptLine();
    expect(error).toBeInstanceOf(XeroTaxCategoryUnavailableError);
    expect((error as XeroTaxCategoryUnavailableError).reason).toBe("rates-other-organisation");
    expect((error as Error).message).toMatch(/reconnected to a different organisation/);
    expect(h.getTaxRates).toHaveBeenCalledWith("tenant-b");
  });

  it("refuses the line when the reconnect lands between the reads and the cache holds the new organisation's rates", async () => {
    h.connection.mockResolvedValue(connectedTo("tenant-b"));
    h.clientTenantId = "tenant-b";
    await readXeroTaxRates(); // B's rates cached, as a screen render would leave them.
    h.connection.mockReset();
    h.connection.mockResolvedValueOnce(connectedTo("tenant-a")).mockResolvedValue(connectedTo("tenant-b"));

    const error = await exemptLine();
    expect((error as XeroTaxCategoryUnavailableError).reason).toBe("rates-other-organisation");
    expect(h.getTaxRates).toHaveBeenCalledTimes(1);
  });
});
