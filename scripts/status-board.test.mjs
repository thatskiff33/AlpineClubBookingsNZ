import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { bashFixturePath, bashGateArgs } from "../src/lib/__tests__/helpers/bash-fixture-path";
import { TRUSTED_LANE_AUTHORS } from "./lib/lane-reservations.mjs";
import {
  collectScheduledWorkflows, cronIntervalMs, scheduledCrons, scheduleHealth, scheduleIntervalMs,
} from "./lib/scheduled-workflow-health.mjs";
import { parseWorkflowYaml } from "./lib/workflow-yaml.mjs";
import { BOARD_HEADING, buildBoard, cell, ciState, closedIssues, collectBoard, mergeLabel, renderBoard } from "./status-board.mjs";

// REST-shaped responses, written from the documented shapes of the issues,
// comments, pulls, check-runs, branch and activity endpoints and keyed by the
// request path. They are NOT live recordings: nothing here may read GitHub.
const laneFixtures = JSON.parse(readFileSync(new URL("./fixtures/status-board/open-board.json", import.meta.url), "utf8"));
const golden = readFileSync(new URL("./fixtures/status-board/open-board.expected.md", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../.github/workflows/status-board.yml", import.meta.url), "utf8");
const agentsDoc = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");

// The frozen test clock (AGENTS.md): never the real calendar.
const now = Date.parse("2026-07-01T00:00:00Z");
const repo = "thatskiff33/AlpineClubBookingsNZ";
const noRetry = { mergeRetryMs: 0 };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The scheduled-workflow reads (Sekreton ALP-905), in the documented shapes of the
// contents, workflow and workflow-runs endpoints. They are built here from YAML a
// reader can check, not stored as the base64 the contents endpoint returns. The
// workflows are made up, except the one file name the floor wording belongs to.
const workflowDir = `repos/${repo}/contents/.github/workflows`;
const workflowRecord = (file) => `repos/${repo}/actions/workflows/${file}`;
const workflowRuns = (file, branch = "main") => `${workflowRecord(file)}/runs?status=completed&branch=${branch}&per_page=100`;
const workflowSource = (name, crons) => [
  `name: ${name}`, "on:",
  ...(crons ? ["  schedule:", ...crons.map((cron) => `    - cron: "${cron}"`)] : ["  pull_request:"]),
  "  workflow_dispatch:", "jobs:", "  job:", "    runs-on: ubuntu-26.04", "",
].join("\n");
const scheduledRun = (id, createdAt, conclusion = "success") => ({
  id, event: "schedule", status: "completed", conclusion, created_at: createdAt, head_branch: "main",
  head_sha: "0123abc".padEnd(40, "0"), html_url: `https://github.com/${repo}/actions/runs/${id}`,
});
// `crons: null` is a workflow with no schedule; `run: null` one whose schedule has no completed run.
const scheduled = (file, name, crons, { state = "active", run = null } = {}) => ({ file, name, crons, state, run });

function scheduleResponses(workflows, otherEntries = [], branch = "main") {
  const responses = { [`${workflowDir}?ref=${branch}`]: [
    ...workflows.map(({ file }) => ({ name: file, path: `.github/workflows/${file}`, type: "file" })), ...otherEntries] };
  for (const { file, name, crons, state, run } of workflows) {
    // GitHub wraps the base64 at 60 characters.
    const content = Buffer.from(workflowSource(name, crons)).toString("base64").replace(/(.{60})/g, "$1\n");
    responses[`${workflowDir}/${file}?ref=${branch}`] = { name: file, type: "file", encoding: "base64", content };
    // Nothing more is served for an unscheduled workflow, so asking GitHub about one fails the strict replay.
    if (!crons) continue;
    responses[workflowRecord(file)] = { name, path: `.github/workflows/${file}`, state };
    responses[workflowRuns(file, branch)] = { total_count: run ? 1 : 0, workflow_runs: run ? [run] : [] };
  }
  return responses;
}

const boardWorkflows = [
  scheduled("branch-sync.yml", "Branch sync", ["20 */6 * * *"], { state: "disabled_manually", run: scheduledRun(9004, "2026-06-30T18:21:00Z") }),
  scheduled("clock-proof.yml", "Clock proof", ["0 14 * * *"], { run: scheduledRun(9001, "2026-06-30T14:05:00Z", "failure") }),
  scheduled("load-probe.yml", "Load probe", ["23 16 * * 0"]),
  scheduled("money-mutation.yml", "Money mutation", ["30 14 * * *"], { run: scheduledRun(9002, "2026-06-30T14:31:00Z") }),
  scheduled("rollover-proof.yml", "Rollover proof", ["20 15 * * 0", "20 15 27 * *"], { run: scheduledRun(9003, "2026-06-14T15:25:00Z") }),
  scheduled("unit-checks.yml", "Unit checks", null),
];
// A directory and a file that is not YAML sit beside the workflows and are never read.
const fixtures = { ...laneFixtures, ...scheduleResponses(boardWorkflows, [
  { name: "README.md", path: ".github/workflows/README.md", type: "file" }, { name: "archive.yml", path: ".github/workflows/archive.yml", type: "dir" }]) };

function replay(responses = fixtures) {
  return vi.fn(async (path) => {
    if (!(path in responses)) throw new Error(`Unexpected request ${path}`);
    return structuredClone(responses[path]);
  });
}

const collect = (responses, read = replay(responses)) => collectBoard(repo, read, "main", noRetry);
const board = async (responses) => buildBoard(await collect(responses), now);

describe("closedIssues", () => {
  it("reads closing keywords and ignores comments, code and unrelated numbers", () => {
    expect(closedIssues("Closes #4\nfixes: #2 and Resolved #9\nSee #7", "o/r")).toEqual([2, 4, 9]);
    expect(closedIssues("<!-- Closes #1 -->\n`Closes #2`\n```\nFixes #3\n```\nCloses o/r#5", "o/r")).toEqual([5]);
    expect(closedIssues(null, "o/r")).toEqual([]);
    // A comment whose removal would splice a new one together is stripped too.
    expect(closedIssues("<!<!-- x -->-- Closes #8 -->\nCloses #9", "o/r")).toEqual([9]);
  });

  it("accepts a bare number or this repository's, never another repository's", () => {
    expect(closedIssues("Closes #1\nFixes O/R#2\nResolves other/repo#3\nCloses someone/o#4", "o/r")).toEqual([1, 2]);
  });
});

describe("ciState", () => {
  const run = (name, status = "completed", conclusion = "success") => ({ name, status, conclusion });

  it("fails on a required failure and names it, listing non-required failures apart", () => {
    const state = ciState([run("verify", "completed", "failure"), run("Lint", "completed", "timed_out"), run("E2E", "in_progress")], ["verify", "E2E"]);
    expect(state).toEqual({ state: "fail", failing: ["verify"], pending: ["E2E"], otherFailing: ["Lint"] });
  });

  it("is running while a required check is in flight or has not reported", () => {
    expect(ciState([run("verify", "queued")], ["verify"]).state).toBe("running");
    expect(ciState([run("verify")], ["verify", "Playwright E2E"])).toMatchObject({ state: "running", pending: ["Playwright E2E"] });
  });

  it("passes only on success, neutral and skipped", () => {
    expect(ciState([run("verify"), run("Lint", "completed", "skipped"), run("Docs", "completed", "neutral")], null).state).toBe("pass");
  });

  it.each(["cancelled", "stale", "timed_out", "action_required", "failure", "startup_failure", "something_new", null])(
    "does not pass a completed check whose conclusion is %s", (conclusion) => {
      expect(ciState([run("verify", "completed", conclusion)], ["verify"])).toMatchObject({ state: "fail", failing: ["verify"] });
      expect(ciState([run("verify"), run("Lint", "completed", conclusion)], ["verify"])).toMatchObject({ state: "pass", otherFailing: ["Lint"] });
    });

  it("counts every check when the required set is unknown, and reports none for an empty head", () => {
    expect(ciState([run("Lint", "completed", "failure")], null)).toMatchObject({ state: "fail", failing: ["Lint"] });
    expect(ciState([], null).state).toBe("none");
  });
});

describe("mergeLabel", () => {
  it.each([
    [{ mergeable: false, mergeable_state: "dirty" }, "conflicts"],
    [{ mergeable: false, mergeable_state: "draft" }, "conflicts"],
    [{ mergeable: true, mergeable_state: "clean" }, "clean"],
    [{ mergeable: true, mergeable_state: "behind" }, "behind"],
    [{ mergeable: true, mergeable_state: "blocked" }, "blocked"],
    [{ mergeable: true, mergeable_state: "draft" }, "no conflicts"],
    [{ mergeable: null, mergeable_state: "unknown" }, "unknown"],
  ])("maps %j to %s", (pr, label) => {
    expect(mergeLabel(pr)).toBe(label);
  });
});

describe("the board built from REST-shaped responses", () => {
  it("lists only open claims, in issue order, and drops a released one", async () => {
    const built = await board();
    expect(built.lanes.map((lane) => lane.number)).toEqual([101, 102, 104, 105, 106]);
    expect(built.lanes.map((lane) => lane.holder)).toEqual(["Alpine lane", "Summit lane", "Ridge lane", "Col lane", "Moraine | lane @owner"]);
  });

  it("carries each claim's last LANE-SYNC and last push", async () => {
    const [alpine, summit] = (await board()).lanes;
    expect(new Date(alpine.lastSyncAt).toISOString()).toBe("2026-06-30T20:00:00.000Z");
    expect(new Date(alpine.lastPushAt).toISOString()).toBe("2026-06-30T21:00:00.000Z");
    expect(summit.lastSyncAt).toBeNull();
  });

  it("marks only the lane the lanes:stale rule reports as stale", async () => {
    const built = await board();
    expect(built.lanes.filter((lane) => lane.stale).map((lane) => lane.number)).toEqual([102]);
    expect(built.stale).toEqual([expect.objectContaining({ number: 102, holder: "Summit lane", lastActivity: "2026-06-21T12:00:00.000Z" })]);
  });

  it("ignores a stranger's CLAIM, RELEASE and LANE-SYNC when building lanes", async () => {
    const stranger = (id, body, at) => ({ id, body, created_at: at, user: { login: "stranger" } });
    const responses = { ...fixtures,
      [`repos/${repo}/issues/101/comments?per_page=100&page=1`]: [...fixtures[`repos/${repo}/issues/101/comments?per_page=100&page=1`],
        stranger(9001, "RELEASE: not yours to release", "2026-06-30T22:00:00Z")],
      [`repos/${repo}/issues/103/comments?per_page=100&page=1`]: [...fixtures[`repos/${repo}/issues/103/comments?per_page=100&page=1`],
        stranger(9002, "CLAIM: Squatter lane", "2026-06-30T22:00:00Z")],
      [`repos/${repo}/issues/102/comments?per_page=100&page=1`]: [...fixtures[`repos/${repo}/issues/102/comments?per_page=100&page=1`],
        stranger(9003, "LANE-SYNC: still here", "2026-06-30T22:00:00Z")],
    };
    const built = await board(responses);
    expect(built.lanes.map((lane) => lane.number)).toEqual([101, 102, 104, 105, 106]);
    expect(built.lanes.find((lane) => lane.number === 102)).toMatchObject({ stale: true, lastSyncAt: null });
  });

  it("keeps the trusted-account list in one place and in step with AGENTS.md", () => {
    expect(TRUSTED_LANE_AUTHORS).toEqual(["thatskiff33", "thatskiff33-agents", "sekreton[bot]"]);
    expect(agentsDoc.replace(/\s+/g, " ")).toContain("agents are `thatskiff33-agents` or `sekreton[bot]`, the owner is `thatskiff33`");
  });

  it("links a pull request to its lane by closing keyword in this repository, and not by a fork's same-named branch", async () => {
    const built = await board();
    expect(built.lanes.map((lane) => lane.pulls)).toEqual([[201], [], [202], [203], [204]]);
    expect(built.pulls.map((pr) => pr.number)).toEqual([201, 202, 203, 204, 205, 206, 207, 208, 209, 210]);
    expect(built.pulls.map((pr) => pr.lanes)).toEqual([[101], [104], [105], [106], [], [], [], [], [], []]);
  });

  it("links by branch only when the head repository is this one, and survives a deleted fork", async () => {
    const sameRepo = { ...fixtures, [`repos/${repo}/pulls/206`]: { ...fixtures[`repos/${repo}/pulls/206`],
      head: { ref: "feat/102-export", sha: "f".repeat(40), repo: { full_name: repo } } } };
    expect((await board(sameRepo)).lanes.find((lane) => lane.number === 102).pulls).toEqual([206]);
    const forked = { ...fixtures, [`repos/${repo}/pulls/206`]: { ...fixtures[`repos/${repo}/pulls/206`],
      head: { ref: "feat/102-export", sha: "f".repeat(40), repo: { full_name: "some-fork/AlpineClubBookingsNZ" } } } };
    expect((await board(forked)).lanes.find((lane) => lane.number === 102).pulls).toEqual([]);
    const deleted = { ...fixtures, [`repos/${repo}/pulls/207`]: { ...fixtures[`repos/${repo}/pulls/207`],
      head: { ref: "feat/102-export", sha: "g".repeat(40), repo: null } } };
    expect((await board(deleted)).lanes.find((lane) => lane.number === 102).pulls).toEqual([]);
  });

  it("does not link a pull request that closes another repository's issue with the same number", async () => {
    const built = await board();
    expect(built.pulls.find((pr) => pr.number === 207).lanes).toEqual([]);
    expect(built.lanes.find((lane) => lane.number === 101).pulls).toEqual([201]);
  });

  it("reports a conflicting pull request from mergeable_state", async () => {
    const pr = (await board()).pulls.find((p) => p.number === 202);
    expect(pr).toMatchObject({ merge: "conflicts", draft: false, ci: { state: "running", pending: ["Playwright E2E"] } });
  });

  it("reports a red pull request with the failing required check names", async () => {
    const pr = (await board()).pulls.find((p) => p.number === 203);
    expect(pr.ci).toEqual({ state: "fail", failing: ["verify"], pending: ["Playwright E2E", "Static analysis gate"], otherFailing: ["Typecheck"] });
  });

  it("fails a pull request whose required check was cancelled or stale", async () => {
    const built = await board();
    expect(built.pulls.find((p) => p.number === 209).ci).toMatchObject({ state: "fail", failing: ["Dependency audit"] });
    expect(built.pulls.find((p) => p.number === 207).ci.state).toBe("pass"); // a cancelled non-required check does not fail it
  });

  it("reports a draft pull request and a green ready one", async () => {
    const built = await board();
    expect(built.pulls.find((p) => p.number === 204)).toMatchObject({ draft: true, merge: "no conflicts", ci: { state: "running" } });
    expect(built.pulls.find((p) => p.number === 201)).toMatchObject({ draft: false, merge: "clean", ci: { state: "pass" }, head: "aaaaaaa" });
  });

  it("judges a pull request into an epic branch by that branch's own required list, else the default branch's", async () => {
    const built = await board();
    // 208's own list is verify + Lint, so its in-flight Playwright check does not hold it.
    expect(built.pulls.find((p) => p.number === 208)).toMatchObject({ ci: { state: "pass" }, requiredKnown: true });
    // 209's branch protection is unreadable, so it falls back to the default branch's list (and still fails on Dependency audit).
    expect(built.pulls.find((p) => p.number === 209)).toMatchObject({ requiredKnown: true });
  });

  it("marks a stacked pull request, into a base that gets no CI, instead of showing it running for ever", async () => {
    const built = await board();
    expect(built.pulls.find((p) => p.number === 210)).toMatchObject({ ci: { state: "no-ci" }, requiredKnown: true });
    expect(renderBoard(built, now)).toContain("no CI on this base");
  });

  it("falls back to the default branch's list for an unprotected epic branch, or when the protection read errored", async () => {
    const rebased = (number, ref) => ({ ...fixtures, [`repos/${repo}/pulls/${number}`]: {
      ...fixtures[`repos/${repo}/pulls/${number}`], base: { ...fixtures[`repos/${repo}/pulls/${number}`].base, ref } } });
    // An epic branch with no protection: CI runs there, so the default branch's list applies (nothing has reported: running).
    const epic = { ...rebased(210, "epic/5-unprotected"), [`repos/${repo}/branches/epic%2F5-unprotected`]: { name: "epic/5-unprotected", protected: false } };
    expect((await board(epic)).pulls.find((p) => p.number === 210).ci.state).toBe("running");
    // A stacked base whose protection could not be read is not assumed CI-less.
    expect((await board(rebased(210, "feat/unreadable"))).pulls.find((p) => p.number === 210).ci.state).toBe("running");
  });

  it("reads CI on each pull request's exact head commit, and each pull request once", async () => {
    const read = replay();
    await collect(undefined, read);
    const paths = read.mock.calls.map(([path]) => path);
    expect(paths).toContain(`repos/${repo}/commits/${"c".repeat(40)}/check-runs?filter=latest&per_page=100&page=1`);
    expect(paths.filter((path) => path === `repos/${repo}/pulls/201`)).toHaveLength(1);
  });

  it("re-reads a pull request whose mergeable is still null, once", async () => {
    const serve = replay();
    let reads = 0;
    const read = vi.fn(async (path) => {
      const value = await serve(path);
      if (path === `repos/${repo}/pulls/201` && ++reads === 1) return { ...value, mergeable: null, mergeable_state: "unknown" };
      return value;
    });
    const built = buildBoard(await collect(undefined, read), now);
    expect(reads).toBe(2);
    expect(built.pulls.find((p) => p.number === 201).merge).toBe("clean");

    reads = 0;
    const stuck = vi.fn(async (path) => {
      const value = await serve(path);
      if (path === `repos/${repo}/pulls/201`) { reads += 1; return { ...value, mergeable: null, mergeable_state: "unknown" }; }
      return value;
    });
    expect(buildBoard(await collect(undefined, stuck), now).pulls.find((p) => p.number === 201).merge).toBe("unknown");
    expect(reads).toBe(2);
  });

  it("renders the board exactly, the same every time", async () => {
    const text = renderBoard(await board(), now);
    expect(text).toBe(golden);
    expect(text.startsWith(`${BOARD_HEADING}\n`)).toBe(true);
    expect(renderBoard(await board(), now)).toBe(text);
  });

  it("changes only with its explicit clock: a later now ages claims into stale", async () => {
    const built = await board();
    const later = Date.parse("2026-07-04T00:00:00Z");
    expect(renderBoard(built, later)).toContain("Generated 2026-07-04T00:00:00.000Z");
    const aged = buildBoard(await collect(), later);
    expect(aged.stale.map((row) => row.number)).toEqual([101, 102, 104, 105, 106]);
  });

  it("keeps untrusted text inert: no mention, pipe, tag, cross-reference or autolink reaches the markdown", async () => {
    const text = renderBoard(await board(), now);
    expect(text).not.toMatch(/@owner|@someone/);
    expect(text).toContain("Moraine \\| lane @&#8203;owner");
    expect(text).toContain("feat(#&#8203;101)");
    expect(cell("<b>x</b> `y` [z]\nnext")).toBe("&lt;b&gt;x&lt;/b&gt; 'y' (z) next");
  });

  it("escapes entity-encoded mentions, cross-references and autolinks", () => {
    // A backslash is escaped too, so it cannot pair with the pipe escape and split a cell.
    expect(cell("a\\|b")).toBe("a\\\\\\|b");
    expect(cell("&#64;user and &commat;user and &#x40;user")).toBe("&amp;#&#8203;64;user and &amp;commat;user and &amp;#&#8203;x40;user");
    expect(cell("see #123 and o/r#4")).toBe("see #&#8203;123 and o/r#&#8203;4");
    expect(cell("https://evil.example/x www.evil.example ftp://h")).toBe("https:&#8203;//evil.example/x www&#8203;.evil.example ftp:&#8203;//h");
    expect(cell("a@b.example")).toBe("a@&#8203;b.example");
  });

  it("flags a claim on the pull request itself as a lane whose pull request is itself", async () => {
    const responses = { ...fixtures,
      [`repos/${repo}/issues/201/comments?per_page=100&page=1`]: [
        { id: 1, body: "CLAIM: Self lane", created_at: "2026-06-30T20:00:00Z", user: { login: "thatskiff33-agents" } }] };
    const built = await board(responses);
    expect(built.lanes.find((lane) => lane.number === 201)).toMatchObject({ kind: "PR", pulls: [201], stale: false, pushWarning: null });
  });
});

describe("scheduled workflows (Sekreton ALP-905)", () => {
  const nightly = (overrides = {}) => ({ file: "nightly.yml", name: "Nightly", url: "u", crons: ["30 14 * * *"], state: "active",
    lastRun: { conclusion: "success", createdAt: "2026-06-30T00:00:00Z", headSha: "f".repeat(40), url: "" }, ...overrides });
  const ranAt = (ms) => ({ conclusion: "success", createdAt: new Date(ms).toISOString(), headSha: "f".repeat(40), url: "" });
  // One workflow's row on a board holding only that workflow.
  const rowFor = async (workflow, at = now) => {
    const built = buildBoard(await collect({ ...laneFixtures, ...scheduleResponses([workflow]) }), at);
    return { row: built.schedules[0], text: renderBoard(built, at).split("\n").find((line) => line.includes(`/actions/workflows/${workflow.file})`)) };
  };

  it.each([
    ["17 * * * *", HOUR], ["20 */6 * * *", 6 * HOUR], ["0 */1 * * *", HOUR], ["30 14 * * *", DAY], ["  0 0 * * *  ", DAY],
    ["23 16 * * 0", 7 * DAY], ["37 6 * * 1", 7 * DAY], ["5 4 * * SUN", 7 * DAY], ["20 15 27 * *", 31 * DAY],
  ])("reads the cadence of %j", (cron, interval) => {
    expect(cronIntervalMs(cron)).toBe(interval);
  });

  it.each(["*/15 * * * *", "0 9 * * 1-5", "0 0,12 * * *", "0 */24 * * *", "0 0 1 1 *", "0 0 31 * 1", "60 0 * * *", "0 24 * * *",
    "0 0 * *", "@daily", "", undefined])("does not guess a cadence for %j", (cron) => {
    expect(cronIntervalMs(cron)).toBeNull();
  });

  it("holds a workflow with several schedules to the shortest, and to none when any one is not understood", () => {
    expect(scheduleIntervalMs(["20 15 * * 0", "20 15 27 * *"])).toBe(7 * DAY);
    expect(scheduleIntervalMs(["20 15 27 * *", "17 * * * *"])).toBe(HOUR);
    expect(scheduleIntervalMs(["30 14 * * *", "*/15 * * * *"])).toBeNull();
    expect(scheduleIntervalMs([])).toBeNull();
  });

  it("lists a schedule it cannot read as a schedule, never as an unscheduled workflow", () => {
    expect(scheduledCrons(parseWorkflowYaml("on:\n  push:\n"))).toBeNull();
    expect(scheduledCrons(parseWorkflowYaml("on: push\n"))).toBeNull();
    expect(scheduledCrons(parseWorkflowYaml('on:\n  schedule:\n    - cron: "0 14 * * *"\n    - cron: "0 2 * * *"\n'))).toEqual(["0 14 * * *", "0 2 * * *"]);
    for (const unreadable of ['on:\n  schedule: [{ cron: "0 14 * * *" }]\n', "on:\n  schedule:\n", "on:\n  schedule:\n    - crontab: daily\n"]) {
      expect(scheduleIntervalMs(scheduledCrons(parseWorkflowYaml(unreadable)))).toBeNull();
    }
  });

  it("is healthy inside a nightly's 48 hours, and exactly on them", () => {
    expect(scheduleHealth(nightly({ lastRun: ranAt(now - 22 * HOUR) }), now)).toEqual({ lastRunAt: now - 22 * HOUR, ageMs: 22 * HOUR, limitMs: 48 * HOUR, warnings: [] });
    expect(scheduleHealth(nightly({ lastRun: ranAt(now - 48 * HOUR) }), now).warnings).toEqual([]);
  });

  it("is overdue one millisecond past a nightly's 48 hours", () => {
    expect(scheduleHealth(nightly({ lastRun: ranAt(now - 48 * HOUR - 1) }), now).warnings).toEqual(["overdue"]);
  });

  // The limit is the workflow's own interval plus the late-start allowance: a day, or a second interval when that is longer.
  // An hourly schedule that starts 16 hours apart, as this repository's did in December 2026, is late and not overdue.
  it.each([
    ["an hourly", "17 * * * *", 25 * HOUR], ["a six-hourly", "20 */6 * * *", 30 * HOUR], ["a nightly", "30 14 * * *", 48 * HOUR],
    ["a weekly", "23 16 * * 0", 14 * DAY], ["a day-of-month", "20 15 27 * *", 62 * DAY],
  ])("gives %s schedule its interval plus the late-start allowance, to the millisecond", (_what, cron, limit) => {
    expect(scheduleHealth(nightly({ crons: [cron], lastRun: ranAt(now - limit) }), now)).toMatchObject({ limitMs: limit, warnings: [] });
    expect(scheduleHealth(nightly({ crons: [cron], lastRun: ranAt(now - limit - 1) }), now).warnings).toEqual(["overdue"]);
  });

  it("does not read an hourly schedule as overdue for starting 16 hours late", () => {
    expect(scheduleHealth(nightly({ crons: ["17 * * * *"], lastRun: ranAt(now - 16 * HOUR) }), now).warnings).toEqual([]);
  });

  it("warns on a workflow that is not active even when its last run is fresh, and gives every reason that applies", () => {
    expect(scheduleHealth(nightly({ state: "disabled_manually", lastRun: ranAt(now - HOUR) }), now).warnings).toEqual(["not-active"]);
    expect(scheduleHealth(nightly({ state: "disabled_inactivity", lastRun: ranAt(now - 70 * DAY) }), now).warnings).toEqual(["not-active", "overdue"]);
    expect(scheduleHealth(nightly({ state: "disabled_manually", crons: ["*/15 * * * *"], lastRun: null }), now).warnings).toEqual(["not-active", "cadence-unknown", "no-run"]);
  });

  it("warns on a schedule with no completed run, and on one whose cadence it cannot read", () => {
    expect(scheduleHealth(nightly({ lastRun: null }), now)).toEqual({ lastRunAt: null, ageMs: null, limitMs: 48 * HOUR, warnings: ["no-run"] });
    expect(scheduleHealth(nightly({ crons: ["*/15 * * * *"], lastRun: ranAt(now - HOUR) }), now)).toMatchObject({ limitMs: null, warnings: ["cadence-unknown"] });
  });

  it("takes its clock from the caller only", () => {
    expect(() => scheduleHealth(nightly())).toThrow(/explicit `now`/);
    expect(() => scheduleHealth(nightly({ lastRun: { ...ranAt(now), createdAt: "yesterday" } }), now)).toThrow(/not a time/);
    // No comment in the module spells these either, so the scan needs no parser.
    const source = readFileSync(new URL("./lib/scheduled-workflow-health.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/Date\.now|new Date\b/);
  });

  it("asks only for completed runs the schedule started on the base branch, and nothing about an unscheduled workflow", async () => {
    const read = replay();
    const workflows = await collectScheduledWorkflows(repo, read, "main");
    const paths = read.mock.calls.map(([path]) => path);
    expect(workflows.map((workflow) => workflow.file)).toEqual(["branch-sync.yml", "clock-proof.yml", "load-probe.yml", "money-mutation.yml", "rollover-proof.yml"]);
    for (const { file } of workflows) {
      expect(paths).toContain(`repos/${repo}/actions/workflows/${file}/runs?status=completed&branch=main&per_page=100`);
    }
    expect(paths.filter((path) => /unit-checks|README|archive/.test(path))).toEqual([`${workflowDir}/unit-checks.yml?ref=main`]);
    expect(workflows.find((workflow) => workflow.file === "money-mutation.yml")).toEqual({
      file: "money-mutation.yml", name: "Money mutation", url: `https://github.com/${repo}/actions/workflows/money-mutation.yml`,
      crons: ["30 14 * * *"], state: "active",
      lastRun: { conclusion: "success", createdAt: "2026-06-30T14:31:00Z", headSha: "0123abc".padEnd(40, "0"), url: `https://github.com/${repo}/actions/runs/9002` },
    });
  });

  it("reads the workflow files and the runs of the base branch it is given", async () => {
    const read = replay(scheduleResponses([scheduled("nightly.yml", "Nightly", ["30 14 * * *"])], [], "release%2F1.x"));
    expect(await collectScheduledWorkflows(repo, read, "release/1.x")).toHaveLength(1);
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      `${workflowDir}?ref=release%2F1.x`, `${workflowDir}/nightly.yml?ref=release%2F1.x`, workflowRecord("nightly.yml"), workflowRuns("nightly.yml", "release%2F1.x")]);
  });

  it("skips newer push and manual runs to find the last one the schedule started", async () => {
    const otherRun = (id, event, createdAt) => ({ ...scheduledRun(id, createdAt), event });
    const responses = scheduleResponses([scheduled("nightly.yml", "Nightly", ["30 14 * * *"])]);
    responses[workflowRuns("nightly.yml")] = { total_count: 3, workflow_runs: [
      otherRun(9203, "push", "2026-06-30T22:00:00Z"), otherRun(9202, "workflow_dispatch", "2026-06-30T20:00:00Z"),
      scheduledRun(9201, "2026-06-29T14:31:00Z")] };
    const [workflow] = await collectScheduledWorkflows(repo, replay(responses), "main");
    expect(workflow.lastRun).toMatchObject({ createdAt: "2026-06-29T14:31:00Z", url: `https://github.com/${repo}/actions/runs/9201` });
    expect(scheduleHealth(workflow, now).warnings).toEqual([]);

    // Only manual runs in the list: a manual run clears nothing.
    responses[workflowRuns("nightly.yml")] = { total_count: 1, workflow_runs: [otherRun(9204, "workflow_dispatch", "2026-06-30T20:00:00Z")] };
    const [manualOnly] = await collectScheduledWorkflows(repo, replay(responses), "main");
    expect(manualOnly.lastRun).toBeNull();
  });

  it("covers a scheduled workflow nobody told it about", async () => {
    const { row, text } = await rowFor(scheduled("brand-new-watch.yaml", "Brand new watch", ["41 3 * * *"], { run: scheduledRun(9100, "2026-06-28T03:41:00Z") }));
    expect(row).toMatchObject({ file: "brand-new-watch.yaml", limitMs: 48 * HOUR, warnings: ["overdue"] });
    expect(text).toContain("**WARNING** overdue: 68h ago, limit 48h");
  });

  it("builds the rows in file order with the health of each", async () => {
    const built = await board();
    expect(built.schedules.map((row) => [row.file, row.warnings])).toEqual([
      ["branch-sync.yml", ["not-active"]], ["clock-proof.yml", []], ["load-probe.yml", ["no-run"]], ["money-mutation.yml", []], ["rollover-proof.yml", ["overdue"]]]);
    const text = renderBoard(built, now);
    expect(text).toContain("5 scheduled workflows (3 with a schedule warning), 5 active claims");
    expect(text.indexOf("## Scheduled workflows")).toBeLessThan(text.indexOf("## Lanes"));
    expect(text).toContain("**WARNING** workflow is disabled_manually, not active; last run 5h ago, limit 30h");
    expect(text).toContain("**WARNING** no completed scheduled run in its newest 100 completed runs on the default branch");
    expect(text).toContain("**WARNING** overdue: 16d ago, limit 14d");
  });

  it("keeps a failing run that arrived on time out of the schedule warnings", async () => {
    const { row, text } = await rowFor(scheduled("clock-proof.yml", "Clock proof", ["0 14 * * *"], { run: scheduledRun(9001, "2026-06-30T14:05:00Z", "failure") }));
    expect(row.warnings).toEqual([]);
    expect(text).toContain(`| on time: 9h ago, limit 48h | [failure](https://github.com/${repo}/actions/runs/9001) |`);
  });

  it("reads a scheduled success of the money mutation workflow as the floor met at that commit", async () => {
    const { row, text } = await rowFor(scheduled("money-mutation.yml", "Money mutation", ["30 14 * * *"], { run: scheduledRun(9002, "2026-06-30T14:31:00Z") }));
    expect(row).toMatchObject({ floor: "met", warnings: [] });
    expect(text).toContain(`| on time: 9h ago, limit 48h | [floor met at \x600123abc\x60](https://github.com/${repo}/actions/runs/9002) |`);
    // The same success on any other workflow says nothing about a floor.
    expect((await rowFor(scheduled("clock-proof.yml", "Clock proof", ["0 14 * * *"], { run: scheduledRun(9001, "2026-06-30T14:05:00Z") }))).text).not.toContain("floor");
  });

  it.each(["failure", "cancelled", "timed_out", null])("reads a money mutation run that ended %s as floor not confirmed, on time, and never as below the floor", async (conclusion) => {
    const { row, text } = await rowFor(scheduled("money-mutation.yml", "Money mutation", ["30 14 * * *"], { run: scheduledRun(9002, "2026-06-30T14:31:00Z", conclusion) }));
    expect(row).toMatchObject({ floor: "not-confirmed", warnings: [] });
    expect(text).toContain(`| on time: 9h ago, limit 48h | [floor not confirmed](https://github.com/${repo}/actions/runs/9002) (${conclusion ?? "no conclusion"}) |`);
    expect(text).not.toMatch(/below|under the floor|%/i);
  });

  it("does not confirm the floor for a money mutation schedule with no completed run", async () => {
    const { row, text } = await rowFor(scheduled("money-mutation.yml", "Money mutation", ["30 14 * * *"]));
    expect(row).toMatchObject({ floor: "not-confirmed", warnings: ["no-run"] });
    expect(text).toContain("| — | **WARNING** no completed scheduled run in its newest 100 completed runs on the default branch | floor not confirmed |");
  });

  it("shows a cadence it cannot read as a warning with no deadline, and keeps workflow text inert", async () => {
    const { row, text } = await rowFor(scheduled("odd.yml", "Odd | <b>@someone</b>", ["*/15 * * * *"], { state: "active", run: scheduledRun(9200, "2026-06-30T23:00:00Z") }));
    expect(row.warnings).toEqual(["cadence-unknown"]);
    expect(text).toContain("| \x60*/15 * * * *\x60 | active | 2026-06-30 23:00Z | **WARNING** cadence not understood; last run 1h ago |");
    expect(text).not.toMatch(/@someone|<b>/);
  });

  describe("a read that fails", () => {
    const serve = replay();
    const failing = (path, answer) => vi.fn(async (asked) => {
      if (asked !== path) return serve(asked);
      if (answer instanceof Error) throw answer;
      return answer;
    });

    it.each([
      ["the workflow listing", `${workflowDir}?ref=main`],
      ["a workflow file", `${workflowDir}/money-mutation.yml?ref=main`],
      ["a workflow's state", workflowRecord("money-mutation.yml")],
      ["a workflow's runs", workflowRuns("money-mutation.yml")],
    ])("rejects the whole board when %s cannot be read", async (_what, path) => {
      await expect(collect(undefined, failing(path, new Error("HTTP 502")))).rejects.toThrow("HTTP 502");
    });

    it.each([
      ["the workflow listing is not a list", `${workflowDir}?ref=main`, { message: "Not Found" }, /a directory listing/],
      ["a workflow file carries no content", `${workflowDir}/money-mutation.yml?ref=main`, { name: "money-mutation.yml", encoding: "none", content: "" }, /a base64 file/],
      ["a workflow has no state", workflowRecord("money-mutation.yml"), { name: "Money mutation" }, /a workflow with a state/],
      // Not "has never run": an error body has no run list at all.
      ["the run list is missing", workflowRuns("money-mutation.yml"), { message: "Not Found" }, /a workflow_runs list/],
      ["a run has no creation time", workflowRuns("money-mutation.yml"), { total_count: 1, workflow_runs: [{ id: 1, event: "schedule", conclusion: "success" }] }, /a created_at time/],
    ])("rejects the whole board when %s", async (_what, path, answer, message) => {
      await expect(collect(undefined, failing(path, answer))).rejects.toThrow(message);
    });

    it("reads the schedules first, against the board's own base branch", async () => {
      const read = vi.fn(async () => { throw new Error("stopped at the first read"); });
      await expect(collectBoard(repo, read, "trunk", noRetry)).rejects.toThrow("stopped at the first read");
      expect(read.mock.calls).toEqual([[`${workflowDir}?ref=trunk`]]);
    });

    it("refuses to build a board from a model with no scheduled-workflow evidence", async () => {
      const model = await collect();
      expect(Array.isArray(model.scheduledWorkflows)).toBe(true);
      expect(() => buildBoard({ ...model, scheduledWorkflows: undefined }, now)).toThrow(/no scheduled-workflow evidence/);
    });
  });

  it("understands the cadence of every scheduled workflow this repository has", () => {
    const directory = new URL("../.github/workflows/", import.meta.url);
    const scheduledFiles = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))
      .map((name) => [name, scheduledCrons(parseWorkflowYaml(readFileSync(new URL(name, directory), "utf8")))]).filter(([, crons]) => crons);
    // If this fails for a new workflow, teach `cronIntervalMs` its form: the board would otherwise show it "cadence not understood" for ever.
    expect(scheduledFiles.filter(([, crons]) => scheduleIntervalMs(crons) === null)).toEqual([]);
    expect(scheduledFiles.map(([name]) => name)).toEqual(expect.arrayContaining(["money-mutation.yml", "status-board.yml"]));
  });
});

describe("edge cases", () => {
  const nothing = {
    [`${workflowDir}?ref=main`]: [],
    [`repos/${repo}/issues?state=open&per_page=100&page=1`]: [],
  };

  it("renders an empty board when nothing is open, and survives an unreadable required-check list", async () => {
    const read = vi.fn(async (path) => {
      if (path === `repos/${repo}/branches/main`) throw new Error("HTTP 404");
      if (path in nothing) return nothing[path];
      throw new Error(`Unexpected request ${path}`);
    });
    expect(renderBoard(buildBoard(await collect(undefined, read), now), now)).toBe([
      "# Status board", "",
      "Generated 2026-07-01T00:00:00.000Z from the open issues, pull requests and scheduled workflows of `thatskiff33/AlpineClubBookingsNZ`. "
      + "The scheduled job overwrites this body every run (#4464); edit nothing here. Claim text is shown as posted and is not verified.", "",
      "0 scheduled workflows (0 with a schedule warning), 0 active claims (0 stale), 0 open pull requests (0 draft, 0 red, 0 conflicting).", "",
      "## Scheduled workflows", "", "No scheduled workflows.", "",
      "## Lanes", "", "No active claims.", "",
      "## Open pull requests", "", "No open pull requests.", "",
      "## Stale claims", "", "No stale claims.", "",
    ].join("\n"));
  });

  it("counts every check, and says so, when the required list is not readable", async () => {
    const responses = { ...fixtures };
    responses[`repos/${repo}/branches/main`] = { name: "main", protected: true };
    const text = renderBoard(await board(responses), now);
    expect(text).toContain("required-check list was not readable");
    expect(text).toContain("fail: Typecheck, verify");
  });

  it("truncates a board that would exceed GitHub's issue body limit", () => {
    const lane = (number) => ({ number, title: "x".repeat(60), url: "u", kind: "Issue", holder: "h", claimedAt: now, lastSyncAt: null,
      lastPushAt: null, pushWarning: null, stale: false, pulls: [] });
    const text = renderBoard({ repo, requiredKnown: true, schedules: [], pulls: [], stale: [], lanes: Array.from({ length: 2000 }, (_, i) => lane(i + 1)) }, now);
    expect(text.length).toBeLessThan(60100);
    expect(text).toContain("Board truncated");
  });

  it("fails on a failed read instead of printing a clean board", async () => {
    await expect(collectBoard(repo, async (path) => {
      if (path.includes("/branches/")) throw new Error("HTTP 404");
      throw new Error("HTTP 403");
    }, "main", noRetry)).rejects.toThrow("HTTP 403");
  });

  it("rejects bad arguments before reading anything", () => {
    const script = fileURLToPath(new URL("./status-board.mjs", import.meta.url));
    const run = (...args) => execFileSync(process.execPath, [script, ...args], { stdio: "pipe" });
    expect(() => run("--now", "yesterday")).toThrow(/Usage: pnpm run status/);
    expect(() => run("not a repo")).toThrow(/Usage: pnpm run status/);
    expect(() => run("--base", "bad branch;rm")).toThrow(/Usage: pnpm run status/);
  });
});

describe("the scheduled workflow", () => {
  const targetScript = workflow.match(/- name: Find the board issue\n\s+id: target\n\s+run: \|\n((?: {10}.*\n|\n)+)/)?.[1];
  const root = fileURLToPath(new URL("..", import.meta.url));

  // Runs the step's own shell, not a copy of it. The script and every path reach `bash` through
  // the shared helper (#2886): on a Windows host `bash` is WSL, where `spawnSync`'s `env` option
  // and a drive-letter path both fail to cross.
  it.each([
    ["", 0, "run=false\n"],
    ["123", 0, "run=true\n"],
    ["not-an-issue", 1, ""],
  ])("runs the board-issue step for target %j without calling GitHub", (target, status, output) => {
    expect(targetScript).toBeDefined();
    const directory = mkdtempSync(join(tmpdir(), "status-board-target-"));
    const scriptPath = join(directory, "target.sh");
    const outputPath = join(directory, "output");
    const summaryPath = join(directory, "summary");
    try {
      writeFileSync(outputPath, "");
      writeFileSync(summaryPath, "");
      // Reject an accidental GitHub call while running the workflow's actual shell.
      writeFileSync(scriptPath, `gh() { echo 'Unexpected GitHub call' >&2; exit 99; }\n${targetScript}`);
      const result = spawnSync("bash", bashGateArgs(bashFixturePath(scriptPath, root), [], {
        STATUS_BOARD_ISSUE: target,
        GITHUB_REPOSITORY: "example-owner/example-repo",
        GITHUB_OUTPUT: bashFixturePath(outputPath, root),
        GITHUB_STEP_SUMMARY: bashFixturePath(summaryPath, root),
      }), { cwd: root, encoding: "utf8", timeout: 15_000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(result.stderr).toBe("");
      expect(readFileSync(outputPath, "utf8")).toBe(output);
      const summary = readFileSync(summaryPath, "utf8");
      if (target === "") {
        expect(result.stdout).toContain("::warning title=Status board::");
        expect(result.stdout).toContain("STATUS_BOARD_ISSUE");
        expect(result.stdout).toContain("docs/agents/COORDINATION.md");
        expect(summary).toContain("hosted status board is not live");
        // The repository comes from the environment, so a fork is pointed at its own board.
        expect(summary).toContain("`pnpm run status example-owner/example-repo` prints the same board");
      } else {
        expect(summary).toBe("");
        if (status !== 0) expect(result.stdout).toContain("::error title=Status board::");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs on a schedule, where `github.event.repository` is absent, as well as from the default branch on dispatch", () => {
    expect(workflow).toContain(
      "if: github.event_name == 'schedule' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  });

  it("is never a pull request check, and no expression is interpolated into a run script", () => {
    const triggers = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:"));
    expect(triggers).not.toMatch(/pull_request|push:/);
    for (const [, script] of workflow.matchAll(/run: [|>][-]?\n((?:[ ]{10,}.*\n|\n)+)/g)) expect(script).not.toContain("${{");
  });

  // `actions: read` is the one grant the scheduled-workflow rows added (Sekreton ALP-905): it lets the
  // job read workflow state and runs, and writes nothing.
  it("holds exactly the permissions the board reads with, and one write", () => {
    const document = parseWorkflowYaml(workflow);
    expect(document.permissions).toEqual({ contents: "read" });
    expect(Object.keys(document.jobs)).toEqual(["board"]);
    expect(document.jobs.board.permissions).toEqual({
      contents: "read", issues: "write", "pull-requests": "read", checks: "read", actions: "read" });
  });

  it("has no step that runs after a failed read, so a failed read never overwrites the board", () => {
    // Checked on the workflow without its comments, which describe failure in words.
    const live = workflow.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(live).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)|continue-on-error/);
    expect(live).toContain('node scripts/status-board.mjs "${GITHUB_REPOSITORY}" --base "${DEFAULT_BRANCH}" > "${RUNNER_TEMP}/status-board.md"');
  });

  it("overwrites only an empty body or a board, never a pull request or someone else's issue", () => {
    expect(workflow).toContain(`startswith("${BOARD_HEADING}")`);
    expect(workflow).toContain('has("pull_request")');
  });

  it("passes the default branch as the base, falling back to the ref a scheduled run uses", () => {
    expect(workflow).toContain('--base "${DEFAULT_BRANCH}"');
    expect(workflow).toContain("DEFAULT_BRANCH: ${{ github.event.repository.default_branch || github.ref_name }}");
  });
});
