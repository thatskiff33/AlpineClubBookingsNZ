import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";

/*
  #5673: on a pull request the required `Secret scan (gitleaks)` gate no longer
  scans the history of `main`; it scans only the commits the pull request adds,
  and `gitleaks-pr-range.sh` decides what those are. That decision is now the
  whole of what a pull request's run reads from history, so it is tested here
  against real git repositories built at run time.

  The scanner is replaced by a fake `docker` on PATH. It does what gitleaks'
  git source does with the arguments `gitleaks-scan.sh` passes: it runs
  `git log -p <log-opts>` in the mounted repository, counts the commits, and
  "finds" a planted marker in any ADDED line, exiting 2 as `--exit-code=2`
  makes gitleaks do. When git rejects the range it logs a `[git]` line, reports
  zero commits and exits 0, which is the real scanner's false green that
  `gitleaks-scan.sh` refuses. So these cases prove which commits and which
  patches the range hands to the scanner, with real git semantics. That the
  pinned gitleaks finds a real credential in those patches is proved by
  `gitleaks-selftest.sh` section 5, which CI runs first in the same job.

  Nothing secret-shaped is in this file: the marker is a random UUID.
*/

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RANGE_SCRIPT = path.join(REPO_ROOT, "scripts/ci/gitleaks-pr-range.sh");
const MARKER = `PLANTED-${randomUUID()}`;
const WORK = mkdtempSync(path.join(os.tmpdir(), "gitleaks-pr-range-"));
const FAKE_BIN = path.join(WORK, "bin");

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

/** Deterministic git: no host config, the frozen test instant for every commit. */
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: WORK,
  GIT_AUTHOR_NAME: "range test",
  GIT_AUTHOR_EMAIL: "range-test@invalid",
  GIT_COMMITTER_NAME: "range test",
  GIT_COMMITTER_EMAIL: "range-test@invalid",
  GIT_AUTHOR_DATE: "2026-07-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-07-01T00:00:00Z",
};

// The fake scanner. `FAKE_DOCKER_FORCE` lets a case make it misbehave the two
// ways a real scanner can after the range was accepted.
const FAKE_DOCKER = [
  "#!/usr/bin/env bash",
  "printf '%s\\n' \"$@\" >\"${FAKE_DOCKER_ARGS}\"",
  "host=''; opts=''; prev=''",
  "for a in \"$@\"; do",
  "  if [ \"$prev\" = '-v' ]; then case \"$a\" in *:/repo:ro) host=\"${a%:/repo:ro}\" ;; esac; fi",
  "  case \"$a\" in --log-opts=*) opts=\"${a#--log-opts=}\" ;; esac",
  "  prev=\"$a\"",
  "done",
  "case \"${FAKE_DOCKER_FORCE:-}\" in",
  "  crash) echo 'FTL could not start'; exit 1 ;;",
  "  zero) echo 'ERR [git] fatal: bad revision'; echo 'INF 0 commits scanned.'; echo 'INF no leaks found'; exit 0 ;;",
  "esac",
  "# shellcheck disable=SC2086",
  "if ! out=\"$(git -C \"$host\" log -p --format='commit %H' $opts 2>&1)\"; then",
  "  echo \"ERR [git] $(printf '%s\\n' \"$out\" | head -n 1)\"; echo 'INF 0 commits scanned.'; echo 'INF no leaks found'; exit 0",
  "fi",
  // Counts every commit header git prints, a merge with an empty first-parent
  // patch included: the count assertions below prove which commits git walks,
  // not the count the real scanner will report.
  "n=\"$(printf '%s\\n' \"$out\" | grep -c '^commit [0-9a-f]\\{40\\}$' || true)\"",
  "echo \"INF ${n} commits scanned.\"",
  "if printf '%s\\n' \"$out\" | grep -v '^+++' | grep '^+' | grep -qF \"${FAKE_LEAK_MARKER}\"; then",
  "  echo 'WRN leaks found: 1'; exit 2",
  "fi",
  "echo 'INF no leaks found'",
].join("\n");

mkdirSync(FAKE_BIN, { recursive: true });
writeFileSync(path.join(FAKE_BIN, "docker"), `${FAKE_DOCKER}\n`);
chmodSync(path.join(FAKE_BIN, "docker"), 0o755);

let repoCount = 0;

/** A throwaway repository with `main` checked out and a rule-set file, as the scan's preflight demands. */
function makeRepo() {
  const dir = path.join(WORK, `repo-${(repoCount += 1)}`);
  mkdirSync(dir);
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });
    if (result.status !== 0 && !(args[0] === "merge" && args.includes("--no-commit"))) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  const commit = (file: string, content: string, message: string) => {
    writeFileSync(path.join(dir, file), `${content}\n`);
    git("add", file);
    git("commit", "--quiet", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "-b", "main");
  // Untracked, so no scanned commit contains it; `gitleaks-scan.sh` requires it at the scan root.
  writeFileSync(path.join(dir, ".gitleaks.toml"), "# test rule set\n");
  return { dir, git, commit };
}

function runRange(root: string, base: string, head: string, extraEnv: Record<string, string> = {}) {
  const argsFile = path.join(WORK, `args-${randomUUID()}`);
  const result = spawnSync("bash", [RANGE_SCRIPT], {
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH ?? ""}`,
      GITLEAKS_SCAN_ROOT: root,
      PR_BASE_SHA: base,
      PR_HEAD_SHA: head,
      FAKE_DOCKER_ARGS: argsFile,
      FAKE_LEAK_MARKER: MARKER,
      ...extraEnv,
    },
    encoding: "utf8",
  });
  const scanned = existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n") : null;
  return { status: result.status, output: `${result.stdout}${result.stderr}`, scanned };
}

const randomSha = () => randomBytes(20).toString("hex");
const logOpts = (scanned: string[] | null) => scanned?.find((arg) => arg.startsWith("--log-opts="));

/** `main` with a placeholder file; a branch `pr` off it; `main` then moves on, so the base is not an ancestor of the head. */
function forkedRepo() {
  const repo = makeRepo();
  repo.commit("conf.env", "value = placeholder", "base");
  repo.git("checkout", "--quiet", "-b", "pr");
  return repo;
}

describe("gitleaks-pr-range.sh scans every commit a pull request adds", () => {
  it("catches a secret added in one commit and removed in a later one (acceptance i)", () => {
    const repo = forkedRepo();
    repo.commit("conf.env", `value = ${MARKER}`, "add it");
    const head = repo.commit("conf.env", "value = placeholder", "remove it");
    repo.git("checkout", "--quiet", "main");
    const base = repo.commit("other.txt", "unrelated", "main moves on");
    // The head's tree is clean: only the history scan can see it.
    expect(repo.git("show", `${head}:conf.env`)).not.toContain(MARKER);

    const run = runRange(repo.dir, base, head);

    expect(run.output).toContain("INF 2 commits scanned.");
    expect(run.output).toContain("gitleaks reported findings in this pull request's own commits");
    expect(run.status).toBe(1);
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${base}..${head}`);
  });

  // MUTATION: dropping `--diff-merges=first-parent` from the range turned this red (and selftest 5b, on the real scanner).
  it("catches a secret written while resolving a merge conflict inside the range (acceptance ii)", () => {
    const repo = forkedRepo();
    repo.commit("conf.env", "value = side", "pr edits");
    repo.git("checkout", "--quiet", "main");
    const base = repo.commit("conf.env", "value = main", "main edits the same line");
    repo.git("checkout", "--quiet", "pr");
    repo.git("merge", "--no-commit", "main");
    const head = repo.commit("conf.env", `value = ${MARKER}`, "resolve the conflict");
    // The value exists only in the merge commit, which plain `git log -p` shows no patch for.
    expect(repo.git("log", "-p", "--format=", `${base}..${head}`)).not.toContain(MARKER);

    const run = runRange(repo.dir, base, head);

    expect(run.output).toContain("gitleaks reported findings in this pull request's own commits");
    expect(run.status).toBe(1);
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${base}..${head}`);
  });

  // The walk must follow every parent, not only the first: the old
  // gitleaks-action's `--first-parent` would see only the merge commit here,
  // whose patch nets the secret out.
  // MUTATION: adding `--first-parent` to the range walked 2 commits, not 4, and turned this red.
  it("catches a secret added and removed on a branch the pull request merges in", () => {
    const repo = forkedRepo();
    repo.git("checkout", "--quiet", "-b", "side");
    repo.commit("conf.env", `value = ${MARKER}`, "side adds it");
    repo.commit("conf.env", "value = placeholder", "side removes it");
    repo.git("checkout", "--quiet", "pr");
    repo.commit("feature.txt", "feature", "pr work");
    repo.git("merge", "--quiet", "--no-edit", "--no-gpg-sign", "side");
    const head = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "--quiet", "main");
    const base = repo.commit("other.txt", "unrelated", "main moves on");

    const run = runRange(repo.dir, base, head);

    expect(run.output).toContain("INF 4 commits scanned.");
    expect(run.output).toContain("gitleaks reported findings in this pull request's own commits");
    expect(run.status).toBe(1);
  });

  it("does not re-scan commits that came from main, including through a merge, and passes a clean range", () => {
    const repo = makeRepo();
    repo.commit("conf.env", "value = placeholder", "base");
    // A marker already on main, before the fork: main's own scan owns it.
    repo.commit("old.env", `value = ${MARKER}`, "old main commit");
    repo.git("checkout", "--quiet", "-b", "pr");
    repo.commit("feature.txt", "feature", "pr work");
    repo.git("checkout", "--quiet", "main");
    const base = repo.commit("more.txt", "more", "main moves on");
    repo.git("checkout", "--quiet", "pr");
    repo.git("merge", "--quiet", "--no-edit", "--no-gpg-sign", "main");
    const head = repo.git("rev-parse", "HEAD");

    const run = runRange(repo.dir, base, head);

    // The pr commit and the merge commit; not main's two.
    expect(run.output).toContain("2 commits.");
    expect(run.output).toContain("INF 2 commits scanned.");
    expect(run.output).toContain("gitleaks found nothing in this pull request's own commits.");
    expect(run.status).toBe(0);
  });
});

describe("gitleaks-pr-range.sh never passes on a range it could not work out (acceptance iii)", () => {
  /** A pull request whose range is clean while its head's whole history is not. */
  function cleanRangeDirtyHistory() {
    const repo = makeRepo();
    repo.commit("old.env", `value = ${MARKER}`, "old main commit");
    const fork = repo.commit("conf.env", "value = placeholder", "base");
    repo.git("checkout", "--quiet", "-b", "pr");
    const head = repo.commit("feature.txt", "feature", "pr work");
    return { repo, fork, head };
  }

  // MUTATION: `exit 0` at the top of the fallback branch turned this and the next two red (and selftest 5c).
  it("scans the head's whole history when the base commit is missing", () => {
    const { repo, fork, head } = cleanRangeDirtyHistory();
    expect(runRange(repo.dir, fork, head).status).toBe(0);

    const run = runRange(repo.dir, randomSha(), head);

    expect(run.output).toContain("is not in the checkout (was the base branch force-pushed?)");
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${head}`);
    // The fallback reached the commit the range would have skipped.
    expect(run.output).toContain("gitleaks reported findings in the whole history of");
    expect(run.status).toBe(1);
  });

  it("scans the head's whole history when the base shares no history with it", () => {
    const { repo, head } = cleanRangeDirtyHistory();
    repo.git("checkout", "--quiet", "--orphan", "unrelated");
    repo.git("rm", "-r", "--quiet", "--cached", ".");
    const unrelated = repo.commit("x.txt", "x", "unrelated root");

    const run = runRange(repo.dir, unrelated, head);

    expect(run.output).toContain("share no history");
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${head}`);
    expect(run.output).toContain("gitleaks reported findings in the whole history of");
    expect(run.status).toBe(1);
  });

  // MUTATION: removing the zero-count fallback turned this red.
  it("scans the head's whole history when the range holds no commits", () => {
    const { repo, fork, head } = cleanRangeDirtyHistory();

    const run = runRange(repo.dir, head, fork);

    expect(run.output).toContain("holds no commits");
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${fork}`);
    expect(run.output).not.toContain("walked ZERO commits");
    expect(run.output).toContain("gitleaks reported findings in the whole history of");
    expect(run.status).toBe(1);
  });

  // MUTATION: disabling the shallow refusal turned this red.
  it("fails on a shallow clone without scanning", () => {
    const { repo, head } = cleanRangeDirtyHistory();
    const shallow = path.join(WORK, `shallow-${randomUUID()}`);
    const clone = spawnSync("git", ["clone", "--quiet", "--depth", "1", "--branch", "pr", `file://${repo.dir}`, shallow], {
      env: { ...process.env, ...GIT_ENV },
      encoding: "utf8",
    });
    expect(clone.status).toBe(0);
    writeFileSync(path.join(shallow, ".gitleaks.toml"), "# test rule set\n");

    const run = runRange(shallow, randomSha(), head);

    expect(run.output).toContain("the checkout is shallow");
    expect(run.scanned).toBeNull();
    expect(run.status).toBe(1);
  });

  // MUTATION: disabling the head check turned this red.
  it("fails when the head commit is not in the checkout", () => {
    const { repo, fork } = cleanRangeDirtyHistory();

    const run = runRange(repo.dir, fork, randomSha());

    expect(run.output).toMatch(/the head commit [0-9a-f]{40} is not in the checkout/);
    expect(run.scanned).toBeNull();
    expect(run.status).toBe(1);
  });

  // MUTATION: disabling the SHA format check turned all four red.
  it.each([
    ["an empty base", "", "head"],
    ["an empty head", "fork", ""],
    ["a branch name", "main", "head"],
    ["a short SHA", "short", "head"],
  ])("fails on %s without scanning", (_label, baseKind, headKind) => {
    const { repo, fork, head } = cleanRangeDirtyHistory();
    const pick = (kind: string) =>
      ({ "": "", fork, head, main: "main", short: fork.slice(0, 12) })[kind] ?? kind;

    const run = runRange(repo.dir, pick(baseKind), pick(headKind));

    expect(run.output).toContain("not a full commit SHA");
    expect(run.scanned).toBeNull();
    expect(run.status).toBe(1);
  });

  it("fails when the scan root is not a git repository", () => {
    const plain = path.join(WORK, `plain-${randomUUID()}`);
    mkdirSync(plain);
    writeFileSync(path.join(plain, ".gitleaks.toml"), "# test rule set\n");

    const run = runRange(plain, randomSha(), randomSha());

    expect(run.output).toContain("is not a git repository");
    expect(run.scanned).toBeNull();
    expect(run.status).toBe(1);
  });

  it("still fails when the scanner walks zero commits over an accepted range", () => {
    const { repo, fork, head } = cleanRangeDirtyHistory();

    const run = runRange(repo.dir, fork, head, { FAKE_DOCKER_FORCE: "zero" });

    expect(run.output).toContain("walked ZERO commits");
    expect(run.status).toBe(1);
  });

  it("reports a scanner that did not run as a failure, not a clean scan", () => {
    const { repo, fork, head } = cleanRangeDirtyHistory();

    const run = runRange(repo.dir, fork, head, { FAKE_DOCKER_FORCE: "crash" });

    expect(run.output).toContain("did NOT complete");
    expect(run.status).toBe(1);
  });

  it("keeps the one scanner invocation in gitleaks-scan.sh", () => {
    const script = readFileSync(RANGE_SCRIPT, "utf8");
    expect(script).toContain('exec bash "${SCRIPT_DIR}/gitleaks-scan.sh" git');
    expect(script).not.toMatch(/docker run|GITLEAKS_IMAGE/);
  });

  // The real-scanner half of acceptance i to iii runs in CI, in the same job,
  // before the scans. Named so deleting any of the four cases is a failure.
  // MUTATION: deleting one section 5 `pass` line turned this red.
  it("keeps the selftest proving the range with the pinned scanner", () => {
    const selftest = readFileSync(path.join(REPO_ROOT, "scripts/ci/gitleaks-selftest.sh"), "utf8");
    expect(selftest).toContain('bash "${SCRIPT_DIR}/gitleaks-pr-range.sh" 2>&1');
    for (const proof of [
      "a secret added and then removed inside the range was reported",
      "a secret written while resolving a merge conflict inside the range was reported",
      "a clean range passed without re-reading main's history",
      "an unusable range fell back to the head's whole history and found what it holds",
    ]) {
      expect(selftest).toContain(`pass "${proof}"`);
    }
  });
});

/*
  `INV-SSOT` (#5673): `gitleaks-scan.sh` is the one place that writes
  `--diff-merges=first-parent`. These run each caller's real workflow step,
  with only its `${{ }}` values filled in, and assert the exact `--log-opts`
  the scanner receives. Each expected string is that caller's
  `GITLEAKS_LOG_OPTS` as it was before the flag moved, so moving it changed
  nothing any caller scans.
*/
describe("gitleaks-scan.sh owns the merge flag for every git scan", () => {
  const SCAN_SCRIPT = path.join(REPO_ROOT, "scripts/ci/gitleaks-scan.sh");

  function cleanRepo() {
    const repo = makeRepo();
    repo.commit("conf.env", "value = placeholder", "base");
    repo.git("checkout", "--quiet", "-b", "pr");
    const head = repo.commit("feature.txt", "feature", "pr work");
    repo.git("checkout", "--quiet", "main");
    const base = repo.commit("other.txt", "unrelated", "main moves on");
    return { repo, base, head };
  }

  function runStep(file: string, jobId: string, name: string, root: string, values: Record<string, string>, extraEnv: Record<string, string> = {}) {
    const parsed = parseWorkflowYaml(readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf8")) as {
      jobs: Record<string, { steps: Array<Record<string, unknown>> }>;
    };
    const found = parsed.jobs[jobId].steps.find((each) => each.name === name);
    if (!found) throw new Error(`no step ${name} in ${file}`);
    const fill = (text: string) =>
      text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_whole, expression: string) => {
        if (!(expression in values)) throw new Error(`no value for \${{ ${expression} }} in ${file}`);
        return values[expression];
      });
    const stepEnv = Object.fromEntries(
      Object.entries((found.env ?? {}) as Record<string, string>).map(([key, value]) => [key, fill(String(value))]),
    );
    const argsFile = path.join(WORK, `args-${randomUUID()}`);
    const result = spawnSync("bash", ["-e", "-c", fill(String(found.run))], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...GIT_ENV,
        PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH ?? ""}`,
        GITLEAKS_SCAN_ROOT: root,
        FAKE_DOCKER_ARGS: argsFile,
        FAKE_LEAK_MARKER: MARKER,
        ...stepEnv,
        ...extraEnv,
      },
      encoding: "utf8",
    });
    const scanned = existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n") : null;
    return { status: result.status, output: `${result.stdout}${result.stderr}`, scanned };
  }

  it("hands the pull request step's scan the options it had before", () => {
    const { repo, base, head } = cleanRepo();
    const run = runStep("ci.yml", "secret-scan", "Scan this pull request's own commits", repo.dir, {
      "github.event.pull_request.base.sha": base,
      "github.event.pull_request.head.sha": head,
    });
    expect(run.status).toBe(0);
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${base}..${head}`);
  });

  it("hands the push step's history scan the options it had before", () => {
    const { repo, base } = cleanRepo();
    // `HISTORY_SCAN_SCOPE` comes from the step before it, through `$GITHUB_ENV`.
    const run = runStep("ci.yml", "secret-scan", "Scan the history of main", repo.dir, {}, { HISTORY_SCAN_SCOPE: base });
    expect(run.status).toBe(0);
    expect(logOpts(run.scanned)).toBe(`--log-opts=--diff-merges=first-parent ${base}`);
  });

  it("hands the weekly sweep's scan the options it had before", () => {
    const { repo } = cleanRepo();
    mkdirSync(path.join(WORK, "gitleaks-sweep"), { recursive: true });
    const run = runStep("gitleaks-scheduled.yml", "sweep", "Sweep every branch's history", repo.dir, { "runner.temp": WORK });
    expect(run.status).toBe(0);
    expect(logOpts(run.scanned)).toBe("--log-opts=--diff-merges=first-parent --all");
  });

  // MUTATION: removing the refusal loop let `--diff-merges=off` through and turned these red.
  it.each(["--diff-merges=off main", "--first-parent main", "-m main", "--cc main", "main --no-diff-merges"])(
    "refuses a caller's %s rather than let it change merge handling",
    (opts) => {
      const { repo } = cleanRepo();
      const argsFile = path.join(WORK, `args-${randomUUID()}`);
      const result = spawnSync("bash", [SCAN_SCRIPT, "git"], {
        env: {
          ...process.env,
          ...GIT_ENV,
          PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH ?? ""}`,
          GITLEAKS_SCAN_ROOT: repo.dir,
          GITLEAKS_LOG_OPTS: opts,
          FAKE_DOCKER_ARGS: argsFile,
        },
        encoding: "utf8",
      });
      expect(`${result.stdout}${result.stderr}`).toContain("which changes how merge commits are walked or shown");
      expect(existsSync(argsFile)).toBe(false);
      expect(result.status).toBe(1);
    },
  );
});

/*
  Acceptance iv and v, read from the workflow itself. GitHub counts a SKIPPED
  required check as satisfied (#2686), so the job may carry no job-level
  `if:`, `needs:` or `continue-on-error`; the git scopes are chosen by STEP
  conditions, which this evaluates for each event rather than trusting a
  string. Anything other than the two known condition shapes throws, so an
  unreadable condition fails the test instead of passing it.
*/
describe("the Secret scan (gitleaks) job runs exactly one git scope on every event", () => {
  const workflow = parseWorkflowYaml(readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as {
    on: Record<string, { branches?: string[] }>;
    jobs: Record<string, Record<string, unknown>>;
  };
  const job = workflow.jobs["secret-scan"];
  const steps = job.steps as Array<Record<string, unknown>>;
  const step = (name: string) => {
    const found = steps.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`no step named ${name}`);
    return found;
  };
  const RANGE = "Scan this pull request's own commits";
  const HISTORY = "Scan the history of main";

  function runsOn(event: string, condition: unknown): boolean {
    if (condition === undefined) return true;
    if (condition === "github.event_name == 'pull_request'") return event === "pull_request";
    if (condition === "github.event_name != 'pull_request'") return event !== "pull_request";
    throw new Error(`unrecognised step condition: ${String(condition)}`);
  }

  it("keeps the required job unconditional, its name and a full-history checkout", () => {
    expect(job.name).toBe("Secret scan (gitleaks)");
    for (const key of ["if", "needs", "continue-on-error", "strategy"]) expect(job).not.toHaveProperty(key);
    expect((step("Check out repository").with as Record<string, string>)["fetch-depth"]).toBe("0");
  });

  // MUTATION: `continue-on-error: true` on the range step, or `if: always()` on the tree scan, turned this red.
  it("lets no step's failure be ignored, so nothing after the range step can pass without it", () => {
    for (const each of steps) {
      expect(each, String(each.name)).not.toHaveProperty("continue-on-error");
      // Every condition is one of the two known shapes; `always()`, `failure()`
      // or `cancelled()` would throw here.
      for (const event of ["pull_request", "push"]) runsOn(event, each.if);
    }
  });

  // MUTATION: removing the history step's condition, or narrowing it to `== 'push'`, turned these red.
  it.each(["pull_request", "push", "merge_group", "workflow_dispatch", "schedule"])(
    "runs exactly one git scan on a %s event, and the selftest and tree scan always",
    (event) => {
      const running = steps.filter((each) => runsOn(event, each.if)).map((each) => String(each.name));
      const gitScans = running.filter((name) => name === RANGE || name === HISTORY);
      expect(gitScans).toEqual([event === "pull_request" ? RANGE : HISTORY]);
      expect(running).toContain("Prove the secret scanner still fails on a planted secret");
      expect(running).toContain("Scan the checked-out tree");
      if (event !== "pull_request") expect(running).toContain("Resolve the history scan scope");
    },
  );

  it("scans the whole history of main on every push to main (acceptance iv)", () => {
    expect(workflow.on.push?.branches).toContain("main");
    expect(step(HISTORY).if).toBe("github.event_name != 'pull_request'");
    expect(step("Resolve the history scan scope").if).toBe("github.event_name != 'pull_request'");
    expect(step(HISTORY).run).toBe(
      'GITLEAKS_LOG_OPTS="${HISTORY_SCAN_SCOPE}" \\\n  bash scripts/ci/gitleaks-scan.sh git',
    );
  });

  it("runs the range script, with SHAs from env, only on a pull request (acceptance v)", () => {
    const range = step(RANGE);
    expect(range.if).toBe("github.event_name == 'pull_request'");
    expect(range.run).toBe("bash scripts/ci/gitleaks-pr-range.sh");
    expect(range.env).toEqual({
      PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      GITLEAKS_SCAN_LABEL: "this pull request's own commits",
    });
    expect(steps.indexOf(range)).toBeLessThan(steps.indexOf(step("Scan the checked-out tree")));
  });

  // MUTATION: moving the range step above the selftest in `ci.yml` turned this red.
  it("proves the scanner can fail before the range step trusts it to pass", () => {
    expect(steps.indexOf(step("Prove the secret scanner still fails on a planted secret"))).toBeLessThan(
      steps.indexOf(step(RANGE)),
    );
  });
});
