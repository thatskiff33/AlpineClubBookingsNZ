/**
 * Two-factor sign-in counts each try before it checks the code
 * (INV-AUTH-018), against real PostgreSQL and through the real routes.
 *
 * `checkCodeAsCountedTry` takes the try with one guarded update of the member
 * row, then runs the check. This suite drives it from every door that takes a
 * code: sign-in (`2fa/verify`), the identity re-check (`auth/reauth`) and both
 * enrolment routes. The code checks are the real ones, wrapped only to count
 * how often each starts:
 *
 * - tries sent together with a wrong code: exactly five codes are checked, the
 *   member is locked and the count is back at 0;
 * - the same with one right code among them: at most five checks start before
 *   the first success clears the count, which opens a fresh window;
 * - a right code is accepted on each of the five tries and leaves no lock;
 * - a refused try checks nothing, counts nothing and moves no lock.
 *
 * Ordinary Vitest runs skip the file; CI's real-PostgreSQL shards run it
 * against the guarded loopback race database.
 */
import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createRaceMember } from "./support/member-merge-race";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-counted-try-";
const MEMBER = `${PREFIX}member`;

/** What the wrapped exports saw since `resetSeen`. */
const seen = vi.hoisted(() => ({
  checks: 0,
  checksBeforeFirstClear: null as number | null,
  /** Thrown by the next code check, once. */
  failNextCheck: null as Error | null,
}));
const session = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));

vi.mock("@/lib/club-identity-settings", () => ({
  getClubIdentitySync: () => ({ name: "Race Club", bookingsName: "Race Club - Bookings" }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => session, updateSession: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimiters: { twoFactorVerify: {} }, applyRateLimit: async () => null }));
vi.mock("@/lib/session-guards", () => ({ requireActiveSessionUser: async () => null }));
vi.mock("@/lib/two-factor", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/two-factor");
  const check = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    seen.checks += 1;
    const failure = seen.failNextCheck;
    seen.failNextCheck = null;
    if (failure) throw failure;
    return run(...args);
  };
  const clear = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    seen.checksBeforeFirstClear ??= seen.checks;
    return run(...args);
  };
  return {
    ...actual,
    claimStoredTotpCode: check(actual.claimStoredTotpCode),
    verifyTwoFactorEmailCode: check(actual.verifyTwoFactorEmailCode),
    consumeRecoveryCode: check(actual.consumeRecoveryCode),
    verifyTotpEnrolmentCode: check(actual.verifyTotpEnrolmentCode),
    clearTwoFactorLockout: clear(actual.clearTwoFactorLockout),
    enrollTwoFactor: clear(actual.enrollTwoFactor),
  };
});

const MAX_TRIES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const ROUNDS = 20;
const STEP_MS = 30_000;
/** Fixed, so the codes are the same on every run of the frozen clock. */
const SECRET = OTPAuth.Secret.fromUTF8("counted-try-authenticator-race").base32;
const RECOVERY_CODE = "ABCD-EFGH-JKLM";

const savedAuthSecret: { saved: boolean; value: string | undefined } = { saved: false, value: undefined };

let prisma: PrismaClient;
let twoFactor: typeof import("@/lib/two-factor");

const codeAt = (stepOffset = 0) =>
  OTPAuth.TOTP.generate({ secret: OTPAuth.Secret.fromBase32(SECRET), timestamp: Date.now() + stepOffset * STEP_MS });

/** A six-digit code that is none of `right`. */
const wrongDigits = (...right: string[]) =>
  ["000000", "111111", "222222", "333333", "444444"].find((code) => !right.includes(code))!;

const wrongTotp = () => wrongDigits(codeAt(-1), codeAt(), codeAt(1));

type Codes = { right: string; wrong: string };
type Door = {
  /** Store what this door checks against, with the member in the state it needs. */
  arrange: () => Promise<Codes>;
  send: (code: string) => Promise<Response>;
};

function post(route: () => Promise<{ POST: (request: NextRequest) => Promise<Response> }>, path: string, body: unknown) {
  return route().then(({ POST }) =>
    POST(new NextRequest(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) })),
  );
}
const verify = (method: string) => (code: string) =>
  post(() => import("@/app/api/auth/2fa/verify/route"), "/api/auth/2fa/verify", { method, code });

/** The member's stored state, with no codes left from an earlier case. */
async function setMember(data: Record<string, unknown>) {
  await prisma.twoFactorEmailCode.deleteMany({ where: { memberId: MEMBER } });
  await prisma.twoFactorRecoveryCode.deleteMany({ where: { memberId: MEMBER } });
  await prisma.member.update({
    where: { id: MEMBER },
    data: { totpLastAcceptedStep: null, twoFactorFailedAttempts: 0, twoFactorLockedUntil: null, factorsResetAt: null, ...data },
  });
}
const enrolledWithApp = () =>
  setMember({ twoFactorEnabled: true, twoFactorMethod: "TOTP", totpSecret: twoFactor.encryptTwoFactorSecret(SECRET) });
const notEnrolled = () => setMember({ twoFactorEnabled: false, twoFactorMethod: null, totpSecret: null });

async function emailedCode(): Promise<Codes> {
  const { code } = await twoFactor.createTwoFactorEmailCode(MEMBER);
  return { right: code, wrong: wrongDigits(code) };
}

const DOORS = {
  "sign-in with an authenticator code": {
    arrange: async () => {
      await enrolledWithApp();
      return { right: codeAt(), wrong: wrongTotp() };
    },
    send: verify("TOTP"),
  },
  "sign-in with an emailed code": {
    arrange: async () => {
      await setMember({ twoFactorEnabled: true, twoFactorMethod: "EMAIL", totpSecret: null });
      return emailedCode();
    },
    send: verify("EMAIL"),
  },
  "sign-in with a recovery code": {
    arrange: async () => {
      await enrolledWithApp();
      await prisma.twoFactorRecoveryCode.create({
        data: { memberId: MEMBER, codeHash: twoFactor.hashRecoveryCode(RECOVERY_CODE) },
      });
      return { right: RECOVERY_CODE, wrong: "ZZZZ-ZZZZ-ZZZZ" };
    },
    send: verify("RECOVERY"),
  },
  "the identity re-check with an authenticator code": {
    arrange: async () => {
      await enrolledWithApp();
      return { right: codeAt(), wrong: wrongTotp() };
    },
    send: (code) => post(() => import("@/app/api/auth/reauth/route"), "/api/auth/reauth", { factor: "TOTP", code }),
  },
  "enrolment with an emailed code": {
    arrange: async () => {
      await notEnrolled();
      return emailedCode();
    },
    send: (code) =>
      post(() => import("@/app/api/auth/2fa/enroll/email/route"), "/api/auth/2fa/enroll/email", { code }),
  },
  "enrolment of an authenticator app": {
    arrange: async () => {
      await notEnrolled();
      return { right: codeAt(), wrong: wrongTotp() };
    },
    send: (code) =>
      post(() => import("@/app/api/auth/2fa/enroll/totp/route"), "/api/auth/2fa/enroll/totp", { secret: SECRET, code }),
  },
} satisfies Record<string, Door>;
type DoorName = keyof typeof DOORS;
const DOOR_NAMES = Object.keys(DOORS) as DoorName[];

function resetSeen() {
  seen.checks = 0;
  seen.checksBeforeFirstClear = null;
  seen.failNextCheck = null;
}

const lockState = () =>
  prisma.member.findUniqueOrThrow({
    where: { id: MEMBER },
    select: { twoFactorFailedAttempts: true, twoFactorLockedUntil: true },
  });
const setLockState = (twoFactorFailedAttempts: number, twoFactorLockedUntil: Date | null = null) =>
  prisma.member.update({ where: { id: MEMBER }, data: { twoFactorFailedAttempts, twoFactorLockedUntil } });
const lockFromNow = () => new Date(Date.now() + LOCKOUT_MS);

async function expectLockedAnswer(response: Response, lockedUntil: Date) {
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    error: "Too many invalid two-factor attempts",
    lockedUntil: lockedUntil.toISOString(),
  });
}

(RUN ? describe : describe.skip)("each two-factor try is counted before its code is checked, against real PostgreSQL", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "Two-factor counted try");
    process.env.DATABASE_URL = url;
    savedAuthSecret.value = process.env.AUTH_SECRET;
    savedAuthSecret.saved = true;
    process.env.AUTH_SECRET ??= "counted-try-race-secret";

    ({ prisma } = await import("@/lib/prisma"));
    twoFactor = await import("@/lib/two-factor");
    await cleanup();
    await createRaceMember(prisma, MEMBER, { firstName: "Race", canLogin: true });
  }, 60_000);

  beforeEach(() => {
    session.user = {
      id: MEMBER,
      twoFactorRequired: true,
      twoFactorVerified: false,
      sessionIssuedAt: Date.now(),
    };
    resetSeen();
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
    await prisma.member.deleteMany({ where: { id: members } }).catch(() => undefined);
  }

  describe.each(DOOR_NAMES)("%s", (name) => {
    const door: Door = DOORS[name];

    it.each([10, 40])("MUTATION: checks exactly five of %i wrong codes sent together, then locks", async (together) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { wrong } = await door.arrange();
        resetSeen();

        const responses = await Promise.all(Array.from({ length: together }, () => door.send(wrong)));

        expect(seen.checks).toBe(MAX_TRIES);
        // The first four checks may answer before the fifth try sets the lock.
        const statuses = responses.map(({ status }) => status);
        expect(statuses.every((status) => status === 400 || status === 429)).toBe(true);
        expect(statuses.filter((status) => status === 400).length).toBeLessThan(MAX_TRIES);
        expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockFromNow() });
      }
    });

    it.each([10, 40])("MUTATION: starts at most five checks before the first success, with one right code among %i", async (together) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { right, wrong } = await door.arrange();
        resetSeen();

        const responses = await Promise.all(
          Array.from({ length: together }, (_, index) => door.send(index === round % together ? right : wrong)),
        );

        expect(seen.checksBeforeFirstClear ?? seen.checks).toBeLessThanOrEqual(MAX_TRIES);
        expect(responses.filter(({ status }) => status === 200).length).toBe(seen.checksBeforeFirstClear === null ? 0 : 1);
        expect(responses.every(({ status }) => status < 500)).toBe(true);
      }
    });

    it.each([1, 2, 3, 4, 5])("accepts a right code on try %i, leaving no count and no lock", async (tryNumber) => {
      const { right } = await door.arrange();
      await setLockState(tryNumber - 1);

      expect((await door.send(right)).status).toBe(200);
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: null });
    });

    it("answers the fifth failed try with the lock message, and the four before it as a wrong code", async () => {
      const { wrong } = await door.arrange();
      for (let attempt = 1; attempt < MAX_TRIES; attempt += 1) {
        expect((await door.send(wrong)).status).toBe(400);
        expect(await lockState()).toEqual({ twoFactorFailedAttempts: attempt, twoFactorLockedUntil: null });
      }
      await expectLockedAnswer(await door.send(wrong), lockFromNow());
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockFromNow() });
    });

    it("spends one try when the check throws, and refunds nothing", async () => {
      const { right } = await door.arrange();
      seen.failNextCheck = new Error("the check stopped");
      await expect(door.send(right)).rejects.toThrow("the check stopped");
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 1, twoFactorLockedUntil: null });
      // The next try still works.
      expect((await door.send(right)).status).toBe(200);
    });

    it("MUTATION: turns a full count with no lock into a lock without checking the code, which works once the lock ends", async () => {
      const { right } = await door.arrange();
      await setLockState(MAX_TRIES);

      await expectLockedAnswer(await door.send(right), lockFromNow());
      expect(seen.checks).toBe(0);
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockFromNow() });
      expect(await prisma.twoFactorEmailCode.count({ where: { memberId: MEMBER, used: true } })).toBe(0);
      expect(await prisma.twoFactorRecoveryCode.count({ where: { memberId: MEMBER, usedAt: { not: null } } })).toBe(0);

      // Moves only the stored time, so the codes keep the clock they were made for.
      await setLockState(0, new Date(Date.now()));
      expect((await door.send(right)).status).toBe(200);
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: null });
    });
  });

  it("MUTATION: shares one count with failures recorded at the same moment: five at most, then a lock", async () => {
    const door: Door = DOORS["sign-in with an authenticator code"];
    const recorded = 2;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { wrong } = await door.arrange();
      resetSeen();

      await Promise.all([
        ...Array.from({ length: 10 }, () => door.send(wrong)),
        ...Array.from({ length: recorded }, () => twoFactor.recordTwoFactorFailure(MEMBER)),
      ]);

      // The recorded failures can take at most their own number of the five.
      expect(seen.checks).toBeGreaterThanOrEqual(MAX_TRIES - recorded);
      expect(seen.checks).toBeLessThanOrEqual(MAX_TRIES);
      const stored = await lockState();
      expect(stored.twoFactorLockedUntil).toEqual(lockFromNow());
      // A failure recorded beside the lock may count toward the next window; a full count never stays.
      expect(stored.twoFactorFailedAttempts).toBeLessThan(MAX_TRIES);
    }
  });

  describe("a try refused while a lock is in force", () => {
    it("MUTATION: checks nothing, counts nothing and leaves the lock where it was", async () => {
      await enrolledWithApp();
      const lockedUntil = new Date(Date.now() + 60_000);
      // Below, at and above the last free try: each branch keeps to the lock.
      for (const counted of [2, MAX_TRIES - 1, MAX_TRIES]) {
        await setLockState(counted, lockedUntil);
        const check = vi.fn(() => true);

        expect(await twoFactor.checkCodeAsCountedTry(MEMBER, check)).toEqual({ ok: false, lockedUntil });
        expect(check).not.toHaveBeenCalled();
        expect(await lockState()).toEqual({ twoFactorFailedAttempts: counted, twoFactorLockedUntil: lockedUntil });
      }
    });

    it("leaves the count and lock alone when a check succeeds: only a recorded success clears them", async () => {
      await enrolledWithApp();
      await setLockState(MAX_TRIES - 1);

      expect(await twoFactor.checkCodeAsCountedTry(MEMBER, () => true)).toEqual({ ok: true, value: true });
      expect(await lockState()).toEqual({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockFromNow() });
    });

    it("refuses a member that does not exist without checking", async () => {
      const check = vi.fn(() => true);
      expect(await twoFactor.checkCodeAsCountedTry(`${PREFIX}nobody`, check)).toEqual({ ok: false, lockedUntil: null });
      expect(check).not.toHaveBeenCalled();
    });
  });
});
