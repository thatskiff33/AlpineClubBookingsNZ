import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";

import { TransientActionsApiError } from "./require-test-shards.mjs";
import { artifactsCanExist, classifyArtifactWait, parseArtifactWaitArgs, waitForRunArtifacts } from "./wait-for-run-artifacts.mjs";

const wanted = ["e2e-app-image-1", "e2e-seeded-db-1"];
const upstream = ["E2E app image", "E2E seeded database"];
const job = (name, status = "in_progress", conclusion = null) => ({ name, status, conclusion });
const artifact = (name, expired = false) => ({ name, expired });

describe("waiting for this run's artifacts in a required job (#4397)", () => {
  it("parses its arguments and refuses anything else", () => {
    expect(parseArtifactWaitArgs(["--artifact", "a-1", "--upstream", "E2E app image", "--max-wait-minutes", "45"])).toEqual({ artifacts: ["a-1"], upstream: ["E2E app image"], maxWaitMs: 45 * 60_000 });
    expect(() => parseArtifactWaitArgs([])).toThrow(/At least one --artifact/);
    expect(() => parseArtifactWaitArgs(["--artifact", "a b"])).toThrow(/Invalid --artifact/);
    expect(() => parseArtifactWaitArgs(["--artifact"])).toThrow(/needs a value/);
    expect(() => parseArtifactWaitArgs(["--needs", "x"])).toThrow(/Unknown argument/);
  });

  it("is ready only when every wanted, unexpired artifact is present", () => {
    const jobs = [job(upstream[0], "completed", "success"), job(upstream[1], "completed", "success")];
    expect(classifyArtifactWait({ artifacts: wanted.map((name) => artifact(name)), jobs, wanted, upstream })).toEqual({ missing: [], upstreamDone: true });
    expect(classifyArtifactWait({ artifacts: [artifact(wanted[0])], jobs: [jobs[0], job(upstream[1])], wanted, upstream })).toEqual({ missing: [wanted[1]], upstreamDone: false });
    expect(classifyArtifactWait({ artifacts: [artifact(wanted[0]), artifact(wanted[1], true)], jobs: [jobs[0], job(upstream[1])], wanted, upstream }).missing).toEqual([wanted[1]]);
  });

  it("fails at once when an upstream job fails, is cancelled or is skipped", () => {
    for (const conclusion of ["failure", "cancelled", "skipped"]) {
      expect(() => classifyArtifactWait({ artifacts: [], jobs: [job(upstream[0], "completed", conclusion)], wanted, upstream })).toThrow(new RegExp(`completed as ${conclusion}`));
    }
  });

  it("gives up when an artifact is still missing on two polls after every upstream job succeeded, but not on one", async () => {
    const done = [job(upstream[0], "completed", "success"), job(upstream[1], "completed", "success")];
    // The artifacts listing trails the jobs listing by one poll: no failure.
    let polls = 0;
    await expect(waitForRunArtifacts({
      wanted, upstream,
      loadJobs: async () => done,
      loadArtifacts: async () => (++polls >= 2 ? wanted.map((name) => artifact(name)) : [artifact(wanted[0])]),
      sleep: async () => {}, maxWaitMs: 60_000,
    })).resolves.toBeUndefined();
    // Still missing on the second poll: it will never be uploaded.
    await expect(waitForRunArtifacts({
      wanted, upstream,
      loadJobs: async () => done,
      loadArtifacts: async () => [artifact(wanted[0])],
      sleep: async () => {}, maxWaitMs: 60_000,
    })).rejects.toThrow(/never appeared/);
  });

  it("times out rather than waiting for ever", async () => {
    let clock = 0;
    await expect(waitForRunArtifacts({
      wanted,
      upstream,
      loadArtifacts: async () => [],
      loadJobs: async () => [job(upstream[0]), job(upstream[1])],
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      maxWaitMs: 30_000,
    })).rejects.toThrow(/Timed out waiting for artifacts: e2e-app-image-1, e2e-seeded-db-1/);
  });

  it("retries a transient API failure on either read, but fails at once on any other (#5362)", async () => {
    const done = [job(upstream[0], "completed", "success"), job(upstream[1], "completed", "success")];
    const flaky = (value) => { let calls = 0; return async () => { if ((calls += 1) === 1) throw new TransientActionsApiError("HTTP 502"); return value; }; };
    const sleeps = [];
    await expect(waitForRunArtifacts({
      wanted, upstream,
      loadJobs: flaky(done),
      loadArtifacts: flaky(wanted.map((name) => artifact(name))),
      now: () => 0, sleep: async (ms) => { sleeps.push(ms); }, onRetry: () => {},
    })).resolves.toBeUndefined();
    expect(sleeps).toEqual([5_000, 5_000]);
    await expect(waitForRunArtifacts({
      wanted, upstream,
      loadJobs: async () => done,
      loadArtifacts: async () => { throw new Error("GitHub artifacts API returned HTTP 404"); },
      now: () => 0, sleep: async () => { throw new Error("waited instead of failing"); },
    })).rejects.toThrow(/HTTP 404/);
  });

  it("never retries past its own wait (#5362)", async () => {
    // A 2-minute wait whose API fails from the first call: the backoff
    // (5, 10, 20, 40 s ...) stops before the wait would be passed, not after.
    let clock = 0;
    const sleeps = [];
    await expect(waitForRunArtifacts({
      wanted, upstream,
      loadJobs: async () => { throw new TransientActionsApiError("GitHub jobs API returned HTTP 503", 90_000); },
      loadArtifacts: async () => [],
      now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, onRetry: () => {},
      maxWaitMs: 2 * 60_000,
    })).rejects.toThrow(/HTTP 503, and a retry in 90 s would pass the gate's wait/);
    expect(sleeps).toEqual([90_000]);
    expect(clock).toBeLessThan(2 * 60_000);
  });

  it("skips the artifacts read while no upstream job has started, and still fails at once on an upstream failure (#5362)", () => {
    expect(artifactsCanExist([], upstream)).toBe(false);
    expect(artifactsCanExist([job(upstream[0], "queued"), job(upstream[1], "waiting")], upstream)).toBe(false);
    expect(artifactsCanExist([job(upstream[0], "queued"), job(upstream[1], "in_progress")], upstream)).toBe(true);
    expect(artifactsCanExist([job(upstream[0], "completed", "success")], upstream)).toBe(true);
    // A status GitHub has not named is neither started nor done, and a longer-named job is not the uploader.
    expect(artifactsCanExist([job(upstream[0], "stalled"), job(upstream[1], "stalled")], upstream)).toBe(false);
    expect(artifactsCanExist([job(`${upstream[0]} 2`, "in_progress")], upstream)).toBe(false);
    expect(classifyArtifactWait({ artifacts: [], jobs: [job(upstream[0], "stalled"), job(upstream[1], "stalled")], wanted, upstream }).upstreamDone).toBe(false);
    // Nothing named: nothing is known, so it always reads.
    expect(artifactsCanExist([], [])).toBe(true);
  });

  it("polls on the shard gate's slower schedule, reads artifacts only once an upstream job runs, and lands its last poll on the wait's end (#5362)", async () => {
    let clock = 0;
    let artifactReads = 0;
    const sleeps = [];
    await expect(waitForRunArtifacts({
      wanted, upstream,
      // Queued for the first 10 minutes, then running for ever.
      loadJobs: async () => upstream.map((name) => job(name, clock < 10 * 60_000 ? "queued" : "in_progress")),
      loadArtifacts: async () => { artifactReads += 1; return []; },
      now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += 7_000 + ms; },
      maxWaitMs: 45 * 60_000,
    })).rejects.toThrow(/Timed out waiting for artifacts/);
    // Exact counts, so a change to the schedule or the read cost fails here
    // for that reason. A poll costs its sleep plus the 7 s read: every 22 s
    // while under 5 minutes in (polls at 0 s to 286 s, 14 fast sleeps), then
    // every 67 s from 308 s; the 2,700 s wait leaves 47 s for the last sleep.
    expect(sleeps).toEqual([...Array(14).fill(15_000), ...Array(35).fill(60_000), 47_000]);
    // Each sleep is clamped to what is left, so the wait ends one read past its end.
    expect(clock).toBe(45 * 60_000 + 7_000);
    // No artifacts read while queued (before 600 s); one a poll after: the
    // 51 polls less the 14 fast ones and the 5 slow ones at 308 s to 576 s.
    expect(artifactReads).toBe(32);
  });

  it("is told to wait on exactly the jobs that upload its artifacts (#5362)", () => {
    // `artifactsCanExist` relies on the named upstream jobs being the uploaders.
    const root = path.resolve(import.meta.dirname, "..", "..");
    const run = readFileSync(path.join(root, ".github", "actions", "e2e-run", "action.yml"), "utf8");
    const step = run.slice(run.indexOf("node scripts/ci/wait-for-run-artifacts.mjs"));
    const command = step.slice(0, step.indexOf("--max-wait-minutes"));
    const flagValues = (flag) => [...command.matchAll(new RegExp(`${flag} "([^"]+)"`, "g"))].map((match) => match[1]);
    const artifacts = flagValues("--artifact");
    const named = flagValues("--upstream");
    expect(artifacts.length).toBeGreaterThan(0);
    const e2e = parseWorkflowYaml(readFileSync(path.join(root, ".github", "workflows", "e2e.yml"), "utf8"));
    const uploaders = Object.values(e2e.jobs)
      .filter((candidate) => candidate.steps?.some((item) => /actions\/upload-artifact@/.test(item.uses ?? "") && artifacts.includes(item.with?.name)))
      .map((candidate) => candidate.name);
    expect(uploaders.toSorted()).toEqual(named.toSorted());
  });

  it("the CLI fails closed without a GitHub run identity", () => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "wait-for-run-artifacts.mjs"), "--artifact", "a-1"], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "", GITHUB_TOKEN: "" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Waiting for this run's artifacts failed");
  });
});
