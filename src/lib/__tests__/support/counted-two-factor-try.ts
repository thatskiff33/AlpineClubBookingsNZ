import type { CountedTwoFactorTry } from "@/lib/two-factor-lockout";

/**
 * A counted try for a suite that tests a code check itself, where the counting
 * is not under test. Production code gets one only from
 * `checkCodeAsCountedTry` (INV-AUTH-018).
 */
export const countedTry = (memberId: string) => ({ memberId }) as CountedTwoFactorTry;

/**
 * `checkCodeAsCountedTry` for a suite that replaces `@/lib/two-factor` whole:
 * runs the check, and reports `lockedUntil()` when it does not match.
 */
export function countedTryDouble(lockedUntil: () => Date | null = () => null) {
  return async (memberId: string, check: (counted: CountedTwoFactorTry) => unknown) => {
    const value = await check(countedTry(memberId));
    return value === false || value === null
      ? { ok: false as const, lockedUntil: lockedUntil() }
      : { ok: true as const, value };
  };
}
