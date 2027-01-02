/**
 * Real-PostgreSQL proof for mid-season age-ups under "Age today" (#5190 PR 3,
 * `INV-MONEY-051`..`053`, `INV-LOCKOUT-020`), where the rows and their keys
 * decide the outcome.
 *
 * 1. ONE BILLING RUN, through the real preview and confirm, raises a
 *    part-season charge for a member who aged into owing, a top-up for one who
 *    moved to a dearer tier and a credit for one who moved to a cheaper tier.
 *    The top-up is a charge with NO coverage claim, so the member's season row
 *    stays covered by their season charge alone. A second run, and a replay of
 *    the first confirmation, raise nothing.
 * 2. THE UNIQUE KEY (`memberSubscriptionId`) refuses a second adjustment for
 *    one member and season, whatever its day, and the table's checks refuse a top-up with
 *    no charge, a credit with an invoice status and an adjustment of nothing.
 * 3. BOOKING ACCESS reads the real rows: a top-up holds its member back only
 *    once its invoice is issued and unpaid, and a credit never does.
 * 4. A VOIDED TOP-UP invoice voids the adjustment and its charge, and the next
 *    run names it instead of raising it again.
 * 5. TWO CREDIT WORKERS on one adjustment grant one credit lot, with one Xero
 *    note queued.
 * 6. A CREDIT'S TWO ROUTES exclude each other: racing the invoice reservation
 *    against the lot claim, exactly one wins, and the table's check refuses a
 *    credit that carries both.
 * 7. ANOTHER SUITE'S LEFTOVER MEMBER does not decide any of the above (#5667).
 *    Every whole-club case seeds one who raises a billing exception, and the
 *    exceptions are read for this suite's members only.
 * 8. A PART-SEASON INVOICE IS THE MEMBER'S OWN (ALP-1330): once it is linked,
 *    the next run still bills their family's fee, once. Any other invoice linked
 *    to them may be the family's, and holds it back.
 * 9. A PART-SEASON CHARGE DATED FROM THE MEMBER'S FIRST SEASON RECORD is known
 *    again by the next run, which raises no false warning (ALP-1344); a charge
 *    their corrected birthday no longer explains still warns.
 * 10. A VOIDED INVOICE RELEASED FOR A MEMBER WITH NO SEASON ROW adds them none, so
 *    the day they are billed from, and their bill, stay as they were (ALP-1462).
 * 11. LOOKING A MEMBER UP IN XERO NEVER CHANGES THEIR BILL (ALP-1472): the real
 *    check, over the stateful Xero fake, adds season rows, and every amount, day
 *    and warning stays. Nor does deleting a row, for a member an approval brought
 *    back.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it owns and cleans its own
 * `race-5190pr3-` fixtures and its one leftover member, and restores the club
 * singletons it changes.
 *
 * To run directly against a throwaway scratch database:
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/subscription-age-up.realdb.test.ts
 */
import type { AgeTier, MembershipLockoutSettings } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Invoice } from "xero-node";

import { XeroFake } from "@/test/providers/xero-fake";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { billingExceptionsFor } from "./support/whole-club-billing-exceptions";

// The usage meter writes shared daily counters; this suite leaves none behind.
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const RACE_TEST_TIMEOUT_MS = 60_000;

const PREFIX = "race-5190pr3-";
const OFFICER_ID = `${PREFIX}officer`;
/** Youth 6000, Adult 12000: growing up costs more. */
const DEARER_TYPE_ID = `${PREFIX}type-dearer`;
/** Youth 9000, Adult 6000: growing up costs less. */
const CHEAPER_TYPE_ID = `${PREFIX}type-cheaper`;
/** The officer's own type owes nothing, so the whole-club run has nothing to say about them. */
const OFFICER_TYPE_ID = `${PREFIX}type-officer`;
/** Members must pay, and it has no fee: the run names its member instead of billing them. */
const UNPRICED_TYPE_ID = `${PREFIX}type-unpriced`;
/** Billed to the family on one invoice, at any age. */
const FAMILY_TYPE_ID = `${PREFIX}type-family`;
const TYPE_IDS = [DEARER_TYPE_ID, CHEAPER_TYPE_ID, OFFICER_TYPE_ID, UNPRICED_TYPE_ID, FAMILY_TYPE_ID];
const SEASON_YEAR = 2026;
const YEAR_END_MONTH = 3;
/** The run's day, and the birthday two weeks before it: ten months left, June included. */
const RUN_DATE = new Date("2026-07-01T00:00:00.000Z");
const BIRTHDAY = "2026-06-15";
const BIRTHDAY_DATE = new Date(`${BIRTHDAY}T00:00:00.000Z`);
/**
 * When a continuing member's assignment was rolled forward: before the season.
 * Stated, because the database stamps `createdAt` from the real clock and an
 * assignment made in the season is the day its member joined it.
 */
const ROLLED_FORWARD = new Date("2026-03-01T00:00:00.000Z");
/** A Child fee on the built-in Full type, for a member with no assignment. */
const FULL_CHILD_FEE_ID = `${PREFIX}full-child-fee`;
/** An Adult fee on it, for a member who owes from the season's start. */
const FULL_ADULT_FEE_ID = `${PREFIX}full-adult-fee`;
const FULL_FEE_IDS = [FULL_CHILD_FEE_ID, FULL_ADULT_FEE_ID];
const MAPPING_KEY = "subscriptionIncome";

const ELLA = `${PREFIX}ella`;
const TOM = `${PREFIX}tom`;
const CARA = `${PREFIX}cara`;
/** Tom's mother, on the family-billed type. */
const ANN = `${PREFIX}ann`;
const FAMILY_ID = `${PREFIX}family`;
/**
 * Stands for a member another suite left in the shared race database (#5667):
 * outside `PREFIX` on purpose, so nothing here that reads "this suite's
 * members" can count them. This file still seeds and removes them.
 */
const LEFTOVER_MEMBER_ID = "race-5667-leftover-member";

/** Standalone fail-closed copy: importing this file must not register another suite. */
function assertSafeRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Age-up proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run age-up proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Age-up proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Age-up proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let billing: typeof import("@/lib/membership-subscription-billing");
let ageUpBilling: typeof import("@/lib/subscription-age-up-billing");
let ageUpCredit: typeof import("@/lib/subscription-age-up-credit");
let ageUpSync: typeof import("@/lib/subscription-age-up-sync");
let lockoutFacts: typeof import("@/lib/subscription-lockout-facts");
let financialYear: typeof import("@/lib/financial-year");
let clubTime: typeof import("@/lib/club-time");

let createdMapping = false;
let priorXeroModule: { xeroIntegration: boolean } | null = null;
let priorLockoutSettings: MembershipLockoutSettings | null = null;
/** The minimum ages of the two tiers the fixtures cross, read from the club's own settings. */
let youthFrom = 0;
let adultFrom = 0;
let ageTierSettings: Awaited<ReturnType<(typeof import("@/lib/age-tier"))["getAgeTierSettingsStrict"]>>;

(RUN ? describe : describe.skip)(
  "a mid-season age-up is billed, topped up or credited once — real PostgreSQL (#5190 PR 3)",
  { timeout: RACE_TEST_TIMEOUT_MS },
  () => {
    const owned = { startsWith: PREFIX };
    const ownsMember = (memberId: string) => memberId.startsWith(PREFIX);
    /** The leftover member's rows: seeded by this file, though not under `PREFIX`. */
    const ownedOrLeftover = [{ memberId: owned }, { memberId: LEFTOVER_MEMBER_ID }];

    async function ownedChargeIds(): Promise<string[]> {
      const rows = await prisma.membershipSubscriptionCharge.findMany({
        where: { recipientMemberId: owned },
        select: { id: true },
      });
      return rows.map((row) => row.id);
    }

    async function deleteFixtures() {
      const chargeIds = await ownedChargeIds();
      const adjustments = await prisma.memberSubscriptionAgeUpAdjustment.findMany({ where: { memberId: owned }, select: { id: true } });
      const creditLots = await prisma.memberCredit.findMany({ where: { memberId: owned }, select: { id: true } });
      await prisma.xeroSyncOperation.deleteMany({
        where: {
          OR: [
            { localModel: "MemberCredit", localId: { in: creditLots.map(({ id }) => id) } },
            { localModel: "MemberSubscriptionAgeUpAdjustment", localId: { in: adjustments.map(({ id }) => id) } },
            { localModel: "MembershipSubscriptionCharge", localId: { in: chargeIds } },
          ],
        },
      });
      await prisma.memberSubscriptionAgeUpAdjustment.deleteMany({ where: { memberId: owned } });
      await prisma.memberCredit.deleteMany({ where: { memberId: owned } });
      await prisma.auditLog.deleteMany({
        where: {
          OR: [
            { entityId: { in: [...chargeIds, ...adjustments.map(({ id }) => id)] } },
            { memberId: owned },
            { subjectMemberId: owned },
            { targetId: owned },
          ],
        },
      });
      await prisma.membershipSubscriptionChargeComponent.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionChargeCoverage.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionCharge.deleteMany({ where: { id: { in: chargeIds } } });
      await prisma.membershipBillingException.deleteMany({ where: { OR: ownedOrLeftover } });
      await prisma.memberSubscription.deleteMany({ where: { memberId: owned } });
      await prisma.seasonalMembershipAssignment.deleteMany({ where: { OR: ownedOrLeftover } });
      await prisma.membershipAnnualFeeComponent.deleteMany({
        where: { OR: [{ membershipAnnualFee: { membershipTypeId: { in: TYPE_IDS } } }, { membershipAnnualFeeId: { in: FULL_FEE_IDS } }] },
      });
      await prisma.membershipAnnualFee.deleteMany({
        where: { OR: [{ membershipTypeId: { in: TYPE_IDS } }, { id: { in: FULL_FEE_IDS } }] },
      });
      await prisma.membershipType.deleteMany({ where: { id: { in: TYPE_IDS } } });
      await prisma.familyGroup.deleteMany({ where: { id: owned } });
      await prisma.member.deleteMany({ where: { OR: [{ id: owned }, { id: LEFTOVER_MEMBER_ID }] } });
    }

    async function createMember(id: string, ageTier: AgeTier, dateOfBirth: Date | null = null) {
      await prisma.member.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName: "Age-up",
          lastName: id.replace(PREFIX, ""),
          ageTier,
          dateOfBirth,
        },
      });
    }

    async function createType(id: string, name: string, fees: { YOUTH: number; ADULT: number }) {
      await prisma.membershipType.create({
        data: { id, key: id, name, subscriptionBehavior: "BASED_ON_AGE_TIER" },
      });
      for (const ageTier of ["YOUTH", "ADULT"] as const) {
        await prisma.membershipAnnualFee.create({
          data: {
            membershipTypeId: id,
            ageTier,
            amountCents: fees[ageTier],
            billingBasis: "PER_MEMBER",
            prorationRule: "NONE",
            effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
            // One part that prorates, so a part-season charge is the fee for the months left.
            components: { create: [{ label: "Subscription", amountCents: fees[ageTier], prorate: true }] },
          },
        });
      }
    }

    /** A 12000c fee on the built-in Full type, which a member with no assignment is on, priced by the stored tier. */
    async function createFullFee(id: string, ageTier: AgeTier) {
      const full = await prisma.membershipType.findUniqueOrThrow({ where: { key: "FULL" }, select: { id: true } });
      await prisma.membershipAnnualFee.create({
        data: {
          id, membershipTypeId: full.id, ageTier, amountCents: 12_000, billingBasis: "PER_MEMBER", prorationRule: "NONE",
          effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), components: { create: [{ label: "Subscription", amountCents: 12_000, prorate: true }] },
        },
      });
    }

    /** Born so that they turn `age` on the birthday. */
    const bornToTurn = (age: number) => new Date(`${2026 - age}-06-15T00:00:00.000Z`);

    /**
     * An adult who must pay on a type with no fee, so every whole-club run
     * raises a billing exception for them and bills them nothing.
     */
    async function seedLeftoverMember() {
      await createMember(LEFTOVER_MEMBER_ID, "ADULT");
      await prisma.membershipType.create({
        data: { id: UNPRICED_TYPE_ID, key: UNPRICED_TYPE_ID, name: "Race 5190 Unpriced", subscriptionBehavior: "REQUIRED" },
      });
      await prisma.seasonalMembershipAssignment.create({
        data: { memberId: LEFTOVER_MEMBER_ID, seasonYear: SEASON_YEAR, membershipTypeId: UNPRICED_TYPE_ID, createdAt: ROLLED_FORWARD },
      });
    }

    /**
     * Ella turns adult on the dearer type (a top-up), Tom ages into owing on
     * it (a part-season charge) and Cara turns adult on the cheaper type (a
     * credit). The leftover member is there before any run.
     */
    async function seedClub() {
      await seedLeftoverMember();
      await createMember(OFFICER_ID, "ADULT");
      await prisma.membershipType.create({
        data: { id: OFFICER_TYPE_ID, key: OFFICER_TYPE_ID, name: "Race 5190 Officer", subscriptionBehavior: "NOT_REQUIRED" },
      });
      await prisma.seasonalMembershipAssignment.create({
        data: { memberId: OFFICER_ID, seasonYear: SEASON_YEAR, membershipTypeId: OFFICER_TYPE_ID },
      });
      await createType(DEARER_TYPE_ID, "Race 5190 Dearer", { YOUTH: 6_000, ADULT: 12_000 });
      await createType(CHEAPER_TYPE_ID, "Race 5190 Cheaper", { YOUTH: 9_000, ADULT: 6_000 });
      await createMember(ELLA, "YOUTH", bornToTurn(adultFrom));
      await createMember(TOM, "CHILD", bornToTurn(youthFrom));
      await createMember(CARA, "YOUTH", bornToTurn(adultFrom));
      for (const [memberId, membershipTypeId] of [[ELLA, DEARER_TYPE_ID], [TOM, DEARER_TYPE_ID], [CARA, CHEAPER_TYPE_ID]] as const) {
        await prisma.seasonalMembershipAssignment.create({
          data: { memberId, seasonYear: SEASON_YEAR, membershipTypeId, createdAt: ROLLED_FORWARD },
        });
      }
    }

    /**
     * A top-up is only raised by a whole-club run, which bills every member in
     * the database. Refuse rather than bill another suite's leftovers. Its
     * exceptions name those leftovers too, so they are read through
     * `ownExceptions`, never whole.
     */
    async function wholeClubPreview(decisionDate = RUN_DATE) {
      const preview = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR,
        decisionDate,
        yearEndMonth: YEAR_END_MONTH,
      });
      const touched = [
        ...preview.entries.flatMap((entry) => entry.coveredMembers.map((covered) => covered.id)),
        ...preview.ageUpAdjustments.map((item) => item.memberId),
      ];
      expect(
        touched.filter((id) => !ownsMember(id)),
        "a foreign member in the race database would be billed by this suite's whole-club run",
      ).toEqual([]);
      return preview;
    }

    type WholeClubPreview = Awaited<ReturnType<typeof wholeClubPreview>>;

    /** What a run raised about this suite's members, whoever else is in the database. */
    const ownExceptions = (preview: WholeClubPreview) => billingExceptionsFor(preview, ownsMember);

    /** The exceptions a confirm left open against this suite's members. */
    const ownOpenExceptionRows = () =>
      prisma.membershipBillingException.count({ where: { memberId: owned, status: "OPEN" } });

    function confirm(preview: WholeClubPreview) {
      return billing.confirmSubscriptionBillingPreview({
        preview,
        expectedConfirmationToken: preview.confirmationToken,
        source: "ANNUAL_BATCH",
        confirmedByMemberId: OFFICER_ID,
      });
    }

    /** Everything the run wrote for a member, in a comparable shape. */
    async function written(memberId: string) {
      const charges = await prisma.membershipSubscriptionCharge.findMany({
        where: { recipientMemberId: memberId },
        orderBy: { chargedAmountCents: "desc" },
        select: {
          id: true,
          idempotencyKey: true,
          status: true,
          prorationRule: true,
          annualAmountCents: true,
          chargedAmountCents: true,
          coveredMonths: true,
          decisionDate: true,
          coverage: { where: { releasedAt: null }, select: { memberId: true } },
          components: { select: { label: true, chargedAmountCents: true } },
        },
      });
      const adjustments = await prisma.memberSubscriptionAgeUpAdjustment.findMany({
        where: { memberId },
        select: {
          id: true, kind: true, status: true, amountCents: true, coveredMonths: true, ageUpDate: true,
          fromAgeTier: true, toAgeTier: true, chargeId: true, memberCreditId: true, xeroInvoiceStatus: true,
          memberSubscriptionId: true, seasonChargeId: true,
        },
      });
      return { charges, adjustments };
    }

    const operationsFor = (localModel: string, localId: string) =>
      prisma.xeroSyncOperation.findMany({
        where: { localModel, localId },
        select: { queueType: true, status: true, entityType: true },
      });

    /** Rows this suite's members own: a count over a whole table would take in other suites' rows (#5667). */
    async function counts() {
      const chargeIds = await ownedChargeIds();
      const adjustments = await prisma.memberSubscriptionAgeUpAdjustment.findMany({ where: { memberId: owned }, select: { id: true } });
      return {
        charges: chargeIds.length,
        coverage: await prisma.membershipSubscriptionChargeCoverage.count({ where: { chargeId: { in: chargeIds } } }),
        adjustments: adjustments.length,
        chargeOperations: await prisma.xeroSyncOperation.count({
          where: { localModel: "MembershipSubscriptionCharge", localId: { in: chargeIds } },
        }),
        creditOperations: await prisma.xeroSyncOperation.count({
          where: {
            queueType: "AGE_UP_CREDIT",
            localModel: "MemberSubscriptionAgeUpAdjustment",
            localId: { in: adjustments.map(({ id }) => id) },
          },
        }),
      };
    }

    async function settlementOf(memberId: string) {
      const settlements = await lockoutFacts.loadMemberSubscriptionSettlements(prisma, {
        memberIds: [memberId],
        seasonYear: SEASON_YEAR,
        yearEndMonth: YEAR_END_MONTH,
        subscriptionBehaviorByMember: new Map([[memberId, "BASED_ON_AGE_TIER" as const]]),
        readAgeTierSettings: async () => ageTierSettings,
        today: clubTime.calendarDateOfDateOnlyInstant(RUN_DATE),
      });
      return settlements.get(memberId);
    }

    /** A pending credit adjustment on its own season row, for the worker proofs. */
    async function seedCreditAdjustment(memberId: string) {
      await createMember(memberId, "ADULT");
      const subscription = await prisma.memberSubscription.create({ data: { memberId, seasonYear: SEASON_YEAR, status: "PAID" } });
      // The season charge the credit was measured from, covering the row.
      const seasonCharge = await prisma.membershipSubscriptionCharge.create({
        data: {
          idempotencyKey: `${memberId}-season`,
          seasonYear: SEASON_YEAR,
          source: "ANNUAL_BATCH",
          status: "EMAILED",
          membershipTypeId: CHEAPER_TYPE_ID,
          membershipTypeKey: CHEAPER_TYPE_ID,
          membershipTypeName: "Race 5190 Cheaper",
          billingBasis: "PER_MEMBER",
          prorationRule: "NONE",
          annualAmountCents: 9_000,
          chargedAmountCents: 9_000,
          coveredMonths: 12,
          decisionDate: RUN_DATE,
          coverageStart: new Date("2026-04-01T00:00:00.000Z"),
          coverageEnd: new Date("2027-03-31T00:00:00.000Z"),
          recipientMemberId: memberId,
          recipientName: "Age-up member",
          recipientEmail: `${memberId}@example.invalid`,
          dueDays: 30,
          invoiceReference: `MEMSUB-${memberId}`,
          coverage: { create: [{ subscriptionId: subscription.id, memberId, memberName: "Age-up member" }] },
        },
      });
      const data = {
        memberSubscriptionId: subscription.id,
        seasonChargeId: seasonCharge.id,
        memberId,
        seasonYear: SEASON_YEAR,
        ageUpDate: BIRTHDAY_DATE,
        kind: "CREDIT",
        fromAgeTier: "YOUTH",
        toAgeTier: "ADULT",
        coveredMonths: 10,
        fromAnnualCents: 9_000,
        toAnnualCents: 6_000,
        amountCents: 2_500,
        description: "Race 5190 Cheaper membership (10 months) — age group change credit, Youth to Adult",
      } as const;
      const adjustment = await prisma.memberSubscriptionAgeUpAdjustment.create({ data });
      return { adjustment, data };
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      billing = await import("@/lib/membership-subscription-billing");
      ageUpBilling = await import("@/lib/subscription-age-up-billing");
      ageUpCredit = await import("@/lib/subscription-age-up-credit");
      ageUpSync = await import("@/lib/subscription-age-up-sync");
      lockoutFacts = await import("@/lib/subscription-lockout-facts");
      financialYear = await import("@/lib/financial-year");
      clubTime = await import("@/lib/club-time");
      financialYear.__setFinancialYearEndMonthForTesting(YEAR_END_MONTH);

      // The fixtures cross the club's own tier boundaries, whatever they are.
      const { getAgeTierSettingsStrict } = await import("@/lib/age-tier");
      ageTierSettings = await getAgeTierSettingsStrict(prisma);
      const tier = (name: AgeTier) => {
        const found = ageTierSettings.find((setting) => setting.tier === name);
        if (!found) throw new Error(`The race database has no ${name} age tier.`);
        return found;
      };
      expect(tier("CHILD").subscriptionRequiredForBooking, "CHILD must be exempt for these proofs").toBe(false);
      expect(tier("YOUTH").subscriptionRequiredForBooking, "YOUTH must owe for these proofs").toBe(true);
      expect(tier("ADULT").subscriptionRequiredForBooking, "ADULT must owe for these proofs").toBe(true);
      youthFrom = tier("YOUTH").minAge;
      adultFrom = tier("ADULT").minAge;

      priorLockoutSettings = await prisma.membershipLockoutSettings.findUnique({ where: { id: "default" } });
      // #4986 (INV-INT-040): subscription invoicing refuses while Xero is off.
      priorXeroModule = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
      await prisma.clubModuleSettings.upsert({
        where: { id: "default" },
        create: { id: "default", xeroIntegration: true },
        update: { xeroIntegration: true },
        select: { id: true },
      });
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
    });

    afterAll(async () => {
      if (!prisma) return;
      await deleteFixtures();
      if (priorLockoutSettings) {
        // The only columns this suite writes.
        const { requiredTypeAgeRule, liabilityAgeSource } = priorLockoutSettings;
        await prisma.membershipLockoutSettings.update({
          where: { id: "default" },
          data: { requiredTypeAgeRule, liabilityAgeSource },
        });
      } else {
        await prisma.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
      }
      if (createdMapping) await prisma.xeroAccountMapping.deleteMany({ where: { key: MAPPING_KEY } });
      if (priorXeroModule) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorXeroModule, select: { id: true } });
      else await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
    });

    it("one run raises a part-season charge, a top-up and a credit; a second run and a replayed confirm raise nothing", async () => {
      await seedClub();
      const preview = await wholeClubPreview();
      expect(preview.ageUpAdjustments.map((item) => [item.memberId, item.kind, item.amountCents])).toEqual([
        // (9000 - 6000) x 10 / 12, and (12000 - 6000) x 10 / 12.
        [CARA, "CREDIT", 2_500],
        [ELLA, "TOP_UP", 5_000],
      ]);

      // Nothing held an invoice back. The confirm's own count of that takes in
      // every member in the shared database (#5667), so read what it left open
      // against these three instead.
      const confirmed = await confirm(preview);
      expect(await ownOpenExceptionRows()).toBe(0);

      // Tom, who aged into owing: one charge for the ten months from his
      // birthday, and no adjustment.
      const tom = await written(TOM);
      expect(tom.adjustments).toEqual([]);
      expect(tom.charges).toHaveLength(1);
      expect(tom.charges[0]).toMatchObject({
        status: "QUEUED",
        prorationRule: "REMAINING_MONTHS_INCLUSIVE",
        annualAmountCents: 6_000,
        chargedAmountCents: 5_000,
        coveredMonths: 10,
        decisionDate: BIRTHDAY_DATE,
        coverage: [{ memberId: TOM }],
      });

      // Ella: her season at the Youth fee, and a top-up charge beside it that
      // claims no coverage.
      const ella = await written(ELLA);
      expect(ella.charges).toHaveLength(2);
      const [season, topUp] = ella.charges;
      expect(season).toMatchObject({ annualAmountCents: 6_000, chargedAmountCents: 6_000, coverage: [{ memberId: ELLA }] });
      expect(ella.adjustments).toHaveLength(1);
      const ellaAdjustment = ella.adjustments[0]!;
      expect(topUp).toMatchObject({
        idempotencyKey: ageUpBilling.ageUpTopUpChargeKey(ellaAdjustment.memberSubscriptionId),
        status: "QUEUED",
        prorationRule: "REMAINING_MONTHS_INCLUSIVE",
        annualAmountCents: 6_000,
        chargedAmountCents: 5_000,
        coveredMonths: 10,
        decisionDate: BIRTHDAY_DATE,
        coverage: [],
        components: [{ label: "Age group change", chargedAmountCents: 5_000 }],
      });
      expect(ellaAdjustment).toMatchObject({
        kind: "TOP_UP",
        status: "PENDING",
        amountCents: 5_000,
        coveredMonths: 10,
        ageUpDate: BIRTHDAY_DATE,
        fromAgeTier: "YOUTH",
        toAgeTier: "ADULT",
        chargeId: topUp!.id,
        // Measured from her season charge, raised by the same confirm.
        seasonChargeId: season!.id,
        memberCreditId: null,
        xeroInvoiceStatus: null,
      });
      expect(confirmed.chargeIds).toContain(topUp!.id);
      // Each charge has its own invoice queued.
      expect(await operationsFor("MembershipSubscriptionCharge", season!.id)).toHaveLength(1);
      expect(await operationsFor("MembershipSubscriptionCharge", topUp!.id)).toEqual([
        expect.objectContaining({ status: "PENDING", entityType: "INVOICE" }),
      ]);

      // Cara: her season at the Youth fee, and a credit with one operation queued.
      const cara = await written(CARA);
      expect(cara.charges).toHaveLength(1);
      expect(cara.charges[0]).toMatchObject({ annualAmountCents: 9_000, chargedAmountCents: 9_000 });
      expect(cara.adjustments).toEqual([
        expect.objectContaining({
          kind: "CREDIT", status: "PENDING", amountCents: 2_500, chargeId: null, memberCreditId: null, xeroInvoiceStatus: null,
          seasonChargeId: cara.charges[0]!.id,
        }),
      ]);
      expect(await operationsFor("MemberSubscriptionAgeUpAdjustment", cara.adjustments[0]!.id)).toEqual([
        { queueType: "AGE_UP_CREDIT", status: "PENDING", entityType: "CREDIT_NOTE" },
      ]);

      const afterFirstRun = await counts();
      expect(afterFirstRun).toEqual({ charges: 4, coverage: 3, adjustments: 2, chargeOperations: 4, creditOperations: 1 });

      // A second run finds everyone settled.
      const again = await wholeClubPreview();
      expect(again.entries).toEqual([]);
      expect(again.ageUpAdjustments).toEqual([]);
      expect(ownExceptions(again)).toEqual([]);
      await confirm(again);
      expect(await counts()).toEqual(afterFirstRun);

      // ...and so does a double-submit of the first confirmation.
      await confirm(preview);
      expect(await counts()).toEqual(afterFirstRun);
    });

    it("a later run says nothing of a member it already billed from their first season record, made after their birthday (ALP-1344)", async () => {
      await seedClub();
      // Tom's assignment was made at 09:00 on 20 June in the club's zone, five
      // days after his birthday, and he has no Joined Date.
      await prisma.seasonalMembershipAssignment.updateMany({
        where: { memberId: TOM },
        data: { createdAt: new Date("2026-06-19T21:00:00.000Z") },
      });
      await confirm(await wholeClubPreview());
      const [charge, ...others] = (await written(TOM)).charges;
      expect(others).toEqual([]);
      expect(charge).toMatchObject({ decisionDate: new Date("2026-06-20T00:00:00.000Z"), coveredMonths: 10, chargedAmountCents: 5_000 });

      const again = await wholeClubPreview();
      expect(again.entries).toEqual([]);
      expect(again.ageUpAdjustments).toEqual([]);
      expect(ownExceptions(again)).toEqual([]);

      // The same charge no longer matches once his birthday is corrected to July's first day.
      const { dateOfBirth } = await prisma.member.findUniqueOrThrow({ where: { id: TOM }, select: { dateOfBirth: true } });
      await prisma.member.update({ where: { id: TOM }, data: { dateOfBirth: new Date(`${dateOfBirth!.getUTCFullYear()}-07-01T00:00:00.000Z`) } });
      expect(ownExceptions(await wholeClubPreview())).toEqual([
        expect.objectContaining({ code: "AGE_UP_SETTLE_IN_XERO", memberId: TOM }),
      ]);
    });

    describe("a family beside a member with a part-season invoice (ALP-1330)", () => {
      /** Tom's part-season charge is raised by a real run, then Ann joins him in a family billed on one invoice. */
      async function seedTomsFamily() {
        await seedClub();
        await confirm(await wholeClubPreview());
        await createMember(ANN, "ADULT");
        await prisma.membershipType.create({ data: { id: FAMILY_TYPE_ID, key: FAMILY_TYPE_ID, name: "Race 5190 Family", subscriptionBehavior: "REQUIRED" } });
        await prisma.membershipAnnualFee.create({
          data: {
            membershipTypeId: FAMILY_TYPE_ID, ageTier: null, amountCents: 20_000, billingBasis: "PER_FAMILY", prorationRule: "NONE",
            effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
            components: { create: [{ label: "Subscription", amountCents: 20_000, prorate: false }] },
          },
        });
        await prisma.seasonalMembershipAssignment.create({
          data: { memberId: ANN, seasonYear: SEASON_YEAR, membershipTypeId: FAMILY_TYPE_ID, createdAt: ROLLED_FORWARD },
        });
        await prisma.familyGroup.create({ data: { id: FAMILY_ID, name: "Race 1330 family" } });
        const { id: billingMembershipId } = await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY_ID, memberId: ANN }, select: { id: true } });
        await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY_ID, memberId: TOM } });
        await prisma.familyGroup.update({ where: { id: FAMILY_ID }, data: { billingMembershipId } });
      }

      /** What saving a raised invoice writes: its identifier on the charge, and on the season row it covers. */
      async function linkInvoice(onCharge: string, onSeasonRow: string) {
        const [charge] = (await written(TOM)).charges;
        await prisma.membershipSubscriptionCharge.update({ where: { id: charge!.id }, data: { status: "EMAILED", xeroInvoiceId: onCharge } });
        await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { status: "UNPAID", xeroInvoiceId: onSeasonRow } });
      }

      const familyCharges = () => prisma.membershipSubscriptionCharge.findMany({
        where: { familyGroupId: FAMILY_ID }, select: { chargedAmountCents: true, recipientMemberId: true },
      });

      it("its own invoice does not hold the family back: the next run bills the family fee, and the one after bills nobody", async () => {
        await seedTomsFamily();
        await linkInvoice(`${PREFIX}invoice-tom`, `${PREFIX}invoice-tom`);

        const preview = await wholeClubPreview();
        expect(preview.entries).toEqual([expect.objectContaining({ billingBasis: "PER_FAMILY", familyGroupId: FAMILY_ID, chargedAmountCents: 20_000 })]);
        expect(preview.alreadyInvoicedFamilies).toEqual([]);
        await confirm(preview);
        expect(await familyCharges()).toEqual([{ chargedAmountCents: 20_000, recipientMemberId: ANN }]);

        const again = await wholeClubPreview();
        expect(again.entries).toEqual([]);
        await confirm(again);
        expect(await familyCharges()).toHaveLength(1);
        // Tom is billed the once, too.
        expect((await written(TOM)).charges).toHaveLength(1);
      });

      it("another invoice linked to them holds the family back, because it may be the family's", async () => {
        await seedTomsFamily();
        await linkInvoice(`${PREFIX}invoice-tom`, `${PREFIX}invoice-legacy`);

        const preview = await wholeClubPreview();
        expect(preview.entries).toEqual([]);
        expect(preview.alreadyInvoicedFamilies).toEqual([
          expect.objectContaining({ familyGroupId: FAMILY_ID, holderMemberId: TOM, holderBasisUnresolvable: true }),
        ]);
      });
    });

    it("a member another suite left behind raises an exception in the whole-club run, and none of it counts as this suite's (#5667)", async () => {
      await seedClub();
      const preview = await wholeClubPreview();

      // The run does name the leftover member, which is what the whole list
      // and the confirm's count used to pick up.
      expect(billingExceptionsFor(preview, (memberId) => memberId === LEFTOVER_MEMBER_ID)).toEqual([
        expect.objectContaining({ code: "MISSING_FEE_SCHEDULE", memberId: LEFTOVER_MEMBER_ID, membershipTypeId: UNPRICED_TYPE_ID }),
      ]);
      // This suite's two adjusted members carry only the joined-date warning an
      // officer's confirm bills through. The leftover member is named, never
      // billed or adjusted: `wholeClubPreview` has checked that.
      expect(ownExceptions(preview).map((item) => `${item.code} ${item.memberId}`).sort()).toEqual([
        `AGE_UP_CHECK_JOINED_DATE ${CARA}`,
        `AGE_UP_CHECK_JOINED_DATE ${ELLA}`,
      ]);

      await confirm(preview);
      // The confirm leaves the leftover member's exception open, and none against this suite's.
      expect(
        await prisma.membershipBillingException.findMany({
          where: { memberId: LEFTOVER_MEMBER_ID },
          select: { code: true, status: true, seasonYear: true },
        }),
      ).toEqual([{ code: "MISSING_FEE_SCHEDULE", status: "OPEN", seasonYear: SEASON_YEAR }]);
      expect(await ownOpenExceptionRows()).toBe(0);
      expect(await counts()).toEqual({ charges: 4, coverage: 3, adjustments: 2, chargeOperations: 4, creditOperations: 1 });
    });

    it("a top-up holds its member back only once its invoice is issued and unpaid; a credit never does", async () => {
      await seedClub();
      await confirm(await wholeClubPreview());
      // Both members have paid their season invoice.
      await prisma.memberSubscription.updateMany({ where: { memberId: { in: [ELLA, CARA] } }, data: { status: "PAID" } });
      const topUpOf = { memberId: ELLA, kind: "TOP_UP" } as const;

      // Queued, not yet an invoice in Xero.
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(ELLA))).toBe(true);

      for (const xeroInvoiceStatus of ["UNPAID", "OVERDUE"] as const) {
        await prisma.memberSubscriptionAgeUpAdjustment.updateMany({ where: topUpOf, data: { xeroInvoiceStatus } });
        expect(lockoutFacts.subscriptionIsUnpaid(await settlementOf(ELLA)), xeroInvoiceStatus).toBe(true);
      }

      await prisma.memberSubscriptionAgeUpAdjustment.updateMany({ where: topUpOf, data: { xeroInvoiceStatus: "PAID" } });
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(ELLA))).toBe(true);

      // Voided while its invoice was last seen unpaid.
      await prisma.memberSubscriptionAgeUpAdjustment.updateMany({ where: topUpOf, data: { xeroInvoiceStatus: "UNPAID", status: "VOIDED" } });
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(ELLA))).toBe(true);

      // Cara's credit is pending the whole time.
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(CARA))).toBe(true);
    });

    it("a member who aged into owing may book until their part-season invoice is issued", async () => {
      await seedClub();
      // Before any run: Tom has no season row, and may book.
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(TOM))).toBe(true);

      await confirm(await wholeClubPreview());
      // Billed, the invoice still queued.
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(TOM))).toBe(true);

      // The sync marks the row once the invoice exists in Xero.
      await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { status: "UNPAID" } });
      expect(lockoutFacts.subscriptionIsUnpaid(await settlementOf(TOM))).toBe(true);

      await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { status: "PAID" } });
      expect(lockoutFacts.subscriptionIsSettled(await settlementOf(TOM))).toBe(true);
    });

    it("the sync follows a top-up's invoice, and a voided top-up is named, not raised again", async () => {
      await seedClub();
      await confirm(await wholeClubPreview());
      const { adjustments } = await written(ELLA);
      const topUpChargeId = adjustments[0]!.chargeId!;
      const invoiceId = `${PREFIX}invoice-top-up`;
      await prisma.membershipSubscriptionCharge.update({
        where: { id: topUpChargeId },
        data: { xeroInvoiceId: invoiceId, status: "EMAILED" },
      });
      const invoice = (status: Invoice.StatusEnum) => ({ invoiceID: invoiceId, status }) as Invoice;
      const today = clubTime.calendarDateOfDateOnlyInstant(RUN_DATE);

      // A top-up's invoice is never taken for the member's season invoice.
      const seasonInvoice = { invoiceID: `${PREFIX}invoice-season` } as Invoice;
      expect(await ageUpSync.withoutAgeUpTopUpInvoices([seasonInvoice, invoice(Invoice.StatusEnum.AUTHORISED)])).toEqual([seasonInvoice]);

      expect(await ageUpSync.syncAgeUpTopUpInvoices([invoice(Invoice.StatusEnum.AUTHORISED)], today)).toBe(1);
      expect((await written(ELLA)).adjustments[0]).toMatchObject({ status: "PENDING", xeroInvoiceStatus: "UNPAID" });
      // The same sweep again writes nothing.
      expect(await ageUpSync.syncAgeUpTopUpInvoices([invoice(Invoice.StatusEnum.AUTHORISED)], today)).toBe(0);

      expect(await ageUpSync.syncAgeUpTopUpInvoices([invoice(Invoice.StatusEnum.VOIDED)], today)).toBe(1);
      const voided = await written(ELLA);
      expect(voided.adjustments[0]).toMatchObject({ status: "VOIDED" });
      expect(voided.charges.find((charge) => charge.id === topUpChargeId)).toMatchObject({ status: "VOIDED" });
      // A later "paid" for the voided invoice does not revive it.
      expect(await ageUpSync.syncAgeUpTopUpInvoices([invoice(Invoice.StatusEnum.PAID)], today)).toBe(0);
      expect((await written(ELLA)).adjustments[0]).toMatchObject({ status: "VOIDED", xeroInvoiceStatus: "UNPAID" });

      const before = await counts();
      const next = await wholeClubPreview();
      expect(next.ageUpAdjustments).toEqual([]);
      expect(ownExceptions(next)).toEqual([
        expect.objectContaining({
          code: "AGE_UP_SETTLE_IN_XERO",
          memberId: ELLA,
          message: expect.stringContaining("its top-up invoice was voided in Xero, so it is not raised again"),
        }),
      ]);
      await confirm(next);
      expect(await counts()).toEqual(before);
    });

    it("the unique key refuses a second adjustment for one member and season, on the same day or another", async () => {
      const { data } = await seedCreditAdjustment(`${PREFIX}unique`);

      await expect(prisma.memberSubscriptionAgeUpAdjustment.create({ data })).rejects.toMatchObject({ code: "P2002" });

      // A corrected date of birth moves the day, and still raises no second one.
      const anotherDay = { ...data, ageUpDate: new Date("2026-09-03T00:00:00.000Z") };
      await expect(prisma.memberSubscriptionAgeUpAdjustment.create({ data: anotherDay })).rejects.toMatchObject({ code: "P2002" });
      expect(await prisma.memberSubscriptionAgeUpAdjustment.count({ where: { memberId: `${PREFIX}unique` } })).toBe(1);
    });

    it("the database refuses a top-up that names no charge, a credit that carries an invoice status, and an adjustment of nothing", async () => {
      const { data } = await seedCreditAdjustment(`${PREFIX}checks`);
      const onAnotherDay = { ...data, ageUpDate: new Date("2026-09-03T00:00:00.000Z") };

      await expect(prisma.memberSubscriptionAgeUpAdjustment.create({ data: { ...onAnotherDay, kind: "TOP_UP" } }))
        .rejects.toThrow("MemberSubscriptionAgeUpAdjustment_kind_links");
      await expect(prisma.memberSubscriptionAgeUpAdjustment.create({ data: { ...onAnotherDay, xeroInvoiceStatus: "UNPAID" } }))
        .rejects.toThrow("MemberSubscriptionAgeUpAdjustment_kind_links");
      await expect(prisma.memberSubscriptionAgeUpAdjustment.create({ data: { ...onAnotherDay, amountCents: 0 } }))
        .rejects.toThrow("MemberSubscriptionAgeUpAdjustment_amount_positive");

      expect(await prisma.memberSubscriptionAgeUpAdjustment.count({ where: { memberId: `${PREFIX}checks` } })).toBe(1);
    });

    it("two credit workers on one adjustment grant one credit lot, with one Xero note queued", async () => {
      const memberId = `${PREFIX}race`;
      const { adjustment } = await seedCreditAdjustment(memberId);

      const results = await Promise.all([
        ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id),
        ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id),
      ]);

      const granted = results.filter((result) => result !== null);
      expect(granted).toHaveLength(1);
      const lots = await prisma.memberCredit.findMany({
        where: { memberId },
        select: { id: true, amountCents: true, type: true, description: true },
      });
      expect(lots).toEqual([{
        id: granted[0]!.memberCreditId,
        amountCents: 2_500,
        type: "ADMIN_ADJUSTMENT",
        description: adjustment.description,
      }]);
      expect(
        await prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({
          where: { id: adjustment.id },
          select: { status: true, memberCreditId: true, xeroCreditNoteId: true },
        }),
      ).toEqual({ status: "CREDITED_TO_ACCOUNT", memberCreditId: lots[0]!.id, xeroCreditNoteId: null });
      expect(await operationsFor("MemberCredit", lots[0]!.id)).toEqual([
        expect.objectContaining({ status: "PENDING", entityType: "CREDIT_NOTE" }),
      ]);
      expect(
        await prisma.auditLog.count({ where: { action: "member.credit.age_up_credit", entityId: adjustment.id } }),
      ).toBe(1);

      // A later retry of the same operation finds it settled.
      expect(await ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id)).toBeNull();
      expect(await prisma.memberCredit.count({ where: { memberId } })).toBe(1);
    });

    it("racing the invoice reservation against the lot claim, one route wins and the other writes nothing", async () => {
      // Repeated, because either statement may reach the row first.
      for (let round = 0; round < 6; round++) {
        const memberId = `${PREFIX}routes-${round}`;
        const { adjustment } = await seedCreditAdjustment(memberId);

        const [reserved, lot] = await Promise.all([
          ageUpCredit.reserveAgeUpCreditInvoice(adjustment.id, "xero-invoice-season", 2_500),
          ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id),
        ]);

        expect(reserved, "exactly one route claims the adjustment").toBe(lot === null);
        const row = await prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({
          where: { id: adjustment.id },
          select: { status: true, creditInvoiceId: true, memberCreditId: true },
        });
        const lots = await prisma.memberCredit.count({ where: { memberId } });
        if (reserved) {
          expect(row).toEqual({ status: "PENDING", creditInvoiceId: "xero-invoice-season", memberCreditId: null });
          expect(lots).toBe(0);
          // Reserved for good: a later lot claim, and a second reservation, both lose.
          expect(await ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id)).toBeNull();
          expect(await ageUpCredit.reserveAgeUpCreditInvoice(adjustment.id, "xero-invoice-other", 2_500)).toBe(false);
          expect(await prisma.memberCredit.count({ where: { memberId } })).toBe(0);
        } else {
          expect(row).toEqual({ status: "CREDITED_TO_ACCOUNT", creditInvoiceId: null, memberCreditId: lot!.memberCreditId });
          expect(lots).toBe(1);
          // Settled as a lot: no invoice can be reserved for a note any more.
          expect(await ageUpCredit.reserveAgeUpCreditInvoice(adjustment.id, "xero-invoice-season", 2_500)).toBe(false);
        }
      }
    });

    it("the database refuses a whole credit both as a lot and on an invoice, and an invoice share with no amount or too much", async () => {
      const memberId = `${PREFIX}both`;
      const { adjustment } = await seedCreditAdjustment(memberId);
      const lot = await ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id);
      expect(lot).not.toBeNull();

      for (const data of [
        // A reserved invoice with no amount.
        { creditInvoiceId: "xero-invoice-season" },
        // The whole credit on the invoice, and a lot beside it.
        { creditInvoiceId: "xero-invoice-season", creditInvoiceAmountCents: 2_500 },
        // More than the credit.
        { creditInvoiceId: "xero-invoice-season", creditInvoiceAmountCents: 2_501 },
      ]) {
        await expect(
          prisma.memberSubscriptionAgeUpAdjustment.update({ where: { id: adjustment.id }, data }),
        ).rejects.toThrow("MemberSubscriptionAgeUpAdjustment_credit_split");
      }

      expect(
        await prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({
          where: { id: adjustment.id },
          select: { creditInvoiceId: true, memberCreditId: true },
        }),
      ).toEqual({ creditInvoiceId: null, memberCreditId: lot!.memberCreditId });
    });

    it("a split credit puts its share on the invoice and the rest in one lot, however many workers settle it", async () => {
      // 2500c of credit; the season invoice still owed 1000c when reserved.
      const memberId = `${PREFIX}split`;
      const { adjustment } = await seedCreditAdjustment(memberId);
      expect(await ageUpCredit.reserveAgeUpCreditInvoice(adjustment.id, "xero-invoice-season", 1_000)).toBe(true);
      // The reserved share is frozen: a second reservation, of any amount, loses.
      expect(await ageUpCredit.reserveAgeUpCreditInvoice(adjustment.id, "xero-invoice-season", 2_500)).toBe(false);
      // A share larger than the credit is never reserved.
      const other = await seedCreditAdjustment(`${PREFIX}split-over`);
      expect(await ageUpCredit.reserveAgeUpCreditInvoice(other.adjustment.id, "xero-invoice-season", 2_501)).toBe(false);

      const settled = await Promise.all([
        ageUpCredit.settleAgeUpCreditOnInvoice(adjustment.id, "xero-note-1"),
        ageUpCredit.settleAgeUpCreditOnInvoice(adjustment.id, "xero-note-1"),
      ]);
      expect(settled.filter(Boolean)).toHaveLength(1);

      const lots = await prisma.memberCredit.findMany({ where: { memberId }, select: { id: true, amountCents: true } });
      expect(lots).toEqual([{ id: expect.any(String), amountCents: 1_500 }]);
      expect(
        await prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({
          where: { id: adjustment.id },
          select: { status: true, creditInvoiceId: true, creditInvoiceAmountCents: true, xeroCreditNoteId: true, memberCreditId: true },
        }),
      ).toEqual({
        status: "CREDITED_ON_INVOICE",
        creditInvoiceId: "xero-invoice-season",
        creditInvoiceAmountCents: 1_000,
        xeroCreditNoteId: "xero-note-1",
        memberCreditId: lots[0]!.id,
      });
      // The lot route is closed to a reserved credit.
      expect(await ageUpCredit.creditAgeUpAdjustmentToAccount(adjustment.id)).toBeNull();
      expect(await prisma.memberCredit.count({ where: { memberId } })).toBe(1);
    });

    it("the database refuses an adjustment with no season charge", async () => {
      const { data } = await seedCreditAdjustment(`${PREFIX}no-season`);
      await prisma.memberSubscriptionAgeUpAdjustment.deleteMany({ where: { memberId: data.memberId } });
      await expect(
        prisma.memberSubscriptionAgeUpAdjustment.create({ data: { ...data, seasonChargeId: `${PREFIX}missing-charge` } }),
      ).rejects.toThrow(/seasonChargeId_fkey|Foreign key constraint/);
    });

    it("releasing a voided invoice for a member with no season row leaves their preview the same to the cent (ALP-1462)", async () => {
      await seedLeftoverMember();
      const memberId = `${PREFIX}no-row`;
      await createMember(memberId, "CHILD", new Date(`${2026 - youthFrom}-05-10T00:00:00.000Z`));
      await prisma.member.update({ where: { id: memberId }, data: { xeroContactId: `${PREFIX}contact`, createdAt: new Date("2015-05-01T00:00:00.000Z") } });
      await createFullFee(FULL_CHILD_FEE_ID, "CHILD");
      const billed = async () => {
        const { entries, totalCents, uncheckedForOtherInvoices } = await wholeClubPreview();
        return { cents: entries.map((entry) => entry.chargedAmountCents), totalCents, uncheckedForOtherInvoices };
      };
      const before = await billed();
      // Eleven months, May to March, of a 12000c fee.
      expect(before).toEqual({ cents: [11_000], totalCents: 11_000, uncheckedForOtherInvoices: 1 });

      const { releaseVoidedSubscriptionInvoice } = await import("@/lib/xero-membership-sync");
      await releaseVoidedSubscriptionInvoice(
        { subscriptionId: null, memberId, seasonYear: SEASON_YEAR, voidedInvoiceId: `${PREFIX}voided`, leftInvoiceId: null },
        [{ id: `${PREFIX}other`, number: "INV-0003", totalCents: 11_500, partCredited: false, paid: true }],
      );

      expect(await billed()).toEqual(before);
      expect(await prisma.memberSubscription.count({ where: { memberId } })).toBe(0);
    });

    describe("looking a member up in Xero never changes what they are billed (ALP-1472)", () => {
      const LONG_AGO = new Date("2015-05-01T00:00:00.000Z");
      const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
      let fake: XeroFake;
      let sync: typeof import("@/lib/xero-membership-sync");
      let xeroOverride: typeof import("@/lib/xero-test-client-override");
      let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
      let role: SuiteEnvironmentRoleDeclaration | undefined;

      beforeAll(async () => {
        sync = await import("@/lib/xero-membership-sync");
        xeroOverride = await import("@/lib/xero-test-client-override");
        ({ xeroTransport } = await import("@/test/providers/xero-transport"));
        role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
      });

      beforeEach(async () => {
        fake = new XeroFake(PREFIX);
        xeroOverride.setXeroClientForTests(xeroTransport(fake));
        await seedLeftoverMember();
        await createFullFee(FULL_CHILD_FEE_ID, "CHILD");
      });

      afterAll(() => {
        xeroOverride?.resetXeroClientForTests();
        role?.restore();
      });

      /** A member since 2015 on a Xero contact with no invoice, who starts to owe on 10 May. */
      async function seedMember(name: string, data: { joinedDate?: Date; rejoinedOn?: Date } = {}) {
        const id = `${PREFIX}${name}`;
        await createMember(id, "CHILD", new Date(`${2026 - youthFrom}-05-10T00:00:00.000Z`));
        const xeroContactId = fake.createContact(name, id).contactID;
        await prisma.member.update({ where: { id }, data: { createdAt: LONG_AGO, xeroContactId, ...data } });
        return id;
      }

      /** The app's own check, whose row the database dates from the real clock: dated as if made on `madeOn`. */
      async function check(ids: readonly string[], madeOn: string, expected: "NOT_INVOICED" | "NOT_REQUIRED" = "NOT_INVOICED") {
        for (const memberId of ids) {
          expect(await prisma.memberSubscription.count({ where: { memberId } }), `${memberId} has no season row yet`).toBe(0);
          await sync.checkMembershipStatus(memberId, SEASON_YEAR, { yearEndMonth: YEAR_END_MONTH });
          const row = await prisma.memberSubscription.findFirstOrThrow({ where: { memberId }, select: { id: true, status: true, xeroInvoiceId: true } });
          expect(row, "the check added a season row").toMatchObject({ status: expected, xeroInvoiceId: null });
          await prisma.memberSubscription.update({ where: { id: row.id }, data: { createdAt: day(madeOn) } });
        }
      }

      /** Each member's bill and the day it counts from, and every warning to check a Joined Date or settle in Xero. */
      async function billed(decisionDate = RUN_DATE) {
        const preview = await wholeClubPreview(decisionDate);
        return {
          bills: Object.fromEntries(preview.entries.map((entry) => [
            entry.coveredMembers[0]!.id.replace(PREFIX, ""),
            `${entry.chargedAmountCents}c, ${entry.coveredMonths} months from ${entry.decisionDate}`,
          ])),
          warnings: ownExceptions(preview).map((item) => `${item.code} ${item.memberId!.replace(PREFIX, "")}`).sort(),
        };
      }

      const seedFour = async () => [
        await seedMember("no-date"),
        await seedMember("joined-2015", { joinedDate: LONG_AGO }),
        await seedMember("joined-first-day", { joinedDate: day("2026-04-01") }),
        await seedMember("joined-june", { joinedDate: day("2026-06-03") }),
      ];
      const FOUR_BILLS = {
        bills: {
          "no-date": "11000c, 11 months from 2026-05-10",
          "joined-2015": "11000c, 11 months from 2026-05-10",
          "joined-first-day": "11000c, 11 months from 2026-05-10",
          "joined-june": "10000c, 10 months from 2026-06-03",
        },
        warnings: ["AGE_UP_CHECK_JOINED_DATE joined-2015"],
      };

      it("bills each member the same cents, from the same day, before and after the check adds their season row", async () => {
        const members = await seedFour();
        expect(await billed()).toEqual(FOUR_BILLS);
        await check(members, "2026-07-01");
        expect(await billed()).toEqual(FOUR_BILLS);
      });

      it("bills each member the same again once their first bill is voided", async () => {
        await createMember(OFFICER_ID, "CHILD");
        const members = await seedFour();
        await confirm(await wholeClubPreview());
        expect((await billed()).bills).toEqual({});
        for (const row of await prisma.memberSubscription.findMany({ where: { memberId: { in: members } }, select: { id: true, memberId: true } })) {
          // What the worker writes once the invoice is in Xero, and then the release its void brings.
          const invoiceId = `${row.memberId}-invoice`;
          await prisma.membershipSubscriptionCharge.updateMany({ where: { recipientMemberId: row.memberId }, data: { status: "EMAILED", xeroInvoiceId: invoiceId } });
          await prisma.memberSubscription.update({ where: { id: row.id }, data: { status: "UNPAID", xeroInvoiceId: invoiceId, createdAt: RUN_DATE } });
          expect(await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: row.id, memberId: row.memberId, seasonYear: SEASON_YEAR, voidedInvoiceId: invoiceId }))
            .toMatchObject({ coverageReleased: true });
        }
        expect(await billed()).toEqual(FOUR_BILLS);
      });

      it("names, and bills nothing more, a member an earlier release billed from the check's day", async () => {
        await createMember(OFFICER_ID, "CHILD");
        const memberId = await seedMember("no-date");
        await confirm(await wholeClubPreview());
        // The charge as it was raised before: nine months from 1 July.
        await prisma.membershipSubscriptionCharge.updateMany({
          where: { recipientMemberId: memberId }, data: { decisionDate: RUN_DATE, coveredMonths: 9, chargedAmountCents: 9_000 },
        });
        expect(await billed()).toEqual({ bills: {}, warnings: ["AGE_UP_SETTLE_IN_XERO no-date"] });
      });

      it("bills a member first given a type in August from that day, whether or not a check looked them up in April", async () => {
        const unchecked = await seedMember("unchecked");
        const checked = await seedMember("checked");
        // On 1 April they are still exempt, and their row is made that day.
        await check([checked], "2026-04-01");
        await createType(DEARER_TYPE_ID, "Race 5190 Dearer", { YOUTH: 12_000, ADULT: 12_000 });
        for (const memberId of [unchecked, checked]) {
          await prisma.seasonalMembershipAssignment.create({
            data: { memberId, seasonYear: SEASON_YEAR, membershipTypeId: DEARER_TYPE_ID, createdAt: day("2026-08-10") },
          });
        }
        expect(await billed(day("2026-09-01"))).toEqual({
          bills: { unchecked: "8000c, 8 months from 2026-08-10", checked: "8000c, 8 months from 2026-08-10" },
          warnings: [],
        });
      });

      it("bills a returning member from the approval that brought them back, through a check and a contact unlink", async () => {
        const memberId = await seedMember("returned", { joinedDate: LONG_AGO });
        const { stampJoinedDateOnApproval } = await import("@/lib/member-joined-date");
        await prisma.$transaction((tx) => stampJoinedDateOnApproval(tx, {
          createdMemberIds: [], mappedMemberIds: [memberId], skipBillingIds: new Set(), joinedOn: RUN_DATE,
        }));
        expect(await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { joinedDate: true, rejoinedOn: true } }))
          .toEqual({ joinedDate: LONG_AGO, rejoinedOn: RUN_DATE });

        const fromTheReturn = { bills: { returned: "9000c, 9 months from 2026-07-01" }, warnings: [] };
        const runOn = day("2026-09-01");
        expect(await billed(runOn)).toEqual(fromTheReturn);
        await check([memberId], "2026-08-15");
        expect(await billed(runOn)).toEqual(fromTheReturn);
        // What linking, pushing or unlinking their Xero contact does.
        expect(await sync.flushMemberSubscriptionHistory(memberId)).toMatchObject({ deletedCount: 1 });
        expect(await billed(runOn)).toEqual(fromTheReturn);
      });

      it("records no return for a new member, or one whose season is already covered", async () => {
        const created = await seedMember("created");
        const covered = await seedMember("covered", { joinedDate: LONG_AGO });
        const { stampJoinedDateOnApproval } = await import("@/lib/member-joined-date");
        await prisma.$transaction((tx) => stampJoinedDateOnApproval(tx, {
          createdMemberIds: [created], mappedMemberIds: [covered], skipBillingIds: new Set([covered]), joinedOn: RUN_DATE,
        }));
        expect(await prisma.member.findMany({ where: { id: { in: [created, covered] } }, orderBy: { id: "asc" }, select: { joinedDate: true, rejoinedOn: true } }))
          .toEqual([{ joinedDate: LONG_AGO, rejoinedOn: null }, { joinedDate: RUN_DATE, rejoinedOn: null }]);
      });

      it("keeps this season's return when the Joined Date moves to next season", async () => {
        const memberId = await seedMember("returned", { joinedDate: LONG_AGO, rejoinedOn: day("2026-09-03") });
        const expected = { bills: { returned: "7000c, 7 months from 2026-09-03" }, warnings: [] };
        expect(await billed(day("2026-10-01"))).toEqual(expected);
        await prisma.member.update({ where: { id: memberId }, data: { joinedDate: day("2027-04-01") } });
        expect(await billed(day("2026-10-01"))).toEqual(expected);
      });

      it.each(["the master", "the duplicate"])("tells the officer a merge will bill from a later Joined Date on %s, and bills from the birthday once it is corrected", async (laterOn) => {
        await createMember(OFFICER_ID, "CHILD");
        await prisma.member.update({ where: { id: OFFICER_ID }, data: { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
        const { buildMemberMergePreview, executeMemberMerge } = await import("@/lib/member-merge");
        const merge = async (wrongDay: boolean) => {
          // A member since 2015 who never left, and a duplicate record of them dated by an import.
          const suffix = wrongDay ? "wrong" : "corrected";
          const real = await seedMember(`real-${suffix}`, { joinedDate: LONG_AGO });
          const copy = await seedMember(`copy-${suffix}`, { joinedDate: wrongDay ? day("2026-09-03") : LONG_AGO });
          const [masterId, loserId] = laterOn === "the master" ? [copy, real] : [real, copy];
          const ids = { masterId, loserId, actorMemberId: OFFICER_ID };
          const preview = await buildMemberMergePreview(ids);
          await executeMemberMerge({ ...ids, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase });
          return { name: masterId.replace(PREFIX, ""), told: preview.warnings.filter((warning) => warning.includes("Joined Dates differ")) };
        };
        const wrong = await merge(true);
        const corrected = await merge(false);
        expect(wrong.told).toEqual([expect.stringContaining(`2026-09-03 on ${laterOn}`)]);
        expect(corrected.told).toEqual([]);
        expect(await billed(day("2026-10-01"))).toEqual({
          bills: {
            [wrong.name]: "7000c, 7 months from 2026-09-03",
            [corrected.name]: "11000c, 11 months from 2026-05-10",
          },
          warnings: [`AGE_UP_CHECK_JOINED_DATE ${corrected.name}`],
        });
      });

      it("bills the same before and after the check in a club that sets age groups by the season start", async () => {
        await prisma.membershipLockoutSettings.update({ where: { id: "default" }, data: { liabilityAgeSource: "SEASON_START" } });
        await createFullFee(FULL_ADULT_FEE_ID, "ADULT");
        const child = await seedMember("child");
        const adult = await seedMember("adult");
        await prisma.member.update({ where: { id: adult }, data: { ageTier: "ADULT", dateOfBirth: day("1980-05-10") } });
        // The adult owes the whole year from the run's day; the child was exempt on 1 April.
        const expected = { bills: { adult: "12000c, 12 months from 2026-07-01" }, warnings: [] };
        expect(await billed()).toEqual(expected);
        await check([adult], "2026-07-01");
        await check([child], "2026-07-01", "NOT_REQUIRED");
        expect(await billed()).toEqual(expected);
      });
    });

    it("a member approved after their in-season birthday is billed from joining, not from the birthday", async () => {
      // Children at season start who reach the owing tier on 15 June 2026. The
      // run is on 1 February 2027, the day an approval brought three of them in.
      await seedLeftoverMember();
      await createMember(OFFICER_ID, "ADULT");
      await prisma.membershipType.create({
        data: { id: OFFICER_TYPE_ID, key: OFFICER_TYPE_ID, name: "Race 5190 Officer", subscriptionBehavior: "NOT_REQUIRED" },
      });
      await prisma.seasonalMembershipAssignment.create({
        data: { memberId: OFFICER_ID, seasonYear: SEASON_YEAR, membershipTypeId: OFFICER_TYPE_ID },
      });
      await createType(DEARER_TYPE_ID, "Race 5190 Dearer", { YOUTH: 12_000, ADULT: 12_000 });
      const approved = new Date("2027-02-01T00:00:00.000Z");
      const longAgo = new Date("2015-05-01T00:00:00.000Z");
      // Approval stamped their Joined Date with the day.
      const late = `${PREFIX}late-joiner`;
      // Added that day with no Joined Date, and assigned their type then.
      const unstamped = `${PREFIX}late-unstamped`;
      // Rejoined that day: approval kept their 2015 Joined Date and recorded the return.
      const rejoined = `${PREFIX}rejoined`;
      // A member since 2015 whose assignment was rolled forward before the season.
      const continuous = `${PREFIX}continuous`;
      // A member since 2015 with no assignment and no season row.
      const unrecorded = `${PREFIX}unrecorded`;
      for (const memberId of [late, unstamped, rejoined, continuous, unrecorded]) {
        await createMember(memberId, "CHILD", bornToTurn(youthFrom));
      }
      await prisma.member.update({ where: { id: late }, data: { joinedDate: approved, createdAt: approved } });
      await prisma.member.update({ where: { id: unstamped }, data: { createdAt: approved } });
      await prisma.member.updateMany({
        where: { id: { in: [rejoined, continuous, unrecorded] } },
        data: { joinedDate: longAgo, createdAt: longAgo },
      });
      await prisma.member.update({ where: { id: rejoined }, data: { rejoinedOn: approved } });
      for (const [memberId, createdAt] of [[late, approved], [unstamped, approved], [continuous, ROLLED_FORWARD]] as const) {
        await prisma.seasonalMembershipAssignment.create({
          data: { memberId, seasonYear: SEASON_YEAR, membershipTypeId: DEARER_TYPE_ID, createdAt },
        });
      }
      await prisma.memberSubscription.create({
        data: { memberId: rejoined, seasonYear: SEASON_YEAR, status: "NOT_REQUIRED", createdAt: approved },
      });
      // With no assignment the built-in Full type applies, priced by the stored tier.
      await createFullFee(FULL_CHILD_FEE_ID, "CHILD");

      const preview = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR,
        decisionDate: approved,
        yearEndMonth: YEAR_END_MONTH,
      });
      const chargeFor = (memberId: string) =>
        preview.entries.find((entry) => entry.coveredMembers.some((covered) => covered.id === memberId));

      // Joined 1 February: two months, February and March, of a 12000c fee.
      for (const memberId of [late, unstamped, rejoined]) {
        expect(chargeFor(memberId), memberId).toMatchObject({ coveredMonths: 2, chargedAmountCents: 2_000 });
      }
      // A member all season: ten months from the June birthday.
      expect(chargeFor(continuous)).toMatchObject({ coveredMonths: 10, chargedAmountCents: 10_000 });
      // Nothing says when they joined this season: counted from the birthday,
      // and the preview tells the officer to check the date before confirming.
      expect(chargeFor(unrecorded)).toMatchObject({ coveredMonths: 10, chargedAmountCents: 10_000 });
      expect(
        billingExceptionsFor(preview, ownsMember)
          .filter((item) => item.code === "AGE_UP_CHECK_JOINED_DATE")
          .map((item) => item.memberId),
      ).toEqual([unrecorded]);
    });
  },
);
