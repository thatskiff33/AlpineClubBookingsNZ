import { performance } from "node:perf_hooks";

import { escapeRegex } from "./escape-regex.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";

// #3431: this is the sole required-check bridge for independent jobs.
// `verify` runs it with the unit-test shard defaults and, since #4425, names
// its typecheck, lint and build jobs with `--job` (and, since #4907, the
// real-PostgreSQL job; since #5670 its four shards, with `--matrix`), so one
// poll gates all of them; `e2e.yml`'s required
// jobs run it with `--label`/`--count` for their matrix (#4397). The workflow
// contract tests (require-test-shards.test.mjs) check that these names match
// the jobs in both workflows.
export const EXPECTED_SHARD_COUNT = 4;
export const DEFAULT_SHARD_LABEL = "Test shard";
const POLL_INTERVAL_MS = 15_000;
/**
 * #5222: how long the gate waits is not a free number. An awaited job may sit
 * in the runner queue (`--max-queue-minutes`, 37 minutes seen on 17 Nov 2026)
 * and then run up to its own `timeout-minutes`; the caller passes the longest
 * of those as `--max-run-minutes`, and the workflow tests pin it to the jobs.
 * GitHub ends a job at its own limit and the gate fails at once on that
 * result, so this wait only ever fires for a job that never got a runner or
 * whose end GitHub never reported. The grace covers GitHub recording the end.
 */
export const RUN_END_GRACE_MINUTES = 5;

const PENDING_STATUSES = ["queued", "in_progress", "waiting", "pending", "requested"];

/** A matrix's job-name prefix, as `--label` and `--matrix` accept it: no parentheses. */
const SHARD_LABEL = /^[A-Za-z][\w -]*$/;

/**
 * A GitHub job name as `--upstream` and `--job` accept it. Parentheses are
 * allowed (a matrix job's name carries them; #4907 first needed them); a name
 * is only ever compared as an exact string, never built into a pattern or a
 * command.
 */
export const UPSTREAM_JOB_NAME = /^[A-Za-z][\w ()-]*$/;

/** A whole number of minutes from a `--max-*-minutes` flag, shared by both waiting gates. */
export function parseMaxWaitMinutes(value, flag = "--max-wait-minutes") {
  if (!/^[1-9]\d{0,2}$/.test(value ?? "")) throw new Error(`Invalid ${flag}: ${value}`);
  return Number(value) * 60_000;
}

/** #5222: the gate's whole wait, from its two allowances. */
export function shardGateWaitMs({ maxQueueMinutes, maxRunMinutes }) {
  return (maxQueueMinutes + maxRunMinutes + RUN_END_GRACE_MINUTES) * 60_000;
}

/**
 * #4397: the one rule both waiting gates use for their upstream jobs. A
 * matrix whose `needs:` failed is skipped before its names expand (GitHub
 * reports a placeholder such as `matrix.name`), and an artifact a failed job
 * never uploaded never appears, so waiting could only time out: throw at once
 * when a named upstream job has completed as anything but success.
 */
export function assertUpstreamSucceeded(jobs, upstream) {
  for (const name of upstream) {
    const job = jobs.find((item) => item?.name === name);
    if (job?.status === "completed" && job.conclusion !== "success") {
      throw new Error(`Upstream job "${name}" completed as ${job.conclusion ?? "unknown"}`);
    }
  }
}

/**
 * #4425: single jobs a gate requires by exact name (`--job`). Each must
 * appear exactly once and succeed; missing or still running is pending, and
 * any other completed conclusion, a skip included, fails at once.
 */
export function classifyRequiredJobs(jobs, required = []) {
  if (!Array.isArray(jobs)) throw new Error("GitHub returned no jobs array");
  const pending = [];
  for (const name of required) {
    const matches = jobs.filter((job) => job?.name === name);
    if (matches.length > 1) throw new Error(`Duplicate required job: ${name}`);
    const [job] = matches;
    if (!job) {
      pending.push(`missing "${name}"`);
    } else if (!jobSucceeded(job, `Required job "${name}"`)) {
      pending.push(`"${name}" ${job.status}`);
    }
  }
  return pending;
}

/** One job's state: true once it succeeded, false while it is still pending; any other conclusion or status throws. */
function jobSucceeded(job, what) {
  if (job.status === "completed") {
    if (job.conclusion !== "success") throw new Error(`${what} completed as ${job.conclusion ?? "unknown"}`);
    return true;
  }
  if (PENDING_STATUSES.includes(job.status)) return false;
  throw new Error(`${what} has unknown status ${job.status ?? "missing"}`);
}

/**
 * #5670: every further matrix a gate requires (`--matrix <label>`), each of
 * `count` shards named `<label> (<i>/<count>)`, held to the same rule as the
 * main one: every shard present once and successful; a missing or still
 * running shard is pending, and any other conclusion, or a shard number or
 * count that does not belong, fails at once. Pending entries carry the label.
 */
export function classifyMatrixJobs(jobs, matrices = [], count = EXPECTED_SHARD_COUNT) {
  return matrices.flatMap((label) => classifyTestShardJobs(jobs, count, label).map((entry) => `${label} ${entry}`));
}

export function classifyTestShardJobs(jobs, count = EXPECTED_SHARD_COUNT, label = DEFAULT_SHARD_LABEL, upstream = [], from = 1) {
  if (!Array.isArray(jobs)) throw new Error("GitHub returned no jobs array");
  if (from > count) throw new Error(`--from ${from} is past --count ${count}: nothing would be checked`);
  assertUpstreamSucceeded(jobs, upstream);
  const found = new Map();
  const pattern = new RegExp(`^${escapeRegex(label)} \\(([1-9]\\d*)\\/([1-9]\\d*)\\)$`);
  for (const job of jobs) {
    if (typeof job?.name !== "string" || !job.name.startsWith(`${label} (`)) continue;
    const match = pattern.exec(job.name);
    if (!match || Number(match[2]) !== count || Number(match[1]) > count) {
      throw new Error(`Unexpected ${label} job name: ${job.name}`);
    }
    const index = Number(match[1]);
    if (found.has(index)) throw new Error(`Duplicate ${label} job: ${job.name}`);
    found.set(index, job);
  }

  const pending = [];
  // `from` > 1: the calling job runs the shards before `from` itself
  // (`Playwright E2E` is shard 1 of the browser suite, #4397).
  if ([...found.keys()].some((index) => index < from)) {
    throw new Error(`${label} ${Math.min(...found.keys())}/${count} should be run by the gate job itself, not a separate job`);
  }
  for (let index = from; index <= count; index += 1) {
    const job = found.get(index);
    if (!job) {
      pending.push(`missing ${index}/${count}`);
      continue;
    }
    if (!jobSucceeded(job, `${label} ${index}/${count}`)) pending.push(`${index}/${count} ${job.status}`);
  }
  return pending;
}

/**
 * One GET against this repository's Actions API at `actions/<path>`: the one
 * copy of its validation, headers and timeout (#4397, #5356), shared by the
 * shard gate, the artifact wait and `resolve-main-push-base.mjs`.
 */
export async function getActionsApiJson({ apiUrl, repository, token, fetchImpl = fetch }, path, params = {}, what = "Actions") {
  if (!/^[-\w.]+\/[-\w.]+$/.test(repository ?? "")) throw new Error("Invalid GITHUB_REPOSITORY");
  if (!token) throw new Error(`GITHUB_TOKEN is required to read this run's ${what}`);
  const url = new URL(`repos/${repository}/actions/${path}`, `${new URL(apiUrl).toString().replace(/\/$/, "")}/`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(10_000),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub ${what} API returned HTTP ${response.status}`);
  return response.json();
}

/** One GET against one run's Actions API, `actions/runs/<runId>/<suffix>`. */
export async function getRunApiJson({ apiUrl, repository, runId, token, fetchImpl = fetch }, suffix, params = {}, what = "run") {
  if (!/^[1-9]\d*$/.test(String(runId ?? ""))) throw new Error("Invalid GITHUB_RUN_ID");
  return getActionsApiJson({ apiUrl, repository, token, fetchImpl }, `runs/${runId}/${suffix}`, params, what);
}

export async function getAttemptJobs({ apiUrl, repository, runId, attempt, token, fetchImpl = fetch }) {
  if (!/^[1-9]\d*$/.test(String(attempt ?? ""))) throw new Error("Invalid GITHUB_RUN_ATTEMPT");
  const jobs = [];
  for (let page = 1; page <= 20; page += 1) {
    const payload = await getRunApiJson({ apiUrl, repository, runId, token, fetchImpl }, `attempts/${attempt}/jobs`, { per_page: 100, page }, "jobs");
    if (!Array.isArray(payload?.jobs) || !Number.isSafeInteger(payload.total_count)) {
      throw new Error("GitHub jobs API returned an invalid job list");
    }
    jobs.push(...payload.jobs);
    if (jobs.length >= payload.total_count) {
      if (jobs.length !== payload.total_count) throw new Error("GitHub jobs API count changed during pagination");
      return jobs;
    }
    if (payload.jobs.length === 0) throw new Error("GitHub jobs API returned an incomplete page");
  }
  throw new Error("GitHub jobs API exceeded its pagination bound");
}

export async function requireTestShards({
  loadJobs,
  count = EXPECTED_SHARD_COUNT,
  label = DEFAULT_SHARD_LABEL,
  upstream = [],
  from = 1,
  required = [],
  matrices = [],
  now = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxQueueMinutes,
  maxRunMinutes,
  intervalMs = POLL_INTERVAL_MS,
}) {
  const maxWaitMs = shardGateWaitMs({ maxQueueMinutes, maxRunMinutes });
  if (!Number.isFinite(maxWaitMs)) throw new Error("The gate needs --max-queue-minutes and --max-run-minutes");
  const start = now();
  while (true) {
    const jobs = await loadJobs();
    const pending = [
      ...classifyTestShardJobs(jobs, count, label, upstream, from),
      ...classifyMatrixJobs(jobs, matrices, count),
      ...classifyRequiredJobs(jobs, required),
    ];
    if (pending.length === 0) return;
    if (now() - start >= maxWaitMs) {
      throw new Error(
        `Timed out after ${maxQueueMinutes} minutes' runner queue + ${maxRunMinutes} minutes' job limit + ${RUN_END_GRACE_MINUTES} minutes' grace`
        + ` waiting for ${label} jobs: ${pending.join(", ")}`,
      );
    }
    await sleep(intervalMs);
  }
}

/**
 * `--max-queue-minutes <n>` and `--max-run-minutes <n>` (required, #5222),
 * `--label <job name prefix>`, `--count <n>`, `--from <n>`, and repeatable
 * `--upstream <job name>`, `--job <job name>` and `--matrix <job name
 * prefix>` (#5670: another matrix of `--count` shards, all required); label
 * and count default to the unit-test matrix.
 */
export function parseShardGateArgs(argv) {
  const options = { label: DEFAULT_SHARD_LABEL, count: EXPECTED_SHARD_COUNT, upstream: [], from: 1, required: [], matrices: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    if (flag === "--label") {
      if (!SHARD_LABEL.test(value)) throw new Error(`Invalid --label: ${value}`);
      options.label = value;
    } else if (flag === "--matrix") {
      if (!SHARD_LABEL.test(value)) throw new Error(`Invalid --matrix: ${value}`);
      if (options.matrices.includes(value)) throw new Error(`Duplicate --matrix: ${value}`);
      options.matrices.push(value);
    } else if (flag === "--count") {
      if (!/^[1-9]\d?$/.test(value)) throw new Error(`Invalid --count: ${value}`);
      options.count = Number(value);
    } else if (flag === "--from") {
      if (!/^[1-9]\d?$/.test(value)) throw new Error(`Invalid --from: ${value}`);
      options.from = Number(value);
    } else if (flag === "--upstream") {
      if (!UPSTREAM_JOB_NAME.test(value)) throw new Error(`Invalid --upstream: ${value}`);
      options.upstream.push(value);
    } else if (flag === "--job") {
      if (!UPSTREAM_JOB_NAME.test(value)) throw new Error(`Invalid --job: ${value}`);
      if (options.required.includes(value)) throw new Error(`Duplicate --job: ${value}`);
      options.required.push(value);
    } else if (flag === "--max-queue-minutes" || flag === "--max-run-minutes") {
      options[flag === "--max-queue-minutes" ? "maxQueueMinutes" : "maxRunMinutes"] = parseMaxWaitMinutes(value, flag) / 60_000;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (options.from > options.count) throw new Error(`--from ${options.from} is past --count ${options.count}: nothing would be checked`);
  // A label holds no parentheses, so two labels' job names overlap only when
  // the labels are equal: each matrix owns its jobs alone.
  if (options.matrices.includes(options.label)) throw new Error(`--matrix ${options.label} repeats --label`);
  for (const [key, flag] of [["maxQueueMinutes", "--max-queue-minutes"], ["maxRunMinutes", "--max-run-minutes"]]) {
    if (options[key] === undefined) throw new Error(`${flag} is required`);
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  let label = DEFAULT_SHARD_LABEL;
  try {
    const options = parseShardGateArgs(process.argv.slice(2));
    label = options.label;
    await requireTestShards({
      ...options,
      loadJobs: () => getAttemptJobs({
        apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
        repository: process.env.GITHUB_REPOSITORY,
        runId: process.env.GITHUB_RUN_ID,
        attempt: process.env.GITHUB_RUN_ATTEMPT,
        token: process.env.GITHUB_TOKEN,
      }),
    });
    const matrices = options.matrices.map((name) => `, all ${options.count} "${name}" jobs`).join("");
    const also = options.required.length > 0 ? `, and ${options.required.map((name) => `"${name}"`).join(", ")},` : "";
    console.log(`All ${options.count - options.from + 1} "${label}" jobs${matrices}${also} passed in this run attempt.`);
  } catch (error) {
    console.error(`::error::Shard gate for "${label}" failed: ${error.message}`);
    process.exitCode = 1;
  }
}
