import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { unexercisedRealdbFiles } from "./check-realdb-ran.mjs";
import { RACE_PROTOCOL_JOB_ID, realdbFilesForJob, realdbFilesForShard, realdbFilesToRun } from "./realdb-files.mjs";
import { CENSUS_TIMEOUT_MS } from "../../src/test/census-timeout.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const A = "src/lib/__tests__/a.realdb.test.ts";
const B = "src/lib/__tests__/b.realdb.test.ts";
const result = (file, ...statuses) => ({
  name: path.join(root, file),
  assertionResults: statuses.map((status) => ({ status })),
});

describe("the real-PostgreSQL jobs' did-it-really-run check (#4458)", () => {
  it("accepts files whose tests all ran", () => {
    const report = { testResults: [result(A, "passed", "passed"), result(B, "passed")] };
    expect(unexercisedRealdbFiles(report, [A, B], root)).toEqual([]);
  });

  it("names a file the report never collected", () => {
    const report = { testResults: [result(A, "passed")] };
    expect(unexercisedRealdbFiles(report, [A, B], root)).toEqual([
      expect.stringContaining(`${B}: not in the Vitest report`),
    ]);
  });

  it("names a file that skipped every test (a gate env var unset)", () => {
    const report = { testResults: [result(A, "passed"), result(B, "skipped", "skipped")] };
    expect(unexercisedRealdbFiles(report, [A, B], root)).toEqual([
      expect.stringContaining(`${B}: no test passed`),
    ]);
  });

  it("names a file with no tests at all", () => {
    const report = { testResults: [result(A, "passed"), result(B)] };
    expect(unexercisedRealdbFiles(report, [A, B], root)).toEqual([
      expect.stringContaining(`${B}: no test passed`),
    ]);
  });

  it("names a file whose structural tests pass while its database describe skips", () => {
    // data-migration-verification and school-pending-adult-resolution look like this.
    const report = { testResults: [result(A, "passed", "skipped", "skipped")] };
    expect(unexercisedRealdbFiles(report, [A], root)).toEqual([
      expect.stringContaining(`${A}: 2 of 3 tests did not run`),
    ]);
  });

  it("counts a todo test as not run, and a failed one as run (the job fails on it anyway)", () => {
    expect(unexercisedRealdbFiles({ testResults: [result(A, "passed", "todo")] }, [A], root)).toHaveLength(1);
    expect(unexercisedRealdbFiles({ testResults: [result(A, "passed", "failed")] }, [A], root)).toEqual([]);
  });

  it("ignores report entries for files the job did not list", () => {
    const report = { testResults: [result(A, "passed"), result(B, "skipped")] };
    expect(unexercisedRealdbFiles(report, [A], root)).toEqual([]);
  });

  it("exits 1 naming the file from the command line, 0 when all ran, 2 without a report", () => {
    const files = realdbFilesToRun();
    const dir = mkdtempSync(path.join(tmpdir(), "realdb-ran-"));
    const write = (name, statusFor) => {
      const report = path.join(dir, name);
      writeFileSync(
        report,
        JSON.stringify({ testResults: files.map((file, i) => result(file, statusFor(i))) }),
      );
      return report;
    };
    const run = (...args) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, "check-realdb-ran.mjs"), ...args], {
        encoding: "utf8",
      });
    expect(run(write("ok.json", () => "passed")).status).toBe(0);
    const bad = run(write("bad.json", (i) => (i === 0 ? "skipped" : "passed")));
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain(`${files[0]}: no test passed`);
    expect(bad.stderr).toContain("Or quarantine it in scripts/ci/realdb-quarantine.txt with its issue.");
    expect(run().status).toBe(2);
  }, CENSUS_TIMEOUT_MS);

  it("with --shard, checks that shard's own list and fails a report from another shard (#5670)", () => {
    const share = (index) => realdbFilesForShard({ index, total: 4 });
    const dir = mkdtempSync(path.join(tmpdir(), "realdb-ran-shard-"));
    const write = (name, files) => {
      const report = path.join(dir, name);
      writeFileSync(report, JSON.stringify({ testResults: files.map((file) => result(file, "passed")) }));
      return report;
    };
    const run = (...args) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, "check-realdb-ran.mjs"), ...args], {
        encoding: "utf8",
      });
    const second = write("shard-2.json", share(2));
    const ok = run(second, "--shard", "2/4");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`All ${share(2).length} real-PostgreSQL files (--shard 2/4) ran`);
    // Shard 3 checked against shard 2's report: every one of its files is missing.
    const crossed = run(second, "--shard", "3/4");
    expect(crossed.status).toBe(1);
    expect(crossed.stderr).toContain(`${share(3)[0]}: not in the Vitest report`);
    // A shard's report checked against the whole list fails on the other shards' files.
    expect(run(second).status).toBe(1);
    // A bad shard, or a flag where the report belongs, is a usage error, never a pass.
    for (const args of [[second, "--shard", "5/4"], [second, "--shard"], [second, "--bogus"], ["--shard", "2/4"]]) {
      expect(run(...args).status, args.join(" ")).toBe(2);
    }
  }, CENSUS_TIMEOUT_MS);

  it("with --job, checks that job's own file: absent, skipped and partly skipped all fail (ALP-1137)", () => {
    const [file] = realdbFilesForJob(RACE_PROTOCOL_JOB_ID);
    const dir = mkdtempSync(path.join(tmpdir(), "realdb-ran-job-"));
    const run = (testResults, ...args) => {
      const report = path.join(dir, "report.json");
      writeFileSync(report, JSON.stringify({ testResults }));
      return spawnSync(process.execPath, [path.join(import.meta.dirname, "check-realdb-ran.mjs"), report, ...args], { encoding: "utf8" });
    };
    const job = ["--job", RACE_PROTOCOL_JOB_ID];
    const ok = run([result(file, "passed", "passed")], ...job);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`All 1 real-PostgreSQL files (--job ${RACE_PROTOCOL_JOB_ID}) ran`);
    const skipped = run([result(file, "skipped", "skipped")], ...job);
    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain(`${file}: no test passed`);
    // The census refuses a file both quarantined and in OWN_JOB_FILES, so never the shards' advice.
    expect(skipped.stderr).toContain("Do not add it to scripts/ci/realdb-quarantine.txt while OWN_JOB_FILES");
    expect(skipped.stderr).not.toContain("Or quarantine it");
    // RUN_CONCURRENCY_RACE_TESTS unset: the file's few checks that need no database
    // pass, the rest skip, and Vitest itself reports it as green.
    const gateUnset = run([result(file, "passed", "skipped", "skipped")], ...job);
    expect(gateUnset.status).toBe(1);
    expect(gateUnset.stderr).toContain(`${file}: 2 of 3 tests did not run`);
    expect(run([result(A, "passed")], ...job).status).toBe(1);
    // A job with no file of its own is a usage error, never a pass over no files.
    expect(run([result(file, "passed")], "--job", "realdb-all").status).toBe(2);
    expect(run([result(file, "passed")], "--job").status).toBe(2);
  });
});
