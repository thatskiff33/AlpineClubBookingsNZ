import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/*
  ALP-1029: Sekreton's `related-tests` job (`sekreton-related-tests.sh`) runs
  `test:related` over the files a change touches against origin/main, only on
  runners with 7 GiB or more. Each case runs the script in a throwaway
  repository with a fake MemTotal and cgroup limit, and a stub `pnpm` that
  prints its arguments and environment instead of running vitest.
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
  '#!/bin/sh\necho "pnpm $*"\necho "NODE_OPTIONS=$NODE_OPTIONS"\necho "DATABASE_URL=$DATABASE_URL"\nif [ "$2" = test:related ]; then echo "No affected test files found" >&2; exit "${FAKE_TEST_STATUS:-0}"; fi\n',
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
});
