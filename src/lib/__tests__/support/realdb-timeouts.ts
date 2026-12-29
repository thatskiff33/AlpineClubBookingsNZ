/**
 * #5351: the ONE timeout policy for real-PostgreSQL test files.
 *
 * Vitest's defaults (5 s a test, 10 s a hook) suit unit tests. A realdb file
 * run alone on a fresh database, with no transform cache, loads and transforms
 * its whole module graph inside its first hook or test, and #5331's Xero suite
 * timed out that way while CI, which loads modules once for many files, passed.
 * Rather than each file copying its own `60_000`, `vitest.setup.ts` applies
 * these limits to every `*.realdb.test.ts` file. The values are sized from the
 * cold, stand-alone timings in `docs/REALDB_COLD_TIMINGS.md` (rule and re-run:
 * `docs/TESTING.md`, "Realdb timeout policy"). A test or hook that passes its
 * own limit keeps it.
 *
 * No `pg` or Vitest runtime import, so the pin test and the global setup can
 * load it without a database or a worker.
 */
import { REALDB_FILE } from "../../../../scripts/ci/realdb-file-pattern.mjs";

export const REALDB_TEST_TIMEOUT_MS = 30_000;
export const REALDB_HOOK_TIMEOUT_MS = 60_000;

/**
 * The run's resolved limits, as the global setup provides them to each worker
 * (a `--testTimeout` or `--hookTimeout` flag included), so the policy can
 * raise a limit but never lower one a developer or the timing script asked for.
 */
export const RESOLVED_TIMEOUTS_KEY = "realdbResolvedTimeouts";

export interface TimeoutLimits {
  testTimeout: number;
  hookTimeout: number;
}

declare module "vitest" {
  export interface ProvidedContext {
    [RESOLVED_TIMEOUTS_KEY]: TimeoutLimits;
  }
}

export function isRealdbTestFile(testPath: string | undefined): boolean {
  return testPath !== undefined && REALDB_FILE.test(testPath);
}

/**
 * Applies the policy to the current file when it is a realdb file, and returns
 * the limits it set (null when it set none). `resolved` is the run's own
 * limits; each policy value replaces one only when it is larger.
 */
export function applyRealdbTimeouts(
  testPath: string | undefined,
  resolved: TimeoutLimits | undefined,
  setConfig: (limits: TimeoutLimits) => void,
): TimeoutLimits | null {
  if (!isRealdbTestFile(testPath)) return null;
  if (!resolved) throw new Error("Missing realdb timeout limits from vitest.global-setup.ts");
  const floor = (value: number, minimum: number) => value <= 0 ? value : Math.max(value, minimum);
  const limits = {
    testTimeout: floor(resolved.testTimeout, REALDB_TEST_TIMEOUT_MS),
    hookTimeout: floor(resolved.hookTimeout, REALDB_HOOK_TIMEOUT_MS),
  };
  setConfig(limits);
  return limits;
}
