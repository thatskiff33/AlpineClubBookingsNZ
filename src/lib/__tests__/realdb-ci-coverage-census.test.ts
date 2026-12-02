import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { parseWorkflowYaml } from "../../../scripts/ci/check-workflow-suite-checkout-depth.mjs";
import {
  QUARANTINE_FILE,
  readQuarantine,
  realdbFilesForShard,
  realdbFilesToRun,
} from "../../../scripts/ci/realdb-files.mjs";
import { jobBlock, stepBlock } from "./helpers/ci-workflow";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #4458: every real-PostgreSQL suite runs in CI, or is named in the quarantine.
 *
 * A `*.realdb.test.ts` file skips itself without `RUN_CONCURRENCY_RACE_TESTS=1`,
 * so a file no CI job runs is green and proves nothing. The `realdb-all` job,
 * which the required `verify` check gates on (#4907), runs as a matrix of
 * shards (#5670), each running its share of `scripts/ci/realdb-files.mjs`;
 * this census measures every shard's share against the tree with a walk of its
 * own, and pins the job's wiring (a text slice of `ci.yml`, like the other
 * CI-wiring guards in this directory, plus the parsed matrix).
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const JOB = "realdb-all";
const workflowDir = join(REPO_ROOT, ".github/workflows");

// Deliberately wider than the script's pattern's intent: any `x.realdb.test.*`
// file, so a new extension the script does not match is a failure, not a gap.
function realdbFilesOnDisk(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.realdb\.test\./.test(entry.name)) {
        found.push(relative(REPO_ROOT, full).split(sep).join("/"));
      }
    }
  };
  walk(join(REPO_ROOT, "src"));
  return found.sort();
}

/** YAML with whole-line comments removed, so a comment cannot satisfy or trip a check. */
const withoutComments = (yaml: string) =>
  yaml
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

const ci = readFileSync(join(workflowDir, "ci.yml"), "utf8");
const job = withoutComments(jobBlock(ci, JOB));

// #5670: the matrix as GitHub expands it. The shard count is stated in the
// `name:`, and the census holds the matrix and `REALDB_SHARD` to it.
type MatrixJob = { name?: string; env?: Record<string, string>; strategy?: { "fail-fast"?: string; matrix?: { shard?: string[] } } };
const parsedJob = (parseWorkflowYaml(ci) as { jobs: Record<string, MatrixJob> }).jobs[JOB];
const SHARD = "${{ matrix.shard }}";
const nameMatch = /^(.+) \(\$\{\{ matrix\.shard \}\}\/([1-9]\d*)\)$/.exec(parsedJob?.name ?? "");
const LABEL = nameMatch?.[1];
const SHARD_COUNT = Number(nameMatch?.[2]);
const shards = () =>
  Array.from({ length: SHARD_COUNT }, (_, i) => realdbFilesForShard({ index: i + 1, total: SHARD_COUNT }));

describe("every real-PostgreSQL suite runs in CI (#4458)", () => {
  it("finds the realdb files (the walk is not vacuous)", () => {
    expect(realdbFilesOnDisk().length).toBeGreaterThan(50);
  }, CENSUS_TIMEOUT_MS);

  it("runs every realdb file on disk in exactly one shard, or names it in the quarantine", () => {
    const quarantined = new Set(readQuarantine());
    const owners = new Map<string, number[]>();
    shards().forEach((share, i) => {
      for (const file of share) owners.set(file, [...(owners.get(file) ?? []), i + 1]);
    });
    const missing = realdbFilesOnDisk().filter((file) => !quarantined.has(file) && !owners.has(file));
    expect(
      missing,
      `These realdb files are not run by any ${JOB} shard (scripts/ci/realdb-files.mjs --shard) and are not in ${QUARANTINE_FILE}. A realdb file that no job runs is green in CI and proves nothing; fix scripts/ci/realdb-files.mjs, or quarantine the file with its issue.`,
    ).toEqual([]);
    const shared = [...owners].filter(([, owning]) => owning.length !== 1).map(([file, owning]) => `${file}: shards ${owning.join(", ")}`);
    expect(shared, "a realdb file run by more than one shard").toEqual([]);
    // The shards are the whole list, and nothing but it.
    expect([...owners.keys()].sort()).toEqual(realdbFilesToRun());
  }, CENSUS_TIMEOUT_MS);

  it("only quarantines files that exist, and never runs a quarantined file", () => {
    const onDisk = new Set(realdbFilesOnDisk());
    const quarantined = readQuarantine();
    expect(quarantined.filter((file) => !onDisk.has(file)), "stale quarantine entries").toEqual([]);
    const toRun = new Set(realdbFilesToRun());
    expect(quarantined.filter((file) => toRun.has(file))).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("has a job that sets RUN_CONCURRENCY_RACE_TESTS=1 and a database", () => {
    expect(job, `ci.yml has no \`${JOB}\` job`).not.toBe("");
    expect(job).toMatch(/\n {6}RUN_CONCURRENCY_RACE_TESTS: "1"\n/);
    expect(job).toContain("concurrency-race-postgres:");
    expect(job).toContain("CONCURRENCY_RACE_DATABASE_URL");
    expect(job).toContain("pnpm exec prisma migrate deploy");
    // As one job: 9m02s in PR CI (#4476), 16-18m on main by 8 Nov 2026, 32-35m
    // by 25 Nov, and a 36.5-minute test step on 2 Dec 2026. #5670 split it
    // into four shards of roughly a quarter each; 25 leaves about twice a
    // shard's expected time, and stays under the test shards' 45, so the
    // shard gate's wait is unchanged.
    expect(job).toMatch(/\n {4}timeout-minutes: 25\n/);
  });

  it("is a matrix of shards, each with its own database, whose count is held to one number (#5670)", () => {
    expect(LABEL, `the ${JOB} job's name is "<label> (${SHARD}/<count>)"`).toBe("Real-PostgreSQL suites");
    expect(SHARD_COUNT).toBe(4);
    expect(parsedJob.strategy?.["fail-fast"]).toBe("false");
    expect(parsedJob.strategy?.matrix?.shard?.map(Number)).toEqual(
      Array.from({ length: SHARD_COUNT }, (_, i) => i + 1),
    );
    expect(parsedJob.env?.REALDB_SHARD).toBe(`${SHARD}/${SHARD_COUNT}`);
    // The job's value is the only one: a step-level override on both the run
    // and the check step would run and check the same smaller share.
    expect(job.match(/REALDB_SHARD:/g)).toHaveLength(1);
    // The service sits in the job, so each matrix shard has its own.
    expect(job.indexOf("    services:\n      concurrency-race-postgres:")).toBeGreaterThan(-1);
  });

  it("runs the files the script lists for this shard, in one vitest process, without skipping", () => {
    const step = stepBlock(job, "Run this shard's real-PostgreSQL suites");
    // The list is captured with a failing command and checked for empty: a
    // `mapfile < <(node ...)` hides the script's exit status, and `vitest run`
    // with no paths runs the whole unit suite instead of failing.
    expect(step).toContain("set -euo pipefail");
    expect(step).toContain('files_text=$(node scripts/ci/realdb-files.mjs --shard "$REALDB_SHARD")');
    expect(step).not.toContain("< <(");
    const emptyGuard = step.indexOf('if [ -z "$files_text" ]; then');
    expect(emptyGuard, "an empty file list must stop the step").toBeGreaterThan(
      step.indexOf("files_text=$(node"),
    );
    expect(step.indexOf("exit 1", emptyGuard)).toBeLessThan(step.indexOf("pnpm exec vitest run"));
    expect(step).toContain('mapfile -t files <<< "$files_text"');
    expect(step).toMatch(/pnpm exec vitest run [^\n]*--reporter=json [^\n]*"\$\{files\[@\]\}"/);
    expect(step).not.toMatch(/\n\s+if:/);
    expect(job).not.toMatch(/continue-on-error:/);
    expect(job).not.toMatch(/\n {4}if:/);
  });

  it("fails the shard when a suite on its own list skipped itself or never ran", () => {
    const run = stepBlock(job, "Run this shard's real-PostgreSQL suites");
    const report = run.match(/--outputFile\.json="([^"]+)"/)?.[1];
    expect(report, "the run writes a JSON report").toBeTruthy();
    const check = stepBlock(job, "Require every listed suite to have really run");
    // The same shard's list as the run: never the whole list, never another's.
    expect(check).toContain(`run: node scripts/ci/check-realdb-ran.mjs "${report}" --shard "$REALDB_SHARD"\n`);
    expect(check).not.toMatch(/\n\s+if:/);
    expect(job.indexOf("Require every listed suite")).toBeGreaterThan(
      job.indexOf("Run this shard's real-PostgreSQL suites"),
    );
  });

  it("points the three data-migration suites at the race database", () => {
    // They skip without this URL and each creates scratch databases of its own;
    // the zero-skip check above would fail the job if it were dropped.
    const endpoint = stepBlock(job, "Resolve dedicated race database endpoint");
    expect(endpoint).toContain(
      "printf 'DATA_MIGRATION_VERIFICATION_DATABASE_URL=%s\\n' \"$CONCURRENCY_RACE_DATABASE_URL\" >> \"$GITHUB_ENV\"",
    );
  });

  it("gates the merge only through verify's same-attempt poll, never `needs:` (#4907)", () => {
    // Owner decision, 11 Nov 2026 (option B): `verify` polls every shard of
    // this job by its display name (#5670: `--matrix <label>`, each of
    // `--count` shards) and fails on anything but success. A `needs:` edge
    // would let a skip here pass a required check, and a job-level `if:` or
    // `needs:` on this job could skip it; the poll is the one sanctioned
    // reference. `require-test-shards.test.mjs` proves the poll's behaviour.
    const name = /\n {4}name: (.+)\n/.exec(job)?.[1];
    expect(name).toBe(`${LABEL} (${SHARD}/${SHARD_COUNT})`);
    expect(job).not.toMatch(/\n {4}needs:/);

    const verify = withoutComments(jobBlock(ci, "verify"));
    const poll = verify
      .split("\n")
      .filter((line) => line.includes("node scripts/ci/require-test-shards.mjs"));
    expect(poll, "verify has exactly one gate poll").toHaveLength(1);
    // The poll's shard count matching the matrix's is pinned, with the gate's
    // behaviour, in `require-test-shards.test.mjs`.
    expect(poll[0]).toContain(`--matrix "${LABEL}"`);

    for (const file of readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f))) {
      const text = readFileSync(join(workflowDir, file), "utf8");
      const rest = withoutComments(text.replace(jobBlock(text, JOB), ""));
      // The job id never appears elsewhere: no `needs:`, no `needs.realdb-all.result`.
      expect(rest, `${file} mentions ${JOB} outside its own job`).not.toContain(JOB);
      const named = rest.split("\n").filter((line) => line.includes(String(LABEL)));
      expect(named, `${file} names "${LABEL}" outside verify's poll`).toEqual(
        file === "ci.yml" ? poll : [],
      );
    }
  });
});
