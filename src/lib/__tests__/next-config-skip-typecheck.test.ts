import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextConfig } from "next";
import { SKIP_BUILD_TYPECHECK_ENV_VAR, SKIP_BUILD_TYPECHECK_ON } from "@/lib/skip-build-typecheck";

// ---------------------------------------------------------------------------
// `next.config.ts` and the build argument that skips Next's own type check
// (#5675). The E2E test image's builds pass `SKIP_BUILD_TYPECHECK=1` through the
// Dockerfile; every other build leaves it unset or empty. Only the exact value
// `1` may turn the skip on, because the other direction (a build that ships,
// quietly not type checked) is the failure this guards. Where each build sets
// the argument is pinned in `scripts/ci/e2e-image-skips-typecheck.test.ts`.
//
// This runs the real `next.config.ts`, loaded fresh under each value, the way
// `next-config-admin-hub-urls.test.ts` loads it: nothing in it is replaced.
// ---------------------------------------------------------------------------

afterEach(() => vi.unstubAllEnvs());

/** The real `next.config.ts`, evaluated with the argument set to `value` (`undefined`: unset). */
async function loadConfig(value: string | undefined): Promise<NextConfig> {
  vi.stubEnv(SKIP_BUILD_TYPECHECK_ENV_VAR, value);
  vi.resetModules();
  return (await import("../../../next.config")).default as NextConfig;
}

describe("next.config.ts turns Next's type check off only for the exact value 1 (#5675)", () => {
  it("sets typescript.ignoreBuildErrors for 1", async () => {
    expect(SKIP_BUILD_TYPECHECK_ON).toBe("1");
    expect((await loadConfig("1")).typescript?.ignoreBuildErrors).toBe(true);
  });

  // MUTATION: a truthy check (`if (process.env.SKIP_BUILD_TYPECHECK)`) turns the skip on for most of these and fails here.
  it.each([undefined, "", "0", "true", "TRUE", "yes", "on", "false", " 1", "1 ", "11", "01", "1\n"])(
    "leaves Next's default, the check on, for %j",
    async (value) => {
      const config = await loadConfig(value);
      expect(config.typescript?.ignoreBuildErrors).toBeUndefined();
      // Not even the key: Next's own default decides, so a future default change is never overridden.
      expect(config.typescript).toBeUndefined();
    },
  );

  it("changes nothing else in the config", async () => {
    const without = await loadConfig(undefined);
    const withSkip = await loadConfig("1");
    // The same keys, and the same data in them. The nonce seed is random per evaluation when no release is set, and the
    // route functions are new objects per evaluation, so the comparison is of the keys and of the serialised data.
    const withoutTypescript = (config: NextConfig) => {
      const copy: Record<string, unknown> = { ...config, env: { ...config.env, PUBLIC_WEBSITE_NONCE_SEED: null } };
      delete copy.typescript;
      return JSON.parse(JSON.stringify(copy)) as unknown;
    };
    expect(Object.keys(withSkip).sort()).toEqual([...Object.keys(without), "typescript"].sort());
    expect(withoutTypescript(withSkip)).toEqual(withoutTypescript(without));
  });
});

describe("the lever is the one the installed Next.js honours (#5675)", () => {
  const nextRoot = path.dirname(createRequire(import.meta.url).resolve("next/package.json"));
  const typeCheck = readFileSync(path.join(nextRoot, "dist", "build", "type-check.js"), "utf8");

  it("reads config.typescript.ignoreBuildErrors, skips the check and says so", () => {
    // MUTATION: a Next.js upgrade that renames or removes the option fails here, instead of the test image silently type checking again.
    expect(typeCheck).toContain("const ignoreTypeScriptErrors = Boolean(config.typescript.ignoreBuildErrors);");
    expect(typeCheck).toContain("_log.info('Skipping validation of types');");
    expect(typeCheck).toMatch(/shouldRunTypeCheck[^\n]*!ignoreTypeScriptErrors|!ignoreTypeScriptErrors,\s*config\.typescript\.tsconfigPath/);
  });
});
