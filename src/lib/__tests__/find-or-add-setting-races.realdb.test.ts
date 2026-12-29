/**
 * Real-PostgreSQL proof of ALP-1299: two requests adding the same settings row,
 * or the same default categories, at the same moment.
 *
 * The theme import used a plain insert (ALP-1314). The other sites used an
 * empty-update `upsert`, which Prisma runs as a read and then a separate insert.
 * The second request read "no row" before the first one's was saved, and its
 * insert failed on the unique key (P2002): a 500, a nightly job that did not
 * run, or a whole configuration import undone.
 * Each "at once" case stops one request just before its insert, lets the other
 * finish, and then lets the first go on. The last case holds a save open and
 * shows that a page only reading the same row does not wait for it.
 *
 * Runs on the guarded, disposable loopback PostgreSQL (#1881). It owns the rows
 * of the tables below while it runs and puts back what it found.
 */
import type { PrismaClient } from "@prisma/client";
import { strToU8 } from "fflate";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_FINANCE_REPORT_CATEGORIES } from "@/lib/finance-report-mapping-defaults";
import { DEFAULT_CLUB_THEME_VALUES } from "@/lib/club-theme-schema";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { holdInAnotherSession } from "./support/member-merge-race";
import { gateStatements } from "./support/race-statement-gate";

/** Whether Xero is switched on or connected is not under test. */
vi.mock("@/lib/admin-modules", async (importOriginal) => ({
  ...await importOriginal() as typeof import("@/lib/admin-modules"),
  isEffectiveModuleEnabled: vi.fn(async () => false),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const FIRST = new Date("2026-07-01T00:00:00.000Z");
const LATER = new Date("2026-07-01T00:05:00.000Z");
const DEFAULT_ROW = { where: { id: "default" } };

let prisma: PrismaClient;
let health: typeof import("@/lib/xero-webhook-health");
let retention: typeof import("@/lib/privacy-retention-jobs");
let finance: typeof import("@/lib/finance-report-mappings");
let clubSettings: typeof import("@/lib/config-transfer/categories/club-settings");
let siteContent: typeof import("@/lib/config-transfer/categories/site-content");
let theme: typeof import("@/lib/club-theme");

(RUN ? describe : describe.skip)("a settings row added by two requests at once, on real PostgreSQL (ALP-1299)", () => {
  let gates: ReturnType<typeof gateStatements>;
  let putBack: Array<() => Promise<unknown>> = [];

  async function clear() {
    await prisma.clubTheme.deleteMany();
    await prisma.xeroInboundSettings.deleteMany();
    await prisma.privacyRetentionSettings.deleteMany();
    await prisma.financeReportCategory.deleteMany();
    await prisma.membershipSubscriptionBillingSettings.deleteMany();
  }

  /** Stop `first` just before it adds the row to `table`, let `second` finish, then let `first` go on. */
  async function atOnce<A, B>(table: string, first: () => Promise<A>, second: () => Promise<B>): Promise<{ first: A; second: B }> {
    const adding = gates.hold("before", ({ text }) => text.startsWith("INSERT") && text.includes(`"${table}"`));
    const held = first();
    await Promise.race([adding.reached, held.then(() => { throw new Error(`the first request never added a ${table} row`); })]);
    const finished = await second();
    adding.release();
    return { first: await held, second: finished };
  }

  /** The configuration import's club-settings step, for one file, in the transaction the import runs it in. */
  function importBillingSettings(file: Record<string, unknown>) {
    return prisma.$transaction((tx) => clubSettings.clubSettingsImporter.apply({
      tx, mode: "merge", files: new Map([["club-settings/membership-subscription-billing-settings.json", strToU8(JSON.stringify(file))]]),
    } as unknown as Parameters<typeof clubSettings.clubSettingsImporter.apply>[0]));
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Find-or-add settings race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    health = await import("@/lib/xero-webhook-health");
    retention = await import("@/lib/privacy-retention-jobs");
    finance = await import("@/lib/finance-report-mappings");
    clubSettings = await import("@/lib/config-transfer/categories/club-settings");
    theme = await import("@/lib/club-theme");
    siteContent = await import("@/lib/config-transfer/categories/site-content");
    const [inbound, privacy, categories, billing, themes] = await Promise.all([
      prisma.xeroInboundSettings.findMany(), prisma.privacyRetentionSettings.findMany(),
      prisma.financeReportCategory.findMany(), prisma.membershipSubscriptionBillingSettings.findMany(),
      prisma.clubTheme.findMany(),
    ]);
    putBack = [
      () => prisma.clubTheme.createMany({ data: themes }),
      () => prisma.xeroInboundSettings.createMany({ data: inbound }),
      () => prisma.privacyRetentionSettings.createMany({ data: privacy }),
      () => prisma.financeReportCategory.createMany({ data: categories }),
      () => prisma.membershipSubscriptionBillingSettings.createMany({ data: billing }),
    ];
  });

  beforeEach(async () => {
    await clear();
    gates = gateStatements();
  });

  afterEach(() => gates.restore());

  afterAll(async () => {
    if (!prisma) return;
    await clear();
    for (const restore of putBack) await restore();
  });

  it("two Xero messages, the first the club ever receives: both are recorded, and the newer time stays", async () => {
    await atOnce("XeroInboundSettings", () => health.recordXeroWebhookReceived(FIRST), () => health.recordXeroWebhookReceived(LATER));
    expect(await prisma.xeroInboundSettings.findMany({ select: { id: true, lastWebhookReceivedAt: true } }))
      .toEqual([{ id: "default", lastWebhookReceivedAt: LATER }]);
  });

  it("the Xero health check and the first message: the check answers with the time the message saved", async () => {
    const { first } = await atOnce("XeroInboundSettings", () => health.getXeroWebhookHealth(LATER), () => health.recordXeroWebhookReceived(FIRST));
    expect(first).toMatchObject({ lastReceivedAt: FIRST.toISOString() });
  });

  it("the nightly dietary clear-up and the first save of the privacy settings: the clear-up runs under the saved settings", async () => {
    const { first } = await atOnce(
      "PrivacyRetentionSettings",
      () => retention.runBookingDietaryClearJob({ now: FIRST }),
      () => prisma.privacyRetentionSettings.create({ data: { id: "default", emailLogRetentionYears: 9 } }),
    );
    expect(first).toMatchObject({ failed: 0, clearedBookingDietary: 0 });
    expect(first.skipped).toBeUndefined();
    // The saved choice stands, and the job let its claim go.
    expect(await prisma.privacyRetentionSettings.findUniqueOrThrow(DEFAULT_ROW))
      .toMatchObject({ emailLogRetentionYears: 9, bookingDietaryClearStartedAt: null });
  });

  it("two finance pages opened for the first time: both list every default category once", async () => {
    const { first, second } = await atOnce("FinanceReportCategory", finance.listFinanceReportCategories, finance.listFinanceReportCategories);
    expect(first).toHaveLength(DEFAULT_FINANCE_REPORT_CATEGORIES.length);
    expect(second.map(({ id }) => id)).toEqual(first.map(({ id }) => id));
  });

  it("the first save of the finance categories and a finance page: the save is kept", async () => {
    await atOnce(
      "FinanceReportCategory",
      () => finance.saveFinanceReportMappings({ categories: [{ kind: "REVENUE", name: "Race 1299 hire", mappings: [{ accountCode: "299" }] }] }),
      finance.listFinanceReportCategories,
    );
    const categories = await finance.listFinanceReportCategories();
    expect(categories).toHaveLength(DEFAULT_FINANCE_REPORT_CATEGORIES.length + 1);
    expect(categories.find(({ name }) => name === "Race 1299 hire")?.mappings).toMatchObject([{ accountCode: "299" }]);
  });

  it("a configuration import and an admin's first save of the same settings: the file's value wins, and the rest of the save stays", async () => {
    const { first } = await atOnce(
      "MembershipSubscriptionBillingSettings",
      () => importBillingSettings({ invoiceDueDays: 45 }),
      () => prisma.membershipSubscriptionBillingSettings.create({ data: { id: "default", invoiceDueDays: 10, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" } }),
    );
    expect(first).toMatchObject({ created: 0, updated: 1 });
    expect(await prisma.membershipSubscriptionBillingSettings.findUniqueOrThrow(DEFAULT_ROW))
      .toMatchObject({ invoiceDueDays: 45, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" });
  });

  it("two first Site Style views both see the same saved defaults", async () => {
    const { first, second } = await atOnce("ClubTheme", theme.getClubThemeForAdmin, theme.getClubThemeForAdmin);
    expect(first).toEqual(second);
    expect(first).toMatchObject(DEFAULT_CLUB_THEME_VALUES);
    expect(await prisma.clubTheme.findMany()).toMatchObject([DEFAULT_CLUB_THEME_VALUES]);
  });

  it("a first Site Style view during import leaves the import free to update the new row", async () => {
    const file = { ...DEFAULT_CLUB_THEME_VALUES, brandGold: "#112233" };
    const { first, second } = await atOnce(
      "ClubTheme",
      () => prisma.$transaction((tx) => siteContent.siteContentImporter.apply({
        tx, mode: "merge", files: new Map([["site-content/theme.json", strToU8(JSON.stringify(file))]]), imageRemap: new Map(),
      } as unknown as Parameters<typeof siteContent.siteContentImporter.apply>[0])),
      theme.getClubThemeForAdmin,
    );
    expect(second).toMatchObject(DEFAULT_CLUB_THEME_VALUES);
    expect(first).toMatchObject({ created: 0, updated: 1, unchanged: 0 });
    expect(await prisma.clubTheme.findUniqueOrThrow(DEFAULT_ROW)).toMatchObject(file);
  });

  it("a finance page does not wait for a save that is still open", async () => {
    const [{ id }] = await finance.listFinanceReportCategories();
    const save = await holdInAnotherSession(prisma, (tx) => tx.financeReportCategory.update({ where: { id }, data: { sortOrder: 7 } }));
    try {
      const stillWaiting = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3_000));
      expect(await Promise.race([finance.listFinanceReportCategories(), stillWaiting])).toHaveLength(DEFAULT_FINANCE_REPORT_CATEGORIES.length);
    } finally {
      await save.release();
    }
  });
});
