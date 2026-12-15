import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BaseSequencer } from "vitest/node";

// One home for the race-protocol job's id (INV-SSOT), shared with the TypeScript guards.
import { RACE_PROTOCOL_JOB_ID } from "../../src/lib/__tests__/helpers/ci-workflow.ts";
import { parseWorkflowYaml } from "../lib/workflow-yaml.mjs";
import { escapeRegex } from "./escape-regex.mjs";
import { parseArtifactWaitArgs } from "./wait-for-run-artifacts.mjs";
import {
  EXPECTED_SHARD_COUNT,
  classifyRequiredJobs,
  findJob,
  jobsNamed,
  PENDING_STATUSES,
  STARTED_STATUSES,
  classifyTestShardJobs,
  getAttemptJobs,
  MAX_API_ATTEMPTS,
  parseShardGateArgs,
  RUN_END_GRACE_MINUTES,
  requireTestShards,
  retryTransientApiFailure,
  waitingGatePollIntervalMs,
  shardGateWaitMs,
} from "./require-test-shards.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");
const workflow = parseWorkflowYaml(
  readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8"),
);

function shard(index, status = "completed", conclusion = "success") {
  return { name: `Test shard (${index}/${EXPECTED_SHARD_COUNT})`, status, conclusion };
}

const passed = () => Array.from({ length: EXPECTED_SHARD_COUNT }, (_, i) => shard(i + 1));

// #5670: the real-PostgreSQL matrix, by the label its `name:` carries. A name
// that is not `<label> (${{ matrix.shard }}/<count>)` leaves the label
// undefined, and the tests that use it fail.
const MATRIX_NAME_SUFFIX = ` (${"${{ matrix.shard }}"}/${EXPECTED_SHARD_COUNT})`;
const realdbJob = workflow.jobs["realdb-all"];
const REALDB_LABEL = realdbJob.name.endsWith(MATRIX_NAME_SUFFIX) ? realdbJob.name.slice(0, -MATRIX_NAME_SUFFIX.length) : undefined;
const realdbShard = (index, conclusion = "success", status = "completed") => ({ name: `${REALDB_LABEL} (${index}/${EXPECTED_SHARD_COUNT})`, status, conclusion });
const realdbPassed = () => Array.from({ length: EXPECTED_SHARD_COUNT }, (_, i) => realdbShard(i + 1));

const GATE = "node scripts/ci/require-test-shards.mjs";
// The jobs `verify` names by `--job`, each succeeded: typecheck, lint and the build
// (#4425), and the advisory-lock race protocol's own job (#5672).
const SINGLE_JOB_IDS = ["typecheck", "lint", "build", RACE_PROTOCOL_JOB_ID];
const singleJobsPassed = () => SINGLE_JOB_IDS.map((id) => ({ name: workflow.jobs[id].name, status: "completed", conclusion: "success" }));
// Any allowances will do where a test is not about the wait itself.
const ALLOW = { maxQueueMinutes: 60, maxRunMinutes: 45 };
// A clock past any wait from its second reading on: the gate's first timeout check fires.
const expiredClock = () => { let ms = 0; return () => (ms += 1e9); };
// The gate's clock and sleep for a test that lets it poll several times with the workflow's real
// job names: each sleep advances the clock by the poll interval and takes no real time. A job the
// gate never sees (a `name:` that no longer matches the poll) then ends in the gate's own "Timed
// out ... missing <job>" in milliseconds. On the real clock an instant `sleep` only queues
// microtasks, vitest's test timeout never fires, and the test spins for the gate's whole
// 110-minute wait.
const steppedClock = () => { let ms = 0; return { now: () => ms, sleep: async (step) => { ms += step; } }; };
const splitArgs = (command) => command.match(/"[^"]*"|\S+/g).map((arg) => arg.replace(/^"|"$/g, ""));
const verifyGateStep = () => workflow.jobs.verify.steps.find((step) => step.run?.startsWith(`${GATE} `) || step.run === GATE);

describe("required verify's independent test-shard gate", () => {
  it("preserves the required job name, avoids needs/job-level if, and gives every shard a full checkout", () => {
    const verify = workflow.jobs.verify;
    const matrixJob = workflow.jobs["test-shard"];
    expect(verify.needs).toBeUndefined();
    expect(verify.if).toBeUndefined();
    expect(verify["continue-on-error"]).toBeUndefined();
    expect(verify.permissions.actions).toBe("read");
    expect(verify.permissions.contents).toBe("read");
    const gateStep = verifyGateStep();
    expect(gateStep).toBeDefined();
    // The unit-test defaults: `verify` gates the whole matrix, not a slice.
    expect(parseShardGateArgs(splitArgs(gateStep.run.slice(GATE.length)))).toMatchObject({ label: "Test shard", count: EXPECTED_SHARD_COUNT, from: 1 });
    expect(gateStep?.if).toBeUndefined();
    expect(gateStep?.["continue-on-error"]).toBeUndefined();
    expect(verify.steps.some((step) => /(?:^|\s)p?npm test(?:\s|$)/.test(step.run ?? ""))).toBe(false);
    expect(matrixJob.if).toBeUndefined();
    expect(matrixJob["continue-on-error"]).toBeUndefined();
    // Both jobs run the suite/build under one effective test environment.
    // The pre-install workflow parser cannot expand YAML aliases, and a
    // workflow-wide env would reach unrelated jobs, so pin complete equality.
    expect(matrixJob.env).toEqual(verify.env);
    expect(matrixJob.strategy["fail-fast"]).toBe("false");
    expect(matrixJob.strategy.matrix.shard.map(Number)).toEqual([1, 2, 3, 4]);
    expect(matrixJob.strategy.matrix.shard).toHaveLength(EXPECTED_SHARD_COUNT);
    expect(matrixJob.name).toBe(`Test shard (${"${{ matrix.shard }}"}/${EXPECTED_SHARD_COUNT})`);
    expect(matrixJob.steps.find((step) => step.uses?.startsWith("actions/checkout"))?.with?.["fetch-depth"]).toBe("0");
    const testStep = matrixJob.steps.find((step) => step.run === `pnpm test --shard=${"${{ matrix.shard }}"}/${EXPECTED_SHARD_COUNT}`);
    expect(testStep).toBeDefined();
    expect(testStep?.if).toBeUndefined();
    expect(testStep?.["continue-on-error"]).toBeUndefined();
    expect(workflow.jobs.verify.steps.at(-1).name).toBe("File-size budget ratchet");
  });

  it("requires all expected successes, never accepting a partial or duplicate matrix", () => {
    expect(classifyTestShardJobs(passed())).toEqual([]);
    expect(classifyTestShardJobs(passed().slice(0, -1))).toEqual(["missing 4/4"]);
    expect(() => classifyTestShardJobs([...passed(), shard(1)])).toThrow(/Duplicate/);
    expect(() => classifyTestShardJobs([...passed(), { ...shard(1), name: "Test shard (5/4)" }])).toThrow(/Unexpected/);
    expect(() => classifyTestShardJobs([...passed(), { ...shard(1), name: "Test shard (1/3)" }])).toThrow(/Unexpected/);
  });

  it.each(["failure", "cancelled", "skipped", "neutral", "timed_out", "action_required", null])(
    "fails closed on a completed %s conclusion",
    (conclusion) => {
      const jobs = passed();
      jobs[2] = shard(3, "completed", conclusion);
      expect(() => classifyTestShardJobs(jobs)).toThrow(/Test shard 3\/4 completed as/);
    },
  );

  it("waits for not-yet-created and running shards, then accepts the complete attempt", async () => {
    let calls = 0;
    await expect(requireTestShards({
      loadJobs: async () => {
        calls += 1;
        if (calls === 1) return [];
        if (calls === 2) return [shard(1, "in_progress", null), ...passed().slice(1)];
        return passed();
      },
      ...ALLOW,
      sleep: async () => {},
    })).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it("times out when a shard never appears or finishes", async () => {
    let clock = 0;
    await expect(requireTestShards({
      loadJobs: async () => passed().slice(0, -1),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      maxQueueMinutes: 1,
      maxRunMinutes: 1,
    })).rejects.toThrow(/Timed out after 1 minutes' runner queue \+ 1 minutes' job limit \+ 5 minutes' grace waiting for Test shard jobs: missing 4\/4/);
  });

  it("fails closed on an API/auth error without treating it as an empty successful run", async () => {
    await expect(requireTestShards({ ...ALLOW, loadJobs: async () => { throw new Error("HTTP 403"); } }))
      .rejects.toThrow(/HTTP 403/);
  });
});

// #4425: typecheck, lint and the build with its proofs left `verify` for jobs
// of their own, which reach the required check only through `verify`'s gate
// step. Each must stay unconditional (a skipped job fails the gate, but a
// condition that is always false would fail every PR), run under `verify`'s
// environment, and be named exactly as the gate's `--job` names it.
describe("verify's typecheck, lint and build jobs (#4425)", () => {
  const SPLIT_JOBS = [
    { id: "typecheck", command: "pnpm run typecheck" },
    { id: "lint", command: "pnpm run lint" },
    { id: "build", command: "pnpm run build" },
  ];

  it("gates exactly these jobs, by the names GitHub reports them under", () => {
    const options = parseShardGateArgs(splitArgs(verifyGateStep().run.slice(GATE.length)));
    expect(options.required.toSorted()).toEqual([...SPLIT_JOBS.map(({ id }) => workflow.jobs[id].name), workflow.jobs[RACE_PROTOCOL_JOB_ID].name].toSorted());
    // #5670: the real-PostgreSQL shards are a matrix, gated by `--matrix`.
    expect(options.matrices).toEqual([REALDB_LABEL]);
  });

  it.each(SPLIT_JOBS)("$id has no needs/if/continue-on-error, verify's env, and runs `$command` unconditionally, not in verify", ({ id, command }) => {
    const job = workflow.jobs[id];
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.strategy).toBeUndefined();
    expect(job.env).toEqual(workflow.jobs.verify.env);
    // #5675: `Production build`'s step also proves from the build's log that the type check ran, so its `run` is
    // the build command piped through `tee` plus the check: it has a line that starts with the command. Every other
    // job's step stays exactly the command, so `pnpm run lint || true` still fails here.
    const runs = (item) => (id === "build" ? (item.run ?? "").split("\n").some((line) => line === command || line.startsWith(`${command} `)) : item.run === command);
    const step = job.steps.find(runs);
    expect(step, command).toBeDefined();
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    // `verify` must not run it too, however it is written.
    expect(workflow.jobs.verify.steps.some((item) => (item.run ?? "").split("\n").some((line) => line === command || line.startsWith(`${command} `)))).toBe(false);
  });

  // #4752: the test project's tsc program measured 9.0 GB on main, so an 8 GB
  // ceiling made the required gate fail by chance (OOM, exit 134). Keep 12 GB.
  it("gives the typecheck step at least a 12 GB heap", () => {
    const step = workflow.jobs.typecheck.steps.find((item) => item.run === "pnpm run typecheck");
    const heapMb = Number(/--max-old-space-size=(\d+)/.exec(step.env?.NODE_OPTIONS ?? "")?.[1]);
    expect(heapMb).toBeGreaterThanOrEqual(12288);
  });

  // #5164: `next build` type-checks the app project in a worker that inherits
  // NODE_OPTIONS, and a cold run peaked at about 4.6 GB (#5053), over Node's
  // ~4 GB default on the hosted runner. Every `next build` CI runs gets the
  // one ceiling ci.yml's `Build` step states the reason for. A census of every
  // workflow, not a named list, so a new build site cannot quietly miss it.
  it("gives every `next build` in CI the same 8 GB heap ceiling", () => {
    const HEAP = "--max-old-space-size=8192";
    const workflowsDir = path.join(root, ".github", "workflows");
    const sites = [];
    for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
      const parsed = parseWorkflowYaml(readFileSync(path.join(workflowsDir, file), "utf8"));
      for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          const where = `${file} → ${id} → ${step.name ?? step.uses ?? step.run}`;
          const run = step.run ?? "";
          if (/\bpnpm run build(?:\s|$)|\bnext build\b|server-only-boundary-selftest\.mjs/.test(run)) {
            sites.push(where);
            expect(step.env?.NODE_OPTIONS, where).toBe(HEAP);
          } else if (/\bdocker build\b/.test(run)) {
            sites.push(where);
            expect(run, where).toContain('--build-arg NODE_OPTIONS="${NODE_BUILD_OPTIONS}"');
            expect(job.env?.NODE_BUILD_OPTIONS, where).toBe(HEAP);
          } else if (step.uses?.startsWith("docker/build-push-action@")) {
            sites.push(where);
            expect(step.with?.["build-args"]?.split("\n"), where).toContain("NODE_OPTIONS=${{ env.NODE_BUILD_OPTIONS }}");
            expect(job.env?.NODE_BUILD_OPTIONS, where).toBe(HEAP);
          }
        }
      }
    }
    // Build + self-test, the Trivy image, two GHCR images, the E2E image and
    // its cache export, the rollover proof's image: the census is not empty.
    expect(sites.length, sites.join("\n")).toBeGreaterThanOrEqual(8);
    // The local E2E stack builds the same image through compose.
    const stack = readFileSync(path.join(root, "scripts", "e2e-stack.sh"), "utf8");
    expect(stack).toContain(`export NODE_BUILD_OPTIONS="\${NODE_BUILD_OPTIONS:-${HEAP}}"`);
  });

  it("keeps the build's output proofs after the build, in the build job, unconditional", () => {
    const steps = workflow.jobs.build.steps;
    const at = (needle) => steps.findIndex((step) => step.run?.includes(needle));
    const build = at("pnpm run build");
    for (const proof of ["check-prerendered-script-nonces.mjs", "check-website-prerender-manifest.mjs", "server-only-boundary-selftest.mjs"]) {
      expect(at(proof), proof).toBeGreaterThan(build);
      expect(steps[at(proof)].if, proof).toBeUndefined();
      expect(steps[at(proof)]["continue-on-error"], proof).toBeUndefined();
    }
    // The self-test clobbers `.next`, so it stays the last build-output consumer.
    expect(at("server-only-boundary-selftest.mjs")).toBe(steps.length - 1);
  });

  it("requires each named job to appear once and succeed, failing at once on any other conclusion", () => {
    const job = (name, status = "completed", conclusion = "success") => ({ name, status, conclusion });
    const names = ["Typecheck", "Lint"];
    expect(classifyRequiredJobs([job("Typecheck"), job("Lint"), job("Other", "completed", "failure")], names)).toEqual([]);
    expect(classifyRequiredJobs([job("Typecheck", "in_progress", null)], names)).toEqual(['"Typecheck" in_progress', 'missing "Lint"']);
    // A name is matched whole: a longer-named neighbour neither satisfies nor duplicates it.
    expect(classifyRequiredJobs([job("Typecheck 2"), job("Lint"), job("Lint (strict)")], names)).toEqual(['missing "Typecheck"']);
    expect(jobsNamed([job("E2E app image"), job("E2E app image 2")], "E2E app image")).toHaveLength(1);
    expect(findJob([job("E2E app image 2")], "E2E app image")).toBeUndefined();
    expect(Object.isFrozen(STARTED_STATUSES) && Object.isFrozen(PENDING_STATUSES)).toBe(true);
    for (const conclusion of ["failure", "cancelled", "skipped", "neutral", "timed_out", null]) {
      expect(() => classifyRequiredJobs([job("Typecheck", "completed", conclusion), job("Lint")], names)).toThrow(/Required job "Typecheck" completed as/);
    }
    expect(() => classifyRequiredJobs([job("Lint"), job("Lint")], names)).toThrow(/Duplicate required job: Lint/);
    expect(() => classifyRequiredJobs([job("Lint", "exploded", null)], ["Lint"])).toThrow(/unknown status exploded/);
    expect(() => parseShardGateArgs(["--job", "Lint", "--job", "Lint"])).toThrow(/Duplicate --job/);
    expect(() => parseShardGateArgs(["--job", "x\"; rm"])).toThrow(/Invalid --job/);
  });

  it("the gate waits for the shards AND the named jobs, and fails before the shards finish when one fails", async () => {
    const lint = (status, conclusion) => ({ name: "Lint", status, conclusion });
    let calls = 0;
    await expect(requireTestShards({
      required: ["Lint"],
      ...ALLOW,
      loadJobs: async () => (++calls === 1 ? [...passed(), lint("in_progress", null)] : [...passed(), lint("completed", "success")]),
      sleep: async () => {},
    })).resolves.toBeUndefined();
    expect(calls).toBe(2);
    await expect(requireTestShards({
      required: ["Lint"],
      ...ALLOW,
      loadJobs: async () => [shard(1, "in_progress", null), lint("completed", "failure")],
      sleep: async () => { throw new Error("waited instead of failing"); },
    })).rejects.toThrow(/Required job "Lint" completed as failure/);
  });
});

// #4907 (owner decision, 11 Nov 2026, option B): every real-PostgreSQL suite
// reaches the merge gate through `verify`'s poll, by the jobs' display names.
// #5670 split the job into four shards; the poll requires every one of them.
// `realdb-ci-coverage-census.test.ts` pins the job's wiring and its file split.
describe("verify's real-database gate requires every shard (#4907, #5670)", () => {
  const options = () => parseShardGateArgs(splitArgs(verifyGateStep().run.slice(GATE.length)));
  const otherJobs = () => [...passed(), ...singleJobsPassed()];
  const failAtOnce = async () => { throw new Error("waited instead of failing"); };

  it("runs the job as a matrix of the gate's shard count, named as the gate requires it", () => {
    expect(REALDB_LABEL).toBe("Real-PostgreSQL suites");
    expect(options()).toMatchObject({ count: EXPECTED_SHARD_COUNT, matrices: [REALDB_LABEL] });
    expect(realdbJob.strategy["fail-fast"]).toBe("false");
    expect(realdbJob.strategy.matrix.shard.map(Number)).toEqual(Array.from({ length: EXPECTED_SHARD_COUNT }, (_, i) => i + 1));
    expect(realdbJob.env.REALDB_SHARD).toBe(`${"${{ matrix.shard }}"}/${EXPECTED_SHARD_COUNT}`);
    expect(realdbJob.needs).toBeUndefined();
    expect(realdbJob.if).toBeUndefined();
    expect(realdbJob["continue-on-error"]).toBeUndefined();
  });

  it("passes when all four shards succeed", async () => {
    await expect(requireTestShards({ ...options(), loadJobs: async () => [...otherJobs(), ...realdbPassed()], sleep: failAtOnce }))
      .resolves.toBeUndefined();
  });

  for (const index of [1, 2, 3, 4]) {
    it.each(["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", null])(
      `fails verify at once when shard ${index}/4 is %s`,
      async (conclusion) => {
        const jobs = realdbPassed();
        jobs[index - 1] = realdbShard(index, conclusion);
        await expect(requireTestShards({ ...options(), loadJobs: async () => [...otherJobs(), ...jobs], sleep: failAtOnce }))
          .rejects.toThrow(new RegExp(`${escapeRegex(`${REALDB_LABEL} ${index}/4`)} completed as`));
      },
    );
  }

  it.each([1, 2, 3, 4])("fails verify when shard %i/4 is missing, though the other three passed", async (index) => {
    const jobs = realdbPassed().filter((_, i) => i !== index - 1);
    expect(jobs).toHaveLength(3);
    await expect(requireTestShards({
      ...options(), loadJobs: async () => [...otherJobs(), ...jobs], now: expiredClock(), sleep: async () => {},
    })).rejects.toThrow(new RegExp(`Timed out.*${escapeRegex(`${REALDB_LABEL} missing ${index}/4`)}`));
  });

  it("fails verify when this attempt has no real-database shard at all", async () => {
    await expect(requireTestShards({
      ...options(), loadJobs: async () => otherJobs(), now: expiredClock(), sleep: async () => {},
    })).rejects.toThrow(new RegExp(`Timed out.*${escapeRegex(`${REALDB_LABEL} missing 1/4`)}.*${escapeRegex(`${REALDB_LABEL} missing 4/4`)}`));
  });

  it("fails verify when a shard is still pending past the deadline", async () => {
    for (const status of ["queued", "in_progress"]) {
      const jobs = realdbPassed();
      jobs[1] = realdbShard(2, null, status);
      await expect(requireTestShards({
        ...options(), loadJobs: async () => [...otherJobs(), ...jobs], now: expiredClock(), sleep: async () => {},
      })).rejects.toThrow(new RegExp(`Timed out.*${escapeRegex(`${REALDB_LABEL} 2/4 ${status}`)}`));
    }
  });

  // The last is a matrix name GitHub never expanded, seen on a cancelled matrix job.
  it.each(["(5/4)", "(1/40)", "(0/4)", "(1/3)", "(all)", "(4/4 )", "(${{ matrix.shard }}/4)"])(
    "refuses a job named %s, which satisfies no shard",
    async (suffix) => {
      const stray = { name: `${REALDB_LABEL} ${suffix}`, status: "completed", conclusion: "success" };
      await expect(requireTestShards({ ...options(), loadJobs: async () => [...otherJobs(), ...realdbPassed(), stray], sleep: failAtOnce }))
        .rejects.toThrow(/Unexpected Real-PostgreSQL suites job name/);
      // Nor does it stand in for a missing shard.
      await expect(requireTestShards({ ...options(), loadJobs: async () => [...otherJobs(), ...realdbPassed().slice(1), stray], sleep: failAtOnce }))
        .rejects.toThrow(/Unexpected Real-PostgreSQL suites job name/);
    },
  );

  it("refuses a duplicate shard", async () => {
    await expect(requireTestShards({ ...options(), loadJobs: async () => [...otherJobs(), ...realdbPassed(), realdbShard(3)], sleep: failAtOnce }))
      .rejects.toThrow(/Duplicate Real-PostgreSQL suites job/);
  });

  it("cannot reuse a successful shard result from an earlier attempt", async () => {
    const urls = [];
    await expect(requireTestShards({
      ...options(),
      now: expiredClock(),
      sleep: async () => {},
      loadJobs: () => getAttemptJobs({
        apiUrl: "https://api.github.com",
        repository: "club/repo",
        runId: "123",
        attempt: "2",
        token: "test-token",
        fetchImpl: async (url) => {
          urls.push(url.pathname);
          // A run-wide lookup can include the successful first attempt.
          // Only the second attempt lacks shard 3.
          const jobs = url.pathname.includes("/attempts/2/")
            ? [...otherJobs(), ...realdbPassed().filter((_, i) => i !== 2)] : [...otherJobs(), ...realdbPassed()];
          return { ok: true, json: async () => ({ total_count: jobs.length, jobs }) };
        },
      }),
    })).rejects.toThrow(new RegExp(`Timed out.*${escapeRegex(`${REALDB_LABEL} missing 3/4`)}`));
    expect(urls).toEqual(["/repos/club/repo/actions/runs/123/attempts/2/jobs"]);
  });

  it("waits for the shards, then accepts their success", async () => {
    let calls = 0;
    await expect(requireTestShards({
      ...options(),
      loadJobs: async () => {
        calls += 1;
        if (calls === 1) return otherJobs();
        if (calls === 2) return [...otherJobs(), realdbShard(1, null, "in_progress"), ...realdbPassed().slice(1)];
        return [...otherJobs(), ...realdbPassed()];
      },
      ...steppedClock(),
    })).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it("parses --matrix, refusing a bad, repeated or duplicate label", () => {
    const allow = ["--max-queue-minutes", "1", "--max-run-minutes", "1"];
    expect(parseShardGateArgs([...allow, "--matrix", "A b", "--matrix", "C-d"]).matrices).toEqual(["A b", "C-d"]);
    expect(() => parseShardGateArgs([...allow, "--matrix", "A b", "--matrix", "A b"])).toThrow(/Duplicate --matrix/);
    expect(() => parseShardGateArgs([...allow, "--matrix", "Test shard"])).toThrow(/repeats --label/);
    for (const bad of ["Real (all)", "x\"; rm", "", "1abc"]) expect(() => parseShardGateArgs([...allow, "--matrix", bad]), bad).toThrow(/Invalid --matrix/);
    expect(() => parseShardGateArgs([...allow, "--matrix"])).toThrow(/needs a value/);
  });
});

// #5672: the advisory-lock race protocol moved out of `migration-drift` into a
// job of its own, which reaches the merge gate only through `verify`'s poll
// (`--job`), so a red, cancelled, timed-out, skipped or missing run of it must
// fail `verify` exactly as the step did inside the required job.
// `race-protocol-ci-job.test.ts` pins the job's wiring; this pins the poll's
// behaviour on the job's real name, read from the workflow.
describe("verify's gate requires the advisory-lock race protocol job (#5672)", () => {
  const options = () => parseShardGateArgs(splitArgs(verifyGateStep().run.slice(GATE.length)));
  const RACE_NAME = workflow.jobs[RACE_PROTOCOL_JOB_ID].name;
  const race = (conclusion = "success", status = "completed") => ({ name: RACE_NAME, status, conclusion });
  // Every other awaited job, passed: the race job is the only variable.
  const rest = () => [...passed(), ...realdbPassed(), ...singleJobsPassed().filter((job) => job.name !== RACE_NAME)];
  const failAtOnce = async () => { throw new Error("waited instead of failing"); };

  it("is named by --job, exactly as GitHub reports the job, with no job-level condition", () => {
    expect(RACE_NAME).toBe("Advisory-lock race protocol");
    expect(options().required).toContain(RACE_NAME);
    const job = workflow.jobs[RACE_PROTOCOL_JOB_ID];
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    // MUTATION (#5672): dropping `--job "Advisory-lock race protocol"` from `verify`'s poll fails the
    // whole describe (14 tests, among them "awaits exactly the jobs whose limits it is pinned to");
    // a job `timeout-minutes` of 60 fails with "expected 60 to be less than or equal to 45".
    expect(Number(job["timeout-minutes"])).toBeLessThanOrEqual(options().maxRunMinutes);
  });

  it("passes when it succeeds", async () => {
    await expect(requireTestShards({ ...options(), loadJobs: async () => [...rest(), race()], sleep: failAtOnce })).resolves.toBeUndefined();
  });

  it.each(["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", null])(
    "fails verify at once when it is %s",
    async (conclusion) => {
      await expect(requireTestShards({ ...options(), loadJobs: async () => [...rest(), race(conclusion)], sleep: failAtOnce }))
        .rejects.toThrow(new RegExp(`Required job "${escapeRegex(RACE_NAME)}" completed as`));
    },
  );

  it("fails verify when this attempt has no such job, though everything else passed", async () => {
    await expect(requireTestShards({ ...options(), loadJobs: async () => rest(), now: expiredClock(), sleep: async () => {} }))
      .rejects.toThrow(new RegExp(`Timed out.*missing "${escapeRegex(RACE_NAME)}"`));
  });

  it("waits while it queues and runs, then accepts its success; a run that never ends times out", async () => {
    let calls = 0;
    await expect(requireTestShards({
      ...options(),
      loadJobs: async () => [...rest(), ++calls === 1 ? race(null, "queued") : calls === 2 ? race(null, "in_progress") : race()],
      ...steppedClock(),
    })).resolves.toBeUndefined();
    expect(calls).toBe(3);
    await expect(requireTestShards({ ...options(), loadJobs: async () => [...rest(), race(null, "in_progress")], now: expiredClock(), sleep: async () => {} }))
      .rejects.toThrow(new RegExp(`Timed out.*"${escapeRegex(RACE_NAME)}" in_progress`));
  });

  it("refuses a duplicate of it", async () => {
    await expect(requireTestShards({ ...options(), loadJobs: async () => [...rest(), race(), race()], sleep: failAtOnce }))
      .rejects.toThrow(/Duplicate required job: Advisory-lock race protocol/);
  });
});

// #5222: `realdb-all` queued 37 minutes for a runner and ran 24 (PR #5176,
// run 43902903981, 17 Nov 2026), past the old flat 45-minute wait, so
// `verify` went red over a green run. The wait is now the runner-queue
// allowance plus the longest limit among the awaited jobs, each pinned here
// to the workflow, and `verify`'s own limit outlasts it.
describe("verify's gate outwaits every job it awaits (#5222)", () => {
  const options = () => parseShardGateArgs(splitArgs(verifyGateStep().run.slice(GATE.length)));
  // The gate's single jobs (`--job`) follow the first two; #5672 added the race protocol's.
  const awaited = () => ["test-shard", "realdb-all", "typecheck", "lint", "build", RACE_PROTOCOL_JOB_ID].map((id) => workflow.jobs[id]);
  // The longest runner queue seen before an awaited job started.
  const OBSERVED_QUEUE_MINUTES = 37;
  // Checkout, install and `verify`'s own gates before it starts polling.
  const PRE_GATE_MINUTES = 15;

  it("awaits exactly the jobs whose limits it is pinned to", () => {
    const names = awaited().map((job) => job.name);
    expect(names[0]).toBe(`Test shard${MATRIX_NAME_SUFFIX}`);
    expect(options().matrices.map((label) => `${label}${MATRIX_NAME_SUFFIX}`)).toEqual([names[1]]);
    expect(options().required.toSorted()).toEqual(names.slice(2).toSorted());
  });

  it("allows the longest awaited job its whole limit after a queue longer than any seen", () => {
    const limits = awaited().map((job) => Number(job["timeout-minutes"]));
    expect(limits.every((minutes) => Number.isInteger(minutes) && minutes > 0), String(limits)).toBe(true);
    expect(options().maxRunMinutes).toBe(Math.max(...limits));
    expect(options().maxQueueMinutes).toBeGreaterThan(OBSERVED_QUEUE_MINUTES);
  });

  it("is outlasted by verify's own timeout, so the gate's error is the one reported", () => {
    const waitMinutes = shardGateWaitMs(options()) / 60_000;
    expect(waitMinutes).toBe(options().maxQueueMinutes + options().maxRunMinutes + RUN_END_GRACE_MINUTES);
    expect(Number(workflow.jobs.verify["timeout-minutes"])).toBeGreaterThanOrEqual(PRE_GATE_MINUTES + waitMinutes);
  });

  it("passes when a real-database shard queues 37 minutes and runs 24, as the one job did in run 43902903981", async () => {
    const others = [...passed(), ...realdbPassed().slice(1), ...singleJobsPassed()];
    let clock = 0;
    const minutes = () => clock / 60_000;
    await expect(requireTestShards({
      ...options(),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      loadJobs: async () => {
        if (minutes() < 37) return [...others, realdbShard(1, null, "queued")];
        if (minutes() < 37 + 24) return [...others, realdbShard(1, null, "in_progress")];
        return [...others, realdbShard(1)];
      },
    })).resolves.toBeUndefined();
    expect(minutes()).toBeGreaterThanOrEqual(61);
  });

  it("still fails at once when a job fails late in a long wait", async () => {
    let clock = 0;
    await expect(requireTestShards({
      ...options(),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      loadJobs: async () => [...passed(), ...realdbPassed().slice(0, 3), realdbShard(4, clock < 90 * 60_000 ? null : "cancelled", clock < 90 * 60_000 ? "in_progress" : "completed")],
      required: [],
    })).rejects.toThrow(/Real-PostgreSQL suites 4\/4 completed as cancelled/);
    expect(clock).toBe(90 * 60_000);
  });
});

describe("attempt-scoped GitHub jobs read", () => {
  const options = {
    apiUrl: "https://api.github.com",
    repository: "club/repo",
    runId: "123",
    attempt: "2",
    token: "test-token",
  };

  it("reads every page of this run attempt, never a previous attempt", async () => {
    const urls = [];
    const fetchImpl = async (url, request) => {
      urls.push(url.toString());
      expect(request.headers.Authorization).toBe("Bearer test-token");
      const page = Number(url.searchParams.get("page"));
      return { ok: true, json: async () => ({ total_count: 101, jobs: page === 1 ? Array(100).fill({ name: "other" }) : [shard(1)] }) };
    };
    expect(await getAttemptJobs({ ...options, fetchImpl })).toHaveLength(101);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.includes("/runs/123/attempts/2/jobs?"))).toBe(true);
  });

  it("rejects missing credentials, HTTP errors, malformed lists and short pages", async () => {
    await expect(getAttemptJobs({ ...options, token: "" })).rejects.toThrow(/GITHUB_TOKEN/);
    await expect(getAttemptJobs({ ...options, fetchImpl: async () => ({ ok: false, status: 403 }) })).rejects.toThrow(/HTTP 403/);
    await expect(getAttemptJobs({ ...options, fetchImpl: async () => ({ ok: true, json: async () => ({ jobs: null }) }) })).rejects.toThrow(/invalid job list/);
    await expect(getAttemptJobs({ ...options, fetchImpl: async () => ({ ok: true, json: async () => ({ total_count: 1, jobs: [] }) }) })).rejects.toThrow(/incomplete page/);
  });
});

// #5362: with a 110-minute wait the gate makes many calls, and one HTTP 5xx,
// timeout or rate-limit refusal used to fail `verify`. These drive the real
// API reader through an injected fetch and clock: never the network or the
// calendar.
describe("the gate rides out transient Actions API failures, and only those (#5362)", () => {
  const context = { apiUrl: "https://api.github.com", repository: "club/repo", runId: "123", attempt: "1", token: "test-token" };
  const headers = (values = {}) => new Headers(values);
  const ok = (jobs = passed()) => ({ ok: true, status: 200, headers: headers(), json: async () => ({ total_count: jobs.length, jobs }) });
  const failed = (status, values) => ({ ok: false, status, headers: headers(values) });
  // A gate on an injected clock that its sleeps advance, reading through `fetchImpl`.
  const gate = (fetchImpl, extra = {}) => {
    const state = { clock: 0, sleeps: [], calls: 0, retries: 0 };
    const promise = requireTestShards({
      ...ALLOW,
      now: () => state.clock,
      sleep: async (ms) => { state.sleeps.push(ms); state.clock += ms; },
      onRetry: () => { state.retries += 1; },
      loadJobs: () => getAttemptJobs({ ...context, fetchImpl: async (...args) => { state.calls += 1; return fetchImpl(state, ...args); } }),
      ...extra,
    });
    return { state, promise };
  };

  it("passes after one HTTP 502 followed by success", async () => {
    const { state, promise } = gate((s) => (s.calls === 1 ? failed(502) : ok()));
    await expect(promise).resolves.toBeUndefined();
    expect(state.calls).toBe(2);
    expect(state.retries).toBe(1);
  });

  it("retries a fetch timeout, a network failure, a body cut off, a 429 and a rate-limit 403", async () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const dropped = { ok: true, status: 200, headers: headers(), json: async () => { throw new TypeError("terminated"); } };
    const firsts = [
      () => { throw timeout; },
      () => dropped,
      () => { throw new TypeError("fetch failed"); },
      () => failed(429),
      () => failed(403, { "x-ratelimit-remaining": "0" }),
      () => failed(403, { "retry-after": "30" }),
      () => failed(503),
    ];
    for (const first of firsts) {
      const { state, promise } = gate((s) => (s.calls === 1 ? first() : ok()));
      await expect(promise, String(first)).resolves.toBeUndefined();
      expect(state.retries, String(first)).toBe(1);
    }
  });

  it("fails at once on a 403 that is not a rate limit, any other 4xx, and an invalid payload", async () => {
    const answers = [
      [() => failed(403), /HTTP 403/],
      [() => failed(403, { "x-ratelimit-remaining": "42" }), /HTTP 403/],
      [() => failed(401), /HTTP 401/],
      [() => failed(404), /HTTP 404/],
      [() => ({ ok: true, status: 200, headers: headers(), json: async () => ({ jobs: "none" }) }), /invalid job list/],
      [() => ({ ok: true, status: 200, headers: headers(), json: async () => { throw new SyntaxError("Unexpected token"); } }), /not JSON/],
      [() => { throw new TypeError("Invalid URL"); }, /Invalid URL/],
    ];
    for (const [answer, error] of answers) {
      const { state, promise } = gate(() => answer());
      await expect(promise).rejects.toThrow(error);
      expect(state.calls, String(error)).toBe(1);
      expect(state.sleeps, String(error)).toEqual([]);
    }
  });

  it("fails a persistent rate-limit 403 after a bounded number of tries, with growing waits", async () => {
    const { state, promise } = gate(() => failed(403, { "x-ratelimit-remaining": "0" }));
    await expect(promise).rejects.toThrow(/HTTP 403/);
    expect(state.calls).toBe(MAX_API_ATTEMPTS);
    expect(state.sleeps).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
  });

  it("waits as long as GitHub asks, from the answer's own headers", async () => {
    const date = "Tue, 01 Dec 2026 21:00:00 GMT";
    const reset = String(Date.parse(date) / 1000 + 600);
    const { state, promise } = gate((s) => (s.calls === 1 ? failed(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset, date }) : ok()));
    await expect(promise).resolves.toBeUndefined();
    expect(state.sleeps).toEqual([600_000]);
    const asked = gate((s) => (s.calls === 1 ? failed(429, { "retry-after": "90" }) : ok()));
    await expect(asked.promise).resolves.toBeUndefined();
    expect(asked.state.sleeps).toEqual([90_000]);
  });

  it("falls back to the first backoff step when the asked wait is malformed", async () => {
    for (const value of ["1.5", "-5", "soon"]) {
      const { state, promise } = gate((s) => (s.calls === 1 ? failed(429, { "retry-after": value }) : ok()));
      await expect(promise, value).resolves.toBeUndefined();
      expect(state.sleeps, value).toEqual([5_000]);
    }
  });

  it("never retries past the gate's overall wait", async () => {
    // 1 + 1 + 5 minutes' wait; the API fails from minute 6 on, and the
    // backoff (5 s, 10 s, 20 s, 40 s ...) would carry it past minute 7.
    const waitMs = shardGateWaitMs({ maxQueueMinutes: 1, maxRunMinutes: 1 });
    const { state, promise } = gate(
      (s) => (s.clock < 6 * 60_000 ? ok(passed().slice(1)) : failed(500)),
      { maxQueueMinutes: 1, maxRunMinutes: 1 },
    );
    await expect(promise).rejects.toThrow(/HTTP 500, and a retry in \d+ s would pass the gate's wait/);
    expect(state.clock).toBeLessThan(waitMs);
    // A Retry-After longer than what is left fails at once rather than outliving the gate.
    const late = gate((s) => (s.calls === 1 ? failed(503, { "retry-after": String(200 * 60) }) : ok()));
    await expect(late.promise).rejects.toThrow(/would pass the gate's wait/);
    expect(late.state.sleeps).toEqual([]);
  });

  it("restarts a paginated read from page 1 after a failed page, never merging pages from two reads", async () => {
    // 101 jobs over two pages; page 2 fails once. A merge of the failed read's
    // page 1 with the retry's pages would count 201 jobs, or a stale job.
    const pages = [];
    let page2Calls = 0;
    const fetchImpl = async (url) => {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (page === 2 && (page2Calls += 1) === 1) return failed(502);
      const jobs = page === 1 ? Array.from({ length: 100 }, (_, i) => ({ name: `other ${i}`, status: "completed", conclusion: "success" })) : [shard(1)];
      return { ok: true, status: 200, headers: headers(), json: async () => ({ total_count: 101, jobs }) };
    };
    const jobs = await retryTransientApiFailure(() => getAttemptJobs({ ...context, fetchImpl }), {
      now: () => 0, sleep: async () => {}, deadline: 60_000, onRetry: () => {},
    });
    expect(pages).toEqual([1, 2, 1, 2]);
    expect(jobs).toHaveLength(101);
    expect(new Set(jobs.map((job) => job.name)).size).toBe(101);
  });

  it("refuses to retry without the gate's deadline, rather than retrying unbounded by the wait", async () => {
    await expect(retryTransientApiFailure(async () => "jobs", { now: () => 0, sleep: async () => {} }))
      .rejects.toThrow(/needs the gate's deadline/);
  });

  it("polls every 15 seconds for five minutes, then every minute, and lands its last poll on the wait's end", async () => {
    expect(waitingGatePollIntervalMs(0)).toBe(15_000);
    expect(waitingGatePollIntervalMs(5 * 60_000 - 1)).toBe(15_000);
    expect(waitingGatePollIntervalMs(5 * 60_000)).toBe(60_000);
    // Each read takes 7 s of the injected clock, so polls fall off the minute.
    const { state, promise } = gate((s) => { s.clock += 7_000; return ok(passed().slice(1)); });
    await expect(promise).rejects.toThrow(/Timed out/);
    const waitMs = shardGateWaitMs(ALLOW);
    // The last sleep ends on the wait's end; only that last read runs past it.
    expect(state.clock - 7_000).toBe(waitMs);
    // About one call a minute after the first five: far fewer than a flat 15 seconds' 440.
    expect(state.calls).toBeLessThan(140);
    expect(state.sleeps.filter((ms) => ms === 60_000).length).toBeGreaterThan(90);
  });
});

it("the CLI fails closed without a GitHub run identity", () => {
  // #5222: with both allowances, so it fails on the identity, not on a missing flag.
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "ci", "require-test-shards.mjs"), "--max-queue-minutes", "1", "--max-run-minutes", "1"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GITHUB_REPOSITORY: "", GITHUB_TOKEN: "" },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Shard gate for "Test shard" failed');
  expect(result.stderr).toMatch(/failed: (Invalid GITHUB_|GITHUB_TOKEN is required)/);
});

// #4397: e2e.yml's required jobs reuse this gate for their own matrices.
describe("the gate for another matrix (--label/--count)", () => {
  const e2e = (index, status = "completed", conclusion = "success") => ({ name: `E2E shard (${index}/3)`, status, conclusion });

  it("parses its arguments, defaulting to the unit-test matrix, and refuses anything else", () => {
    const allow = ["--max-queue-minutes", "25", "--max-run-minutes", "45"];
    expect(parseShardGateArgs(allow)).toEqual({ label: "Test shard", count: EXPECTED_SHARD_COUNT, maxQueueMinutes: 25, maxRunMinutes: 45, upstream: [], from: 1, required: [], matrices: [] });
    expect(parseShardGateArgs(["--label", "E2E shard", "--count", "3", ...allow])).toEqual({ label: "E2E shard", count: 3, maxQueueMinutes: 25, maxRunMinutes: 45, upstream: [], from: 1, required: [], matrices: [] });
    // #5222: no default wait. Each caller states its queue and run allowances.
    expect(() => parseShardGateArgs([])).toThrow(/--max-queue-minutes is required/);
    expect(() => parseShardGateArgs(["--max-queue-minutes", "25"])).toThrow(/--max-run-minutes is required/);
    expect(() => parseShardGateArgs([...allow, "--max-run-minutes", "0"])).toThrow(/Invalid --max-run-minutes: 0/);
    expect(() => parseShardGateArgs(["--max-wait-minutes", "75"])).toThrow(/Unknown argument/);
    expect(() => parseShardGateArgs(["--count", "0"])).toThrow(/Invalid --count/);
    expect(() => parseShardGateArgs(["--label", "x\"; rm"])).toThrow(/Invalid --label/);
    expect(() => parseShardGateArgs(["--label"])).toThrow(/needs a value/);
    expect(() => parseShardGateArgs(["--shards", "3"])).toThrow(/Unknown argument/);
  });

  it("counts only its own label's jobs, and fails closed on a skipped, cancelled, missing or duplicate one", () => {
    const unitShard = { name: "Test shard (1/4)", status: "in_progress", conclusion: null };
    expect(classifyTestShardJobs([e2e(1), e2e(2), e2e(3), unitShard], 3, "E2E shard")).toEqual([]);
    expect(classifyTestShardJobs([e2e(1), e2e(3, "queued", null)], 3, "E2E shard")).toEqual(["missing 2/3", "3/3 queued"]);
    expect(() => classifyTestShardJobs([e2e(1), e2e(2, "completed", "skipped"), e2e(3)], 3, "E2E shard")).toThrow(/E2E shard 2\/3 completed as skipped/);
    expect(() => classifyTestShardJobs([e2e(1, "completed", "cancelled")], 3, "E2E shard")).toThrow(/completed as cancelled/);
    expect(() => classifyTestShardJobs([e2e(1), e2e(1)], 3, "E2E shard")).toThrow(/Duplicate E2E shard/);
    expect(() => classifyTestShardJobs([{ name: "E2E shard (1/4)", status: "completed", conclusion: "success" }], 3, "E2E shard")).toThrow(/Unexpected E2E shard/);
  });

  it("fails at once when a named upstream job fails, instead of waiting out runners that will never expand", () => {
    // What GitHub reported in run 40247244343 for the skipped matrix.
    const placeholder = { name: "matrix.name", status: "completed", conclusion: "cancelled" };
    const image = (conclusion, status = "completed") => ({ name: "E2E app image", status, conclusion });
    const upstream = ["E2E app image", "E2E seeded database"];
    expect(() => classifyTestShardJobs([image("failure"), placeholder], 3, "E2E shard", upstream)).toThrow(/Upstream job "E2E app image" completed as failure/);
    expect(() => classifyTestShardJobs([image("cancelled")], 1, "E2E shard", upstream)).toThrow(/completed as cancelled/);
    // Still running or passed upstream: just pending.
    expect(classifyTestShardJobs([image(null, "in_progress"), placeholder], 1, "E2E shard", upstream)).toEqual(["missing 1/1"]);
    expect(classifyTestShardJobs([image("success")], 1, "E2E shard", upstream)).toEqual(["missing 1/1"]);
  });

  it("with --from, checks only the shards from that index and refuses one the gate job should have run", () => {
    expect(classifyTestShardJobs([e2e(2), e2e(3)], 3, "E2E shard", [], 2)).toEqual([]);
    expect(classifyTestShardJobs([e2e(2)], 3, "E2E shard", [], 2)).toEqual(["missing 3/3"]);
    expect(() => classifyTestShardJobs([e2e(2), e2e(3, "completed", "failure")], 3, "E2E shard", [], 2)).toThrow(/3\/3 completed as failure/);
    expect(() => classifyTestShardJobs([e2e(1), e2e(2), e2e(3)], 3, "E2E shard", [], 2)).toThrow(/run by the gate job itself/);
    expect(() => classifyTestShardJobs([], 3, "E2E shard", [], 4)).toThrow(/past --count/);
    expect(() => parseShardGateArgs(["--count", "3", "--from", "4"])).toThrow(/past --count/);
    expect(parseShardGateArgs(["--max-queue-minutes", "1", "--max-run-minutes", "1", "--upstream", "E2E app image", "--upstream", "E2E seeded database"]).upstream).toEqual(["E2E app image", "E2E seeded database"]);
  });

  it("with four shards (#5671), passes only when shards 2, 3 and 4 all succeeded", () => {
    const e4 = (index, status = "completed", conclusion = "success") => ({ name: `E2E shard (${index}/4)`, status, conclusion });
    expect(classifyTestShardJobs([e4(2), e4(3), e4(4)], 4, "E2E shard", [], 2)).toEqual([]);
    // Shard 1 green in the gate job plus 2 and 3 green is three of four: still waiting, never a pass.
    expect(classifyTestShardJobs([e4(2), e4(3)], 4, "E2E shard", [], 2)).toEqual(["missing 4/4"]);
    expect(classifyTestShardJobs([e4(2), e4(3), e4(4, "in_progress", null)], 4, "E2E shard", [], 2)).toEqual(["4/4 in_progress"]);
    for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) {
      expect(() => classifyTestShardJobs([e4(2), e4(3), e4(4, "completed", conclusion)], 4, "E2E shard", [], 2)).toThrow(new RegExp(`4/4 completed as ${conclusion}`));
    }
    // A job still named for the old three-shard layout is refused, not ignored.
    expect(() => classifyTestShardJobs([e4(2), e4(3), e4(4), e2e(3)], 4, "E2E shard", [], 2)).toThrow(/Unexpected E2E shard job name: E2E shard \(3\/3\)/);
    // Nor is a matrix name GitHub never expanded, seen on a cancelled matrix job.
    const unexpanded = { name: "E2E shard (${{ matrix.shard }}/4)", status: "completed", conclusion: "cancelled" };
    expect(() => classifyTestShardJobs([e4(2), e4(3), e4(4), unexpanded], 4, "E2E shard", [], 2)).toThrow(/Unexpected E2E shard job name/);
  });

  it("names the matrix in a timeout", async () => {
    let clock = 0;
    await expect(requireTestShards({
      loadJobs: async () => [e2e(1)],
      count: 3,
      label: "E2E shard",
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      ...ALLOW,
    })).rejects.toThrow(/waiting for E2E shard jobs: missing 2\/3, missing 3\/3/);
  });
});

describe("Vitest shard partition on the actual repository", () => {
  function listFiles() {
    const result = spawnSync(process.execPath, [
      path.join(root, "node_modules", "vitest", "vitest.mjs"),
      "list", "--filesOnly", "--json",
    ], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, DATABASE_URL: "postgresql://codex:codex@127.0.0.1:5432/codex_local" },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).map((entry) => path.relative(root, entry.file).replaceAll("\\", "/"));
  }

  it("assigns every file exactly once using Vitest's actual run sequencer", async () => {
    const all = listFiles();
    // `vitest list --shard` does not apply sharding in Vitest 5: only the RUN
    // path invokes BaseSequencer.shard. Feed the real discovered files to that
    // exact implementation instead of testing an ignored list flag.
    const parts = await Promise.all(Array.from({ length: EXPECTED_SHARD_COUNT }, async (_, i) => {
      const sequencer = new BaseSequencer({
        config: { root, shard: { index: i + 1, count: EXPECTED_SHARD_COUNT } },
      });
      const assigned = await sequencer.shard(all.map((file) => ({ moduleId: path.join(root, file) })));
      return assigned.map((spec) => path.relative(root, spec.moduleId).replaceAll("\\", "/"));
    }));
    const assigned = parts.flat();
    expect(new Set(assigned).size).toBe(assigned.length);
    expect(assigned.toSorted()).toEqual(all.toSorted());
    for (const file of [
      "src/lib/__tests__/frozen-test-clock.test.ts",
      "src/lib/__tests__/frozen-test-clock-opt-out.test.ts",
      "scripts/ci/check-workflow-suite-checkout-depth.test.mjs",
      "src/lib/__tests__/typecheck-project-coverage.test.ts",
    ]) {
      expect(assigned.filter((entry) => entry === file)).toHaveLength(1);
    }
  });
});

// #4397: e2e.yml's two required checks run browsers themselves (shard 1, and
// the multi-lodge project), wait for their inputs in a step rather than a
// `needs:`, and `Playwright E2E` also gates shards 2 to 4 (#5671). Pinned the way
// `verify` is above: a change that lets one go green without its tests
// passing must fail here, not on a merged pull request.
describe("e2e.yml's required jobs, their shards and the run action", () => {
  const e2ePath = path.join(root, ".github", "workflows", "e2e.yml");
  const e2e = parseWorkflowYaml(readFileSync(e2ePath, "utf8"));
  const action = parseWorkflowYaml(readFileSync(path.join(root, ".github", "actions", "e2e-run", "action.yml"), "utf8"));
  const shards = e2e.jobs["e2e-shard"];
  const needed = "inputs.needed != 'false'";
  const upstreamNames = shards.needs.replace(/[[\]]/g, "").split(",").map((id) => e2e.jobs[id.trim()].name);
  const runStep = (job) => job.steps.find((step) => step.uses === "./.github/actions/e2e-run");

  it.each([
    { id: "playwright", name: "Playwright E2E", wait: "true" },
    { id: "multi-lodge", name: "E2E multi-lodge", wait: "true" },
  ])("$name keeps its required name, has no needs/if, and really runs browsers after waiting for its inputs", ({ id, name, wait }) => {
    const job = e2e.jobs[id];
    expect(job.name).toBe(name);
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.permissions.actions).toBe("read");
    const run = runStep(job);
    expect(run).toBeDefined();
    expect(run.if).toBeUndefined();
    expect(run["continue-on-error"]).toBeUndefined();
    expect(run.with.needed).toBe("${{ steps.scope.outputs.needed }}");
    expect(run.with["wait-for-artifacts"]).toBe(wait);
    const scope = job.steps.find((step) => step.id === "scope");
    expect(scope?.run).toBe("node scripts/ci/e2e-scope.mjs");
    expect(scope?.if).toBeUndefined();
  });

  it("runs shard 1 and the multi-lodge project with exactly their own settings", () => {
    expect(e2e.jobs.playwright.env.E2E_SHARD).toBe("1/4");
    expect(e2e.jobs.playwright.env.E2E_MULTI_LODGE).toBeUndefined();
    expect(runStep(e2e.jobs.playwright).with["playwright-args"]).toBeUndefined();
    expect(e2e.jobs["multi-lodge"].env.E2E_MULTI_LODGE).toBe("1");
    expect(e2e.jobs["multi-lodge"].env.E2E_SHARD).toBeUndefined();
    expect(runStep(e2e.jobs["multi-lodge"]).with["playwright-args"]).toBe("--project=multi-lodge");
  });

  it("the image job ends at the upload on a pull request, so the shards that need it start then (#5675)", () => {
    const steps = e2e.jobs["e2e-image"].steps;
    const named = (name) => steps.find((step) => step.name === name);
    const build = named("Build app image");
    const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    const exportCache = named("Export the layer cache");
    // The export writes a cache only `main` can share; on a pull request it would only delay the shards.
    expect(exportCache.if).toBe("steps.scope.outputs.needed != 'false' && github.event_name == 'push'");
    expect(steps.indexOf(exportCache)).toBeGreaterThan(steps.indexOf(upload));
    // It is all cache hits only while its build args are the build's own.
    expect(exportCache.with["build-args"]).toBe(build.with["build-args"]);
    // No builder teardown after the upload on a hosted runner; a self-hosted one, kept between jobs, still tears down.
    expect(named("Set up Docker Buildx").with?.cleanup).toBe("${{ runner.environment != 'github-hosted' }}");
    // Every later step carries the export's own condition, so no step follows the upload on a pull request.
    // MUTATION: a step after the upload with `if: always()`, or one that runs on a pull request, fails here.
    const later = steps.slice(steps.indexOf(upload) + 1);
    expect(later.length).toBeGreaterThan(0);
    for (const step of later) expect(step.if, step.name).toBe(exportCache.if);
  });

  // ALP-919: the accessibility fixture contract runs in a required job, so a
  // change to the shared axe audit cannot break it with CI green.
  it("Playwright E2E runs the accessibility fixture contract on its own browser before shard 1", () => {
    const steps = e2e.jobs.playwright.steps;
    const scopeIf = "steps.scope.outputs.needed != 'false'";
    const contract = steps.find((step) => step.run === "pnpm run test:e2e:a11y-fixture");
    const browsers = steps.find((step) => step.uses === "./.github/actions/playwright-browsers");
    // MUTATION: dropping the step, giving it `continue-on-error` or an `if:`
    // other than the scope's (`always()`, or none, which runs it on a
    // docs-only pull request with no pnpm or browser installed) fails here.
    // So does giving it an `env:` (a PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH there
    // would swap Playwright's own Chromium for a path the runner may not have)
    // or changing its five-minute bound.
    expect(contract).toBeDefined();
    expect(contract.if).toBe(scopeIf);
    expect(contract["continue-on-error"]).toBeUndefined();
    expect(contract.env).toBeUndefined();
    expect(Number(contract["timeout-minutes"])).toBe(5);
    expect(browsers?.if).toBe(scopeIf);
    expect(browsers["continue-on-error"]).toBeUndefined();
    const at = (step) => steps.indexOf(step);
    const scope = steps.find((step) => step.id === "scope");
    const install = steps.find((step) => step.run === "pnpm install --frozen-lockfile");
    expect(scope).toBeDefined();
    expect(install).toBeDefined();
    expect(at(scope)).toBeLessThan(at(browsers));
    expect(at(install)).toBeLessThan(at(browsers));
    expect(at(browsers)).toBeLessThan(at(contract));
    expect(at(contract)).toBeLessThan(at(runStep(e2e.jobs.playwright)));
  });

  it("Playwright E2E gates exactly shards 2 to 4, failing at once on an upstream failure", () => {
    const gateStep = e2e.jobs.playwright.steps.find((step) => step.run?.startsWith("node scripts/ci/require-test-shards.mjs"));
    expect(gateStep?.if).toBeUndefined();
    expect(gateStep?.["continue-on-error"]).toBeUndefined();
    expect(e2e.jobs.playwright.steps.indexOf(gateStep)).toBeGreaterThan(e2e.jobs.playwright.steps.indexOf(runStep(e2e.jobs.playwright)));
    const options = parseShardGateArgs(gateStep.run.replace("node scripts/ci/require-test-shards.mjs", "").match(/"[^"]*"|\S+/g).map((arg) => arg.replace(/^"|"$/g, "")));
    // #5671: four shards. Every place that names the count says the same
    // one, so the gate waits for exactly the matrix jobs that exist, and the
    // jobs together run every shard from 1 to the count once.
    expect(options).toMatchObject({ label: "E2E shard", count: 4, from: 2 });
    const { count } = options;
    expect(options.upstream).toEqual(upstreamNames);
    expect(e2e.jobs.playwright.env.E2E_SHARD).toBe(`1/${count}`);
    expect(shards.name).toBe(`E2E shard (${"${{ matrix.shard }}"}/${count})`);
    expect(shards.strategy.matrix.shard.map(Number)).toEqual(Array.from({ length: count - 1 }, (_, i) => i + 2));
    expect(shards.env.E2E_SHARD).toBe(`${"${{ matrix.shard }}"}/${count}`);
    expect(shards.if).toBeUndefined();
    expect(shards["continue-on-error"]).toBeUndefined();
    expect(shards.strategy["fail-fast"]).toBe("false");
    // The names the run action downloads are the ones the jobs upload.
    const downloads = action.runs.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with.name);
    expect(downloads).toEqual(["e2e-app-image-${{ github.run_id }}", "e2e-seeded-db-${{ github.run_id }}"]);
    const shardRun = runStep(shards);
    expect(shardRun.with["wait-for-artifacts"]).toBe("false");
    expect(shardRun.with["playwright-args"]).toBeUndefined();
    expect(shardRun.if).toBeUndefined();
    // The time budget, stated. The gate starts after shard 1, which itself
    // waited for the image, so it must outwait a shard's own run plus the
    // runner queue it can sit in (25 min measured in run 40248216639). The
    // job outlasts setup, the artifact wait, its own shard and the gate, so
    // the gate's own error reports before the job times out.
    const QUEUE_MINUTES = 25;
    const SETUP_MINUTES = 10;
    const OWN_SHARD_MINUTES = 30;
    expect(options.maxQueueMinutes).toBeGreaterThanOrEqual(QUEUE_MINUTES);
    expect(options.maxRunMinutes).toBe(Number(shards["timeout-minutes"]));
    const gateMinutes = shardGateWaitMs(options) / 60_000;
    const artifactWait = parseArtifactWaitArgs(action.runs.steps.find((step) => step.run?.startsWith("node scripts/ci/wait-for-run-artifacts.mjs")).run.replaceAll("${{ github.run_id }}", "1").replace("node scripts/ci/wait-for-run-artifacts.mjs", "").match(/"[^"]*"|\S+/g).map((arg) => arg.replace(/^"|"$/g, "")));
    const waitMinutes = artifactWait.maxWaitMs / 60_000;
    expect(waitMinutes).toBeGreaterThanOrEqual(Number(e2e.jobs["e2e-image"]["timeout-minutes"]));
    expect(Number(e2e.jobs.playwright["timeout-minutes"])).toBeGreaterThan(SETUP_MINUTES + waitMinutes + OWN_SHARD_MINUTES + gateMinutes);
    expect(Number(e2e.jobs["multi-lodge"]["timeout-minutes"])).toBeGreaterThan(SETUP_MINUTES + waitMinutes + OWN_SHARD_MINUTES);
  });

  it("the run action prepares and runs Playwright, skippable only on an explicit needed=false, and waits on the right inputs", () => {
    const steps = action.runs.steps;
    for (const command of ["bash scripts/e2e-stack.sh prepare", "bash scripts/e2e-stack.sh run ${{ inputs.playwright-args }}"]) {
      const step = steps.find((item) => item.run === command);
      expect(step, command).toBeDefined();
      expect(step.if).toBe(needed);
      expect(step["continue-on-error"]).toBeUndefined();
    }
    const wait = steps.find((item) => item.run?.startsWith("node scripts/ci/wait-for-run-artifacts.mjs"));
    expect(wait?.if).toBe(`${needed} && inputs.wait-for-artifacts == 'true'`);
    expect(wait?.["continue-on-error"]).toBeUndefined();
    const command = wait.run.replace("node scripts/ci/wait-for-run-artifacts.mjs", "").replaceAll("${{ github.run_id }}", "4397");
    const args = parseArtifactWaitArgs(command.match(/"[^"]*"|\S+/g).map((arg) => arg.replace(/^"|"$/g, "")));
    expect(args.artifacts).toEqual(["e2e-app-image-4397", "e2e-seeded-db-4397"]);
    // The names the image and database jobs upload.
    const text = readFileSync(e2ePath, "utf8");
    expect(text).toContain("name: e2e-app-image-${{ github.run_id }}");
    expect(text).toContain("name: e2e-seeded-db-${{ github.run_id }}");
    expect(args.upstream).toEqual(upstreamNames);
    for (const step of steps) {
      if (step.if?.includes("inputs.needed")) expect(step.if).toMatch(/inputs\.needed != 'false'/);
      expect(step["continue-on-error"]).toBeUndefined();
    }
  });

  it("skips heavy steps only on an explicit needed=false, never on a missing answer", () => {
    const text = readFileSync(e2ePath, "utf8") + readFileSync(path.join(root, ".github", "actions", "e2e-run", "action.yml"), "utf8");
    expect(text).not.toMatch(/needed == 'true'/);
    for (const job of Object.values(e2e.jobs)) {
      for (const step of job.steps) {
        if (step.if?.includes("steps.scope")) expect(step.if).toMatch(/steps\.scope\.outputs\.needed != 'false'/);
      }
    }
  });

  it("keeps every secret out of the seeded-database artifact", () => {
    const text = readFileSync(e2ePath, "utf8");
    expect(text.slice(text.indexOf("\n  e2e-db:"))).toContain("bash scripts/e2e-stack.sh snapshot");
    expect(JSON.stringify(e2e.jobs["e2e-db"])).not.toMatch(/\bsecrets\b/);
    expect(e2e.env).toBeUndefined();
    const stack = readFileSync(path.join(root, "scripts", "e2e-stack.sh"), "utf8");
    const body = (name) => stack.slice(stack.indexOf(`\n${name}() {`), stack.indexOf("\n}\n", stack.indexOf(`\n${name}() {`)));
    for (const name of ["seed_database", "snapshot", "reset_database", "capture_fixture_date"]) {
      expect(stack.indexOf(`\n${name}() {`), `${name}() must exist`).toBeGreaterThan(-1);
      expect(body(name), name).not.toMatch(/seed-stripe-credentials|STRIPE/);
    }
    const called = [...body("snapshot").matchAll(/^\s*([a-z_]+)(?:\s|$)/gm)].map((match) => match[1]);
    const checkedOrBuiltin = new Set(["seed_database", "reset_database", "capture_fixture_date", "local", "echo", "mkdir", "compose", "cp", "snapshot"]);
    expect(called.filter((name) => !checkedOrBuiltin.has(name))).toEqual([]);
    expect(stack.slice(stack.indexOf("prepare() {"))).toContain("e2e/setup/seed-stripe-credentials.ts");
  });
});

// #5192: `ubuntu-latest` is a moving label. While GitHub rolled it from 24.04
// to 26.04, the same commit got either image by chance, and on 26.04 the
// runner's newer `pg_dump` broke the required roles proof against the
// PostgreSQL 16 service. Every job in every workflow names one pinned image;
// moving to a newer one changes this constant and every workflow together
// (#5193 made the move to 26.04).
describe("every workflow job runs on the one pinned runner image (#5192)", () => {
  const RUNNER_IMAGE = "ubuntu-26.04";

  it("names the pinned image on every job, never a moving label", () => {
    const workflowsDir = path.join(root, ".github", "workflows");
    const jobs = [];
    for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
      const parsed = parseWorkflowYaml(readFileSync(path.join(workflowsDir, file), "utf8"));
      for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        // A job that calls a reusable workflow has no runner of its own.
        if (job.uses) continue;
        jobs.push(`${file} → ${id}`);
        expect(job["runs-on"], `${file} → ${id}`).toBe(RUNNER_IMAGE);
      }
    }
    // Vacuity guard: the census read real workflows.
    expect(jobs.length).toBeGreaterThanOrEqual(30);
  });
});

// #5362: CONTRIBUTING.md (Branch protection) carries the one human-readable
// table of each gate's limits, and the workflows set the real numbers. This
// reads both and fails when they part, so the table cannot drift. It reads the
// files only; it changes no workflow.
describe("the CONTRIBUTING.md gate-limits table matches the workflows (#5362)", () => {
  const workflowsDir = path.join(root, ".github", "workflows");
  const contributing = readFileSync(path.join(root, "CONTRIBUTING.md"), "utf8");
  const HEADER = "| Gate | Runner queue | Longest job limit | Total wait | Gate job's limit |";

  // The table's body rows, from the header to the first line that is not a row.
  const tableRows = () => {
    const lines = contributing.split(/\r?\n/);
    // Runs of spaces collapsed, so re-padding the table's columns does not fail this.
    const start = lines.findIndex((line) => line.replace(/ +/g, " ").trim() === HEADER);
    expect(start, "the limits table's header row").toBeGreaterThan(-1);
    const rows = [];
    for (const line of lines.slice(start + 2)) {
      if (!line.startsWith("|")) break;
      const cells = line.split("|").slice(1, -1).map((cell) => cell.replace(/ +/g, " ").trim());
      expect(cells, line).toHaveLength(5);
      rows.push({ line, gate: cells[0].match(/^`([^`]+)`/)?.[1], cells });
    }
    return rows;
  };

  // Every gate step in every workflow, with the job it runs in.
  const gateSteps = () => {
    const found = [];
    for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
      const parsed = parseWorkflowYaml(readFileSync(path.join(workflowsDir, file), "utf8"));
      for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (!step.run?.startsWith(`${GATE} `)) continue;
          found.push({ where: `${file} → ${id}`, jobs: parsed.jobs, job, name: job.name ?? id, options: parseShardGateArgs(splitArgs(step.run.slice(GATE.length))) });
        }
      }
    }
    return found;
  };

  const leadingMinutes = (cell) => {
    const match = cell.match(/^(\d+)(?:\s|$)/);
    expect(match, `a cell that starts with its minutes: ${cell}`).not.toBeNull();
    return Number(match[1]);
  };

  it("has one row per gate step in the workflows, and no other", () => {
    const steps = gateSteps();
    // Vacuity guard: both known gates were read.
    expect(steps.length).toBeGreaterThanOrEqual(2);
    expect(tableRows().map((row) => row.gate).toSorted()).toEqual(steps.map((step) => step.name).toSorted());
  });

  it("states each gate's queue and run flags, its total wait and its job's timeout-minutes", () => {
    const rows = new Map(tableRows().map((row) => [row.gate, row]));
    for (const step of gateSteps()) {
      const row = rows.get(step.name);
      expect(row, `a table row for ${step.where}`).toBeDefined();
      const [, queue, longest, total, gateLimit] = row.cells;
      expect(leadingMinutes(queue), `${step.where}: runner queue`).toBe(step.options.maxQueueMinutes);
      expect(leadingMinutes(longest), `${step.where}: longest job limit`).toBe(step.options.maxRunMinutes);
      expect(leadingMinutes(total), `${step.where}: total wait`).toBe(shardGateWaitMs(step.options) / 60_000);
      expect(leadingMinutes(gateLimit), `${step.where}: gate job's limit`).toBe(Number(step.job["timeout-minutes"]));
    }
  });

  it("names jobs in the longest-limit column whose timeout-minutes are the figures it gives", () => {
    // A matrix job's name is written with `n` for its shard number:
    // `Real-PostgreSQL suites (n/4)` names `Real-PostgreSQL suites (${{ matrix.shard }}/4)`.
    const jobsByName = (jobs) => Object.values(jobs).map((job) => ({
      name: String(job.name ?? "").replaceAll("${{ matrix.shard }}", "n"),
      minutes: Number(job["timeout-minutes"]),
    }));
    const rows = new Map(tableRows().map((row) => [row.gate, row]));
    let checked = 0;
    for (const step of gateSteps()) {
      const cell = rows.get(step.name).cells[2];
      // `45 (`Test shard`; `Real-PostgreSQL suites (n/4)` is 25)`: the first name
      // carries the leading figure, and any `<name>` is N carries its own.
      const first = cell.match(/^\d+ \(`([^`]+)`/)?.[1];
      expect(first, `${step.where}: the job the longest limit belongs to`).toBeDefined();
      const owner = jobsByName(step.jobs).filter((job) => job.name.startsWith(first));
      expect(owner, `${step.where}: one job named ${first}`).toHaveLength(1);
      expect(owner[0].minutes, `${step.where}: ${first}`).toBe(leadingMinutes(cell));
      checked += 1;
      for (const [, name, minutes] of cell.matchAll(/`([^`]+)` is (\d+)/g)) {
        const job = jobsByName(step.jobs).find((candidate) => candidate.name === name);
        expect(job, `${step.where}: a job named ${name}`).toBeDefined();
        expect(job.minutes, `${step.where}: ${name}`).toBe(Number(minutes));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  it("names the retry and poll constants by name, each declared in the gate's module, never restating a value", () => {
    const start = contributing.indexOf("**A waiting gate rides out a brief Actions API outage");
    expect(start, "the retry paragraph").toBeGreaterThan(-1);
    const section = contributing.slice(start, contributing.indexOf("**The PR-body gates read", start));
    // `GITHUB_TOKEN` is the token's name, not a constant.
    const named = [...new Set([...section.matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((match) => match[1]))].filter((name) => name !== "GITHUB_TOKEN");
    expect(named.length).toBeGreaterThanOrEqual(7);
    const source = readFileSync(path.join(root, "scripts", "ci", "require-test-shards.mjs"), "utf8");
    for (const name of named) expect(source, name).toMatch(new RegExp(`^(?:export )?const ${name} = `, "m"));
    // A figure in seconds or tries would drift from the constants silently.
    expect(section).not.toMatch(/\b\d+ (?:seconds?|tries|calls|minutes)\b/);
  });
});
