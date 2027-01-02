/**
 * Real-PostgreSQL proof for two subscription-billing follow-ups of #5190.
 *
 * 1. #5451: A MEMBER WITH NO SEASON ASSIGNMENT is judged by the club's STORED
 *    role-default type on the admin lists, as billing judges them. The club
 *    edits the stored type's subscription behaviour away from the seed value;
 *    the billing preview and the lists' SQL filter and per-row flag then give
 *    the same answer, which the seed value would not. The lists' billing note
 *    on a saved "Not required" row (#5190, PR #5322) speaks for that same
 *    answer, and so does the clear-up's list of rows it would reset.
 * 2. #5458: THE BILLING EXCEPTIONS REFRESH waits on the season key with the
 *    waiter budget. Queued behind a holder of the key for longer than Prisma's
 *    default 5 s (a long confirm), it completes once the holder commits and
 *    resolves the stale exception, rather than failing with P2028.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it owns and cleans its own
 * `race-5451-` fixtures and restores the rows it changes.
 *
 * To run directly against a throwaway scratch database:
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/subscription-billing-role-default-and-refresh.realdb.test.ts
 */
import type {
  MembershipLockoutSettings,
  MembershipTypeSubscriptionBehavior,
  Role,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { realElapsedMs } from "./helpers/clock";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const RACE_TEST_TIMEOUT_MS = 60_000;
/** Longer than Prisma's default 5 s interactive-transaction budget. */
const PAST_DEFAULT_TRANSACTION_BUDGET_MS = 6_500;

const PREFIX = "race-5451-";
// The refresh is whole-club for its season, so it runs on a season no other
// suite writes; an OPEN exception of another suite's in it is refused below.
const SEASON_YEAR = 2031;
const DECISION_DATE = new Date("2031-07-01T00:00:00.000Z");
const YEAR_END_MONTH = 3;
const NOT_CHOSEN = { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" } as const;
/** A rule the club could choose, for the clear-up's read-only preview; never saved here. */
const CHOSEN_ALWAYS = { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_START" } as const;

// Under NOT_CHOSEN the billing side never tier-exempts, so these only need to
// be well formed.
const AGE_TIER_SETTINGS = [
  { tier: "INFANT", minAge: 0, maxAge: 4, label: "Infant", sortOrder: 0, subscriptionRequiredForBooking: false },
  { tier: "CHILD", minAge: 5, maxAge: 12, label: "Child", sortOrder: 1, subscriptionRequiredForBooking: false },
  { tier: "YOUTH", minAge: 13, maxAge: 17, label: "Youth", sortOrder: 2, subscriptionRequiredForBooking: true },
  { tier: "ADULT", minAge: 18, maxAge: null, label: "Adult", sortOrder: 3, subscriptionRequiredForBooking: true },
] as const;

/** Standalone fail-closed copy: importing this file must not register another suite. */
function assertSafeRaceDbUrl(url: string): void {
  if (!url) throw new Error("CONCURRENCY_RACE_DATABASE_URL must be set.");
  const parsed = new URL(url);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) {
    throw new Error("Role-default proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Role-default proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let billing: typeof import("@/lib/membership-subscription-billing");
let seasonLock: typeof import("@/lib/subscription-billing-season-lock");
let where: typeof import("@/lib/subscription-liability-where");
let membershipTypes: typeof import("@/lib/membership-types");
let listLiability: typeof import("@/lib/subscriptions-list-liability");
let rowNote: typeof import("@/lib/subscription-season-row-note");
let defaults: typeof import("@/lib/member-subscription-defaults");
let clubTime: typeof import("@/lib/club-time");

let priorLockoutSettings: MembershipLockoutSettings | null = null;
/** Stored built-in rows this suite edits, as it found them (null: it created the row). */
const priorBuiltIns = new Map<string, MembershipTypeSubscriptionBehavior | null>();

(RUN ? describe : describe.skip)(
  "stored role-default types on the admin lists, and the exceptions refresh behind the season key — real PostgreSQL (#5451, #5458)",
  { timeout: RACE_TEST_TIMEOUT_MS },
  () => {
    async function deleteFixtures() {
      await prisma.membershipBillingException.deleteMany({ where: { fingerprint: { startsWith: PREFIX } } });
      await prisma.memberSubscription.deleteMany({ where: { memberId: { startsWith: PREFIX } } });
      await prisma.member.deleteMany({ where: { id: { startsWith: PREFIX } } });
    }

    /** Sets a built-in type's stored behaviour, remembering the original once. */
    async function setStoredBuiltIn(key: "FULL" | "SCHOOL", subscriptionBehavior: MembershipTypeSubscriptionBehavior) {
      const existing = await prisma.membershipType.findUnique({ where: { key }, select: { subscriptionBehavior: true } });
      if (!priorBuiltIns.has(key)) priorBuiltIns.set(key, existing?.subscriptionBehavior ?? null);
      if (existing) {
        await prisma.membershipType.update({ where: { key }, data: { subscriptionBehavior } });
      } else {
        await prisma.membershipType.create({
          data: { key, name: `${PREFIX}${key}`, isBuiltIn: true, subscriptionBehavior },
        });
      }
    }

    async function createMember(id: string, role: Role) {
      return prisma.member.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName: "Role default",
          lastName: id.replace(PREFIX, ""),
          role,
          ageTier: "ADULT",
          active: true,
        },
        select: { id: true, role: true, ageTier: true, dateOfBirth: true, active: true, archivedAt: true },
      });
    }

    /**
     * Whether the billing preview, scoped to one member, treats them as owing:
     * it bills them, or it would but finds no fee to price them by. A
     * NOT_REQUIRED type is skipped with neither.
     */
    async function billingTreatsAsOwing(memberId: string) {
      const preview = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR,
        decisionDate: DECISION_DATE,
        memberIds: [memberId],
        yearEndMonth: YEAR_END_MONTH,
      });
      return (
        preview.entries.some((entry) => entry.coveredMembers.some((covered) => covered.id === memberId)) ||
        preview.exceptions.some((item) => item.memberId === memberId && item.code === "MISSING_FEE_SCHEDULE")
      );
    }

    /** The lists' answer through their SQL filter and their per-row flag. */
    async function listsExempt(
      member: Awaited<ReturnType<typeof createMember>>,
      roleDefaults: Awaited<ReturnType<typeof membershipTypes.loadRoleDefaultSubscriptionBehaviors>>,
    ) {
      const rule = {
        seasonYear: SEASON_YEAR,
        yearEndMonth: YEAR_END_MONTH,
        // The club's today, the day "Age today" reads ages on (#5547).
        today: clubTime.calendarDateOfDateOnlyInstant(DECISION_DATE),
        ageTierSettings: [...AGE_TIER_SETTINGS],
        liabilitySettings: NOT_CHOSEN,
        roleDefaults,
      };
      const matched = await prisma.member.count({
        where: { id: member.id, OR: where.subscriptionNotRequiredMemberConditions(rule) },
      });
      const flag = listLiability.isSubscriptionsListMemberNotRequired(member, rule);
      // The SQL filter and the shown flag never disagree.
      expect(matched === 1).toBe(flag);
      return flag;
    }

    async function advisoryWaiters(): Promise<number> {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count" FROM pg_locks l JOIN pg_database d ON d.oid = l.database
        WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`;
      return rows[0]?.count ?? 0;
    }

    async function untilAdvisoryWaiters(count: number) {
      const startedAt = process.hrtime.bigint();
      while ((await advisoryWaiters()) < count) {
        if (realElapsedMs(startedAt) > 10_000) throw new Error(`never saw ${count} advisory-lock waiter(s)`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    /** Holds the season key, standing in for a long confirm, until `release()`. */
    async function holdSeasonKey() {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let acquired!: () => void;
      const isHeld = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const done = prisma.$transaction(
        async (tx) => {
          await seasonLock.lockSubscriptionBillingSeason(tx, SEASON_YEAR);
          acquired();
          await released;
        },
        { timeout: 30_000 },
      );
      await isHeld;
      return { release, done };
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      billing = await import("@/lib/membership-subscription-billing");
      seasonLock = await import("@/lib/subscription-billing-season-lock");
      where = await import("@/lib/subscription-liability-where");
      membershipTypes = await import("@/lib/membership-types");
      listLiability = await import("@/lib/subscriptions-list-liability");
      rowNote = await import("@/lib/subscription-season-row-note");
      defaults = await import("@/lib/member-subscription-defaults");
      clubTime = await import("@/lib/club-time");
      priorLockoutSettings = await prisma.membershipLockoutSettings.findUnique({ where: { id: "default" } });
      await prisma.membershipLockoutSettings.upsert({
        where: { id: "default" },
        create: { id: "default", ...NOT_CHOSEN },
        update: NOT_CHOSEN,
      });
    });

    beforeEach(async () => {
      await deleteFixtures();
    });

    afterAll(async () => {
      if (!prisma) return;
      await deleteFixtures();
      for (const [key, behavior] of priorBuiltIns) {
        if (behavior === null) await prisma.membershipType.deleteMany({ where: { key } });
        else await prisma.membershipType.update({ where: { key }, data: { subscriptionBehavior: behavior } });
      }
      if (priorLockoutSettings) {
        const { requiredTypeAgeRule, liabilityAgeSource } = priorLockoutSettings;
        await prisma.membershipLockoutSettings.update({
          where: { id: "default" },
          data: { requiredTypeAgeRule, liabilityAgeSource },
        });
      } else {
        await prisma.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
      }
    });

    describe("a member with no season assignment (#5451)", () => {
      it("the lists exempt an unassigned member exactly when billing does, after the club made its Full type not require a subscription", async () => {
        await setStoredBuiltIn("FULL", "NOT_REQUIRED");
        const member = await createMember(`${PREFIX}user`, "USER");

        expect(await billingTreatsAsOwing(member.id)).toBe(false);
        const stored = await membershipTypes.loadRoleDefaultSubscriptionBehaviors(prisma);
        expect(await listsExempt(member, stored)).toBe(true);
        // The gap #5451 closed: the seed value says this member owes.
        expect(await listsExempt(member, membershipTypes.roleDefaultSubscriptionBehaviors([]))).toBe(false);
      });

      it("the lists show an unassigned member as owing exactly when billing does, after the club made its School type require one, and the saved row carries billing's note", async () => {
        await setStoredBuiltIn("SCHOOL", "REQUIRED");
        const member = await createMember(`${PREFIX}school`, "SCHOOL");

        expect(await billingTreatsAsOwing(member.id)).toBe(true);
        const stored = await membershipTypes.loadRoleDefaultSubscriptionBehaviors(prisma);
        expect(await listsExempt(member, stored)).toBe(false);
        expect(await listsExempt(member, membershipTypes.roleDefaultSubscriptionBehaviors([]))).toBe(true);

        // PR #5322's note: an untouched saved "Not required" row (the row a new
        // School contact used to be given) on a member billing treats as owing.
        const note = rowNote.notRequiredRowBillingNote({
          subscriptionBehavior: membershipTypes.effectiveSubscriptionBehavior(null, member.role, stored),
          member,
          seasonRow: { status: "NOT_REQUIRED", xeroInvoiceId: null, manuallyMarkedPaidAt: null, chargeCoverage: [] },
          seasonYear: SEASON_YEAR,
          yearEndMonth: YEAR_END_MONTH,
          today: clubTime.calendarDateOfDateOnlyInstant(DECISION_DATE),
          ageTierSettings: [...AGE_TIER_SETTINGS],
          liabilitySettings: NOT_CHOSEN,
        });
        expect(note).toBe(rowNote.NOT_REQUIRED_ROW_BILLING_NOTE);
      });

      it("the clear-up would reset an unassigned member's saved \"Not required\" row only where the saved type makes them owe", async () => {
        await setStoredBuiltIn("FULL", "NOT_REQUIRED");
        await setStoredBuiltIn("SCHOOL", "REQUIRED");
        const user = await createMember(`${PREFIX}user`, "USER");
        const school = await createMember(`${PREFIX}school`, "SCHOOL");
        await prisma.memberSubscription.createMany({
          data: [user, school].map((member) => ({
            memberId: member.id,
            seasonYear: SEASON_YEAR,
            status: "NOT_REQUIRED" as const,
          })),
        });

        // Read-only: the selection the clear-up writes from, under a rule the
        // club could choose. Another suite's rows in this season are not ours.
        const stale = (
          await defaults.findStaleNotRequiredRows(prisma, {
            seasonYear: SEASON_YEAR,
            yearEndMonth: YEAR_END_MONTH,
            settings: CHOSEN_ALWAYS,
            listSettings: NOT_CHOSEN,
            today: clubTime.calendarDateOfDateOnlyInstant(DECISION_DATE),
          })
        ).filter((row) => row.memberId.startsWith(PREFIX));

        // The seed values would reset the USER's row and leave the School
        // contact's; the saved types say the reverse, and the list status the
        // preview states for the School contact is the members list's.
        expect(stale.map(({ memberId, listStatus, listNote }) => ({ memberId, listStatus, listNote }))).toEqual([
          { memberId: school.id, listStatus: "NOT_INVOICED", listNote: rowNote.NOT_REQUIRED_ROW_BILLING_NOTE },
        ]);
      });
    });

    describe("the billing exceptions refresh behind the season key (#5458)", () => {
      it("queued behind a holder of the key for longer than Prisma's default budget, it completes once the holder commits", async () => {
        const foreign = await prisma.membershipBillingException.count({
          where: { seasonYear: SEASON_YEAR, status: "OPEN", NOT: { fingerprint: { startsWith: PREFIX } } },
        });
        expect(foreign, "a foreign OPEN exception in this season would be resolved by this suite").toBe(0);
        const stale = await prisma.membershipBillingException.create({
          data: {
            fingerprint: `${PREFIX}stale`,
            seasonYear: SEASON_YEAR,
            source: "ANNUAL_BATCH",
            code: "MISSING_FEE_SCHEDULE",
            message: "A stale exception no preview produces.",
          },
        });

        const holder = await holdSeasonKey();
        let settled = false;
        const refresh = billing
          .reconcileSubscriptionBillingExceptions({
            seasonYear: SEASON_YEAR,
            decisionDate: DECISION_DATE,
            yearEndMonth: YEAR_END_MONTH, format: CLUB_FORMAT_TEST, xeroInvoicingOff: false,
          })
          .finally(() => {
            settled = true;
          });
        await untilAdvisoryWaiters(1);
        await new Promise((resolve) => setTimeout(resolve, PAST_DEFAULT_TRANSACTION_BUDGET_MS));
        // Still waiting, and nothing written yet.
        expect(settled).toBe(false);
        expect(
          (await prisma.membershipBillingException.findUniqueOrThrow({ where: { id: stale.id } })).status,
        ).toBe("OPEN");

        holder.release();
        await holder.done;
        await expect(refresh).resolves.toEqual({ resolvedCount: 1 });
        const resolved = await prisma.membershipBillingException.findUniqueOrThrow({ where: { id: stale.id } });
        expect(resolved).toMatchObject({ status: "RESOLVED", resolvedVia: "PREVIEW_RECONCILE" });
      });
    });
  },
);
