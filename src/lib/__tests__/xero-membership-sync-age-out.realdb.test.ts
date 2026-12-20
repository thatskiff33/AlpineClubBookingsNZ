/**
 * Real-PostgreSQL proof that the Xero membership sync keeps the season a
 * member still owes after they age into a free tier under "Age today" (#5190
 * PR 3, owner decision (a); `INV-LOCKOUT-020`).
 *
 * The journey, with nothing between the app and the stateful Xero fake mocked:
 * a member billed 30000c for the season at the season-start tier moves to a
 * free tier with seven months left, so they are credited 17500c. The real
 * credit worker (`createAgeUpCredit`) raises the note and allocates it to the
 * season invoice, which then owes 12500c for the months before the birthday.
 * That allocation is what makes Xero call the sync (invoice and payment
 * webhooks, the refresh, a forced sync), so the sync runs next:
 *
 * 1. the season row stays UNPAID on its invoice, and booking stays blocked;
 * 2. once the 12500c is paid the row turns PAID and keeps its invoice;
 * 3. a member whose season is already fully paid keeps PAID, the invoice link
 *    and the paid date.
 *
 * The sync used to ask only the member's age today, so it wrote NOT_REQUIRED
 * over each of those rows and cleared the invoice link.
 *
 * The age tiers have no tier above Adult, so the fixture makes Adult the free
 * tier for the length of the suite and puts the club's own tier rows back:
 * Youth owes, Adult does not. The season runs 1 January to 31 December (year-end month 12) so the
 * frozen clock's 1 July 2026 leaves seven months from a 15 June birthday.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, owns its `race-5190sync-`
 * fixtures and restores the club singletons it changes.
 *
 * To run directly against a throwaway scratch database:
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/xero-membership-sync-age-out.realdb.test.ts
 */
import type { AgeTierSetting, MembershipLockoutSettings } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGE_TIER_DEFAULTS } from "@/lib/policies/age-tier";
import { XeroFake } from "@/test/providers/xero-fake";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

// The usage meter writes shared daily counters; this suite leaves none behind.
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5190sync-";
const MEMBER_ID = `${PREFIX}mia`;
const TYPE_ID = `${PREFIX}type`;
const SEASON_YEAR = 2026;
/** 1 January to 31 December, so 1 July leaves seven months from a June birthday. */
const YEAR_END_MONTH = 12;
const TODAY = new Date("2026-07-01T00:00:00.000Z");
const BIRTHDAY = new Date("2026-06-15T00:00:00.000Z");
const SEASON_FEE_CENTS = 30_000;
const MONTHS_LEFT = 7;
/** Seven twelfths of the season fee: the months from the birthday on. */
const CREDIT_CENTS = 17_500;
/** What the season invoice still owes for the months before the birthday. */
const STILL_OWED_CENTS = SEASON_FEE_CENTS - CREDIT_CENTS;
const MAPPING_KEY = "subscriptionIncome";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let sync: typeof import("@/lib/xero-membership-sync");
let ageUpCredit: typeof import("@/lib/subscription-age-up-credit");
let ageUpBilling: typeof import("@/lib/subscription-age-up-billing");
let creditPayload: typeof import("@/lib/age-up-credit-payload");
let xeroSync: typeof import("@/lib/xero-sync");
let lockoutFacts: typeof import("@/lib/subscription-lockout-facts");
let financialYear: typeof import("@/lib/financial-year");
let ageTiers: typeof import("@/lib/age-tier");
let clubTime: typeof import("@/lib/club-time");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let resetRateLimits: () => void;
// Loaded in beforeAll, after DATABASE_URL points at the race database: the
// transport reaches `@/lib/prisma`, and a static import would bind the client
// to the default URL first.
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

let createdMapping = false;
let priorXeroModule: { xeroIntegration: boolean } | null = null;
let priorLockoutSettings: MembershipLockoutSettings | null = null;
let priorAgeTierRows: AgeTierSetting[] | null = null;
let adultFrom = 0;

(RUN ? describe : describe.skip)(
  "the Xero membership sync keeps an aged-out member's unpaid season — real PostgreSQL (#5190 PR 3)",
  { timeout: 60_000 },
  () => {
    let fake: XeroFake;

    async function deleteFixtures() {
      const charges = await prisma.membershipSubscriptionCharge.findMany({ where: { recipientMemberId: MEMBER_ID }, select: { id: true } });
      const chargeIds = charges.map(({ id }) => id);
      const adjustments = await prisma.memberSubscriptionAgeUpAdjustment.findMany({ where: { memberId: MEMBER_ID }, select: { id: true } });
      const localIds = [MEMBER_ID, ...chargeIds, ...adjustments.map(({ id }) => id)];
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: localIds } } });
      await prisma.xeroSandboxContactContainment.deleteMany({ where: { xeroContactId: { startsWith: PREFIX } } });
      await prisma.memberSubscriptionAgeUpAdjustment.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.auditLog.deleteMany({
        where: { OR: [{ entityId: { in: localIds } }, { memberId: MEMBER_ID }, { subjectMemberId: MEMBER_ID }, { targetId: MEMBER_ID }] },
      });
      await prisma.membershipSubscriptionChargeComponent.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionChargeCoverage.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionCharge.deleteMany({ where: { id: { in: chargeIds } } });
      await prisma.memberSubscription.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: MEMBER_ID } });
      await prisma.membershipAnnualFeeComponent.deleteMany({ where: { membershipAnnualFee: { membershipTypeId: TYPE_ID } } });
      await prisma.membershipAnnualFee.deleteMany({ where: { membershipTypeId: TYPE_ID } });
      await prisma.membershipType.deleteMany({ where: { id: TYPE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    /**
     * Mia: Youth on the season's first day (owing 30000c), Adult from 15 June
     * (free). Her season row is on the season invoice Xero holds, covered by
     * the season charge that raised it.
     */
    async function seedMember(row: { status: "UNPAID" | "PAID"; paidAt?: Date }) {
      const contactId = fake.createContact("mia", "Mia Age-out").contactID;
      const invoiceId = fake.createInvoice("mia-season", contactId, SEASON_FEE_CENTS).invoiceID;
      await prisma.membershipType.create({
        data: { id: TYPE_ID, key: TYPE_ID, name: "Race 5190 Sync", subscriptionBehavior: "BASED_ON_AGE_TIER" },
      });
      await prisma.membershipAnnualFee.create({
        data: {
          membershipTypeId: TYPE_ID,
          ageTier: "YOUTH",
          amountCents: SEASON_FEE_CENTS,
          billingBasis: "PER_MEMBER",
          prorationRule: "NONE",
          effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
          components: { create: [{ label: "Subscription", amountCents: SEASON_FEE_CENTS, prorate: true }] },
        },
      });
      await prisma.member.create({
        data: {
          id: MEMBER_ID,
          email: `${MEMBER_ID}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName: "Mia",
          lastName: "Age-out",
          ageTier: "ADULT",
          dateOfBirth: new Date(`${2026 - adultFrom}-06-15T00:00:00.000Z`),
          joinedDate: new Date("2020-01-01T00:00:00.000Z"),
          xeroContactId: contactId,
        },
      });
      await prisma.seasonalMembershipAssignment.create({ data: { memberId: MEMBER_ID, seasonYear: SEASON_YEAR, membershipTypeId: TYPE_ID } });
      const subscription = await prisma.memberSubscription.create({
        data: { memberId: MEMBER_ID, seasonYear: SEASON_YEAR, status: row.status, paidAt: row.paidAt ?? null, xeroInvoiceId: invoiceId },
      });
      const seasonCharge = await prisma.membershipSubscriptionCharge.create({
        data: {
          idempotencyKey: `${MEMBER_ID}-season`,
          seasonYear: SEASON_YEAR,
          source: "ANNUAL_BATCH",
          status: "EMAILED",
          membershipTypeId: TYPE_ID,
          membershipTypeKey: TYPE_ID,
          membershipTypeName: "Race 5190 Sync",
          billingBasis: "PER_MEMBER",
          prorationRule: "NONE",
          annualAmountCents: SEASON_FEE_CENTS,
          chargedAmountCents: SEASON_FEE_CENTS,
          coveredMonths: 12,
          decisionDate: new Date("2026-01-05T00:00:00.000Z"),
          coverageStart: new Date("2026-01-01T00:00:00.000Z"),
          coverageEnd: new Date("2026-12-31T00:00:00.000Z"),
          recipientMemberId: MEMBER_ID,
          recipientName: "Mia Age-out",
          recipientEmail: `${MEMBER_ID}@example.invalid`,
          dueDays: 30,
          invoiceReference: `MEMSUB-${MEMBER_ID}`,
          xeroInvoiceId: invoiceId,
          coverage: { create: [{ subscriptionId: subscription.id, memberId: MEMBER_ID, memberName: "Mia Age-out" }] },
        },
      });
      return { contactId, invoiceId, subscription, seasonCharge };
    }

    /** The billing run's credit for the seven months from the birthday, and its queued Xero operation. */
    async function seedPendingCredit(seeded: Awaited<ReturnType<typeof seedMember>>) {
      const adjustment = await prisma.memberSubscriptionAgeUpAdjustment.create({
        data: {
          memberSubscriptionId: seeded.subscription.id,
          seasonChargeId: seeded.seasonCharge.id,
          memberId: MEMBER_ID,
          seasonYear: SEASON_YEAR,
          ageUpDate: BIRTHDAY,
          kind: "CREDIT",
          fromAgeTier: "YOUTH",
          toAgeTier: "ADULT",
          coveredMonths: MONTHS_LEFT,
          fromAnnualCents: SEASON_FEE_CENTS,
          toAnnualCents: 0,
          amountCents: CREDIT_CENTS,
          description: "Race 5190 Sync membership (7 months) — age group change credit, Youth to Adult",
        },
      });
      const key = ageUpBilling.ageUpCreditIdempotencyKey(adjustment.id);
      const operation = await xeroSync.startXeroSyncOperation({
        direction: "OUTBOUND",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "MemberSubscriptionAgeUpAdjustment",
        localId: adjustment.id,
        requestPayload: creditPayload.buildAgeUpCreditPayload(adjustment.id),
        idempotencyKey: key,
        correlationKey: key,
      });
      return { adjustment, operation };
    }

    const seasonRow = () =>
      prisma.memberSubscription.findUniqueOrThrow({
        where: { memberId_seasonYear: { memberId: MEMBER_ID, seasonYear: SEASON_YEAR } },
        select: { status: true, xeroInvoiceId: true, paidAt: true },
      });

    /** What the booking gate reads for Mia, through the product's own readers. */
    async function settlement() {
      const settlements = await lockoutFacts.loadMemberSubscriptionSettlements(prisma, {
        memberIds: [MEMBER_ID],
        seasonYear: SEASON_YEAR,
        yearEndMonth: YEAR_END_MONTH,
        subscriptionBehaviorByMember: new Map([[MEMBER_ID, "BASED_ON_AGE_TIER" as const]]),
        today: clubTime.calendarDateOfDateOnlyInstant(TODAY),
      });
      return settlements.get(MEMBER_ID);
    }

    const invoiceInXero = (invoiceId: string) => fake.snapshot().invoices.find((invoice) => invoice.invoiceID === invoiceId)!;

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Xero membership sync age-out");
      process.env.DATABASE_URL = RACE_DB_URL;
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      role = declareEnvironmentRoleForSuite("non-production");
      ({ prisma } = await import("@/lib/prisma"));
      sync = await import("@/lib/xero-membership-sync");
      ageUpCredit = await import("@/lib/subscription-age-up-credit");
      ageUpBilling = await import("@/lib/subscription-age-up-billing");
      creditPayload = await import("@/lib/age-up-credit-payload");
      xeroSync = await import("@/lib/xero-sync");
      lockoutFacts = await import("@/lib/subscription-lockout-facts");
      financialYear = await import("@/lib/financial-year");
      ageTiers = await import("@/lib/age-tier");
      clubTime = await import("@/lib/club-time");
      xeroOverride = await import("@/lib/xero-test-client-override");
      ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
      ({ xeroTransport } = await import("@/test/providers/xero-transport"));
      financialYear.__setFinancialYearEndMonthForTesting(YEAR_END_MONTH);

      // Youth owes and Adult is free for this suite: the member ages OUT. The
      // club's own tier rows (none, in a freshly migrated race database) are
      // put back afterwards.
      priorAgeTierRows = await prisma.ageTierSetting.findMany();
      await prisma.ageTierSetting.deleteMany();
      await prisma.ageTierSetting.createMany({
        data: AGE_TIER_DEFAULTS.map((tier) => ({
          ...tier,
          subscriptionRequiredForBooking: tier.tier === "ADULT" ? false : tier.subscriptionRequiredForBooking,
        })),
      });
      ageTiers.invalidateAgeTierCache();
      adultFrom = AGE_TIER_DEFAULTS.find((tier) => tier.tier === "ADULT")!.minAge;

      priorLockoutSettings = await prisma.membershipLockoutSettings.findUnique({ where: { id: "default" } });
      priorXeroModule = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
      await prisma.clubModuleSettings.upsert({
        where: { id: "default" },
        create: { id: "default", xeroIntegration: true },
        update: { xeroIntegration: true },
        select: { id: true },
      });
      // The credit note's account: Age-up Credits falls back to Subscription Income.
      const existing = await prisma.xeroAccountMapping.findUnique({ where: { key: MAPPING_KEY } });
      if (!existing) {
        await prisma.xeroAccountMapping.create({ data: { key: MAPPING_KEY, code: "203" } });
        createdMapping = true;
      }
    });

    beforeEach(async () => {
      await deleteFixtures();
      await prisma.membershipLockoutSettings.upsert({
        where: { id: "default" },
        create: { id: "default", requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" },
        update: { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" },
      });
      fake = new XeroFake(PREFIX);
      xeroOverride.setXeroClientForTests(xeroTransport(fake));
      resetRateLimits();
    });

    afterAll(async () => {
      try {
        if (!prisma) return;
        await deleteFixtures();
        if (priorAgeTierRows) {
          await prisma.ageTierSetting.deleteMany();
          if (priorAgeTierRows.length > 0) await prisma.ageTierSetting.createMany({ data: priorAgeTierRows });
        }
        if (priorLockoutSettings) {
          // The only columns this suite writes.
          const { requiredTypeAgeRule, liabilityAgeSource } = priorLockoutSettings;
          await prisma.membershipLockoutSettings.update({ where: { id: "default" }, data: { requiredTypeAgeRule, liabilityAgeSource } });
        } else {
          await prisma.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
        }
        if (createdMapping) await prisma.xeroAccountMapping.deleteMany({ where: { key: MAPPING_KEY } });
        if (priorXeroModule) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorXeroModule, select: { id: true } });
      } finally {
        ageTiers?.invalidateAgeTierCache();
        xeroOverride?.resetXeroClientForTests();
        resetRateLimits?.();
        role?.restore();
      }
    });

    it("after the credit is allocated, the sync keeps the season row unpaid on its invoice and booking stays blocked", async () => {
      const seeded = await seedMember({ status: "UNPAID" });
      const { adjustment, operation } = await seedPendingCredit(seeded);

      // The real credit worker: the note is raised and allocated to the season invoice.
      await ageUpCredit.createAgeUpCredit({ syncOperation: operation, payload: creditPayload.buildAgeUpCreditPayload(adjustment.id) });

      const afterCredit = fake.snapshot();
      expect(afterCredit.allocations.map(({ invoiceID, amountCents }) => ({ invoiceID, amountCents }))).toEqual([
        { invoiceID: seeded.invoiceId, amountCents: CREDIT_CENTS },
      ]);
      expect(invoiceInXero(seeded.invoiceId)).toMatchObject({ status: "AUTHORISED", amountDueCents: STILL_OWED_CENTS });
      expect(
        await prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({ where: { id: adjustment.id }, select: { status: true, memberCreditId: true } }),
      ).toEqual({ status: "CREDITED_ON_INVOICE", memberCreditId: null });

      // The allocation makes Xero call the sync.
      const synced = await sync.checkMembershipStatus(MEMBER_ID, SEASON_YEAR);

      expect(synced.status).toBe("UNPAID");
      expect(await seasonRow()).toEqual({ status: "UNPAID", xeroInvoiceId: seeded.invoiceId, paidAt: null });
      const blocked = await settlement();
      expect(blocked).toMatchObject({ subscriptionRequired: true, subscriptionPaid: false });
      expect(lockoutFacts.subscriptionIsUnpaid(blocked)).toBe(true);

      // Paying what is still owed settles the season, on the same invoice.
      fake.payInvoice("mia-pays-the-rest", seeded.invoiceId, STILL_OWED_CENTS);
      expect((await sync.checkMembershipStatus(MEMBER_ID, SEASON_YEAR)).status).toBe("PAID");
      expect(await seasonRow()).toMatchObject({ status: "PAID", xeroInvoiceId: seeded.invoiceId });
      expect(lockoutFacts.subscriptionIsSettled(await settlement())).toBe(true);
    });

    it("a fully paid member who aged out keeps their paid status, invoice link and paid date", async () => {
      const paidAt = new Date("2026-02-01T00:00:00.000Z");
      const seeded = await seedMember({ status: "PAID", paidAt });
      fake.payInvoice("mia-paid-in-full", seeded.invoiceId, SEASON_FEE_CENTS);

      const synced = await sync.checkMembershipStatus(MEMBER_ID, SEASON_YEAR);

      expect(synced.status).toBe("PAID");
      const row = await seasonRow();
      expect(row).toMatchObject({ status: "PAID", xeroInvoiceId: seeded.invoiceId });
      expect(row.paidAt).not.toBeNull();
      expect(lockoutFacts.subscriptionIsSettled(await settlement())).toBe(true);
    });
  },
);
