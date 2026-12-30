/**
 * An authenticator code is accepted once (#5610, INV-AUTH-014).
 *
 * Drives the real claim (`claimStoredTotpCode`), its two callers (sign-in's
 * verify route and the identity re-check) and enrolment against one fake
 * member row whose guarded update is answered by the shared `where` evaluator
 * (docs/TESTING.md, "A fake store applies `where` through one evaluator"), so
 * the claim's guard is evaluated, not assumed. Codes are generated for the
 * frozen clock's time step and the steps either side.
 *
 * A refused reuse spends a try as a wrong code does, so the counting is here
 * too: a try is counted before its code is checked (INV-AUTH-018), every failed attempt is counted, and
 * the lock at the ceiling never moves backwards (the store applies an
 * `{ increment }` within the statement, as PostgreSQL does).
 *
 * Two requests presenting one code, and failures recorded together, are proved
 * against real PostgreSQL in `two-factor-totp-single-use.realdb.test.ts`.
 */
import { NextRequest, NextResponse } from "next/server";
import * as OTPAuth from "otpauth";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { countedTry } from "./support/counted-two-factor-try";
import { matchesWhere } from "./support/prisma-where";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/club-identity-settings", () => ({
  getClubIdentitySync: () => ({ name: "Test Club", bookingsName: "Test Club - Bookings" }),
}));

type MemberRow = {
  id: string;
  totpSecret: string | null;
  totpLastAcceptedStep: number | null;
  twoFactorEnabled: boolean;
  twoFactorMethod: "TOTP" | "EMAIL" | null;
  twoFactorFailedAttempts: number;
  twoFactorLockedUntil: Date | null;
  factorsResetAt: Date | null;
};

/** The one member row, and a hook that runs once just after the next read of it. */
const store = vi.hoisted(() => ({
  row: null as unknown as MemberRow,
  afterRead: null as null | ((row: MemberRow) => void),
  /** Runs once just after the next `updateManyAndReturn` applies, as a concurrent writer landing then. */
  afterReturningWrite: null as null | ((row: MemberRow) => void),
  /** Runs once just after the next `updateMany` is evaluated, matched or not. */
  afterGuardedWrite: null as null | ((row: MemberRow) => void),
}));

const mockPrisma = vi.hoisted(() => {
  // The delegates the suite asserts on are typed; the rest only need to exist.
  const db: Record<string, unknown> & {
    member: Record<string, ReturnType<typeof vi.fn>>;
    sessionReauthChallenge: Record<"deleteMany" | "create", ReturnType<typeof vi.fn>>;
  } = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(
      async (operations: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>)) =>
        typeof operations === "function" ? operations(db) : Promise.all(operations),
    ),
    auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    integrationCredential: { count: vi.fn().mockResolvedValue(0) },
    twoFactorRecoveryCode: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 10 }),
      count: vi.fn().mockResolvedValue(0),
    },
    twoFactorEmailCode: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    sessionReauthChallenge: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({ id: "challenge-1" }),
    },
    webAuthnCredential: { findFirst: vi.fn().mockResolvedValue(null) },
    member: {
      count: vi.fn().mockResolvedValue(0),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
    },
  };
  return db;
});

const routeMocks = vi.hoisted(() => ({
  requireTwoFactorApiSession: vi.fn(),
  markTwoFactorSessionVerified: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockReturnValue(null),
  rateLimiters: { twoFactorVerify: { id: "two-factor-verify" } },
}));
vi.mock("@/lib/two-factor-api", () => ({
  requireTwoFactorApiSession: routeMocks.requireTwoFactorApiSession,
  markTwoFactorSessionVerified: routeMocks.markTwoFactorSessionVerified,
  passwordChangeRequiredResponse: vi.fn(() =>
    NextResponse.json({ error: "Password change required" }, { status: 403 }),
  ),
  refusedTwoFactorCodeResponse: (lockedUntil: Date | null) =>
    lockedUntil
      ? NextResponse.json(
          { error: "Too many invalid two-factor attempts", lockedUntil: lockedUntil.toISOString() },
          { status: 429 },
        )
      : NextResponse.json({ error: "Invalid code" }, { status: 400 }),
  // As two-factor-routes.test.ts stands it in: 429 with the lock while one is in force.
  twoFactorLockoutResponse: vi.fn((member: { twoFactorLockedUntil?: Date | null }) =>
    member.twoFactorLockedUntil && member.twoFactorLockedUntil.getTime() > Date.now()
      ? NextResponse.json(
          { error: "Too many invalid two-factor attempts", lockedUntil: member.twoFactorLockedUntil.toISOString() },
          { status: 429 },
        )
      : null,
  ),
}));
vi.mock("@/lib/login-throttle", () => ({
  claimPasswordAttempt: vi.fn().mockResolvedValue({ allowed: true }),
  clearPasswordAttempts: vi.fn(),
}));
vi.mock("@/lib/password-rehash", () => ({ upgradePasswordHashAfterProof: vi.fn() }));

import { POST as verifyCode } from "@/app/api/auth/2fa/verify/route";
import { proveSessionReauth, type ReauthMember } from "@/lib/session-reauth";
import {
  checkCodeAsCountedTry,
  claimStoredTotpCode,
  clearTwoFactorLockout,
  encryptTwoFactorSecret,
  enrollTwoFactor,
  recordTwoFactorFailure,
  TWO_FACTOR_MAX_FAILED_ATTEMPTS,
  verifyTotpEnrolmentCode,
} from "@/lib/two-factor";

const MEMBER_ID = "member-5610";
const STEP_MS = 30_000;
/** Fixed, so the codes are the same on every run of the frozen clock. */
const SECRET = OTPAuth.Secret.fromUTF8("single-use-authenticator-a-5610").base32;
const OTHER_SECRET = OTPAuth.Secret.fromUTF8("single-use-authenticator-b-5610").base32;

/** The time step the frozen clock is in. */
const nowStep = () => Math.floor(Date.now() / STEP_MS);

/** The code an authenticator shows `stepOffset` steps from now. */
function codeAt(secret: string, stepOffset = 0): string {
  return OTPAuth.TOTP.generate({
    secret: OTPAuth.Secret.fromBase32(secret),
    timestamp: Date.now() + stepOffset * STEP_MS,
  });
}

/** A Prisma `data` payload: plain values, or `{ increment }` on a number. */
type WriteData = Record<string, unknown>;

/**
 * Apply a write as PostgreSQL would within one statement: an `{ increment }`
 * adds to the value the row holds at that moment, never to one read earlier.
 */
function applyWrite(row: MemberRow, data: WriteData) {
  const target = row as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(data)) {
    if (value !== null && typeof value === "object" && !(value instanceof Date) && "increment" in value) {
      target[key] = (target[key] as number) + (value as { increment: number }).increment;
    } else {
      target[key] = value;
    }
  }
}

/** The enrolment proof for `code`, which must match (the parameter takes no null). */
function proofFor(secret: string, code: string) {
  const proof = verifyTotpEnrolmentCode(countedTry(MEMBER_ID), secret, code);
  if (!proof) throw new Error("the enrolment code did not verify");
  return proof;
}

function storedRow(overrides: Partial<MemberRow> = {}): MemberRow {
  return {
    id: MEMBER_ID,
    totpSecret: encryptTwoFactorSecret(SECRET),
    totpLastAcceptedStep: null,
    twoFactorEnabled: true,
    twoFactorMethod: "TOTP",
    twoFactorFailedAttempts: 0,
    twoFactorLockedUntil: null,
    factorsResetAt: null,
    ...overrides,
  };
}

function verifyRequest(code: string) {
  return new NextRequest("http://localhost/api/auth/2fa/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "TOTP", code }),
  });
}

async function signIn(code: string) {
  const response = await verifyCode(verifyRequest(code));
  return { status: response.status, body: (await response.json()) as unknown };
}

function reauthMember(): ReauthMember {
  return {
    id: MEMBER_ID,
    email: "member-5610@example.test",
    passwordHash: "not-a-real-hash",
    active: true,
    twoFactorEnabled: true,
    twoFactorMethod: "TOTP",
    totpSecret: store.row.totpSecret,
    twoFactorFailedAttempts: store.row.twoFactorFailedAttempts,
    twoFactorLockedUntil: store.row.twoFactorLockedUntil,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_SECRET", "test-auth-secret-for-totp-single-use");
  store.row = storedRow();
  store.afterRead = null;
  store.afterReturningWrite = null;
  store.afterGuardedWrite = null;

  mockPrisma.member.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    if (where.id !== store.row.id) return null;
    const snapshot = { ...store.row };
    const hook = store.afterRead;
    store.afterRead = null;
    hook?.(store.row);
    return snapshot;
  });
  mockPrisma.member.update.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: WriteData }) => {
      if (where.id !== store.row.id) throw new Error("no such member");
      applyWrite(store.row, data);
      return { ...store.row };
    },
  );
  mockPrisma.member.updateManyAndReturn.mockImplementation(
    async ({ where, data }: { where: Record<string, unknown>; data: WriteData }) => {
      if (!matchesWhere(store.row as unknown as Record<string, unknown>, where)) return [];
      applyWrite(store.row, data);
      const written = { ...store.row };
      const hook = store.afterReturningWrite;
      store.afterReturningWrite = null;
      hook?.(store.row);
      return [written];
    },
  );
  mockPrisma.member.updateMany.mockImplementation(
    async ({ where, data }: { where: Record<string, unknown>; data: WriteData }) => {
      const matched = matchesWhere(store.row as unknown as Record<string, unknown>, where);
      if (matched) applyWrite(store.row, data);
      const hook = store.afterGuardedWrite;
      store.afterGuardedWrite = null;
      hook?.(store.row);
      return { count: matched ? 1 : 0 };
    },
  );
  // As the real one does when it records the success.
  routeMocks.markTwoFactorSessionVerified.mockImplementation(() => clearTwoFactorLockout(MEMBER_ID));
  routeMocks.requireTwoFactorApiSession.mockImplementation(async () => ({
    ok: true,
    session: { user: { id: MEMBER_ID, twoFactorRequired: true, twoFactorVerified: false } },
    member: { ...store.row, forcePasswordChange: false },
  }));
});

describe("the codes this suite generates", () => {
  it("differ between the current step and the steps either side, so no case passes on a collision", () => {
    const codes = [-1, 0, 1].map((offset) => codeAt(SECRET, offset));
    expect(new Set(codes).size).toBe(3);
    expect(codeAt(OTHER_SECRET)).not.toBe(codeAt(SECRET));
  });
});

describe("claimStoredTotpCode: an authenticator code is accepted once (#5610)", () => {
  it("MUTATION: accepts a code once and records its step; the same code again is refused", async () => {
    const code = codeAt(SECRET);

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), code)).resolves.toBe(true);
    expect(store.row.totpLastAcceptedStep).toBe(nowStep());

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), code)).resolves.toBe(false);
    expect(store.row.totpLastAcceptedStep).toBe(nowStep());
  });

  it("MUTATION: refuses a code for an earlier step than the one recorded, though it is inside the window", async () => {
    store.row.totpLastAcceptedStep = nowStep();

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET, -1))).resolves.toBe(false);
    expect(store.row.totpLastAcceptedStep).toBe(nowStep());
  });

  it("accepts the next step's code after the current one was used, and records that step", async () => {
    store.row.totpLastAcceptedStep = nowStep();

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET, 1))).resolves.toBe(true);
    expect(store.row.totpLastAcceptedStep).toBe(nowStep() + 1);
    // And having accepted a step ahead, the current step's code is now behind it.
    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET))).resolves.toBe(false);
  });

  it("MUTATION: refuses a step another request claimed between this one's read and its claim", async () => {
    // The concurrent winner lands after the read: the guard, not the read, decides.
    store.afterRead = (row) => {
      row.totpLastAcceptedStep = nowStep();
    };

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET))).resolves.toBe(false);
    expect(mockPrisma.member.updateMany).toHaveBeenCalledOnce();
    expect(store.row.totpLastAcceptedStep).toBe(nowStep());
  });

  it("MUTATION: does not claim against a secret cleared or replaced since the read", async () => {
    store.afterRead = (row) => {
      row.totpSecret = encryptTwoFactorSecret(OTHER_SECRET);
    };

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET))).resolves.toBe(false);
    expect(store.row.totpLastAcceptedStep).toBeNull();
  });

  it("refuses a wrong code, a malformed one and a member with no authenticator before any write", async () => {
    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(OTHER_SECRET))).resolves.toBe(false);
    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), "123")).resolves.toBe(false);
    store.row.totpSecret = null;
    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET))).resolves.toBe(false);
    expect(mockPrisma.member.updateMany).not.toHaveBeenCalled();
    expect(store.row.totpLastAcceptedStep).toBeNull();
  });
});

describe("sign-in refuses a used authenticator code as a wrong one (#5610)", () => {
  it("answers the reuse with the wrong-code answer, spending a try the same way", async () => {
    const code = codeAt(SECRET);
    expect(await signIn(code)).toEqual({ status: 200, body: { ok: true } });
    expect(routeMocks.markTwoFactorSessionVerified).toHaveBeenCalledExactlyOnceWith("TOTP");

    const reused = await signIn(code);
    expect(store.row.twoFactorFailedAttempts).toBe(1);
    const wrong = await signIn(codeAt(OTHER_SECRET));
    expect(store.row.twoFactorFailedAttempts).toBe(2);

    expect(wrong).toEqual({ status: 400, body: { error: "Invalid code" } });
    expect(reused).toEqual(wrong);
    expect(routeMocks.markTwoFactorSessionVerified).toHaveBeenCalledOnce();
  });
});

describe("re-confirming identity refuses a used authenticator code as a wrong one (#5610)", () => {
  it("answers the reuse with the wrong-code answer, spending a try the same way", async () => {
    const code = codeAt(SECRET);
    const first = await proveSessionReauth({ member: reauthMember(), factor: "TOTP", code });
    expect(first.ok).toBe(true);

    const reused = await proveSessionReauth({ member: reauthMember(), factor: "TOTP", code });
    expect(store.row.twoFactorFailedAttempts).toBe(1);
    const wrong = await proveSessionReauth({
      member: reauthMember(),
      factor: "TOTP",
      code: codeAt(OTHER_SECRET),
    });
    expect(store.row.twoFactorFailedAttempts).toBe(2);

    expect(wrong).toEqual({ ok: false, status: 400, error: "That didn't match. Try again." });
    expect(reused).toEqual(wrong);
    expect(mockPrisma.sessionReauthChallenge.create).toHaveBeenCalledOnce();
  });

  it("refuses a code already used to sign in: one acceptance across both doors", async () => {
    const code = codeAt(SECRET);
    expect((await signIn(code)).status).toBe(200);

    const result = await proveSessionReauth({ member: reauthMember(), factor: "TOTP", code });
    expect(result).toEqual({ ok: false, status: 400, error: "That didn't match. Try again." });
    expect(mockPrisma.sessionReauthChallenge.create).not.toHaveBeenCalled();
  });
});

describe("enrolment saves the enrolling code's step with the secret (#5610)", () => {
  it("matches an enrolment code to its step, or to nothing", () => {
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, codeAt(SECRET))).toEqual({ secret: SECRET, step: nowStep() });
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, codeAt(SECRET, 1))?.step).toBe(nowStep() + 1);
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, codeAt(SECRET, -1))?.step).toBe(nowStep() - 1);
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, codeAt(SECRET, 2))).toBeNull();
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, codeAt(OTHER_SECRET))).toBeNull();
    expect(verifyTotpEnrolmentCode(countedTry(MEMBER_ID), SECRET, "123")).toBeNull();
  });

  it("MUTATION: the code used to enrol cannot then sign in; the next step's code can", async () => {
    store.row = storedRow({ totpSecret: null, twoFactorEnabled: false, twoFactorMethod: null });
    const code = codeAt(SECRET);
    const authenticator = proofFor(SECRET, code);

    await enrollTwoFactor({
      memberId: MEMBER_ID,
      method: "TOTP",
      authenticator,
      actor: { kind: "member", memberId: MEMBER_ID },
    });
    expect(store.row.totpSecret).not.toBeNull();
    expect(store.row.totpLastAcceptedStep).toBe(nowStep());

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), code)).resolves.toBe(false);
    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), codeAt(SECRET, 1))).resolves.toBe(true);
  });

  it("a new authenticator replaces the old one's step, even with a lower one", async () => {
    // The old authenticator last accepted a code one step ahead.
    store.row.totpLastAcceptedStep = nowStep() + 1;

    await enrollTwoFactor({
      memberId: MEMBER_ID,
      method: "TOTP",
      authenticator: proofFor(OTHER_SECRET, codeAt(OTHER_SECRET)),
      actor: { kind: "member", memberId: MEMBER_ID },
    });

    expect(store.row.totpLastAcceptedStep).toBe(nowStep());
  });

  it("an email enrolment clears the authenticator and its step", async () => {
    store.row.totpLastAcceptedStep = nowStep();

    await enrollTwoFactor({
      memberId: MEMBER_ID,
      method: "EMAIL",
      actor: { kind: "member", memberId: MEMBER_ID },
    });

    expect(store.row).toMatchObject({ twoFactorMethod: "EMAIL", totpSecret: null, totpLastAcceptedStep: null });
  });
});

describe("recordTwoFactorFailure: failed attempts recorded at the same moment are each counted (#5610)", () => {
  const LOCKOUT_MS = 15 * 60 * 1000;
  const lockAt = (ms: number) => new Date(Date.now() + ms);

  it("counts each failure, then locks at the ceiling with the counter back at 0", async () => {
    for (let attempt = 1; attempt < TWO_FACTOR_MAX_FAILED_ATTEMPTS; attempt += 1) {
      await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toBeNull();
      expect(store.row.twoFactorFailedAttempts).toBe(attempt);
    }
    expect(store.row.twoFactorLockedUntil).toBeNull();

    await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toEqual(lockAt(LOCKOUT_MS));
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockAt(LOCKOUT_MS) });
  });

  it("MUTATION: counts every one of several failures recorded together", async () => {
    const results = await Promise.all([1, 2, 3].map(() => recordTwoFactorFailure(MEMBER_ID)));

    expect(results).toEqual([null, null, null]);
    expect(store.row.twoFactorFailedAttempts).toBe(3);
  });

  it("MUTATION: two failures both over the ceiling set one lock, leave the counter at 0, and both report it", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;

    const results = await Promise.all([recordTwoFactorFailure(MEMBER_ID), recordTwoFactorFailure(MEMBER_ID)]);

    expect(results).toEqual([lockAt(LOCKOUT_MS), lockAt(LOCKOUT_MS)]);
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockAt(LOCKOUT_MS) });
  });

  it("MUTATION: a failure recorded while the member is locked counts, leaves the lock as it was, and reports it", async () => {
    store.row.twoFactorLockedUntil = lockAt(10 * 60 * 1000);

    await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toEqual(lockAt(10 * 60 * 1000));
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 1, twoFactorLockedUntil: lockAt(10 * 60 * 1000) });
  });

  it("MUTATION: never moves a stored later lock backwards, and still resets the counter beside it", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;
    store.row.twoFactorLockedUntil = lockAt(30 * 60 * 1000);

    await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toEqual(lockAt(30 * 60 * 1000));
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockAt(30 * 60 * 1000) });
  });

  it("sets no lock when a successful proof resets the counter between the count and the lock", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;
    store.afterReturningWrite = (row) => {
      row.twoFactorFailedAttempts = 0;
      row.twoFactorLockedUntil = null;
    };

    await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toBeNull();
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: null });
  });

  it("counts nothing and returns null for a member that does not exist", async () => {
    await expect(recordTwoFactorFailure("no-such-member")).resolves.toBeNull();
    expect(mockPrisma.member.updateMany).not.toHaveBeenCalled();
    expect(store.row.twoFactorFailedAttempts).toBe(0);
  });

  it("a successful proof clears the count and the lock", async () => {
    store.row.twoFactorFailedAttempts = 3;
    store.row.twoFactorLockedUntil = lockAt(LOCKOUT_MS);

    await clearTwoFactorLockout(MEMBER_ID);
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: null });
  });
});

describe("a try is counted before its code is checked (INV-AUTH-018)", () => {
  const LOCKOUT_MS = 15 * 60 * 1000;
  const lockAt = (ms: number) => new Date(Date.now() + ms);
  /** The count and lock the row held when the check ran. */
  const stateAtCheck = async () => ({
    count: store.row.twoFactorFailedAttempts,
    lockedUntil: store.row.twoFactorLockedUntil,
  });

  it.each([
    [0, { count: 1, lockedUntil: null }],
    [TWO_FACTOR_MAX_FAILED_ATTEMPTS - 2, { count: TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1, lockedUntil: null }],
    [TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1, { count: 0, lockedUntil: lockAt(LOCKOUT_MS) }],
  ])("MUTATION: with %i counted, the try is stored before the check runs", async (counted, expected) => {
    store.row.twoFactorFailedAttempts = counted;

    const tried = await checkCodeAsCountedTry(MEMBER_ID, stateAtCheck);

    expect(tried).toEqual({ ok: true, value: expected });
  });

  it("reports the lock beside a failed fifth try, and none beside an earlier one", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 2;
    await expect(checkCodeAsCountedTry(MEMBER_ID, async () => false)).resolves.toEqual({ ok: false, lockedUntil: null });
    await expect(checkCodeAsCountedTry(MEMBER_ID, async () => null)).resolves.toEqual({ ok: false, lockedUntil: lockAt(LOCKOUT_MS) });
  });

  it("MUTATION: a check that answers nothing is not a match", async () => {
    const answersNothing = (async () => undefined) as unknown as () => Promise<null>;
    await expect(checkCodeAsCountedTry(MEMBER_ID, answersNothing)).resolves.toEqual({ ok: false, lockedUntil: null });
  });

  it("MUTATION: a try made while a lock is in force runs no check and moves neither count nor lock", async () => {
    store.row.twoFactorLockedUntil = lockAt(60_000);
    const check = vi.fn(async () => true as const);

    for (const counted of [0, TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1, TWO_FACTOR_MAX_FAILED_ATTEMPTS]) {
      store.row.twoFactorFailedAttempts = counted;
      await expect(checkCodeAsCountedTry(MEMBER_ID, check)).resolves.toEqual({ ok: false, lockedUntil: lockAt(60_000) });
      expect(store.row).toMatchObject({ twoFactorFailedAttempts: counted, twoFactorLockedUntil: lockAt(60_000) });
    }
    expect(check).not.toHaveBeenCalled();
  });

  it("starts a fresh window once the lock has ended", async () => {
    store.row.twoFactorLockedUntil = new Date(Date.now() - 1);
    expect(await signIn(codeAt(SECRET))).toEqual({ status: 200, body: { ok: true } });
  });

  it("sign-in answers a correct code refused for a lock written since its check as a locked member, and the lock stays", async () => {
    const lockedUntil = lockAt(LOCKOUT_MS);
    // Another request locks the member after this request's lockout check read
    // the row, and before its try.
    routeMocks.requireTwoFactorApiSession.mockImplementationOnce(async () => {
      const member = { ...store.row, forcePasswordChange: false };
      store.row.twoFactorLockedUntil = lockedUntil;
      return { ok: true, session: { user: { id: MEMBER_ID, twoFactorRequired: true, twoFactorVerified: false } }, member };
    });

    const answer = await signIn(codeAt(SECRET));

    expect(answer).toEqual({
      status: 429,
      body: { error: "Too many invalid two-factor attempts", lockedUntil: lockedUntil.toISOString() },
    });
    expect(store.row).toMatchObject({ twoFactorLockedUntil: lockedUntil, totpLastAcceptedStep: null });
    expect(routeMocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it("re-confirming identity answers the same case as a locked member, and the lock stays", async () => {
    const lockedUntil = lockAt(LOCKOUT_MS);
    const member = reauthMember();
    store.row.twoFactorLockedUntil = lockedUntil;

    const result = await proveSessionReauth({ member, factor: "TOTP", code: codeAt(SECRET) });

    expect(result).toEqual({
      ok: false,
      status: 429,
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    });
    expect(store.row).toMatchObject({ twoFactorLockedUntil: lockedUntil, totpLastAcceptedStep: null });
    expect(mockPrisma.sessionReauthChallenge.create).not.toHaveBeenCalled();
  });

  it("a success at the identity re-check clears the count its try added", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;
    const result = await proveSessionReauth({ member: reauthMember(), factor: "TOTP", code: codeAt(SECRET) });
    expect(result.ok).toBe(true);
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: null });
  });
});

describe("the counter is reset only beside a lock (#5610)", () => {
  it("MUTATION: a failure whose lock write lost to a successful proof does not wipe five failures counted since", async () => {
    store.row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;
    // This failure takes the count to the ceiling; then a successful proof
    // clears count and lock, so its lock write matches nothing; then five more
    // failures are counted before its next statement runs.
    store.afterReturningWrite = (row) => {
      row.twoFactorFailedAttempts = 0;
      row.twoFactorLockedUntil = null;
    };
    store.afterGuardedWrite = (row) => {
      row.twoFactorFailedAttempts = TWO_FACTOR_MAX_FAILED_ATTEMPTS;
    };

    await expect(recordTwoFactorFailure(MEMBER_ID)).resolves.toBeNull();
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: TWO_FACTOR_MAX_FAILED_ATTEMPTS, twoFactorLockedUntil: null });

    // The fifth of those failures then completes its own statements (one more
    // increment stands in for them) and locks the member.
    const lockedUntil = await recordTwoFactorFailure(MEMBER_ID);
    expect(lockedUntil).toBeInstanceOf(Date);
    expect(store.row).toMatchObject({ twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockedUntil });
  });
});

describe("a used step does not hide a fresh one during matching (#5610)", () => {
  // Found by an offline search: at the frozen clock's step this secret shows
  // the same code one step before and one step after (asserted below).
  const COLLIDING = OTPAuth.Secret.fromUTF8("collision-5610-1558974").base32;

  it("MUTATION: accepts a code that matches both a used step and a fresh one, for the fresh step", async () => {
    const code = codeAt(COLLIDING, -1);
    expect(codeAt(COLLIDING, 1)).toBe(code);
    expect(codeAt(COLLIDING)).not.toBe(code);
    store.row = storedRow({ totpSecret: encryptTwoFactorSecret(COLLIDING), totpLastAcceptedStep: nowStep() - 1 });

    await expect(claimStoredTotpCode(countedTry(MEMBER_ID), code)).resolves.toBe(true);
    expect(store.row.totpLastAcceptedStep).toBe(nowStep() + 1);
  });
});

describe("re-enrolling the same authenticator never moves its step backwards (#5610)", () => {
  it("MUTATION: keeps the greater step when the secret enrolled is the one stored", async () => {
    store.row.totpLastAcceptedStep = nowStep() + 1;

    await enrollTwoFactor({
      memberId: MEMBER_ID,
      method: "TOTP",
      authenticator: proofFor(SECRET, codeAt(SECRET)),
      actor: { kind: "member", memberId: MEMBER_ID },
    });

    expect(store.row.totpLastAcceptedStep).toBe(nowStep() + 1);
  });

  it("takes the enrolling code's step when it is ahead of the stored one for the same secret", async () => {
    store.row.totpLastAcceptedStep = nowStep() - 1;

    await enrollTwoFactor({
      memberId: MEMBER_ID,
      method: "TOTP",
      authenticator: proofFor(SECRET, codeAt(SECRET)),
      actor: { kind: "member", memberId: MEMBER_ID },
    });

    expect(store.row.totpLastAcceptedStep).toBe(nowStep());
  });
});
