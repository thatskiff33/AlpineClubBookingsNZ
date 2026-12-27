import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { parseWorkflowYaml, type WorkflowJob } from "../../../scripts/lib/workflow-yaml.mjs";
import {
  OWN_JOB_FILES,
  QUARANTINE_FILE,
  RACE_PROTOCOL_JOB_ID,
  readQuarantine,
  realdbFilesForShard,
  realdbFilesToRun,
} from "../../../scripts/ci/realdb-files.mjs";
import { jobBlock, stepBlock, VERIFY_GATE, verifyPolledJobs } from "./helpers/ci-workflow";
import { importedTestFiles, reachedTestFiles } from "./helpers/imported-test-files";
import { ONE_COMMIT_CHECKOUT, oneCommitCheckoutProblems } from "./helpers/one-commit-checkout";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #4458: every real-PostgreSQL suite runs in CI, or is named in the quarantine.
 * "Runs" means by exactly one `realdb-all` shard, or by a required job of its
 * own that `OWN_JOB_FILES` names (ALP-1137), and never by both.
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

type Placement = { shards: readonly string[][]; quarantine: readonly string[]; ownJobs: typeof OWN_JOB_FILES };

/** Each realdb file that is not in exactly one place, with the places it is in. */
function misplacedFiles(onDisk: readonly string[], { shards, quarantine, ownJobs }: Placement): string[] {
  const places = new Map<string, string[]>(onDisk.map((file) => [file, []]));
  const put = (file: string, place: string) => places.set(file, [...(places.get(file) ?? ["not on disk"]), place]);
  shards.forEach((share, i) => share.forEach((file) => put(file, `shard ${i + 1}`)));
  quarantine.forEach((file) => put(file, "quarantine"));
  ownJobs.forEach(({ file, job: id }) => put(file, `own job ${id}`));
  return [...places].filter(([, at]) => at.length !== 1).map(([file, at]) => `${file}: ${at.join(", ") || "nowhere"}`);
}

const QUARANTINING_AN_IMPORT =
  "To quarantine a suite the race harness imports, also remove its import from the harness, or from the suite the harness reaches it through: every suite the harness runs must be in a shard as well.";

/** The suites `file` runs by importing them, at any depth, that no shard runs. */
const reachedInNoShard = (file: string, read: (file: string) => string, dealt: readonly string[][]) => {
  const inShard = new Set(dealt.flat());
  return reachedTestFiles(file, read).filter((suite) => !inShard.has(suite));
};
const readCode = (file: string) => stripComments(readFileSync(join(REPO_ROOT, file), "utf8"));

/**
 * Why an own-job entry does not prove its file as a shard would; empty when it
 * does. The commands are held to their whole text, so a filter
 * (`-t`), `--passWithNoTests` or `|| true` is a problem too.
 */
function ownJobProblems({ file, job: id }: (typeof OWN_JOB_FILES)[number], jobs: Record<string, WorkflowJob>): string[] {
  const own = jobs[id];
  if (!own) return [`ci.yml has no job "${id}"`];
  const problems: string[] = [];
  const steps = own.steps ?? [];
  const runs = steps.map((step) => String(step.run ?? ""));
  const command = `pnpm exec vitest run ${file} --reporter=default --reporter=json --outputFile.json=`;
  const runAt = runs.findIndex((run) => run.startsWith(command) && /^"[^"]+"$/.test(run.slice(command.length)));
  if (runAt < 0) problems.push(`"${id}" does not run ${file} with a JSON report`);
  else {
    if ({ ...own.env, ...(steps[runAt]?.env as Record<string, string>) }.RUN_CONCURRENCY_RACE_TESTS !== "1") {
      problems.push(`"${id}" does not set RUN_CONCURRENCY_RACE_TESTS=1`);
    }
    const check = `node scripts/ci/check-realdb-ran.mjs ${runs[runAt]!.slice(command.length)} --job ${id}`;
    const checkAt = runs.indexOf(check);
    if (checkAt <= runAt) problems.push(`"${id}" does not check afterwards that ${file} really ran`);
    // Another key, such as a `shell:` that ignores its script, could make either step do nothing.
    const extra = [runAt, checkAt].flatMap((at) => Object.keys(steps[at] ?? {})).filter((key) => !["name", "env", "run"].includes(key));
    if (extra.length > 0) problems.push(`"${id}" runs or checks ${file} in a step with \`${extra.join("`, `")}\``);
    // So could a variable, such as a `BASH_ENV` that exits first.
    const env = [runAt, checkAt].flatMap((at) => Object.keys(steps[at]?.env ?? {})).filter((name) => name !== "RUN_CONCURRENCY_RACE_TESTS");
    if (env.length > 0) problems.push(`"${id}" runs or checks ${file} with \`${env.join("`, `")}\` set`);
  }
  for (const key of ["if", "needs", "continue-on-error", "strategy", "defaults"]) {
    if (own[key] !== undefined) problems.push(`"${id}" has a job-level \`${key}\``);
  }
  if (steps.some((step) => step.if !== undefined || step["continue-on-error"] !== undefined)) {
    problems.push(`"${id}" has a conditional or advisory step`);
  }
  if (!verifyPolledJobs(jobs).includes(String(own.name))) problems.push(`"${id}" is not required: verify's poll does not name it`);
  return problems;
}

describe("every real-PostgreSQL suite runs in CI (#4458)", () => {
  it("finds the realdb files (the walk is not vacuous)", () => {
    expect(realdbFilesOnDisk().length).toBeGreaterThan(50);
  }, CENSUS_TIMEOUT_MS);

  it("has every realdb file on disk in exactly one shard, the quarantine or the own-job list", () => {
    const dealt = shards();
    // Also names a quarantine or own-job entry whose file is gone ("not on disk").
    // MUTATION (ALP-1137): `realdbFilesToRun` ignoring OWN_JOB_FILES names the protocol
    // file as "shard 3, own job advisory-lock-races"; quarantining it too fails as well.
    expect(
      misplacedFiles(realdbFilesOnDisk(), { shards: dealt, quarantine: readQuarantine(), ownJobs: OWN_JOB_FILES }),
      `Each realdb file belongs in exactly one place: a ${JOB} shard (scripts/ci/realdb-files.mjs --shard), ${QUARANTINE_FILE}, or OWN_JOB_FILES in scripts/ci/realdb-files.mjs. A realdb file that no job runs is green in CI and proves nothing; fix scripts/ci/realdb-files.mjs, or quarantine the file with its issue. ${QUARANTINING_AN_IMPORT}`,
    ).toEqual([]);
    // The shards are the whole list, and nothing but it.
    expect(dealt.flat().sort()).toEqual(realdbFilesToRun());
  }, CENSUS_TIMEOUT_MS);

  it("names a file that is nowhere, in two places, or gone", () => {
    const [a, b, c, gone] = ["a", "b", "c", "gone"];
    const placed = { shards: [[a], [b]], quarantine: [], ownJobs: [{ file: c, job: "own" }] };
    expect(misplacedFiles([a, b, c], placed)).toEqual([]);
    expect(misplacedFiles([a, b, c], { ...placed, ownJobs: [] })).toEqual(["c: nowhere"]);
    expect(misplacedFiles([a, b, c], { ...placed, shards: [[a], [b, c]] })).toEqual(["c: shard 2, own job own"]);
    expect(misplacedFiles([a, b, c], { ...placed, shards: [[a], [a, b]] })).toEqual(["a: shard 1, shard 2"]);
    expect(misplacedFiles([a, b, c], { ...placed, quarantine: [a, c] })).toEqual(["a: shard 1, quarantine", "c: quarantine, own job own"]);
    expect(misplacedFiles([a, b, c], { ...placed, ownJobs: [...placed.ownJobs, { file: c, job: "other" }] })).toEqual(["c: own job own, own job other"]);
    expect(misplacedFiles([a, b, c], { ...placed, ownJobs: [...placed.ownJobs, { file: gone, job: "own" }] })).toEqual(["gone: not on disk, own job own"]);
    expect(misplacedFiles([a, b, c], { ...placed, quarantine: [gone] })).toEqual(["gone: not on disk, quarantine"]);
  });

  it("proves each own-job file in its own job as a shard would, and that job is required (ALP-1137)", () => {
    const { jobs, defaults } = parseWorkflowYaml(ci);
    expect(OWN_JOB_FILES.length).toBeGreaterThan(0);
    // Either would reach every step that proves a file ran: a `shell` set for the whole
    // workflow, or a `BASH_ENV` set for it, for the job or through `$GITHUB_ENV`.
    expect(defaults, "ci.yml has workflow-level `defaults:`").toBeUndefined();
    expect(withoutComments(ci)).not.toContain("BASH_ENV");
    // MUTATION (ALP-1137): the job pointed at another file, its last step removed, its
    // RUN_CONCURRENCY_RACE_TESTS dropped, a BASH_ENV on that step, or its name taken off
    // verify's poll each fail here.
    expect(OWN_JOB_FILES.flatMap((entry) => ownJobProblems(entry, jobs))).toEqual([]);
  });

  it("names what an own job is missing", () => {
    const entry = OWN_JOB_FILES.find(({ job: id }) => id === RACE_PROTOCOL_JOB_ID)!;
    const file = entry.file;
    const problemsAfter = (change: (own: WorkflowJob & { steps: Array<Record<string, unknown>> }, jobs: Record<string, WorkflowJob>) => void) => {
      const { jobs } = parseWorkflowYaml(ci);
      const own = jobs[RACE_PROTOCOL_JOB_ID] as WorkflowJob & { steps: Array<Record<string, unknown>> };
      change(own, jobs);
      return ownJobProblems(entry, jobs);
    };
    const runOf = (own: { steps: Array<Record<string, unknown>> }) => own.steps.at(-2)!;
    const notRun = [`"${RACE_PROTOCOL_JOB_ID}" does not run ${file} with a JSON report`];
    const notChecked = [`"${RACE_PROTOCOL_JOB_ID}" does not check afterwards that ${file} really ran`];
    expect(ownJobProblems({ file, job: "no-such-job" }, parseWorkflowYaml(ci).jobs)).toEqual(['ci.yml has no job "no-such-job"']);
    expect(problemsAfter(() => {})).toEqual([]);
    expect(problemsAfter((own) => { runOf(own).run = String(runOf(own).run).replace(file, "src/lib/__tests__/other.realdb.test.ts"); })).toEqual(notRun);
    expect(problemsAfter((own) => { runOf(own).run = `${String(runOf(own).run)} -t "one case"`; })).toEqual(notRun);
    expect(problemsAfter((own) => { own.steps.pop(); })).toEqual(notChecked);
    expect(problemsAfter((own) => { own.steps.unshift(own.steps.pop()!); })).toEqual(notChecked);
    expect(problemsAfter((own) => { own.steps.at(-1)!.run = String(own.steps.at(-1)!.run).replace("race-protocol-report", "other-report"); })).toEqual(notChecked);
    expect(problemsAfter((own) => { runOf(own).env = {}; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" does not set RUN_CONCURRENCY_RACE_TESTS=1`]);
    expect(problemsAfter((own) => { own.if = "false"; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" has a job-level \`if\``]);
    expect(problemsAfter((own) => { own.steps[0]!["continue-on-error"] = "true"; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" has a conditional or advisory step`]);
    for (const at of [-1, -2]) {
      expect(problemsAfter((own) => { own.steps.at(at)!.shell = 'bash -c "true {0}"'; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" runs or checks ${file} in a step with \`shell\``]);
      expect(problemsAfter((own) => { own.steps.at(at)!.env = { RUN_CONCURRENCY_RACE_TESTS: "1", BASH_ENV: "exit.sh" }; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" runs or checks ${file} with \`BASH_ENV\` set`]);
    }
    expect(problemsAfter((own) => { own.defaults = { run: { shell: 'bash -c "true {0}"' } }; })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" has a job-level \`defaults\``]);
    expect(problemsAfter((own, jobs) => {
      for (const step of jobs.verify!.steps ?? []) step.run = String(step.run ?? "").replace(` --job "${String(own.name)}"`, "");
    })).toEqual([`"${RACE_PROTOCOL_JOB_ID}" is not required: verify's poll does not name it`]);
  });

  it("still runs every suite the race protocol imports in a shard, on its own (ALP-1137)", () => {
    // The protocol runs them all in one process, where one suite's leftovers can
    // hide another's fault; the shards are where each runs as a file.
    const files = OWN_JOB_FILES.map(({ file }) => file);
    expect(files.flatMap((file) => reachedTestFiles(file, readCode)).length, "the import scan is not vacuous").toBeGreaterThan(100);
    // MUTATION (ALP-1137): quarantining an imported suite names it here, also one reached only
    // through another suite, as `booking-ledger-projection-census-reviews.realdb.test.ts` is.
    const dealt = shards();
    expect(
      files.flatMap((file) => reachedInNoShard(file, readCode, dealt)),
      `run by the race protocol, but in no shard. ${QUARANTINING_AN_IMPORT}`,
    ).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("names a suite in no shard however deep its import is, and ends on a cycle", () => {
    const code: Record<string, string> = {
      "src/x/own.realdb.test.ts": 'import "./a.realdb.test";',
      "src/x/a.realdb.test.ts": 'import "./b.realdb.test";',
      "src/x/b.realdb.test.ts": 'import "./c.realdb.test"; import "./a.realdb.test"; import "./own.realdb.test";',
      "src/x/c.realdb.test.ts": "",
    };
    const [own, a, b, c] = Object.keys(code) as [string, string, string, string];
    const read = (file: string) => code[file]!;
    expect(reachedTestFiles(own, read)).toEqual([a, b, c]);
    expect(reachedInNoShard(own, read, [[a, b], [c]])).toEqual([]);
    expect(reachedInNoShard(own, read, [[a, b], []])).toEqual([c]);
    expect(reachedInNoShard(own, read, [[a], [c]])).toEqual([b]);
  });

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
      .filter((line) => line.includes(VERIFY_GATE));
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
