import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextConfig } from "next";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { PUBLIC_WEBSITE_NONCE_SEED_ENV_VAR } from "@/lib/release-nonce-seed";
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

  it("changes nothing else in the config, route functions included", async () => {
    const without = await loadConfig(undefined);
    const withSkip = await loadConfig("1");
    // The same keys, and the same data in them. The nonce seed is random per evaluation when no release is set.
    const dataOf = (config: NextConfig) => {
      const copy: Record<string, unknown> = { ...config, env: { ...config.env, [PUBLIC_WEBSITE_NONCE_SEED_ENV_VAR]: null } };
      delete copy.typescript;
      return JSON.parse(JSON.stringify(copy)) as unknown;
    };
    expect(Object.keys(withSkip).sort()).toEqual([...Object.keys(without), "typescript"].sort());
    expect(dataOf(withSkip)).toEqual(dataOf(without));
    // JSON drops functions, so compare what every function-valued entry returns (they are new objects per evaluation).
    // Entries that take arguments (Sentry's `webpack` wrapper needs Next's build context) cannot be called bare.
    const functions = Object.keys(without).filter((key) => {
      const value = (without as Record<string, unknown>)[key];
      return typeof value === "function" && value.length === 0;
    });
    expect(functions).toEqual(expect.arrayContaining(["redirects", "rewrites"]));
    for (const key of functions) {
      const call = (config: NextConfig) => (config as unknown as Record<string, () => Promise<unknown>>)[key]!();
      expect(JSON.stringify(await call(withSkip)), key).toBe(JSON.stringify(await call(without)));
    }
  });

  it("states the switch once: `ignoreBuildErrors` appears in one place in next.config.ts, outside comments", () => {
    // The behaviour cases above run with NODE_ENV=test; `next build` runs in production mode. A second, conditional
    // `ignoreBuildErrors` (say behind NODE_ENV) would pass every case here and skip the shipped build's check, so
    // the one place is pinned. `scripts/ci/check-build-type-checked.sh` is the build-level backstop.
    // MUTATION: a second `ignoreBuildErrors`, in code, fails here.
    const source = readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
    const code = stripComments(source);
    expect(code.split("ignoreBuildErrors").length - 1).toBe(1);
  });

  it("never points Next at another TypeScript project: `tsconfigPath` is not named in next.config.ts, outside comments", () => {
    // `Production build`'s log guard shows the check was not skipped and finished, not that it read the app: Next prints
    // "Finished TypeScript in" even when it is given no files. A `typescript.tsconfigPath` behind a production-only
    // condition (invisible here, where NODE_ENV=test) could aim the check at an empty project, so the key is not used.
    // MUTATION: a `tsconfigPath` in code fails here.
    const source = readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
    expect(stripComments(source)).not.toContain("tsconfigPath");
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
