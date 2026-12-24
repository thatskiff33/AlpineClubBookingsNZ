import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/*
  ALP-1029: Sekreton's `related-tests` job (`sekreton-related-tests.sh`) runs
  `test:related` over the files a change touches against origin/main, only on
  runners with 7 GiB or more. Each case runs the script in a throwaway
  repository with a fake MemTotal and cgroup limit, and a stub `pnpm` that
  prints its arguments and environment instead of running vitest, and answers
  `vitest list` with FAKE_LIST_FILE's lines and FAKE_LIST_STATUS.

  ALP-1073: over 2,000 related test files the job runs only the closest ones.
*/

const SCRIPT = path.resolve(__dirname, "sekreton-related-tests.sh");
const WORK = mkdtempSync(path.join(os.tmpdir(), "sekreton-related-tests-"));
const GIB = 1024 * 1024 * 1024;
const SKIP_MESSAGE = /^SKIPPED related-tests: this runner has \d+ MiB, under the 7 GiB two test workers need\. PR CI runs the full suite\.$/m;

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const BIN = path.join(WORK, "bin");
mkdirSync(BIN);
writeFileSync(
  path.join(BIN, "pnpm"),
  `#!/bin/sh
if [ "$1 $2 $3" = "exec vitest list" ]; then
  echo "pnpm $*" >&2
  if [ -n "$FAKE_LIST_FILE" ]; then cat "$FAKE_LIST_FILE"; fi
  exit "\${FAKE_LIST_STATUS:-0}"
fi
echo "pnpm $*"
echo "NODE_OPTIONS=$NODE_OPTIONS"
echo "DATABASE_URL=$DATABASE_URL"
echo "VITEST_MAX_WORKERS=$VITEST_MAX_WORKERS"
if [ "$2" = test:related ]; then echo "No affected test files found" >&2; exit "\${FAKE_TEST_STATUS:-0}"; fi
if [ "$2" = test:named ]; then exit "\${FAKE_TEST_STATUS:-0}"; fi
`,
);
chmodSync(path.join(BIN, "pnpm"), 0o755);

let count = 0;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
}

/**
 * A repository whose `origin/main` holds `kept.ts` and `gone.ts`, and whose
 * HEAD then applies `change` (a shell snippet) and commits it.
 */
function repoWith(change: string) {
  const dir = path.join(WORK, `repo-${++count}`);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "work");
  writeFileSync(path.join(dir, "kept.ts"), "export const kept = 1;\n");
  writeFileSync(path.join(dir, "gone.ts"), "export const gone = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  if (change) {
    execFileSync("sh", ["-c", change], { cwd: dir });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "change");
  }
  return dir;
}

/** Runs the script in `repo` on a fake runner: host MemTotal of 64 GiB, cgroup v2 limit `cgroupBytes`. */
function runOn(cgroupBytes: number, repo: string, extraEnv: Record<string, string> = {}) {
  const dir = path.join(WORK, `runner-${++count}`);
  mkdirSync(path.join(dir, "cgroup"), { recursive: true });
  writeFileSync(path.join(dir, "meminfo"), `MemTotal:       ${64 * 1024 * 1024} kB\n`);
  writeFileSync(path.join(dir, "cgroup", "memory.max"), `${cgroupBytes}\n`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${BIN}:${process.env.PATH ?? ""}`,
    SEKRETON_RUNNER_MEMINFO: path.join(dir, "meminfo"),
    SEKRETON_RUNNER_CGROUP_ROOT: path.join(dir, "cgroup"),
    ...extraEnv,
  };
  delete env.NODE_OPTIONS;
  delete env.DATABASE_URL;
  delete env.VITEST_MAX_WORKERS;
  const result = spawnSync("bash", [SCRIPT], { cwd: repo, env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const EDIT_AND_DELETE = "echo 'export const kept = 2;' > kept.ts && rm gone.ts && echo 'export const added = 1;' > 'new file.ts'";

describe("sekreton-related-tests.sh", () => {
  it("skips with its message, exit 0, one MiB under 7 GiB", () => {
    const run = runOn(7 * GIB - 1024 * 1024, repoWith(EDIT_AND_DELETE));
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(SKIP_MESSAGE);
    expect(run.stdout).not.toContain("pnpm run");
  });

  it("runs the changed files at 7 GiB, two workers, a heap ceiling of the memory less 3 GiB, in the inert environment", () => {
    const run = runOn(7 * GIB, repoWith(EDIT_AND_DELETE));
    expect(run.status).toBe(0);
    expect(run.stdout).not.toMatch(SKIP_MESSAGE);
    expect(run.stdout).toMatch(/pnpm run db:generate[\s\S]*pnpm run test:related/);
    expect(run.stdout).toContain("SKIPPED related-tests: no related tests were found");
    expect(run.stdout).toContain(
      "pnpm run test:related kept.ts new file.ts --passWithNoTests --maxWorkers=2",
    );
    expect(run.stdout).toContain("NODE_OPTIONS=--max-old-space-size=4096");
    expect(run.stdout).toContain("DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tacbookings");
    expect(run.stdout).toMatch(/^Related tests took \d+ s\.$/m);
  });

  it("fails with the tests' own status through the SKIPPED filter", () => {
    const run = runOn(8 * GIB, repoWith("echo 'export const kept = 2;' > kept.ts"), { FAKE_TEST_STATUS: "3" });
    expect(run.status).toBe(3);
    expect(run.stdout).toMatch(/^Related tests took \d+ s\.$/m);
  });

  it("leaves a file the change deleted out of the list", () => {
    const run = runOn(8 * GIB, repoWith("rm gone.ts && echo 'export const kept = 2;' > kept.ts"));
    expect(run.stdout).toContain("pnpm run test:related kept.ts --passWithNoTests");
    expect(run.stdout).not.toContain("gone.ts");
  });

  it("fails, rather than running nothing, when there is no origin/main to diff against", () => {
    const repo = repoWith("echo 'export const kept = 2;' > kept.ts");
    git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    const run = runOn(8 * GIB, repo);
    expect(run.status).not.toBe(0);
    expect(run.stdout).not.toMatch(/SKIPPED related-tests/);
    expect(run.stdout).not.toContain("pnpm run");
  });

  it("runs nothing when the change has no file it did not delete, since no file would run the whole suite", () => {
    const run = runOn(8 * GIB, repoWith("rm gone.ts"));
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^SKIPPED related-tests: no changed files/m);
    expect(run.stdout).not.toContain("pnpm run");
  });

  describe("over the limit of 2,000 related test files", () => {
    /** Files of a repository whose change edits `src/lib/wide.ts`, and the tests around it. */
    const TREE: Record<string, string> = {
      "src/lib/wide.ts": "export const wide = 1;\n",
      "src/lib/middle.ts": 'export { wide } from "./wide";\n',
      "src/lib/alias.test.ts": 'import { wide } from "@/lib/wide";\n',
      "src/lib/relative.test.ts": 'import { wide } from "./wide";\n',
      "src/lib/dynamic.test.ts": 'const { wide } = await import("./wide");\n',
      "src/lib/type-only.test.ts": 'import type { wide } from "./wide";\n',
      "src/lib/partial-mock.test.ts": 'vi.mock("./wide", async (importOriginal) => ({ ...(await importOriginal()) }));\n',
      "src/lib/actual.test.ts": 'vi.mock("./wide", async () => await vi.importActual<Wide>("./wide"));\n',
      "src/lib/full-mock.test.ts": 'vi.mock("./wide", () => ({ wide: 3 }));\n',
      "src/lib/indirect.test.ts": 'import { wide } from "./middle";\n',
      "src/lib/edited.test.ts": "export {};\n",
      "src/lib/old-name.test.ts": "export const renamed = 'the same text on both sides of the rename';\n",
      "src/lib/deleted.test.ts": 'import { wide } from "./wide";\n',
      "src/lib/filler.test.ts": "export {};\n",
    };
    const EDIT_WIDE = "echo 'export const wide = 2;' > src/lib/wide.ts";

    function wideRepo(change: string) {
      const setUp = Object.entries(TREE)
        .map(([file, text]) => `cat > ${file} <<'EOF'\n${text}EOF`)
        .join("\n");
      const repo = repoWith(`mkdir -p src/lib\n${setUp}`);
      git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
      execFileSync("sh", ["-c", change], { cwd: repo });
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "wide change");
      return repo;
    }

    /** Runs the job with Vitest's list answering `named` padded to `total` names by a test that imports nothing. */
    function runListing(repo: string, named: string[], total: number, extraEnv: Record<string, string> = {}) {
      const list = path.join(WORK, `list-${++count}`);
      const padding = Array.from({ length: total - named.length }, () => "src/lib/filler.test.ts");
      writeFileSync(list, [...named, ...padding].map((name) => `${name}\n`).join(""));
      return runOn(8 * GIB, repo, { FAKE_LIST_FILE: list, ...extraEnv });
    }

    const DIRECT = ["alias", "relative", "dynamic", "type-only", "partial-mock", "actual", "edited"].map(
      (name) => `src/lib/${name}.test.ts`,
    );
    const INDIRECT = ["src/lib/indirect.test.ts", "src/lib/full-mock.test.ts"];
    const EDIT_WIDE_AND_A_TEST = `${EDIT_WIDE} && echo 'export const edited = 1;' > src/lib/edited.test.ts`;

    it("runs every related test at the limit", () => {
      const run = runListing(wideRepo(EDIT_WIDE), [...DIRECT, ...INDIRECT], 2000);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("Running the 2000 test files related to this change with 2 workers.");
      expect(run.stdout).toContain("pnpm run test:related src/lib/wide.ts --passWithNoTests --maxWorkers=2");
      expect(run.stdout).not.toContain("test:named");
      expect(run.stdout).not.toContain("NARROWED");
    });

    it("one over, runs only the changed test and the direct importers, and says what it left to PR CI", () => {
      const run = runListing(wideRepo(EDIT_WIDE_AND_A_TEST), [...DIRECT, ...INDIRECT], 2001);
      expect(run.status).toBe(0);
      expect(run.stderr).toContain("pnpm exec vitest list --filesOnly --changed origin/main");
      expect(run.stdout).toContain(`pnpm run test:named ${DIRECT.join(" ")}\n`);
      expect(run.stdout).toContain("VITEST_MAX_WORKERS=2");
      expect(run.stdout).not.toContain("test:related");
      const over = "NARROWED related-tests: 2001 test files relate to this change, over the limit of 2000.";
      const rest = "the 7 that changed or import a changed file directly; the other 1994 are left to PR CI, which runs the full suite.";
      expect(run.stdout).toMatch(new RegExp(`${over} Running ${rest}[\\s\\S]*test:named[\\s\\S]*${over} Ran ${rest}\nRelated tests took \\d+ s\\.`));
    });

    it("passes only names from Vitest's list, so a deleted test and a rename's old name are never run", () => {
      const repo = wideRepo(
        `${EDIT_WIDE} && git rm -q src/lib/deleted.test.ts && git mv src/lib/old-name.test.ts src/lib/new-name.test.ts`,
      );
      expect(existsSync(path.join(repo, "src/lib/old-name.test.ts"))).toBe(false);
      const run = runListing(repo, ["src/lib/new-name.test.ts"], 2001);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("pnpm run test:named src/lib/new-name.test.ts\n");
    });

    it("keeps the narrowed tests' own status", () => {
      const run = runListing(wideRepo(EDIT_WIDE), DIRECT, 2001, { FAKE_TEST_STATUS: "3" });
      expect(run.status).toBe(3);
      expect(run.stdout).toMatch(/^NARROWED related-tests: .* Failed \(exit 3\) running the 6 /m);
      expect(run.stdout).toMatch(/^Related tests took \d+ s\.$/m);
    });

    it("skips with the counts when no related test is a direct one", () => {
      const run = runListing(wideRepo(EDIT_WIDE), INDIRECT, 2001);
      expect(run.status).toBe(0);
      expect(run.stdout).toMatch(
        /^SKIPPED related-tests: 2001 test files relate to this change, over the limit of 2000, and none .* All 2001 are left to PR CI/m,
      );
      expect(run.stdout).not.toMatch(/test:named|test:related/);
    });

    it("fails and runs nothing when the direct tests cannot be worked out", () => {
      const run = runListing(wideRepo(EDIT_WIDE), ["src/lib/not-there.test.ts"], 2001);
      expect(run.status).toBe(1);
      expect(run.stdout).toMatch(/^FAILED related-tests: could not pick out/m);
      expect(run.stdout).not.toMatch(/test:named|test:related/);
    });
  });

  it("fails and runs nothing when Vitest's list exits non-zero, even after printing some files", () => {
    const list = path.join(WORK, `list-${++count}`);
    writeFileSync(list, "kept.test.ts\n");
    const run = runOn(8 * GIB, repoWith("echo 'export const kept = 2;' > kept.ts"), {
      FAKE_LIST_FILE: list,
      FAKE_LIST_STATUS: "1",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/^FAILED related-tests: Vitest could not list/m);
    expect(run.stdout).not.toMatch(/test:named|test:related/);
  });
});
