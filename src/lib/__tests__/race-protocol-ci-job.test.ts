import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { parseWorkflowYaml, type WorkflowJob } from "../../../scripts/lib/workflow-yaml.mjs";
import { GIT_CALL } from "../../../scripts/ci/check-workflow-suite-checkout-depth.mjs";
import { OWN_JOB_FILES } from "../../../scripts/ci/realdb-files.mjs";
import { RACE_PROTOCOL_JOB_ID, RACE_PROTOCOL_STEP_NAME, VERIFY_GATE, verifyPolledJobs } from "./helpers/ci-workflow";
import { reachedTestFiles } from "./helpers/imported-test-files";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #5672: the advisory-lock race protocol runs in a job of its own, and that job
 * blocks a merge exactly as the step did inside `migration-drift`.
 *
 * `concurrency-lock-races.realdb.test.ts` self-skips without
 * `RUN_CONCURRENCY_RACE_TESTS=1`, so a job that stops running it, runs it
 * without a database or can be skipped is green and proves nothing. The job is
 * required through `verify`'s same-attempt poll (`--job`), as the real-PostgreSQL
 * shards are (#4907), not as a status context of its own: GitHub counts a
 * skipped required check as passing, so the job must never carry a job-level
 * `if:` or `needs:`, and `verify` must name it by its display name. Read from the
 * parsed workflow, so a comment can neither satisfy nor trip a check here. The
 * poll's behaviour on a red, cancelled, skipped or missing job is
 * `require-test-shards.test.mjs`'s.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const workflowDir = join(REPO_ROOT, ".github/workflows");
const ciText = readFileSync(join(workflowDir, "ci.yml"), "utf8");
const jobs = parseWorkflowYaml(ciText).jobs;
const job = jobs[RACE_PROTOCOL_JOB_ID] as WorkflowJob;
// The display name `verify` polls, pinned here on purpose: a rename that parts it from
// the poll must fail. `require-test-shards.test.mjs` and `deployment-image-contracts.test.ts`
// pin it too, each for its own reason.
const NAME = "Advisory-lock race protocol";
const PROTOCOL_FILE = "src/lib/__tests__/concurrency-lock-races.realdb.test.ts";
const NO_SKIP_STEP_NAME = "Require the race protocol to have really run";
const REPORT = '"$RUNNER_TEMP/race-protocol-report.json"';
// The slowest complete run seen, 27 and 28 Dec 2026 (ALP-1228). When normal runs
// pass it, raise it to what they take and the job's limit with it.
const SLOWEST_NORMAL_RUN_MINUTES = 21;
const ROOM_MINUTES = 10;

const steps = () => (job.steps ?? []) as Array<Record<string, unknown>>;
const step = (name: string) => steps().find((candidate) => candidate.name === name);

describe("the advisory-lock race protocol's own CI job (#5672)", () => {
  it("is one job with one name, and runs the protocol file in exactly one step of ci.yml", () => {
    expect(job, `ci.yml has no \`${RACE_PROTOCOL_JOB_ID}\` job`).toBeDefined();
    expect(ciText.match(new RegExp(`^ {2}${RACE_PROTOCOL_JOB_ID}:$`, "gm"))).toHaveLength(1);
    expect(job.name).toBe(NAME);
    expect(Object.values(jobs).filter((other) => other.name === NAME)).toHaveLength(1);
    const runners = Object.entries(jobs).flatMap(([id, other]) =>
      ((other.steps ?? []) as Array<{ run?: string }>)
        .filter((candidate) => String(candidate.run ?? "").includes(PROTOCOL_FILE))
        .map(() => id),
    );
    // `migration-drift` no longer runs it: the file would run twice in a required check,
    // and the move that shortened that job would be undone.
    // MUTATION (#5672): the protocol step put back in `migration-drift` fails with
    // "expected [ 'migration-drift', … ] to deeply equal [ 'advisory-lock-races' ]";
    // renaming the job fails with "expected 'Advisory-lock race protocols' to be 'Advisory-lock race protocol'".
    expect(runners).toEqual([RACE_PROTOCOL_JOB_ID]);
    expect(runners).not.toContain("migration-drift");
  });

  it("is required through verify's same-attempt poll, by the exact display name", () => {
    // MUTATION (#5672): dropping `--job "Advisory-lock race protocol"` from the poll fails with
    // "expected [ 'Typecheck', 'Lint', … ] to include 'Advisory-lock race protocol'".
    const polls = (jobs.verify?.steps ?? []).filter((candidate) => String(candidate.run ?? "").startsWith(`${VERIFY_GATE} `));
    expect(polls, "verify has exactly one gate poll").toHaveLength(1);
    expect(verifyPolledJobs(jobs)).toContain(String(job.name));
    // Not a second required context: branch protection is untouched, and a
    // required name for this job would be a settings change (CONTRIBUTING.md).
    expect(polls[0]?.if).toBeUndefined();
    expect(polls[0]?.["continue-on-error"]).toBeUndefined();
  });

  it("can never be skipped, cancelled out of the gate or made advisory", () => {
    // A job-level `if:` or `needs:` could skip it; a skip would fail `verify` on
    // every pull request it applied to, and `continue-on-error` hides a red run.
    // MUTATION (#5672): a job-level `if:` fails with "expected 'github.event_name == 'push'' to be undefined";
    // `needs: verify` with "expected 'verify' to be undefined"; `continue-on-error: true`
    // with "expected 'true' to be undefined"; a step-level `if:` with
    // `step "Test advisory-lock race protocol …" is conditional`.
    expect(job.if).toBeUndefined();
    expect(job.needs).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    // A matrix changes the names GitHub reports for the job, so the poll's exact `--job`
    // match would never find it and `verify` would wait out its whole 110 minutes.
    // MUTATION (#5672): a one-value `strategy: matrix:` fails with "expected { matrix: { n: [ '1' ] } } to be undefined".
    expect(job.strategy).toBeUndefined();
    // Every step runs on every pull request and every push, as the protocol step
    // did in `migration-drift`: there is no change-scope step to skip it on.
    for (const candidate of steps()) {
      expect(candidate.if, `step "${String(candidate.name)}" is conditional`).toBeUndefined();
      expect(candidate["continue-on-error"], `step "${String(candidate.name)}" is advisory`).toBeUndefined();
    }
    expect(steps().some((candidate) => String(candidate.run ?? "").includes("change-scope"))).toBe(false);
  });

  it("has a time limit with room above its slowest normal run, under the test shards' (ALP-1228)", () => {
    // A cancelled run fails `verify` with no failed test to read: a slow checkout
    // did it twice in one night, when normal runs left 4 of the old 25 minutes.
    // MUTATION (ALP-1228): `timeout-minutes: 25` fails with "expected 25 to be greater than or equal to 31",
    // `45` with "expected 45 to be less than 45".
    const limit = Number(job["timeout-minutes"]);
    expect(limit).toBeGreaterThanOrEqual(SLOWEST_NORMAL_RUN_MINUTES + ROOM_MINUTES);
    expect(limit).toBeLessThan(Number(jobs["test-shard"]?.["timeout-minutes"]));
  });

  it("downloads no history, and nothing it runs calls git (ALP-1228)", () => {
    // Every branch and all history took 11 and 21 minutes to download on a slow
    // night, and nothing here reads them.
    // MUTATION (ALP-1228): `fetch-depth: 0` on the checkout fails with
    // "expected { 'fetch-depth': '0' } to not have property "fetch-depth"".
    const checkouts = steps().filter((candidate) => String(candidate.uses ?? "").startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with ?? {}).not.toHaveProperty("fetch-depth");
    const gitSteps = steps().filter((candidate) => /\bgit\b/.test(String(candidate.run ?? "")));
    expect(gitSteps.map((candidate) => candidate.name)).toEqual([]);
    // On one commit some git reads fail and others answer from the truncated
    // history without an error, so a suite that calls git may not join the harness.
    // `ci:workflowcheck` reads only the file a step names, not what it imports.
    // MUTATION (ALP-1228): `execFileSync("git", …)` or `execSync("git log")` in an imported suite
    // fails, naming that suite.
    const readCode = (file: string) => stripComments(readFileSync(join(REPO_ROOT, file), "utf8"));
    const suites = [PROTOCOL_FILE, ...reachedTestFiles(PROTOCOL_FILE, readCode)];
    expect(suites.length, "the import scan is not vacuous").toBeGreaterThan(100);
    expect(
      suites.filter((file) => GIT_CALL.test(readCode(file))),
      "the race job checks out one commit: leave a suite that needs history to a realdb-all shard",
    ).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("is reached only by verify's poll: nothing needs it, and no other job names it", () => {
    for (const file of readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))) {
      const parsed = parseWorkflowYaml(readFileSync(join(workflowDir, file), "utf8")).jobs;
      for (const [id, other] of Object.entries(parsed)) {
        if (file === "ci.yml" && id === RACE_PROTOCOL_JOB_ID) continue;
        const text = JSON.stringify(other);
        // MUTATION (#5672): `publish-ghcr-images` gaining `needs: advisory-lock-races` fails with
        // "ci.yml → publish-ghcr-images mentions the job id".
        expect(text, `${file} → ${id} mentions the job id`).not.toContain(RACE_PROTOCOL_JOB_ID);
        // The display name appears in `verify`'s poll and nowhere else.
        if (file === "ci.yml" && id === "verify") continue;
        expect(text, `${file} → ${id} names "${NAME}"`).not.toContain(NAME);
      }
    }
  });

  it("has a race service of its own: loopback, high port, dedicated database, the one pinned image", () => {
    const services = (job.services ?? {}) as Record<string, { image?: string; env?: Record<string, string>; ports?: string[] }>;
    // Only the race service: the drift database belongs to `migration-drift`.
    // MUTATION (#5672): a second service fails with "expected [ 'postgres', … ] to deeply equal
    // [ 'concurrency-race-postgres' ]"; a fixed `55442:5432` port with "expected [ '55442:5432' ]
    // to deeply equal [ '127.0.0.1:55442-65535:5432' ]".
    expect(Object.keys(services)).toEqual(["concurrency-race-postgres"]);
    const race = services["concurrency-race-postgres"];
    expect(race?.ports).toEqual(["127.0.0.1:55442-65535:5432"]);
    expect(race?.env?.POSTGRES_DB).toBe("concurrency_race_1881");
    // The same image as the race service `migration-drift` still carries (and
    // `deployment-image-contracts.test.ts` ties every one to the compose image).
    const drift = (jobs["migration-drift"]?.services ?? {}) as Record<string, { image?: string }>;
    expect(race?.image).toMatch(/^mirror\.gcr\.io\/library\/postgres:16-alpine@sha256:[a-f0-9]{64}$/);
    expect(race?.image).toBe(drift["concurrency-race-postgres"]?.image);
  });

  it("validates the endpoint, migrates it, then runs the protocol with RUN_CONCURRENCY_RACE_TESTS=1", () => {
    const names = steps().map((candidate) => String(candidate.name));
    const resolveAt = names.indexOf("Resolve dedicated race database endpoint");
    const migrateAt = names.indexOf("Migrate dedicated advisory-lock race database");
    const runAt = names.indexOf(RACE_PROTOCOL_STEP_NAME);
    expect(resolveAt).toBeGreaterThan(-1);
    expect(migrateAt).toBeGreaterThan(resolveAt);
    // MUTATION (#5672): dropping the migrate step fails with "expected -1 to be greater than 6";
    // dropping the step's `RUN_CONCURRENCY_RACE_TESTS` env with "expected undefined to be '1'".
    expect(runAt).toBeGreaterThan(migrateAt);
    const run = step(RACE_PROTOCOL_STEP_NAME) as { env?: Record<string, string>; run?: string };
    expect(run.env?.RUN_CONCURRENCY_RACE_TESTS).toBe("1");
    // The URL comes from the validated step through `GITHUB_ENV`, never restated here.
    expect(run.env?.CONCURRENCY_RACE_DATABASE_URL).toBeUndefined();
    // The one file, no filter, and a JSON report for the last step to measure.
    expect(run.run).toBe(`pnpm exec vitest run ${PROTOCOL_FILE} --reporter=default --reporter=json --outputFile.json=${REPORT}`);
    expect((step("Migrate dedicated advisory-lock race database") as { env?: Record<string, string> }).env?.DATABASE_URL).toBe(
      "${{ env.CONCURRENCY_RACE_DATABASE_URL }}",
    );
  });

  it("fails when the protocol file did not run or skipped a test, being the only job that runs it (ALP-1137)", () => {
    // No shard runs the file any more, so a skip here has nothing behind it. A
    // literal entry: an emptied list would hand the file back to a shard.
    expect(OWN_JOB_FILES).toContainEqual({ file: PROTOCOL_FILE, job: RACE_PROTOCOL_JOB_ID });
    const names = steps().map((candidate) => String(candidate.name));
    // Last, right after the run, on the run's own report.
    // MUTATION (ALP-1137): dropping the list entry fails with "expected [] to deep equally contain";
    // removing the step with "expected [ …(2) ] to deeply equal [ …(2) ]".
    expect(names.slice(-2)).toEqual([RACE_PROTOCOL_STEP_NAME, NO_SKIP_STEP_NAME]);
    expect(step(NO_SKIP_STEP_NAME)?.run).toBe(`node scripts/ci/check-realdb-ran.mjs ${REPORT} --job ${RACE_PROTOCOL_JOB_ID}`);
  });
});
