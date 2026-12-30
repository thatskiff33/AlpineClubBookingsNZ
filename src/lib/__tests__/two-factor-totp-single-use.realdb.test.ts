/**
 * #5610 against real PostgreSQL: an authenticator code is accepted once
 * (INV-AUTH-014), including when two requests present the same code for the
 * same member at the same moment.
 *
 * `claimStoredTotpCode` reads the stored secret, matches the code to its time
 * step, then claims the step with one guarded `updateMany` (stored step null or
 * lower, secret unchanged). No advisory lock and no transaction. So:
 *
 * - two claims of one code race: a session of the case holds the member row,
 *   both claims read, match and queue on the row behind it (each wait matched to
 *   the backend it waits on), then the hold ends. PostgreSQL lets one update
 *   the row; the other re-checks the guard against the committed step, matches
 *   nothing and is refused. Exactly one is accepted and the step is set once.
 *   Without the step guard both would be accepted, so the case fails if it goes;
 * - a code accepted once is refused again, and the next step's code is not;
 * - an officer factor reset clears the step with the secret;
 * - failed attempts recorded at the same moment are each counted: queued on the
 *   row the same way, one short of the ceiling they all count and nothing is
 *   locked, and at the ceiling exactly one reports the lock, which is stored
 *   with the counter back at 0. A read-then-write count would lose some;
 * - a correct code queued on the row while another request writes the lock is
 *   refused, and the lock stays: the claim requires no lock in force.
 * - a correct recovery code is refused while a lock is stored, and accepted once
 *   it ends: its claim reads the lock through a relation filter on the member.
 *
 * Codes are generated for the frozen clock's step. Ordinary Vitest runs skip
 * the file; CI's `realdb-all` job runs it against the guarded loopback race
 * database.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createRaceMember } from "./support/member-merge-race";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, RACE_TRANSACTION_BUDGET, untilBlockedBy } from "./support/race-lock-waits";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The issuer label is metadata only; a fixed one keeps the identity cache off the race database. */
vi.mock("@/lib/club-identity-settings", () => ({
  getClubIdentitySync: () => ({ name: "Race Club", bookingsName: "Race Club - Bookings" }),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-5610-totp-";
const MEMBER = `${PREFIX}member`;
const ADMIN = `${PREFIX}admin`;
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: MEMBER, twoFactorRequired: true } }),
  updateSession: vi.fn(),
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimiters: { twoFactorVerify: {} }, applyRateLimit: async () => null }));
const STEP_MS = 30_000;
/** Fixed, so the codes are the same on every run of the frozen clock. */
const SECRET = OTPAuth.Secret.fromUTF8("single-use-authenticator-race-5610").base32;

const savedAuthSecret: { saved: boolean; value: string | undefined } = { saved: false, value: undefined };

let prisma: PrismaClient;
let twoFactor: typeof import("@/lib/two-factor");
let reset: typeof import("@/lib/officer-factor-reset");

const nowStep = () => Math.floor(Date.now() / STEP_MS);

function codeAt(stepOffset = 0): string {
  return OTPAuth.TOTP.generate({
    secret: OTPAuth.Secret.fromBase32(SECRET),
    timestamp: Date.now() + stepOffset * STEP_MS,
  });
}

function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => { open = resolve; });
  return { open, opened };
}

async function storedStep(): Promise<number | null> {
  const row = await prisma.member.findUniqueOrThrow({
    where: { id: MEMBER },
    select: { totpLastAcceptedStep: true },
  });
  return row.totpLastAcceptedStep;
}

(RUN ? describe : describe.skip)("an authenticator code is accepted once, against real PostgreSQL (#5610)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "#5610 authenticator single use");
    process.env.DATABASE_URL = url;
    savedAuthSecret.value = process.env.AUTH_SECRET;
    savedAuthSecret.saved = true;
    process.env.AUTH_SECRET ??= "totp-single-use-race-secret";

    ({ prisma } = await import("@/lib/prisma"));
    twoFactor = await import("@/lib/two-factor");
    reset = await import("@/lib/officer-factor-reset");

    await cleanup();
    await createRaceMember(prisma, ADMIN, { firstName: "Race", canLogin: true });
    await createRaceMember(prisma, MEMBER, {
      firstName: "Race",
      canLogin: true,
      twoFactorEnabled: true,
      twoFactorMethod: "TOTP",
      totpSecret: twoFactor.encryptTwoFactorSecret(SECRET),
    });
  }, 60_000);

  beforeEach(async () => {
    await prisma.member.update({
      where: { id: MEMBER },
      data: {
        twoFactorEnabled: true,
        twoFactorMethod: "TOTP",
        totpSecret: twoFactor.encryptTwoFactorSecret(SECRET),
        totpLastAcceptedStep: null,
        twoFactorFailedAttempts: 0,
        twoFactorLockedUntil: null,
        factorsResetAt: null,
      },
    });
  });

  afterAll(async () => {
    if (prisma) await cleanup();
    if (savedAuthSecret.saved) {
      if (savedAuthSecret.value === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = savedAuthSecret.value;
    }
  }, 60_000);

  async function cleanup() {
    const members = { startsWith: PREFIX };
    await prisma.auditLog
      .deleteMany({ where: { OR: [{ subjectMemberId: members }, { memberId: members }] } })
      .catch(() => undefined);
    await prisma.twoFactorRecoveryCode.deleteMany({ where: { memberId: members } }).catch(() => undefined);
    await prisma.member.deleteMany({ where: { id: members } }).catch(() => undefined);
  }

  /**
   * Hold the member row in a session of the case, start `writers`, wait until
   * every one of them is queued on the row (each wait matched to the backend it
   * waits on: the holder, or a writer already queued behind it), then let go.
   * So all of them pass any read first and meet at the write: the statement's
   * own guard or increment decides between them, not the order of their reads.
   * `inHolder` runs inside the holding transaction, so what it writes commits
   * only when the hold ends, after the writers have read.
   */
  async function queuedOnMemberRow<T>(
    writers: Array<() => Promise<T>>,
    inHolder?: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<T[]> {
    const release = gate();
    const holding = gate<number>();
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Member" WHERE "id" = ${MEMBER} FOR UPDATE`;
      await inHolder?.(tx);
      holding.open(await backendPid(tx));
      await release.opened;
    }, RACE_TRANSACTION_BUDGET);

    const holderPid = await holding.opened;
    let started: Promise<T>[] = [];
    try {
      started = writers.map((write) => write());
      let waiting: number[] = [];
      while (waiting.length < writers.length) {
        waiting = await untilBlockedBy(prisma, [holderPid, ...waiting], waiting.length + 1);
      }
    } finally {
      release.open();
    }
    await holder;
    return Promise.all(started);
  }

  it("accepts exactly one of two claims presenting one code at the same moment, and sets the step once", async () => {
    const code = codeAt();

    const accepted = await queuedOnMemberRow([
      () => twoFactor.claimStoredTotpCode(MEMBER, code),
      () => twoFactor.claimStoredTotpCode(MEMBER, code),
    ]);

    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect(await storedStep()).toBe(nowStep());
  });

  it("counts every one of the failures recorded at the same moment, one short of the ceiling", async () => {
    const failures = twoFactor.TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;

    const locks = await queuedOnMemberRow(
      Array.from({ length: failures }, () => () => twoFactor.recordTwoFactorFailure(MEMBER)),
    );

    expect(locks).toEqual(Array.from({ length: failures }, () => null));
    expect(await prisma.member.findUniqueOrThrow({
      where: { id: MEMBER },
      select: { twoFactorFailedAttempts: true, twoFactorLockedUntil: true },
    })).toEqual({ twoFactorFailedAttempts: failures, twoFactorLockedUntil: null });
  });

  it("locks the member when failures recorded at the same moment reach the ceiling, with the counter back at 0", async () => {
    const failures = twoFactor.TWO_FACTOR_MAX_FAILED_ATTEMPTS;

    const locks = await queuedOnMemberRow(
      Array.from({ length: failures }, () => () => twoFactor.recordTwoFactorFailure(MEMBER)),
    );

    // Exactly one failure took the count to the ceiling, and it reports the lock.
    const reported = locks.filter((lock): lock is Date => lock !== null);
    expect(reported).toHaveLength(1);
    const row = await prisma.member.findUniqueOrThrow({
      where: { id: MEMBER },
      select: { twoFactorFailedAttempts: true, twoFactorLockedUntil: true },
    });
    expect(row.twoFactorFailedAttempts).toBe(0);
    expect(row.twoFactorLockedUntil?.getTime()).toBe(reported[0]?.getTime());
    expect(row.twoFactorLockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses a correct code queued on the row while another request writes the lock, and the lock stays", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);

    const [accepted] = await queuedOnMemberRow(
      [() => twoFactor.claimStoredTotpCode(MEMBER, codeAt())],
      (tx) => tx.member.update({ where: { id: MEMBER }, data: { twoFactorLockedUntil: lockedUntil } }),
    );

    expect(accepted).toBe(false);
    expect(await prisma.member.findUniqueOrThrow({
      where: { id: MEMBER },
      select: { twoFactorLockedUntil: true, totpLastAcceptedStep: true },
    })).toEqual({ twoFactorLockedUntil: lockedUntil, totpLastAcceptedStep: null });
  });

  describe("once five failed tries are counted, a code is refused even before the lock is saved", () => {
    beforeEach(async () => {
      await prisma.member.update({
        where: { id: MEMBER },
        data: { twoFactorFailedAttempts: twoFactor.TWO_FACTOR_MAX_FAILED_ATTEMPTS },
      });
    });

    it("counts the refusal and lets the member sign in when the lock ends", async () => {
      const { POST } = await import("@/app/api/auth/2fa/verify/route");
      const { updateSession } = await import("@/lib/auth");
      const verify = () => POST(new NextRequest("http://localhost/api/auth/2fa/verify", {
        method: "POST",
        body: JSON.stringify({ method: "TOTP", code: codeAt() }),
      }));
      expect((await verify()).status).toBe(429);
      expect(updateSession).not.toHaveBeenCalled();
      expect(await storedStep()).toBeNull();
      const member = await prisma.member.findUniqueOrThrow({ where: { id: MEMBER } });
      expect(member.twoFactorFailedAttempts).toBe(0);
      const until = member.twoFactorLockedUntil;
      if (!until || until.getTime() <= Date.now()) throw new Error("Expected an active lock");

      const now = new Date();
      try {
        vi.setSystemTime(until);
        expect((await verify()).status).toBe(200);
        expect(updateSession).toHaveBeenCalledOnce();
        expect(await storedStep()).toBe(nowStep());
      } finally {
        vi.setSystemTime(now);
      }
    });

    it("leaves the emailed code unused", async () => {
      const { code } = await twoFactor.createTwoFactorEmailCode(MEMBER);
      await expect(twoFactor.verifyTwoFactorEmailCode(MEMBER, code)).resolves.toBe(false);
      expect(await prisma.twoFactorEmailCode.count({ where: { memberId: MEMBER, used: false } })).toBe(1);
    });

    it("leaves the recovery code unused", async () => {
      const code = "ABCD-EFGH-LOCK";
      const { id } = await prisma.twoFactorRecoveryCode.create({
        data: { memberId: MEMBER, codeHash: twoFactor.hashRecoveryCode(code) },
      });
      await expect(twoFactor.consumeRecoveryCode(MEMBER, code)).resolves.toBe(false);
      expect(await prisma.twoFactorRecoveryCode.findUniqueOrThrow({ where: { id } })).toMatchObject({ usedAt: null });
    });
  });

  it("refuses a correct recovery code while the member is locked out, and accepts it once the lock ends", async () => {
    // The recovery claim reads the member's lock through a relation filter in
    // its own update: this proves Prisma sends it and PostgreSQL applies it.
    const code = "ABCD-EFGH-5610";
    await prisma.twoFactorRecoveryCode.deleteMany({ where: { memberId: MEMBER } });
    await prisma.twoFactorRecoveryCode.create({
      data: { memberId: MEMBER, codeHash: twoFactor.hashRecoveryCode(code) },
    });
    await prisma.member.update({
      where: { id: MEMBER },
      data: { twoFactorLockedUntil: new Date(Date.now() + 15 * 60 * 1000) },
    });

    await expect(twoFactor.consumeRecoveryCode(MEMBER, code)).resolves.toBe(false);
    expect(await prisma.twoFactorRecoveryCode.count({ where: { memberId: MEMBER, usedAt: { not: null } } })).toBe(0);

    await prisma.member.update({ where: { id: MEMBER }, data: { twoFactorLockedUntil: null } });
    await expect(twoFactor.consumeRecoveryCode(MEMBER, code)).resolves.toBe(true);
  });

  it("refuses a code accepted once, then accepts the next step's code", async () => {
    const code = codeAt();
    await expect(twoFactor.claimStoredTotpCode(MEMBER, code)).resolves.toBe(true);
    await expect(twoFactor.claimStoredTotpCode(MEMBER, code)).resolves.toBe(false);
    expect(await storedStep()).toBe(nowStep());

    await expect(twoFactor.claimStoredTotpCode(MEMBER, codeAt(1))).resolves.toBe(true);
    expect(await storedStep()).toBe(nowStep() + 1);
    // The current step is now behind the recorded one.
    await expect(twoFactor.claimStoredTotpCode(MEMBER, codeAt())).resolves.toBe(false);
  });

  it("clears the step with the secret at an officer factor reset", async () => {
    await expect(twoFactor.claimStoredTotpCode(MEMBER, codeAt())).resolves.toBe(true);
    expect(await storedStep()).toBe(nowStep());

    const cleared = await reset.clearMemberSecondFactors({
      memberId: MEMBER,
      actor: { kind: "admin", memberId: ADMIN },
    });
    expect(cleared.ok).toBe(true);

    const row = await prisma.member.findUniqueOrThrow({
      where: { id: MEMBER },
      select: { totpSecret: true, totpLastAcceptedStep: true },
    });
    expect(row).toEqual({ totpSecret: null, totpLastAcceptedStep: null });
  });
});
