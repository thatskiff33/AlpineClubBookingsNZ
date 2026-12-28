import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { moduleImports, resolveSpecifier } from "@/lib/__tests__/support/static-import-graph";

/*
  ALP-1073: Vitest counts a test as related to every file its setup files reach.
  When `vitest.setup.ts` imported the logger through `@/config/club`, an edit to
  `src/lib/redact-sensitive-json.ts` made every unit test related, and
  Sekreton's `related-tests` job was stopped at its 30-minute limit. This list
  is every repository file the shared setup loads, so a new one is a choice.
*/

const CONFIG = "vitest.config.mts";

const SETUP_FILES = [
  "vitest.async-local-storage-setup.ts",
  "vitest.clock-setup.ts",
  "vitest.global-setup.ts",
  "vitest.setup.ts",
];

const REACHED_BY_SETUP = [
  "scripts/ci/realdb-files.mjs",
  "scripts/lib/is-main-module.mjs",
  "scripts/lib/vitest-temp-sweep.ts",
  "src/config/safe-default-config.ts",
  "src/lib/__tests__/helpers/clock.ts",
  "src/lib/__tests__/helpers/race-proof-files.ts",
  "src/lib/__tests__/support/race-db-url.ts",
  "src/lib/__tests__/support/race-harness-env-guard.ts",
  "src/lib/__tests__/support/race-harness-outbox-guard.ts",
  "src/lib/__tests__/support/realdb-alert-window-reset.ts",
  "src/lib/__tests__/support/realdb-file-serialisation.ts",
  "src/lib/__tests__/support/realdb-timeouts.ts",
  "src/lib/prisma-adapter.ts",
  "src/lib/xero-sync-error-alert-key.ts",
];

function read(file: string): string {
  return readFileSync(path.join(process.cwd(), file), "utf8");
}

/** The files the config's `setupFiles` and `globalSetup` arrays name. */
function configuredSetupFiles(): string[] {
  const arrays = [...read(CONFIG).matchAll(/^\s*(?:setupFiles|globalSetup): \[([^\]]*)\]/gm)];
  return arrays.flatMap(([, body]) =>
    [...body!.matchAll(/"([^"]+)"/g)].map(([, entry]) => resolveSpecifier(CONFIG, entry!) ?? `missing: ${entry}`),
  );
}

/** Every file reached by a static or dynamic import, mapped to the file that first imported it. */
function reachedFrom(entries: string[]): Map<string, string> {
  const importers = new Map(entries.map((entry) => [entry, CONFIG]));
  // A Map's iterator also visits the keys added while it runs.
  for (const file of importers.keys()) {
    for (const { specifier, kind } of moduleImports(file, read(file))) {
      if (kind === "type") continue;
      const target = resolveSpecifier(file, specifier);
      if (target !== null && !importers.has(target)) importers.set(target, file);
    }
  }
  return importers;
}

describe("what the shared test setup imports", () => {
  it("starts from the four setup files vitest.config.mts names", () => {
    expect(configuredSetupFiles().sort()).toEqual(SETUP_FILES);
  });

  it("reaches only the listed files", () => {
    const importers = reachedFrom(configuredSetupFiles());
    const expected = new Set([...SETUP_FILES, ...REACHED_BY_SETUP]);
    const added = [...importers]
      .filter(([file]) => !expected.has(file))
      .map(([file, importer]) => `  ${file} (imported by ${importer})`);
    expect(
      added,
      `The shared test setup now loads:\n${added.join("\n")}\n` +
        "Every unit test counts as related to a file the setup loads, so editing one selects the whole suite. " +
        "Import a narrower module instead, or add the file to REACHED_BY_SETUP knowingly.",
    ).toEqual([]);
    expect(
      [...expected].filter((file) => !importers.has(file)),
      "The shared test setup no longer loads these files: take them off REACHED_BY_SETUP.",
    ).toEqual([]);
  });
});
