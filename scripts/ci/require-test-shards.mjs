import { performance } from "node:perf_hooks";

import { escapeRegex } from "./escape-regex.mjs";
import { isRateLimited, requestedWaitMs } from "../lib/github-rate-limit.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";

// #3431: this is the sole required-check bridge for independent jobs.
// `verify` runs it with the unit-test shard defaults and, since #4425, names
// its typecheck, lint and build jobs with `--job` (and, since #4907, the
// real-PostgreSQL job; since #5670 its shards, with `--matrix`), so one
// poll gates all of them; `e2e.yml`'s required
// jobs run it with `--label`/`--count` for their matrix (#4397). The workflow
// contract tests (require-test-shards.test.mjs) check that these names match
// the jobs in both workflows.
/** The unit-test matrix's shards. Any other matrix states its own count to the gate (ALP-1461). */
export const EXPECTED_SHARD_COUNT = 4;
export const DEFAULT_SHARD_LABEL = "Test shard";
/**
 * #5362: both waiting gates poll every `FAST_POLL_INTERVAL_MS` for their first
 * `FAST_POLL_MINUTES`, when a fast run is about to finish, then every
 * `SLOW_POLL_INTERVAL_MS`, so a long wait spends little of the repository's
 * shared `GITHUB_TOKEN` request budget (1,000 an hour per repository:
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github_token-in-github-actions).
 * The cost: a job that ends after the first minutes is seen up to one slow
 * interval later.
 */
const FAST_POLL_INTERVAL_MS = 15_000;
const FAST_POLL_MINUTES = 5;
const SLOW_POLL_INTERVAL_MS = 60_000;

/** How long a waiting gate sleeps before its next poll, `elapsedMs` into its wait. */
export function waitingGatePollIntervalMs(elapsedMs) {
  return elapsedMs < FAST_POLL_MINUTES * 60_000 ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
}

/** The next poll's sleep, never past the wait's end: the last poll lands on it. */
export function nextPollDelayMs({ elapsedMs, remainingMs, pollIntervalMs = waitingGatePollIntervalMs }) {
  return Math.min(pollIntervalMs(elapsedMs), Math.max(0, remainingMs));
}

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

/** GitHub's job `status` vocabulary, named once for both waiting gates (#5362, INV-SSOT). */
export const JOB_COMPLETED = "completed";
/** The one `conclusion` that passes a gate. */
const JOB_SUCCESS = "success";
const JOB_IN_PROGRESS = "in_progress";
/** A job that is running or done: one that has started. */
export const STARTED_STATUSES = Object.freeze([JOB_IN_PROGRESS, JOB_COMPLETED]);
/** Not done yet; any status outside these and `JOB_COMPLETED` fails the gate. */
export const PENDING_STATUSES = Object.freeze(["queued", JOB_IN_PROGRESS, "waiting", "pending", "requested"]);

/** Every job named exactly `name`: equality, never a prefix, so "E2E app image 2" is not "E2E app image". */
export function jobsNamed(jobs, name) {
  return jobs.filter((item) => item?.name === name);
}

/** The job named exactly `name`, if the listing has one. */
export function findJob(jobs, name) {
  return jobsNamed(jobs, name)[0];
}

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
    const job = findJob(jobs, name);
    if (job?.status === JOB_COMPLETED && job.conclusion !== JOB_SUCCESS) {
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
    const matches = jobsNamed(jobs, name);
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
  if (job.status === JOB_COMPLETED) {
    if (job.conclusion !== JOB_SUCCESS) throw new Error(`${what} completed as ${job.conclusion ?? "unknown"}`);
    return true;
  }
  if (PENDING_STATUSES.includes(job.status)) return false;
  throw new Error(`${what} has unknown status ${job.status ?? "missing"}`);
}

/**
 * #5670: every further matrix a gate requires (`--matrix <label>/<count>`), each
 * of its own `count` shards (ALP-1461) named `<label> (<i>/<count>)`, held to the
 * same rule as the main one: every shard present once and successful; a missing or still
 * running shard is pending, and any other conclusion, or a shard number or
 * count that does not belong, fails at once. Pending entries carry the label.
 */
export function classifyMatrixJobs(jobs, matrices = []) {
  return matrices.flatMap(({ label, count }) => classifyTestShardJobs(jobs, count, label).map((entry) => `${label} ${entry}`));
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

/** How long one Actions API request may take, body included, before it counts as a transient failure. */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * #5362: an Actions API failure that a later try can get past: HTTP 5xx, 429,
 * a 403 that is a rate-limit refusal, or a request that timed out or never
 * reached GitHub. `retryAfterMs` is how long GitHub asked us to wait, when it
 * said. Every other failure is a plain `Error` and fails the gate at once.
 */
export class TransientActionsApiError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = "TransientActionsApiError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** The error for a non-OK answer: transient for 5xx, 429 and a rate-limit 403, otherwise final. */
function failedResponseError(response, what) {
  const message = `GitHub ${what} API returned HTTP ${response.status}`;
  const { status, headers } = response;
  if (status >= 500 || isRateLimited(status, headers)) return new TransientActionsApiError(message, requestedWaitMs(headers));
  return new Error(message);
}

/** A request that timed out or never reached GitHub; anything else a fetch throws is final. */
function isTransientFetchFailure(error) {
  return error?.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed");
}

/**
 * One GET against this repository's Actions API at `actions/<path>`: the one
 * copy of its validation, headers and timeout (#4397, #5356), shared by the
 * shard gate, the artifact wait and `resolve-main-push-base.mjs`. A failure a
 * later try can get past throws `TransientActionsApiError` (#5362); this
 * makes one request only, and `retryTransientApiFailure` decides on a retry.
 */
export async function getActionsApiJson({ apiUrl, repository, token, fetchImpl = fetch }, path, params = {}, what = "Actions") {
  if (!/^[-\w.]+\/[-\w.]+$/.test(repository ?? "")) throw new Error("Invalid GITHUB_REPOSITORY");
  if (!token) throw new Error(`GITHUB_TOKEN is required to read this run's ${what}`);
  const url = new URL(`repos/${repository}/actions/${path}`, `${new URL(apiUrl).toString().replace(/\/$/, "")}/`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const transient = (error) => new TransientActionsApiError(`GitHub ${what} API request failed: ${error.message}`);
  let response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch (error) {
    throw isTransientFetchFailure(error) ? transient(error) : error;
  }
  if (!response.ok) throw failedResponseError(response, what);
  try {
    return await response.json();
  } catch (error) {
    // A body that arrived and is not JSON is final; any other failure here is
    // the body not arriving whole: the timeout fired or the connection dropped.
    if (error instanceof SyntaxError) throw new Error(`GitHub ${what} API returned a body that is not JSON`);
    throw transient(error);
  }
}

/**
 * #5362: how many times one read is tried, and the backoff between tries
 * (5, 10, 20, 40, then 60 seconds), so about two and a half minutes of
 * outage is ridden out. GitHub's own requested wait wins when it is longer.
 */
export const MAX_API_ATTEMPTS = 6;
const FIRST_RETRY_DELAY_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

/** The wait before try `attempt + 1`, after `attempt` transient failures. */
function apiRetryDelayMs(attempt, retryAfterMs) {
  const backoff = Math.min(FIRST_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  return Math.max(backoff, retryAfterMs ?? 0);
}

/**
 * Runs `load`, retrying it after a `TransientActionsApiError` with bounded
 * backoff (#5362). It never sleeps past `deadline`, the waiting gate's own
 * end on the `now` clock: a retry that could not start before then fails
 * at once with the last error, so a retry never lengthens the gate's wait.
 * Any other error, and the last of `MAX_API_ATTEMPTS`, is thrown unchanged.
 */
export async function retryTransientApiFailure(load, { now, sleep, deadline, onRetry = warnRetry }) {
  if (!Number.isFinite(deadline)) throw new Error("A retry needs the gate's deadline");
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await load();
    } catch (error) {
      if (!(error instanceof TransientActionsApiError) || attempt >= MAX_API_ATTEMPTS) throw error;
      const delayMs = apiRetryDelayMs(attempt, error.retryAfterMs);
      if (now() + delayMs >= deadline) {
        throw new Error(`${error.message}, and a retry in ${Math.ceil(delayMs / 1000)} s would pass the gate's wait`);
      }
      onRetry(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}

function warnRetry(error, attempt, delayMs) {
  console.log(`::warning::${error.message}; retrying in ${Math.ceil(delayMs / 1000)} s (try ${attempt + 1} of ${MAX_API_ATTEMPTS})`);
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
  pollIntervalMs = waitingGatePollIntervalMs,
  onRetry,
}) {
  const maxWaitMs = shardGateWaitMs({ maxQueueMinutes, maxRunMinutes });
  if (!Number.isFinite(maxWaitMs)) throw new Error("The gate needs --max-queue-minutes and --max-run-minutes");
  const start = now();
  const deadline = start + maxWaitMs;
  while (true) {
    const jobs = await retryTransientApiFailure(loadJobs, { now, sleep, deadline, onRetry });
    const pending = [
      ...classifyTestShardJobs(jobs, count, label, upstream, from),
      ...classifyMatrixJobs(jobs, matrices),
      ...classifyRequiredJobs(jobs, required),
    ];
    if (pending.length === 0) return;
    if (now() - start >= maxWaitMs) {
      throw new Error(
        `Timed out after ${maxQueueMinutes} minutes' runner queue + ${maxRunMinutes} minutes' job limit + ${RUN_END_GRACE_MINUTES} minutes' grace`
        + ` waiting for ${label} jobs: ${pending.join(", ")}`,
      );
    }
    await sleep(nextPollDelayMs({ elapsedMs: now() - start, remainingMs: deadline - now(), pollIntervalMs }));
  }
}

/**
 * `--max-queue-minutes <n>` and `--max-run-minutes <n>` (required, #5222),
 * `--label <job name prefix>`, `--count <n>`, `--from <n>`, and repeatable
 * `--upstream <job name>`, `--job <job name>` and `--matrix <job name
 * prefix>/<n>` (#5670: another matrix, of `n` shards, all required); label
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
      // The label and count its job names carry, `<label> (1/<count>)`.
      const match = /^(.*)\/([1-9]\d?)$/.exec(value);
      if (!match || !SHARD_LABEL.test(match[1])) throw new Error(`Invalid --matrix: ${value} (expected <label>/<count>)`);
      const [, label, count] = match;
      if (options.matrices.some((matrix) => matrix.label === label)) throw new Error(`Duplicate --matrix: ${label}`);
      options.matrices.push({ label, count: Number(count) });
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
  if (options.matrices.some((matrix) => matrix.label === options.label)) throw new Error(`--matrix ${options.label} repeats --label`);
  for (const [key, flag] of [["maxQueueMinutes", "--max-queue-minutes"], ["maxRunMinutes", "--max-run-minutes"]]) {
    if (options[key] === undefined) throw new Error(`${flag} is required`);
  }
  return options;
}

/** What the gate logs once every job it requires has passed. */
export function shardGatePassedMessage({ label, count, from, matrices, required }) {
  const others = matrices.map((matrix) => `, all ${matrix.count} "${matrix.label}" jobs`).join("");
  const also = required.length > 0 ? `, and ${required.map((name) => `"${name}"`).join(", ")},` : "";
  return `All ${count - from + 1} "${label}" jobs${others}${also} passed in this run attempt.`;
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
    console.log(shardGatePassedMessage(options));
  } catch (error) {
    console.error(`::error::Shard gate for "${label}" failed: ${error.message}`);
    process.exitCode = 1;
  }
}
