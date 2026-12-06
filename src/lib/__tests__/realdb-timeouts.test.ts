/**
 * #5351: the realdb timeout policy reaches every real-PostgreSQL file, only
 * those files, and is never smaller than the cold timings it was sized from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { REALDB_FILE_WAIT_TIMEOUT } from "./support/realdb-file-serialisation";
import {
  applyRealdbTimeouts,
  REALDB_HOOK_TIMEOUT_MS,
  REALDB_TEST_TIMEOUT_MS,
} from "./support/realdb-timeouts";
import { stripComments } from "./support/strip-comments";

const ROOT = join(__dirname, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const VITEST_DEFAULTS = { testTimeout: 5_000, hookTimeout: 10_000 };

describe("realdb timeout policy", () => {
  it.each([
    "/repo/src/lib/__tests__/xero-sync-now.realdb.test.ts",
    "/repo/src/test/providers/stripe-webhook.realdb.test.ts",
  ])("gives a realdb file both limits: %s", (path) => {
    const setConfig = vi.fn();
    applyRealdbTimeouts(path, VITEST_DEFAULTS, setConfig);
    expect(setConfig).toHaveBeenCalledExactlyOnceWith({
      testTimeout: REALDB_TEST_TIMEOUT_MS,
      hookTimeout: REALDB_HOOK_TIMEOUT_MS,
    });
  });

  it.each([
    "/repo/src/lib/__tests__/xero-sync-now.test.ts",
    "/repo/src/lib/__tests__/realdb-file-serialisation-realdb-wiring.test.ts",
    undefined,
  ])("leaves a file that is not a realdb file alone: %s", (path) => {
    const setConfig = vi.fn();
    expect(applyRealdbTimeouts(path, VITEST_DEFAULTS, setConfig)).toBeNull();
    expect(setConfig).not.toHaveBeenCalled();
  });

  it("never lowers a larger limit the run was given, such as a --testTimeout flag", () => {
    const setConfig = vi.fn();
    const resolved = { testTimeout: 600_000, hookTimeout: 5_000 };
    applyRealdbTimeouts("/repo/src/lib/__tests__/a.realdb.test.ts", resolved, setConfig);
    expect(setConfig).toHaveBeenCalledExactlyOnceWith({ testTimeout: 600_000, hookTimeout: REALDB_HOOK_TIMEOUT_MS });
  });

  it.each([0, -1, Infinity])("preserves unlimited test and hook limits (%s)", (value) => {
    const limits = { testTimeout: value, hookTimeout: value };
    expect(applyRealdbTimeouts("a.realdb.test.ts", limits, vi.fn())).toEqual(limits);
  });

  it("names the missing global setup", () => {
    expect(() => applyRealdbTimeouts("a.realdb.test.ts", undefined, vi.fn())).toThrow("vitest.global-setup.ts");
  });

  it("is at least 3 × the recorded cold maximum, and lets a hook outlive Vitest's 10 s default", () => {
    expect(REALDB_TEST_TIMEOUT_MS).toBe(30_000);
    expect(REALDB_HOOK_TIMEOUT_MS).toBe(60_000);
    // The hand-checked maxima the policy was sized from; the script's run and
    // the exclusions are in the same document.
    // A RegExp built from a string: Semgrep's TypeScript parser rejects a
    // regex literal that opens with `<!--`, leaving part of this file unscanned.
    const marker = new RegExp("<!-- realdb-cold-max test-ms=(\\d+) hook-ms=(\\d+) -->").exec(
      read("docs/REALDB_COLD_TIMINGS.md"),
    );
    expect(marker).not.toBeNull();
    const [, testMs, hookMs] = marker!.map(Number);
    expect(REALDB_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(3 * testMs);
    expect(REALDB_HOOK_TIMEOUT_MS).toBeGreaterThanOrEqual(3 * hookMs);
    // CI: xero-inbound-run-claim's beforeAll timed out at 10 s (#5700).
    expect(REALDB_HOOK_TIMEOUT_MS).toBeGreaterThan(10_000);
  });

  it("is applied to every file by the setup file, whatever the race env, from the run's resolved limits", () => {
    const setup = stripComments(read("vitest.setup.ts"));
    // At the top level, not inside the `RUN_CONCURRENCY_RACE_TESTS` blocks: a
    // realdb file run without the env still self-skips inside the limits.
    expect(setup).toMatch(
      /^applyRealdbTimeouts\(expect\.getState\(\)\.testPath, inject\(RESOLVED_TIMEOUTS_KEY\), \(limits\) => vi\.setConfig\(limits\)\);$/m,
    );
    expect(stripComments(read("vitest.global-setup.ts"))).toMatch(/^  project\.provide\(RESOLVED_TIMEOUTS_KEY, \{$/m);
  });

  it("does not put a limit on a file's wait for its turn on the race database", () => {
    expect(REALDB_FILE_WAIT_TIMEOUT).toBe(0);
  });
});
