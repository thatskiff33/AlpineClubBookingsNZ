/**
 * ONE `@/lib/auth` double for the #1881 real-PostgreSQL harness.
 *
 * Every realdb suite that drives a session-gated route registers this same
 * factory, as `stripe-race-double.ts` does for Stripe, and sets the session
 * on this one shared holder, which lives on `globalThis` so it is one object
 * even if this module is loaded twice. Signed out (`null`) is the pass-through:
 * no suite's route sees a session unless that suite installs one, and each
 * suite puts it back to `null` when it finishes.
 */
type RaceSession = { user: Record<string, unknown> };

const registry = globalThis as typeof globalThis & { __raceSession?: { current: RaceSession | null } };

export const raceSession: { current: RaceSession | null } = (registry.__raceSession ??= { current: null });

/**
 * The `vi.mock("@/lib/auth")` body every session-driving race suite shares.
 *
 * Officer sign-in is on (#4620), so a listed admin route asks for a proof
 * from the last five minutes (`requireRecentAuth`, INV-AUTH-010). An
 * installed session reads as one that confirmed it's them just now unless
 * the suite sets `lastAuthenticatedAt` itself: these suites prove money and
 * lifecycle races, and the step-up refusal has its own tests.
 */
export function raceAuthDouble() {
  return {
    auth: () => {
      const session = raceSession.current;
      if (session === null) return Promise.resolve(null);
      return Promise.resolve({
        ...session,
        user: { lastAuthenticatedAt: Date.now(), ...session.user },
      });
    },
  };
}
