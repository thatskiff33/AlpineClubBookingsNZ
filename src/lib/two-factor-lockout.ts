/**
 * The two-factor failed-attempt count and lockout (#5610).
 *
 * Split out of `two-factor.ts`, which re-exports what callers use, so callers
 * and test doubles keep importing from `@/lib/two-factor`. A code is counted
 * before it is checked (`checkCodeAsCountedTry`, INV-AUTH-018); a failed
 * passkey, or a proof the member may not use, once it has failed
 * (`recordTwoFactorFailure`). Both add to one count: the fifth locks the
 * member for fifteen minutes with the counter back at 0, and a successful
 * proof clears both.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";

// test seam
export const TWO_FACTOR_MAX_FAILED_ATTEMPTS = 5;
const TWO_FACTOR_LOCKOUT_MS = 15 * 60 * 1000;

/** No lock in force at `at`: none stored, or one that has ended. */
function noLockInForceAt(at: Date) {
  return {
    OR: [{ twoFactorLockedUntil: null }, { twoFactorLockedUntil: { lte: at } }],
  } satisfies Prisma.MemberWhereInput;
}

export function getActiveTwoFactorLockout(member?: {
  twoFactorLockedUntil?: Date | null;
} | null) {
  if (
    member?.twoFactorLockedUntil instanceof Date &&
    member.twoFactorLockedUntil.getTime() > Date.now()
  ) {
    return member.twoFactorLockedUntil;
  }

  return null;
}

/** Type only. The private member means neither a literal nor a spread copy of a try compiles as one. */
declare class CountedTry {
  private constructor();
  private readonly counted: true;
  readonly memberId: string;
}

/**
 * One counted try at a member's two-factor code. Only `checkCodeAsCountedTry`
 * makes one, and every code check in `two-factor.ts` takes one first, so a
 * check whose try was not counted does not compile. Each is good for one check
 * (`spendCountedTry`, INV-AUTH-018).
 */
export type CountedTwoFactorTry = CountedTry;

/** Tries already used for a check, or whose `checkCodeAsCountedTry` has ended. */
const spentTries = new WeakSet<CountedTwoFactorTry>();

/**
 * Use `counted` for one code check and return its member. Every code check in
 * `two-factor.ts` calls this before it reads anything. A try already used, or
 * kept after its `checkCodeAsCountedTry` ended, is a coding mistake: it throws,
 * and no code is checked.
 */
export function spendCountedTry(counted: CountedTwoFactorTry): string {
  if (spentTries.has(counted)) throw new Error("A counted two-factor try is good for one code check");
  spentTries.add(counted);
  return counted.memberId;
}

type CountedTryResult<T> =
  | { ok: true; value: T }
  /** Refused, or checked and wrong. `lockedUntil` is the lock in force now, or null. */
  | { ok: false; lockedUntil: Date | null };

/**
 * Count one try at a two-factor code, then run `check` (INV-AUTH-018). The one
 * way to check a code: sign-in, the identity re-check and both enrolment
 * routes call it. `check` is async and answers `false` or `null` for a wrong
 * code; only `true` or an object is a match, so a branch that returns nothing,
 * or a string, does not compile. The try it is given is good for one code
 * check, made before `check` ends.
 *
 * At most five codes are checked before the member is locked: a try that finds
 * no room is refused and `check` never runs. The fifth try stores the lock
 * before its code is checked, so a right fifth code still succeeds, and the
 * success clears the lock.
 *
 * A match here clears nothing. The caller clears the count where it records
 * the success (`markTwoFactorSessionVerified`, `enrollTwoFactor`,
 * `proveSessionReauth`): an authenticator enrolment supplies its own secret,
 * so its code matching is not yet a proof. A `check` that throws has spent its
 * try; nothing is refunded.
 */
export async function checkCodeAsCountedTry<T extends true | object>(
  memberId: string,
  check: (counted: CountedTwoFactorTry) => Promise<T | false | null>,
): Promise<CountedTryResult<T>> {
  if (await claimTwoFactorTry(memberId)) {
    const counted = { memberId } as CountedTwoFactorTry;
    try {
      const value = await check(counted);
      if (value) return { ok: true, value };
    } finally {
      spentTries.add(counted);
    }
  }
  return { ok: false, lockedUntil: await storedTwoFactorLockout(memberId) };
}

/**
 * Take one try, or answer false when there is no room. Each step is one guarded
 * single-row update that also requires no lock in force. Each update carries its
 * own condition, and PostgreSQL decides it on the committed row; no advisory
 * lock and no transaction (INV-LOCK-001).
 *
 * - Fewer than four counted: add one.
 * - Exactly four: this is the fifth. The same write sets the lock and resets
 *   the count, so five tries are never counted with no lock beside them.
 * - Otherwise no room. A full count with no lock (`recordTwoFactorFailure`
 *   stopped between its two writes) becomes a lock here, so the member can try
 *   again when it ends. A lock in force is never extended.
 *
 * A success that clears the count between two of these steps can refuse this
 * try uncounted and with no lock; the member's next try is counted afresh.
 */
async function claimTwoFactorTry(memberId: string): Promise<boolean> {
  const now = new Date();
  const lock = {
    twoFactorFailedAttempts: 0,
    twoFactorLockedUntil: new Date(now.getTime() + TWO_FACTOR_LOCKOUT_MS),
  };
  const lastFreeCount = TWO_FACTOR_MAX_FAILED_ATTEMPTS - 1;

  const counted = await prisma.member.updateMany({
    where: { id: memberId, twoFactorFailedAttempts: { lt: lastFreeCount }, ...noLockInForceAt(now) },
    data: { twoFactorFailedAttempts: { increment: 1 } },
  });
  if (counted.count === 1) return true;

  const fifth = await prisma.member.updateMany({
    where: { id: memberId, twoFactorFailedAttempts: lastFreeCount, ...noLockInForceAt(now) },
    data: lock,
  });
  if (fifth.count === 1) return true;

  await prisma.member.updateMany({
    where: {
      id: memberId,
      twoFactorFailedAttempts: { gte: TWO_FACTOR_MAX_FAILED_ATTEMPTS },
      ...noLockInForceAt(now),
    },
    data: lock,
  });
  return false;
}

/** The lock in force on the member's row as stored now, or null. */
async function storedTwoFactorLockout(memberId: string): Promise<Date | null> {
  return getActiveTwoFactorLockout(
    await prisma.member.findUnique({ where: { id: memberId }, select: { twoFactorLockedUntil: true } }),
  );
}

/**
 * Count one failed two-factor attempt and, at the ceiling, lock the member for
 * `TWO_FACTOR_LOCKOUT_MS` with the counter back at 0. Returns the lock in
 * force once this failure is counted (set by it, or already there), or null.
 *
 * Every failure is counted: the count is a database-side increment returning
 * the new value, never read and written back here. Each step is one guarded
 * single-row write; no advisory lock and no transaction (INV-LOCK-001).
 *
 * - Below the ceiling nothing else is written: a failure while locked counts
 *   and leaves the lock as it was.
 * - At the ceiling, the counter is reset only beside a lock that ends no
 *   earlier than this call's own, so it is never reset with no lock:
 *   - no lock, or an earlier one: one write sets this call's lock and resets
 *     the counter, guarded on the count still being at the ceiling and on the
 *     stored lock still ending earlier, so a lock never moves backwards;
 *   - a later lock already stored: it is kept, and the counter reset beside it.
 *   Of two failures over the ceiling, the first resets the counter, so the
 *   second matches neither write and reports the lock in force.
 * - A successful proof (`clearTwoFactorLockout`) landing between the count and
 *   the lock has reset the counter, so no lock is set: as if it came just
 *   after. Failures counted after that are counted afresh.
 * - No such member: nothing to count, and null.
 */
export async function recordTwoFactorFailure(memberId: string): Promise<Date | null> {
  const [counted] = await prisma.member.updateManyAndReturn({
    where: { id: memberId },
    data: { twoFactorFailedAttempts: { increment: 1 } },
    select: { twoFactorFailedAttempts: true, twoFactorLockedUntil: true },
  });
  if (!counted) return null;
  if (counted.twoFactorFailedAttempts < TWO_FACTOR_MAX_FAILED_ATTEMPTS) {
    return getActiveTwoFactorLockout(counted);
  }

  const lockedUntil = new Date(Date.now() + TWO_FACTOR_LOCKOUT_MS);
  const atCeiling = { id: memberId, twoFactorFailedAttempts: { gte: TWO_FACTOR_MAX_FAILED_ATTEMPTS } };
  const locked = await prisma.member.updateMany({
    where: {
      ...atCeiling,
      OR: [{ twoFactorLockedUntil: null }, { twoFactorLockedUntil: { lt: lockedUntil } }],
    },
    data: { twoFactorFailedAttempts: 0, twoFactorLockedUntil: lockedUntil },
  });
  if (locked.count === 1) return lockedUntil;

  // A lock ending no earlier than this call's is already stored: keep it and
  // reset the counter beside it. Guarded on that lock, so a counter that rose
  // back to the ceiling after a successful proof cleared the lock is left for
  // the failure that took it there to lock.
  const [kept] = await prisma.member.updateManyAndReturn({
    where: { ...atCeiling, twoFactorLockedUntil: { gte: lockedUntil } },
    data: { twoFactorFailedAttempts: 0 },
    select: { twoFactorLockedUntil: true },
  });
  if (kept) return getActiveTwoFactorLockout(kept);

  // Neither matched: the counter was reset since this failure counted it, by
  // another failure that set the lock (report it) or by a successful proof (no
  // lock); or a later failure is about to lock. Report what is stored.
  return storedTwoFactorLockout(memberId);
}

export async function clearTwoFactorLockout(memberId: string) {
  await prisma.member.update({
    where: { id: memberId },
    data: {
      twoFactorFailedAttempts: 0,
      twoFactorLockedUntil: null,
    },
  });
}
