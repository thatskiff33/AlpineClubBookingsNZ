/**
 * Whether each scheduled workflow is still being run on its schedule
 * (Sekreton ALP-905).
 *
 * The run list read on 13 Dec 2026 showed no scheduled run of
 * `money-mutation.yml` created from 11 Nov to 11 Dec 2026, and nothing had said
 * so. The status board (`scripts/status-board.mjs`) reads this module every time it is
 * built and warns on a schedule that has gone quiet. A failing run is a
 * different matter and is already visible on the run itself; this is only
 * about a run that never happened.
 *
 * ONE LIST, READ FROM THE WORKFLOW FILES (INV-SSOT). The scheduled workflows
 * are whichever files under `.github/workflows` on the default branch declare
 * `on.schedule`, read through `parseWorkflowYaml`, and each one's cadence is
 * its own `cron`. Nothing here names a workflow or a cadence, so a new
 * scheduled workflow is covered the day it merges.
 *
 * FAIL CLOSED. No read is caught. A listing, file, workflow record or run list
 * that cannot be read, or that comes back in another shape, rejects: the board
 * is then not rebuilt and the previous one stays in place. "Could not read"
 * must never render as "healthy", nor as "has never run".
 *
 * NO CLOCK OF ITS OWN. `now` is always the caller's, so tests run on the frozen
 * test clock and the board's only time is the one it prints.
 *
 * Node built-ins only: the scheduled job checks out `scripts/` and installs
 * nothing.
 */
import { parseWorkflowYaml } from "./workflow-yaml.mjs";

/** Where GitHub reads workflows from, as a repository path (always `/`). */
const WORKFLOW_PATH = ".github/workflows";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/**
 * A fixed day of the month comes round at most 31 days apart. The longest gap
 * is used so a short month can never produce a false warning.
 */
const DAY_OF_MONTH_INTERVAL_MS = 31 * DAY_MS;
/**
 * How late a scheduled run may start before its schedule reads overdue: one
 * day, or one whole interval where the interval is longer than a day. A run is
 * overdue once it started MORE than its interval plus this allowance ago: 48
 * hours for a nightly, 25 for an hourly, 14 days for a weekly.
 *
 * The allowance has a floor because GitHub starts this repository's scheduled
 * runs hours after their `cron` time, and by no less on a short interval. The
 * nightly clock canary (`0 14 * * *`) started 10.5 to 17 hours late from 8 to
 * 13 Dec 2026, and never more than 32.5 hours between two of its starts since
 * 1 Nov; the hourly board's own scheduled starts came 14 to 16 hours apart
 * from 11 to 13 Dec; and the six-hourly branch sync's 17 to 19 hours apart on
 * 12 and 13 Dec. These are `run_started_at` of the runs whose `event` is
 * `schedule`, picked out with no `event` filter in the request, from
 * `actions/workflows/<file>/runs?created=<from>..<to>&per_page=100` (both
 * pages for the canary, 1 Nov to 13 Dec; 11 to 13 Dec for the other two),
 * re-read on 15 Dec 2026 UTC. An allowance of one interval alone would have
 * the last two read overdue every day, and a warning that is always on is one
 * nobody reads. A day covers every figure above and
 * still catches a schedule that has stopped within about a day of its limit.
 */
const LATE_START_ALLOWANCE_MS = DAY_MS;
/**
 * How many of a workflow's newest completed runs on the base branch are read
 * to find its last scheduled one: one page, GitHub's largest. Push and manual
 * runs share the list, so one run is not enough. Only this page is read: when
 * the newest 100 completed runs hold no scheduled one, the board warns "no
 * completed scheduled run", even if an older one exists. Exposed are the
 * scheduled workflows that also run on push to the default branch,
 * `scorecard.yml` and `clock-rollover-canary.yml`; a busy push history can
 * carry a weekly one's last scheduled run off this page. On 15 Dec 2026 UTC
 * `scorecard.yml` had only 97 completed runs on the default branch (96 push,
 * 1 schedule, created 29 Oct to 15 Dec 2026), so the page was not yet full.
 */
export const RUN_PAGE_SIZE = 100;
/** The `event` GitHub gives a run the schedule started. */
const SCHEDULE_EVENT = "schedule";
/** The only workflow state in which GitHub starts scheduled runs. */
const ACTIVE_STATE = "active";

const MINUTE = /^(?:[0-9]|[1-5][0-9])$/;
const HOUR = /^(?:[0-9]|1[0-9]|2[0-3])$/;
const EVERY_N_HOURS = /^\*\/([1-9]|1[0-9]|2[0-3])$/;
const DAY_OF_MONTH = /^(?:[1-9]|[12][0-9]|3[01])$/;
const DAY_OF_WEEK = /^(?:[0-7]|sun|mon|tue|wed|thu|fri|sat)$/i;

/**
 * The longest gap between two runs of one `cron` line, in milliseconds, or
 * `null` when the line is not one of the forms this repository uses: hourly
 * (`17 * * * *`), every N hours (`20 *\/6 * * *`), daily (`30 14 * * *`),
 * weekly (`23 16 * * 0`) and a fixed day of the month (`20 15 27 * *`).
 *
 * `null` is an answer, not an error: the caller shows "cadence not understood"
 * as a warning. It never guesses a deadline, because a guess that is too long
 * is an alarm that stays quiet.
 */
export function cronIntervalMs(cron) {
  if (typeof cron !== "string") return null;
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (!MINUTE.test(minute) || month !== "*") return null;
  if (dayOfMonth === "*" && dayOfWeek === "*") {
    if (hour === "*") return HOUR_MS;
    const everyN = EVERY_N_HOURS.exec(hour);
    if (everyN) return Number(everyN[1]) * HOUR_MS;
    return HOUR.test(hour) ? DAY_MS : null;
  }
  if (!HOUR.test(hour)) return null;
  if (dayOfMonth === "*") return DAY_OF_WEEK.test(dayOfWeek) ? 7 * DAY_MS : null;
  return dayOfWeek === "*" && DAY_OF_MONTH.test(dayOfMonth) ? DAY_OF_MONTH_INTERVAL_MS : null;
}

/**
 * The interval a workflow with these `cron` lines must be seen within: the
 * shortest of them, since every line starts runs of its own (a weekly line
 * plus one on the 27th still runs at least weekly). `null` when there is no
 * line or any one is not understood, because that one could be the shortest.
 */
export function scheduleIntervalMs(crons) {
  const intervals = crons.map(cronIntervalMs);
  if (!intervals.length || intervals.includes(null)) return null;
  return Math.min(...intervals);
}

/**
 * The `cron` lines of a parsed workflow, or `null` when it has no schedule.
 * A `schedule` this cannot read as a list of `cron` lines is still a schedule:
 * it comes back as text no cadence can be read from, so the workflow is listed
 * with a warning instead of dropping off the board.
 */
export function scheduledCrons(document) {
  const triggers = document?.on;
  if (!triggers || typeof triggers !== "object" || Array.isArray(triggers) || !("schedule" in triggers)) return null;
  const entries = Array.isArray(triggers.schedule) && triggers.schedule.length ? triggers.schedule : [triggers.schedule];
  return entries.map((entry) => {
    if (typeof entry === "string") return entry;
    return typeof entry?.cron === "string" ? entry.cron : "";
  });
}

function mustBe(condition, endpoint, expected) {
  if (!condition) throw new Error(`GitHub GET ${endpoint}: expected ${expected}`);
}

/**
 * Every scheduled workflow on `base`, with what GitHub says of it: its state
 * and its last COMPLETED run that the SCHEDULE started on `base`. A manual run
 * (`workflow_dispatch`) or a run on another branch is not evidence that the
 * schedule is alive, so neither is counted.
 *
 * `read` is the GET-only reader the board already uses
 * (`readGithub` in `lane-reservations.mjs`); the run reads need `actions: read`.
 */
export async function collectScheduledWorkflows(repo, read, base) {
  const ref = encodeURIComponent(base);
  const directory = `repos/${repo}/contents/${WORKFLOW_PATH}?ref=${ref}`;
  const listing = await read(directory);
  mustBe(Array.isArray(listing), directory, "a directory listing");
  const names = listing.filter((entry) => entry.type === "file" && /\.ya?ml$/.test(entry.name)).map((entry) => entry.name).sort();
  const workflows = [];
  for (const name of names) {
    const file = encodeURIComponent(name);
    const source = `repos/${repo}/contents/${WORKFLOW_PATH}/${file}?ref=${ref}`;
    const blob = await read(source);
    mustBe(blob?.encoding === "base64" && typeof blob.content === "string", source, "a base64 file");
    const crons = scheduledCrons(parseWorkflowYaml(Buffer.from(blob.content, "base64").toString("utf8")));
    if (!crons) continue;
    const record = `repos/${repo}/actions/workflows/${file}`;
    const workflow = await read(record);
    mustBe(typeof workflow?.state === "string" && workflow.state !== "", record, "a workflow with a state");
    // GitHub's `event=schedule` filter is not relied on: the newest completed
    // runs on `base` are read and the first one the schedule started is picked.
    const runList = `${record}/runs?status=completed&branch=${ref}&per_page=${RUN_PAGE_SIZE}`;
    const runs = await read(runList);
    mustBe(Array.isArray(runs?.workflow_runs), runList, "a workflow_runs list");
    const run = runs.workflow_runs.find((candidate) => candidate?.event === SCHEDULE_EVENT);
    mustBe(!run || (typeof run.created_at === "string" && !Number.isNaN(Date.parse(run.created_at))), runList, "a run with a created_at time");
    workflows.push({
      file: name,
      name: typeof workflow.name === "string" && workflow.name ? workflow.name : name,
      url: `https://github.com/${repo}/actions/workflows/${file}`,
      crons,
      state: workflow.state,
      lastRun: run
        ? { conclusion: run.conclusion ?? null, createdAt: run.created_at, headSha: String(run.head_sha ?? ""), url: String(run.html_url ?? "") }
        : null,
    });
  }
  return workflows;
}

/**
 * Pure: one workflow's schedule health at `now`. `warnings` holds every reason
 * that applies, and an empty list is the only healthy answer:
 *
 * - `not-active`: GitHub starts no scheduled run of a workflow in any other state;
 * - `cadence-unknown`: no deadline can be read from its `cron` lines;
 * - `no-run`: none of its newest completed runs on the base branch was
 *   started by the schedule. That is what the list returned, not proof it
 *   never ran; a run it leaves out can only add a warning, never hide one;
 * - `overdue`: the last one was created strictly more than the interval plus
 *   the late-start allowance ago. Created, not finished or re-run: a re-run
 *   keeps the time the schedule first started it, so it cannot make a quiet
 *   schedule look alive.
 *
 * `now` is required. There is no default, so no caller can reach the real
 * calendar through here.
 */
export function scheduleHealth(workflow, now) {
  if (!Number.isFinite(now)) throw new Error("scheduleHealth needs an explicit `now` in milliseconds");
  const intervalMs = scheduleIntervalMs(workflow.crons);
  const limitMs = intervalMs === null ? null : intervalMs + Math.max(intervalMs, LATE_START_ALLOWANCE_MS);
  const lastRunAt = workflow.lastRun ? Date.parse(workflow.lastRun.createdAt) : null;
  if (Number.isNaN(lastRunAt)) throw new Error(`${workflow.file}: the last run's created_at is not a time`);
  const ageMs = lastRunAt === null ? null : now - lastRunAt;
  const warnings = [];
  if (workflow.state !== ACTIVE_STATE) warnings.push("not-active");
  if (limitMs === null) warnings.push("cadence-unknown");
  if (ageMs === null) warnings.push("no-run");
  else if (limitMs !== null && ageMs > limitMs) warnings.push("overdue");
  return { lastRunAt, ageMs, limitMs, warnings };
}
