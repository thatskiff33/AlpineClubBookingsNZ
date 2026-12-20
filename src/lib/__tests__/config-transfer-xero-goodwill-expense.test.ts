/**
 * THE CONFIG IMPORT WARNS OF A GOODWILL LINE IT LEAVES UNCODABLE (#5917). An
 * imported bundle writes the same `XeroAccountMapping` rows the account mapping
 * screen saves, so, as for Exempt (`config-transfer-xero-opening-credits.test.ts`),
 * a bundle that puts the goodwill line on an expense account while the club is,
 * or is scheduled to be, GST-registered with no Sales tax on expenses mapping
 * is a warning, never a refusal. The account judged is the one the line names:
 * goodwill's own, or Hut Fee Refunds while goodwill is unset.
 *
 * The real exporter builds each bundle and the real planner reads it; only the
 * database is a double. The frozen clock's club today is 2026-07-01.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));

import { buildConfigExport } from "@/lib/config-transfer/export";
import { buildImportPlan } from "@/lib/config-transfer/import";
import type { ReadDb } from "@/lib/config-transfer/import-types";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

type AccountRow = { key: string; code: string | null; itemCode: string | null };
const account = (key: string, code: string | null): AccountRow => ({ key, code, itemCode: null });

const TENANT = "tenant-connected";
const UNREGISTERED_PERIOD = {
  id: "unregistered",
  gstRegistered: false,
  taxRateBasisPoints: 0,
  xeroTaxType: null,
  effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
};
const CHART = [
  { code: "200", name: "Hut Fees", type: "REVENUE", class: "REVENUE" },
  { code: "201", name: "Goodwill Given", type: "REVENUE", class: "REVENUE" },
  { code: "6100", name: "Goodwill Written Off", type: "OVERHEADS", class: "EXPENSE" },
];

function db(options: { accounts: AccountRow[]; laterTaxPeriods?: unknown[]; expensesMappedIn?: string | null; chart?: typeof CHART }): ReadDb {
  return {
    xeroAccountMapping: {
      findMany: vi.fn().mockResolvedValue(options.accounts.map((row, index) => ({ id: `xam-${index}`, ...row }))),
    },
    xeroItemCodeMapping: { findMany: vi.fn().mockResolvedValue([]) },
    membershipType: { findMany: vi.fn().mockResolvedValue([]) },
    xeroConnection: { findUnique: vi.fn().mockResolvedValue({ tenantId: TENANT, expiresAt: new Date() }) },
    xeroAdminCache: { findUnique: vi.fn().mockResolvedValue({ payload: options.chart ?? CHART, expiresAt: new Date("2026-07-01T00:30:00.000Z") }) },
    // No stored baseline row: the club is registered since 2010 unless a later period says otherwise.
    clubTaxSettings: { findMany: vi.fn().mockResolvedValue(options.laterTaxPeriods ?? []) },
    xeroTaxCategoryMapping: {
      findMany: vi.fn().mockResolvedValue(
        options.expensesMappedIn
          ? [{ category: "SALES_TAX_ON_EXPENSES", taxType: "INPUT2", xeroTenantId: options.expensesMappedIn }]
          : [],
      ),
    },
  } as unknown as ReadDb;
}

async function plan(bundle: AccountRow[], target: ReadDb) {
  return planWith(bundle, target, "merge");
}

async function planWith(bundle: AccountRow[], target: ReadDb, mode: "merge" | "overwrite") {
  const { zip } = await buildConfigExport({
    db: db({ accounts: bundle }),
    categories: ["xero-config"],
    includeDoorCodes: false,
    appVersion: "0.10.1",
    prismaMigration: null,
    generatedAt: "2026-07-01T00:00:00.000Z",
  });
  const result = await buildImportPlan(target, zip, { format: CLUB_FORMAT_TEST, mode });
  const xero = result.categories.find((category) => category.category === "xero-config")!;
  return { errors: result.errors, warnings: xero.warnings };
}

const TAIL =
  "needs the Sales tax on expenses tax category. The club is, or is scheduled to be, GST-registered: map the Sales tax on expenses tax category on the Xero setup screen first. The import still sets the account; until Sales tax on expenses is mapped, goodwill credit notes wait in the Xero queue. On a card booking, the booking's Xero invoice operation fails instead; retry it from the Xero Operations list once Sales tax on expenses is mapped.";
const OWN_WARNING = `The account chosen for Goodwill & Write-Offs is an expense account, so a goodwill line on it ${TAIL}`;
const FALLBACK_WARNING = `The Hut Fee Refunds account, which goodwill credit notes use while Goodwill & Write-Offs has no account chosen, is an expense account, so a goodwill line on it ${TAIL}`;

describe("an imported goodwill line on an expense account with no Sales tax on expenses mapping (#5917)", () => {
  const stored = [account("hutFeesIncome", "200"), account("hutFeeRefunds", "200")];

  it("MUTATION: warns, and does not block, when the bundle puts goodwill on an expense account", async () => {
    const { errors, warnings } = await plan([account("goodwillWriteOffs", "6100")], db({ accounts: stored }));
    expect(errors).toEqual([]);
    expect(warnings).toContain(OWN_WARNING);
  });

  it("warns for Hut Fee Refunds moved to an expense account while goodwill is unset, naming that account", async () => {
    const { errors, warnings } = await plan([account("hutFeeRefunds", "6100")], db({ accounts: stored }));
    expect(errors).toEqual([]);
    expect(warnings).toContain(FALLBACK_WARNING);
  });

  it("warns for a club only scheduled to register, and when the only mapping was chosen in another organisation", async () => {
    const later = [UNREGISTERED_PERIOD, { ...UNREGISTERED_PERIOD, id: "later", gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2", effectiveFrom: new Date("2026-10-01T00:00:00.000Z") }];
    expect((await plan([account("goodwillWriteOffs", "6100")], db({ accounts: stored, laterTaxPeriods: later }))).warnings).toContain(OWN_WARNING);
    expect((await plan([account("goodwillWriteOffs", "6100")], db({ accounts: stored, expensesMappedIn: "tenant-before" }))).warnings).toContain(OWN_WARNING);
  });

  it("says nothing once Sales tax on expenses is mapped, for a club never registered, or for a revenue account", async () => {
    const quiet = async (bundle: AccountRow[], target: ReadDb) =>
      expect((await plan(bundle, target)).warnings.join(" ")).not.toMatch(/goodwill line/);
    await quiet([account("goodwillWriteOffs", "6100")], db({ accounts: stored, expensesMappedIn: TENANT }));
    await quiet([account("goodwillWriteOffs", "6100")], db({ accounts: stored, laterTaxPeriods: [UNREGISTERED_PERIOD] }));
    await quiet([account("goodwillWriteOffs", "201")], db({ accounts: stored }));
  });

  it("says nothing when the bundle leaves the account the goodwill line names as it is", async () => {
    const { warnings } = await plan(
      [account("goodwillWriteOffs", "6100"), account("hutFeeRefunds", "6100")],
      db({ accounts: [...stored.slice(0, 1), account("hutFeeRefunds", "200"), account("goodwillWriteOffs", "6100")] }),
    );
    expect(warnings.join(" ")).not.toMatch(/goodwill line/);
  });

  it("MUTATION: judges the bundle's item codes as the apply writes them (#5917 review)", async () => {
    // An item code carries the account while the mapping has no code of its own,
    // so the line names no account. Here the application default (200) is an
    // expense account in the club's chart, and Hut Fee Refunds, which goodwill
    // falls back to, is item-coded.
    const chart = CHART.map((row) => (row.code === "200" ? { ...row, type: "OVERHEADS", class: "EXPENSE" } : row));
    const itemCoded = [account("hutFeesIncome", "201"), { key: "hutFeeRefunds", code: null, itemCode: "REFUND-ITEM" }];
    const bundle = [{ key: "hutFeeRefunds", code: null, itemCode: null }];
    // Overwrite writes the bundle's blank item code, so the line lands on the default expense account.
    const overwrite = await planWith(bundle, db({ accounts: itemCoded, chart }), "overwrite");
    expect(overwrite.warnings).toContain(FALLBACK_WARNING);
    // Merge leaves a blank cell alone: the item still carries the account.
    const merge = await planWith(bundle, db({ accounts: itemCoded, chart }), "merge");
    expect(merge.warnings.join(" ")).not.toMatch(/goodwill line/);
  });
});
