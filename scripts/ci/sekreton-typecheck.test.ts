import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/*
  ALP-1021: Sekreton's `typecheck` job (`sekreton-typecheck.sh`) runs the cold
  `typecheck:src` only where it fits and skips with a message elsewhere. On
  20 Dec 2026 a 6 GiB runner's heap ran out (exit 134) on main, so the floor is
  7 GiB. Each case gives the script a fake MemTotal and cgroup limit, and a
  stub `pnpm` that records the NODE_OPTIONS it was run with instead of running
  tsc.
*/

const SCRIPT = path.resolve(__dirname, "sekreton-typecheck.sh");
const WORK = mkdtempSync(path.join(os.tmpdir(), "sekreton-typecheck-"));
const GIB = 1024 * 1024 * 1024;
const SKIP_MESSAGE = /^Skipped the production typecheck: this runner has \d+ MiB, under the 7 GiB a cold run needs\. PR CI runs the full typecheck\.$/m;

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const BIN = path.join(WORK, "bin");
mkdirSync(BIN);
writeFileSync(path.join(BIN, "pnpm"), '#!/bin/sh\necho "pnpm $* NODE_OPTIONS=$NODE_OPTIONS"\n');
chmodSync(path.join(BIN, "pnpm"), 0o755);

let runnerCount = 0;

/** Runs the script on a fake runner: host MemTotal of 64 GiB, cgroup v2 limit `cgroupBytes`. */
function runOn(cgroupBytes: number, nodeOptions?: string) {
  const dir = path.join(WORK, `runner-${++runnerCount}`);
  mkdirSync(path.join(dir, "cgroup"), { recursive: true });
  writeFileSync(path.join(dir, "meminfo"), `MemTotal:       ${64 * 1024 * 1024} kB\n`);
  writeFileSync(path.join(dir, "cgroup", "memory.max"), `${cgroupBytes}\n`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${BIN}:${process.env.PATH ?? ""}`,
    SEKRETON_TYPECHECK_MEMINFO: path.join(dir, "meminfo"),
    SEKRETON_TYPECHECK_CGROUP_ROOT: path.join(dir, "cgroup"),
  };
  delete env.NODE_OPTIONS;
  if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
  const result = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("sekreton-typecheck.sh memory floor", () => {
  it("skips with its message, exit 0, on a 6 GiB runner, where the cold run aborted out of heap", () => {
    const run = runOn(6 * GIB);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(SKIP_MESSAGE);
    expect(run.stdout).not.toContain("pnpm run typecheck:src");
  });

  it("skips one MiB under 7 GiB", () => {
    const run = runOn(7 * GIB - 1024 * 1024);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(SKIP_MESSAGE);
    expect(run.stdout).not.toContain("pnpm run typecheck:src");
  });

  it("runs the full typecheck:src on a 7 GiB runner with the runner's memory less 1.5 GiB of heap", () => {
    const run = runOn(7 * GIB);
    expect(run.status).toBe(0);
    expect(run.stdout).not.toMatch(SKIP_MESSAGE);
    expect(run.stdout.trim()).toBe("pnpm run typecheck:src NODE_OPTIONS=--max-old-space-size=5632");
  });

  it("keeps a caller's own heap size and other NODE_OPTIONS on a runner that fits", () => {
    const run = runOn(8 * GIB, "--enable-source-maps --max-old-space-size=6000");
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe("pnpm run typecheck:src NODE_OPTIONS=--enable-source-maps --max-old-space-size=6000");
  });

  it("does not let a caller's heap size lift the floor on a runner that cannot fit the run", () => {
    const run = runOn(6 * GIB, "--max-old-space-size=5376");
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(SKIP_MESSAGE);
    expect(run.stdout).not.toContain("pnpm run typecheck:src");
  });
});
