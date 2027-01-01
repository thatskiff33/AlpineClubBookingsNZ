import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { parseWorkflowYaml, type WorkflowJob } from "../../../scripts/lib/workflow-yaml.mjs";
import {
  QUARANTINE_FILE,
  UNMEASURED_FILE_SECONDS,
  dealRealdbShards,
  readQuarantine,
  realdbFilesForShard,
  realdbFilesToRun,
} from "../../../scripts/ci/realdb-files.mjs";
import { REALDB_FILE_SECONDS } from "../../../scripts/ci/realdb-file-seconds.mjs";
import { jobBlock, stepBlock, VERIFY_GATE } from "./helpers/ci-workflow";
import { importedTestFiles } from "./helpers/imported-test-files";
import { ONE_COMMIT_CHECKOUT, oneCommitCheckoutProblems } from "./helpers/one-commit-checkout";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #4458: every real-PostgreSQL suite runs in CI, or is named in the quarantine.
 * "Runs" means by exactly one `realdb-all` shard.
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

type Placement = { shards: readonly string[][]; quarantine: readonly string[] };

/** Each realdb file that is not in exactly one place, with the places it is in. */
function misplacedFiles(onDisk: readonly string[], { shards, quarantine }: Placement): string[] {
  const places = new Map<string, string[]>(onDisk.map((file) => [file, []]));
  const put = (file: string, place: string) => places.set(file, [...(places.get(file) ?? ["not on disk"]), place]);
  shards.forEach((share, i) => share.forEach((file) => put(file, `shard ${i + 1}`)));
  quarantine.forEach((file) => put(file, "quarantine"));
  return [...places].filter(([, at]) => at.length !== 1).map(([file, at]) => `${file}: ${at.join(", ") || "nowhere"}`);
}

const readCode = (file: string) => stripComments(readFileSync(join(REPO_ROOT, file), "utf8"));

describe("every real-PostgreSQL suite runs in CI (#4458)", () => {
  it("finds the realdb files (the walk is not vacuous)", () => {
    expect(realdbFilesOnDisk().length).toBeGreaterThan(50);
  }, CENSUS_TIMEOUT_MS);

  it("has every realdb file on disk in exactly one shard or the quarantine", () => {
    const dealt = shards();
    expect(
      misplacedFiles(realdbFilesOnDisk(), { shards: dealt, quarantine: readQuarantine() }),
      `Each realdb file belongs in exactly one place: a ${JOB} shard (scripts/ci/realdb-files.mjs --shard) or ${QUARANTINE_FILE}. A realdb file that no job runs is green in CI and proves nothing; fix scripts/ci/realdb-files.mjs, or quarantine the file with its issue.`,
    ).toEqual([]);
    // The shards are the whole list, and nothing but it.
    expect(dealt.flat().sort()).toEqual(realdbFilesToRun());
  }, CENSUS_TIMEOUT_MS);

  it("names a file that is nowhere, in two places, or gone", () => {
    const [a, b, c, gone] = ["a", "b", "c", "gone"];
    const placed = { shards: [[a], [b]], quarantine: [c] };
    expect(misplacedFiles([a, b, c], placed)).toEqual([]);
    expect(misplacedFiles([a, b, c], { ...placed, quarantine: [] })).toEqual(["c: nowhere"]);
    expect(misplacedFiles([a, b, c], { ...placed, shards: [[a], [b, c]] })).toEqual(["c: shard 2, quarantine"]);
    expect(misplacedFiles([a, b, c], { ...placed, shards: [[a], [a, b]] })).toEqual(["a: shard 1, shard 2"]);
    expect(misplacedFiles([a, b, c], { ...placed, quarantine: [c, gone] })).toEqual(["gone: not on disk, quarantine"]);
  });

  it("has a time for every file a shard runs and for no other, and deals the shards level (ALP-1321, ALP-1461)", () => {
    // MUTATION: a new file, or one whose entry is removed, is named by the first check; a misspelt
    // or deleted file's entry by the second; `card-refund-earlier-key` at 2220 fails the third.
    const listed = realdbFilesToRun();
    expect(
      listed.filter((file) => !(REALDB_FILE_SECONDS[file] > 0)),
      "No time in scripts/ci/realdb-file-seconds.mjs for these files, so a shard could fill up unseen: run each on its own against a throwaway database (docs/TESTING.md) and add the seconds Vitest prints for it",
    ).toEqual([]);
    expect(
      Object.keys(REALDB_FILE_SECONDS).filter((file) => !listed.includes(file)),
      "scripts/ci/realdb-file-seconds.mjs times a file no shard runs: rename or drop its entry",
    ).toEqual([]);
    const totals = dealRealdbShards(listed, SHARD_COUNT).map(({ seconds }) => seconds);
    expect(
      Math.max(...totals) - Math.min(...totals),
      `Expected seconds per shard: ${totals.join(", ")}. The other files no longer even the shards out: one file is slower than a whole shard's share, so make it faster or split it.`,
    ).toBeLessThanOrEqual(UNMEASURED_FILE_SECONDS);
  }, CENSUS_TIMEOUT_MS);

  it("never runs a realdb suite by importing it into another file (#5679)", () => {
    const imports = realdbFilesToRun().flatMap((file) =>
      importedTestFiles(file, readCode(file)).map((target) => `${file} imports ${target}`),
    );
    expect(imports).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("reads every form of import of a test file, and no commented-out one", () => {
    const source = [
      'import "./a.realdb.test";',
      'import { b } from "./b.realdb.test.ts";',
      'await import("@/lib/c.realdb.test");',
      '// import "./d.realdb.test";',
      'import { e } from "./e";',
    ].join("\n");
    expect(importedTestFiles("src/x/own.realdb.test.ts", stripComments(source))).toEqual(["src/lib/c.realdb.test.ts", "src/x/a.realdb.test.ts", "src/x/b.realdb.test.ts"]);
  });

  it("has a job that sets RUN_CONCURRENCY_RACE_TESTS=1 and a database", () => {
    expect(job, `ci.yml has no \`${JOB}\` job`).not.toBe("");
    expect(job).toMatch(/\n {6}RUN_CONCURRENCY_RACE_TESTS: "1"\n/);
    expect(job).toContain("concurrency-race-postgres:");
    expect(job).toContain("CONCURRENCY_RACE_DATABASE_URL");
    expect(job).toContain("pnpm exec prisma migrate deploy");
    // As one job: 9m02s in PR CI (#4476), 16-18m on main by 8 Nov 2026, 32-35m
    // by 25 Nov, and a 36.5-minute test step on 2 Dec 2026. #5670 split it
    // into shards (five since ALP-1461); 25 leaves room over a shard's expected
    // time for a slow runner, and stays under the test shards' 45, so the shard
    // gate's wait is unchanged.
    expect(job).toMatch(/\n {4}timeout-minutes: 25\n/);
  });

  it("is a matrix of shards, each with its own database, whose count is held to one number (#5670)", () => {
    expect(LABEL, `the ${JOB} job's name is "<label> (${SHARD}/<count>)"`).toBe("Real-PostgreSQL suites");
    expect(SHARD_COUNT).toBe(5);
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

  it("runs the files the script lists for this shard, in isolated Vitest workers, without skipping", () => {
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
    // The after-file guards register when setup imports them, once per isolated file (#5679):
    // a shared worker would keep them for its first file only.
    expect(step).not.toMatch(/--no-isolate|--isolate[= ]false|--poolOptions/);
    expect(readFileSync(join(REPO_ROOT, "vitest.config.mts"), "utf8")).not.toMatch(/\bisolate\s*:/);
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

  it("lets nothing above a step make it pass without running (ALP-1137)", () => {
    // MUTATION: a `defaults.run.shell` of `bash -c "true {0}"` on the workflow or the job, the same
    // `shell:` on a step, or a `BASH_ENV` that exits first would each leave the shard green with no
    // suite run and no report checked. Nothing in ci.yml needs either.
    const { jobs, defaults } = parseWorkflowYaml(ci);
    const parsed = jobs[JOB] as WorkflowJob;
    expect(defaults, "ci.yml has workflow-level `defaults:`").toBeUndefined();
    expect(parsed.defaults, `${JOB} has job-level \`defaults:\``).toBeUndefined();
    expect(parsed.steps?.filter((step) => "shell" in step)).toEqual([]);
    expect(withoutComments(ci)).not.toContain("BASH_ENV");
  });

  it("downloads no history, and nothing a shard runs calls git (ALP-1232)", () => {
    // MUTATION (ALP-1232): `fetch-depth: 0` on the checkout fails with "the checkout sets
    // `fetch-depth: 0`"; `execFileSync("git", …)` in a shard's suite, or in a script one
    // starts such as `prisma/demo-seed.ts`, fails naming the suite and the script.
    const parsed = parseWorkflowYaml(ci).jobs[JOB] as WorkflowJob;
    expect(oneCommitCheckoutProblems(parsed, realdbFilesToRun(), readCode), ONE_COMMIT_CHECKOUT).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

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
    // this job by its display name (#5670: `--matrix <label>/<count>`) and fails on anything but success. A `needs:` edge
    // would let a skip here pass a required check, and a job-level `if:` or
    // `needs:` on this job could skip it; the poll is the one sanctioned
    // reference. `require-test-shards.test.mjs` proves the poll's behaviour.
    const name = /\n {4}name: (.+)\n/.exec(job)?.[1];
    expect(name).toBe(`${LABEL} (${SHARD}/${SHARD_COUNT})`);
    expect(job).not.toMatch(/\n {4}needs:/);

    const verify = withoutComments(jobBlock(ci, "verify"));
    const poll = verify
      .split("\n")
      .filter((line) => line.includes(VERIFY_GATE));
    expect(poll, "verify has exactly one gate poll").toHaveLength(1);
    // The gate's behaviour is pinned in `require-test-shards.test.mjs`.
    expect(poll[0]).toContain(`--matrix "${LABEL}/${SHARD_COUNT}"`);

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
