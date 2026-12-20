import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

import {
  APP_ORIGIN_ENV_ARMS,
  APP_ORIGIN_ENV_NAMES,
  APP_ORIGIN_ENV_READERS,
  MANDATORY_SRC_RESTRICTIONS,
  SRC_RESTRICTION_EXEMPTIONS,
} from "../../../eslint.config.mjs";
import { auditEnforcedGuardCoverage } from "./support/eslint-guard-coverage";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #5499: the site's own address has one reader, `configuredAppOrigin()` in
 * `src/config/app-origin.ts`, and `getAppBaseUrl()` builds on it. Thirty-three
 * files had read `NEXTAUTH_URL` directly, so a setting with a trailing slash
 * gave `//` links in some emails and not others.
 *
 * The lint arm is the enforcement. This suite lints real snippets through the
 * shipping config at real paths, and walks `src/` for the setting named in
 * code (comments stripped) so a spelling past every selector still shows up.
 * Disk-scanning: run by name.
 *
 * #5660: `AUTH_URL` is the same setting under Auth.js's newer name (next-auth
 * reads `AUTH_URL ?? NEXTAUTH_URL`), so both names are held to the same rule
 * and the same readers.
 */
const ROOT = process.cwd();
const PREFIX = "#5499: Read the site's own address";
const READ = "export const base = process.env.NEXTAUTH_URL;\n";

let eslint: ESLint;

beforeAll(async () => {
  eslint = new ESLint({ cwd: ROOT, warnIgnored: false });
  await eslint.lintText("export const x = 1;\n", {
    filePath: path.join(ROOT, "src/lib/warmup.ts"),
  });
}, 120_000);

async function hits(code: string, file: string): Promise<number> {
  const results = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  const messages = results.flatMap((result) => result.messages);
  expect(messages.filter((m) => m.fatal), `${file}: ${code}`).toEqual([]);
  return messages.filter(
    (m) => m.ruleId === "no-restricted-syntax" && (m.message ?? "").startsWith(PREFIX),
  ).length;
}

const readerFiles = APP_ORIGIN_ENV_READERS.map((entry: { file: string }) => entry.file).sort();

const exemptFiles = new Set(
  SRC_RESTRICTION_EXEMPTIONS.filter((exemption) =>
    exemption.omits.some((r: { selector: string }) => APP_ORIGIN_ENV_ARMS.includes(r.selector)),
  ).flatMap((exemption) => exemption.files),
);

const NAMES = APP_ORIGIN_ENV_NAMES;

describe("#5499: no direct read of NEXTAUTH_URL or AUTH_URL", () => {
  it("is on the mandatory set, lifted only for the listed readers, each with a reason", () => {
    const mandatory = new Set(
      MANDATORY_SRC_RESTRICTIONS.map((r: { selector: string }) => r.selector),
    );
    for (const selector of APP_ORIGIN_ENV_ARMS) expect(mandatory.has(selector), selector).toBe(true);
    expect([...exemptFiles].sort()).toEqual(readerFiles);
    for (const entry of APP_ORIGIN_ENV_READERS) {
      expect(entry.reason.trim().length, entry.file).toBeGreaterThan(20);
    }
  });

  it("refuses every spelling of a read, on routes, libraries, screens and scripts", async () => {
    const spellings = NAMES.flatMap((name) => [
      `export const base = process.env.${name};`,
      `export const base = process.env.${name} || "http://localhost:3000";`,
      `export const base = process.env["${name}"];`,
      `export const base = process.env[\`${name}\`];`,
      `export const { ${name} } = process.env;`,
      `export const { "${name}": base } = process.env;`,
      // A wrapper read, which is how the Xero redirect address used to do it.
      `declare function readEnv(name: string): string | undefined;\nexport const base = readEnv("${name}");`,
    ]);
    for (const file of [
      "src/app/api/admin/x/route.ts",
      "src/lib/email/x.ts",
      "src/components/x.tsx",
      "scripts/x.ts",
    ]) {
      for (const code of spellings) expect(await hits(code, file), `${file}: ${code}`).toBe(1);
    }
  });

  // #5660: the sign-in library reads AUTH_URL first, so a module reading it
  // on its own would see a different site address from the one links use.
  it("refuses the Auth.js spelling of the setting, AUTH_URL", async () => {
    expect(await hits("export const base = process.env.AUTH_URL;\n", "src/lib/x.ts")).toBe(1);
    expect(
      await hits("export const base = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;\n", "src/lib/x.ts"),
    ).toBe(2);
  });

  it("leaves the helpers, prose and the listed readers alone", async () => {
    for (const code of [
      'import { getAppBaseUrl } from "@/lib/app-url";\nexport const link = `${getAppBaseUrl()}/admin`;',
      'import { configuredAppOrigin } from "@/config/app-origin";\nexport const link = configuredAppOrigin();',
      'export const hint = "Set NEXTAUTH_URL so the redirect URI can be derived.";',
      'export const missing = () => new Error("NEXTAUTH_URL is required");',
      'export const hint = "Leave AUTH_URL unset, or give it the NEXTAUTH_URL origin.";',
    ]) {
      expect(await hits(code, "src/lib/x.ts"), code).toBe(0);
    }
    for (const file of readerFiles) {
      expect(await hits(READ, file), file).toBe(0);
      expect(await hits("export const base = process.env.AUTH_URL;\n", file), file).toBe(0);
    }
  });

  it("fires at every production path on the shared roster", async () => {
    const problems = await auditEnforcedGuardCoverage({
      eslint,
      repoRoot: ROOT,
      violatingCode: READ,
      messagePrefix: PREFIX,
      isExempt: (file) => exemptFiles.has(file),
    });
    expect(problems).toEqual([]);
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "__tests__" && name !== "node_modules") walk(full, out);
    } else if (/\.[cm]?[jt]sx?$/.test(name) && !/\.test\.[cm]?[jt]sx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe("#5499 census: where NEXTAUTH_URL or AUTH_URL is read in code", () => {
  // A property read (`.NEXTAUTH_URL`, which also catches an alias such as
  // `env.NEXTAUTH_URL`), the bare name as a string (a bracket read, a wrapper
  // call, a required-variable list), or a destructured key. Prose that merely
  // mentions the setting inside a longer string is not a read. The names are
  // the lint rule's own list (AUTH_URL since #5660); each arm is anchored at
  // `.`, a quote or a word boundary, so NEXTAUTH_URL never also counts as
  // AUTH_URL.
  const name = `(?:${NAMES.join("|")})`;
  const READS = new RegExp(
    `\\.${name}\\b|["'\`]${name}["'\`]|\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=`,
  );

  it("counts a read of AUTH_URL as a read of the setting", () => {
    for (const code of [
      "const base = env.AUTH_URL;",
      'const base = process.env["AUTH_URL"];',
      "const { AUTH_URL } = process.env;",
    ]) {
      expect(READS.test(code), code).toBe(true);
    }
    expect(READS.test('const hint = "Leave AUTH_URL unset";')).toBe(false);
  });

  it("finds the setting read only by the listed readers", () => {
    const files = [
      ...walk(path.join(ROOT, "src")),
      ...walk(path.join(ROOT, "scripts")),
      ...walk(path.join(ROOT, "prisma")),
    ];
    expect(files.length, "the walk found no source; the census would pass vacuously").toBeGreaterThan(500);
    const reading = files
      .filter((full) => READS.test(stripComments(readFileSync(full, "utf8"))))
      .map((full) => path.relative(ROOT, full).split(path.sep).join("/"))
      .sort();
    expect(reading).toEqual(readerFiles);
  }, CENSUS_TIMEOUT_MS);
});
