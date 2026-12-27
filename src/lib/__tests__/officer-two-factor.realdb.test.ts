/**
 * Real-PostgreSQL proofs for the officer two-factor rule (#4618).
 *
 * The grace stamp is one set-if-null `UPDATE`: two concurrent refreshes store
 * one stamp and both read it back. A reset of a required officer closes their
 * grace with the reset's own instant, once officer sign-in
 * is on (`officerRuleLive`, passed here; production reads the release
 * switch); a member reset before
 * the rule reached them is still stamped on first exposure. A reset racing an enrolment from a session issued before it
 * leaves no factor: either the enrolment commits first and the reset clears
 * it, or the reset commits first and the enrolment is refused under the same
 * member row lock. No advisory lock (`INV-LOCK-001`).
 *
 * OFF unless `RUN_CONCURRENCY_RACE_TESTS=1`, and only against
 * `CONCURRENCY_RACE_DATABASE_URL` (loopback, port 55442+, the
 * `concurrency_race_1881` marker). The race harness imports this file.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { releaseOnDisconnect } from "./support/release-on-disconnect";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const LABEL = "Officer two-factor (#4618)";
const MEMBER = "race-4618-member";
const ADMIN = "race-4618-admin";

const savedAuthSecret: { saved: boolean; value: string | undefined } = {
  saved: false,
  value: undefined,
};

let prisma: PrismaClient;
// The client the code under test writes through, and the pool behind it (see beforeAll).
let appPrisma: PrismaClient;
let writerPool: pg.Pool | undefined;
let officer: typeof import("@/lib/officer-two-factor");
let officerGrace: typeof import("@/lib/officer-two-factor-grace");
let reset: typeof import("@/lib/officer-factor-reset");
let twoFactor: typeof import("@/lib/two-factor");

(RUN ? describe : describe.skip)(
  "officer grace stamp and factor reset — real PostgreSQL (#4618)",
  { timeout: 20_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, LABEL);
      savedAuthSecret.value = process.env.AUTH_SECRET;
      savedAuthSecret.saved = true;
      process.env.AUTH_SECRET ??= "officer-two-factor-race-secret";

      const [
        { PrismaClient: SeparatePrismaClient },
        { createPrismaPgAdapter },
        { PRISMA_CLIENT_GLOBAL_OMIT },
      ] = await Promise.all([
        import("@prisma/client"),
        import("@/lib/prisma-adapter"),
        import("@/lib/prisma-global-omit"),
      ]);

      // The shipped compose file runs PostgreSQL in Pacific/Auckland, and these
      // columns are timestamp-without-zone, so a stamp taken from the
      // database's NOW() is stored as that zone's wall clock and reads back
      // 12 to 13 hours ahead (#4620). A startup `options` parameter on the URL does not
      // reach the pooled connection the shared race run actually writes on.
      // Set the zone on every checkout of the writer's own pool, then re-import
      // the writers against that client. The proof is the stored instant, not
      // the zone name.
      writerPool = new pg.Pool({ connectionString: RACE_DB_URL });
      // Prisma's adapter uses both forms: `pool.query` (a single statement)
      // checks a client out with a callback, and a transaction awaits the
      // promise. The zone has to be set before either is handed back, or the
      // callback form waits forever for a checkout that never calls it.
      const checkout = writerPool.connect.bind(writerPool) as {
        (): Promise<pg.PoolClient>;
        (
          onCheckout: (
            err: Error | undefined,
            client: pg.PoolClient,
            release: (err?: Error) => void,
          ) => void,
        ): void;
      };
      writerPool.connect = ((
        onCheckout?: (
          err: Error | undefined,
          client: pg.PoolClient,
          release: (err?: Error) => void,
        ) => void,
      ) => {
        const zone = "SET TIME ZONE 'Pacific/Auckland'";
        if (onCheckout) {
          return checkout((err, client, release) => {
            if (err) {
              onCheckout(err, client, release);
              return;
            }
            client.query(zone, (setErr) => {
              if (setErr) {
                release(setErr);
                onCheckout(setErr, client, release);
                return;
              }
              onCheckout(undefined, client, release);
            });
          });
        }
        return checkout().then(async (client) => {
          await client.query(zone);
          return client;
        });
      }) as typeof writerPool.connect;
      appPrisma = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({
        adapter: new PrismaPg(writerPool),
        omit: PRISMA_CLIENT_GLOBAL_OMIT,
      })) as unknown as PrismaClient;
      await appPrisma.$connect();
      vi.doMock("@/lib/prisma", () => ({ prisma: appPrisma }));
      vi.resetModules();

      const url = new URL(RACE_DB_URL);
      url.searchParams.set("connection_limit", "1");
      url.searchParams.set("application_name", "race-4618");
      prisma = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      await prisma.$connect();
      officer = await import("@/lib/officer-two-factor");
      officerGrace = await import("@/lib/officer-two-factor-grace");
      reset = await import("@/lib/officer-factor-reset");
      twoFactor = await import("@/lib/two-factor");

      await prisma.member.deleteMany({ where: { id: { in: [MEMBER, ADMIN] } } });
      await prisma.member.createMany({
        data: [
          {
            id: MEMBER,
            email: "race-4618@example.invalid",
            firstName: "Race",
            lastName: "Officer",
            passwordHash: "not-a-real-password",
            // The officer rule only covers someone who can sign in.
            canLogin: true,
          },
          {
            id: ADMIN,
            email: "race-4618-admin@example.invalid",
            firstName: "Race",
            lastName: "Admin",
            passwordHash: "not-a-real-password",
          },
        ],
      });
    }, 60_000);

    beforeEach(async () => {
      // Two cases move the clock past a reset; start each case at the frozen instant.
      vi.setSystemTime(frozenTestNow());
      await prisma.memberAccessRole.deleteMany({ where: { memberId: MEMBER } });
      await prisma.webAuthnCredential.deleteMany({ where: { memberId: MEMBER } });
      await prisma.twoFactorRecoveryCode.deleteMany({ where: { memberId: MEMBER } });
      await prisma.member.update({
        where: { id: MEMBER },
        data: {
          twoFactorGraceStartedAt: null,
          factorsResetAt: null,
          twoFactorEnabled: false,
          twoFactorMethod: null,
          totpSecret: null,
        },
      });
    });

    afterAll(async () => {
      if (prisma) {
        await prisma.auditLog
          .deleteMany({
            where: { OR: [{ subjectMemberId: MEMBER }, { memberId: { in: [MEMBER, ADMIN] } }] },
          })
          .catch(() => undefined);
        await prisma.member
          .deleteMany({ where: { id: { in: [MEMBER, ADMIN] } } })
          .catch(() => undefined);
        await prisma.$disconnect().catch(() => undefined);
      }
      vi.doUnmock("@/lib/prisma");
      vi.resetModules();
      if (appPrisma) await appPrisma.$disconnect().catch(() => undefined);
      if (writerPool) await writerPool.end().catch(() => undefined);
      if (savedAuthSecret.saved) {
        if (savedAuthSecret.value === undefined) delete process.env.AUTH_SECRET;
        else process.env.AUTH_SECRET = savedAuthSecret.value;
      }
    }, 60_000);

    it("stores one grace stamp when two refreshes race", async () => {
      const [first, second] = await Promise.all([
        officer.stampOfficerGraceStart(MEMBER),
        officer.stampOfficerGraceStart(MEMBER),
      ]);
      expect(first.graceStartedAt).toBeInstanceOf(Date);
      expect(first.graceStartedAt?.getTime()).toBe(second.graceStartedAt?.getTime());

      const again = await officer.stampOfficerGraceStart(MEMBER);
      expect(again.graceStartedAt?.getTime()).toBe(first.graceStartedAt?.getTime());
    });

    // #4620: the columns hold UTC without a zone. A stamp taken from the
    // database's NOW() in a Pacific/Auckland session lands 12 to 13 hours ahead, and a
    // reset that far ahead refuses every new session until then.
    it("stamps the reset and the grace start at the app's instant, whatever the database's zone", async () => {
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });

      const stamped = await officer.stampOfficerGraceStart(MEMBER);
      expect(Math.abs(stamped.graceStartedAt!.getTime() - Date.now())).toBeLessThan(60_000);

      await prisma.member.update({ where: { id: MEMBER }, data: { twoFactorGraceStartedAt: null } });
      const result = await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
        officerRuleLive: true,
      });
      expect(result.ok).toBe(true);
      const row = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { factorsResetAt: true, sessionsRevokedAt: true, twoFactorGraceStartedAt: true },
      });
      expect(Math.abs(row!.factorsResetAt!.getTime() - Date.now())).toBeLessThan(60_000);
      expect(row!.sessionsRevokedAt?.getTime()).toBe(row!.factorsResetAt!.getTime());
      expect(row!.twoFactorGraceStartedAt?.getTime()).toBe(row!.factorsResetAt!.getTime());
    });

    it("closes a required officer's grace at the reset", async () => {
      // Full Admin: required whatever a role definition says.
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });
      await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
        officerRuleLive: true,
      });
      const stamped = await officer.stampOfficerGraceStart(MEMBER);
      expect(stamped.factorsResetAt).toBeInstanceOf(Date);
      expect(stamped.graceStartedAt?.getTime()).toBe(stamped.factorsResetAt?.getTime());
      expect(officerGrace.officerGraceClosedByReset({ ...stamped, now: new Date() })).toBe(true);
    });

    it("stamps no grace for a Full Admin reset under the module while officer sign-in is off", async () => {
      // Owner decision, 30 Nov 2026 (#4620): the reset is open under the
      // club-wide module first. The rule has reached nobody yet, so this
      // Full Admin still gets their first grace period at switch-on.
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });
      await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
        officerRuleLive: false,
      });
      const cleared = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { twoFactorGraceStartedAt: true, factorsResetAt: true },
      });
      expect(cleared?.twoFactorGraceStartedAt).toBeNull();
      expect(cleared?.factorsResetAt).toBeInstanceOf(Date);

      // Switch-on comes later than the reset; the frozen clock would not move.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const stamped = await officer.stampOfficerGraceStart(MEMBER);
      expect(officerGrace.officerGraceClosedByReset({ ...stamped, now: new Date() })).toBe(false);
    });

    it("pulls a grace stamp that sits after the reset back to the reset", async () => {
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });
      const ahead = new Date(Date.now() + 13 * 60 * 60 * 1000);
      await prisma.member.update({
        where: { id: MEMBER },
        data: { twoFactorGraceStartedAt: new Date(ahead.getTime() + 1) },
      });
      await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
        officerRuleLive: true,
      });
      const row = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { factorsResetAt: true, twoFactorGraceStartedAt: true },
      });
      expect(row?.twoFactorGraceStartedAt?.getTime()).toBe(row?.factorsResetAt?.getTime());
      expect(
        officerGrace.officerGraceClosedByReset({
          graceStartedAt: row?.twoFactorGraceStartedAt ?? null,
          factorsResetAt: row?.factorsResetAt ?? null,
          now: new Date(),
        }),
      ).toBe(true);
    });

    it("keeps an earlier grace stamp when a required officer is reset", async () => {
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });
      const first = await officer.stampOfficerGraceStart(MEMBER);
      await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
        officerRuleLive: true,
      });
      const after = await officer.stampOfficerGraceStart(MEMBER);
      expect(after.graceStartedAt?.getTime()).toBe(first.graceStartedAt?.getTime());
      expect(officerGrace.officerGraceClosedByReset({ ...after, now: new Date() })).toBe(true);
    });

    it("still owes first grace to a member reset before the rule reached them", async () => {
      await reset.clearMemberSecondFactors({
        memberId: MEMBER,
        actor: { kind: "admin", memberId: ADMIN },
      });
      const cleared = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { twoFactorGraceStartedAt: true, factorsResetAt: true },
      });
      expect(cleared?.twoFactorGraceStartedAt).toBeNull();
      expect(cleared?.factorsResetAt).toBeInstanceOf(Date);

      // Promoted later: the first refresh that reaches them stamps grace.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      await prisma.memberAccessRole.create({ data: { memberId: MEMBER, role: "ADMIN" } });
      const stamped = await officer.stampOfficerGraceStart(MEMBER);
      expect(stamped.graceStartedAt).toBeInstanceOf(Date);
      expect(officerGrace.officerGraceClosedByReset({ ...stamped, now: new Date() })).toBe(false);
    });

    it("leaves no factor when a reset races an enrolment from an older session", async () => {
      // Any session issued before the reset; fixed, so no clock is read.
      const sessionIssuedAt = new Date("2000-01-01T00:00:00.000Z");
      const [enrolled, cleared] = await Promise.allSettled([
        twoFactor.enrollTwoFactor({
          memberId: MEMBER,
          method: "EMAIL",
          actor: { kind: "member", memberId: MEMBER },
          sessionIssuedAt,
        }),
        reset.clearMemberSecondFactors({
          memberId: MEMBER,
          actor: { kind: "admin", memberId: ADMIN },
        }),
      ]);
      expect(cleared.status).toBe("fulfilled");
      if (enrolled.status === "rejected") {
        expect(enrolled.reason).toBeInstanceOf(reset.FactorResetBlocksEnrolmentError);
      }
      const row = await prisma.member.findUnique({
        where: { id: MEMBER },
        select: { twoFactorEnabled: true, twoFactorMethod: true, factorsResetAt: true },
      });
      expect(row?.twoFactorEnabled).toBe(false);
      expect(row?.twoFactorMethod).toBeNull();
      expect(row?.factorsResetAt).toBeInstanceOf(Date);
      expect(
        await prisma.twoFactorRecoveryCode.count({ where: { memberId: MEMBER } }),
      ).toBe(0);
    });
  },
);
