import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseWorkflowYaml } from "../lib/workflow-yaml.mjs";

/*
  ALP-1007, layer 3: the required `Secret scan (gitleaks)` job refuses a pull
  request that adds a commit whose author or committer email is not a GitHub
  noreply address. `check-pr-commit-identity.sh` decides, against real git
  repositories built here at run time.

  The rule itself is `is_github_noreply_email` in `commit-identity-hook.sh`;
  the table in `fixtures/github-noreply-emails.json` runs through this check
  here and through the hook in `commit-identity-hook.test.ts`.

  Each pull request is modelled as GitHub delivers it: `PR_BASE_SHA` the base
  branch's tip at the event, `PR_HEAD_SHA` the head, `PR_BASE_REF` the base
  branch's name, and `refs/remotes/origin/<base ref>` the base branch as the
  full-history checkout sees it. No host git config; every commit carries the
  frozen test instant. No real address is written: foreign addresses are
  `example.invalid` or carry `probe`.
*/

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CHECK = path.join(REPO_ROOT, "scripts/ci/check-pr-commit-identity.sh");
const WORK = mkdtempSync(path.join(os.tmpdir(), "check-pr-commit-identity-"));
const NOREPLY = "0+fixture-login@users.noreply.github.com";
const FOREIGN = "probe-person@example.invalid";
// The frozen test instant, as a commit timestamp (docs/TESTING.md).
const COMMIT_TIME = `${Date.UTC(2026, 6, 1) / 1000} +0000`;

type Case = { email: string; noreply: boolean; why: string };
const CASES = (
  JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/ci/fixtures/github-noreply-emails.json"), "utf8")) as {
    cases: Case[];
  }
).cases;

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: WORK,
  GIT_AUTHOR_NAME: "identity test",
  GIT_COMMITTER_NAME: "identity test",
  GIT_AUTHOR_EMAIL: NOREPLY,
  GIT_COMMITTER_EMAIL: NOREPLY,
  GIT_AUTHOR_DATE: "2026-07-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-07-01T00:00:00Z",
};

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("GIT_")) env[key] = value;
  }
  return { ...env, ...GIT_ENV };
}

let repoCount = 0;

/** A throwaway repository with `main` holding one commit, and a `pr` branch checked out from it. */
function makeRepo() {
  const dir = path.join(WORK, `repo-${(repoCount += 1)}`);
  mkdirSync(dir);
  const git = (args: string[], env: Record<string, string> = {}, input?: string) => {
    const result = spawnSync("git", args, { cwd: dir, env: { ...baseEnv(), ...env }, encoding: "utf8", input });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (message: string, identity: { author?: string; committer?: string } = {}) => {
    const file = `f-${randomUUID()}.txt`;
    writeFileSync(path.join(dir, file), `${message}\n`);
    git(["add", file]);
    git(["commit", "--quiet", "--no-gpg-sign", "--no-verify", "-m", message], {
      GIT_AUTHOR_EMAIL: identity.author ?? NOREPLY,
      GIT_COMMITTER_EMAIL: identity.committer ?? NOREPLY,
    });
    return git(["rev-parse", "HEAD"]);
  };
  /**
   * A commit object written byte for byte, so an address git itself would tidy
   * or refuse (white space, a second @, nothing at all) is exactly what a
   * pushed commit could carry. Moves the current branch to it.
   */
  const rawCommit = (message: string, author: string, committer: string) => {
    const tree = git(["write-tree"]);
    const parent = git(["rev-parse", "HEAD"]);
    const body = [
      `tree ${tree}`,
      `parent ${parent}`,
      `author identity test <${author}> ${COMMIT_TIME}`,
      `committer identity test <${committer}> ${COMMIT_TIME}`,
      "",
      message,
      "",
    ].join("\n");
    const sha = git(["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], {}, body);
    git(["update-ref", "HEAD", sha]);
    return sha;
  };
  /** Publishes a branch as the checkout's `refs/remotes/origin/<name>`. */
  const publish = (name: string, sha: string) => git(["update-ref", `refs/remotes/origin/${name}`, sha]);
  git(["init", "--quiet", "-b", "main"]);
  const root = commit("root");
  git(["checkout", "--quiet", "-b", "pr"]);
  return { dir, git, commit, rawCommit, publish, root };
}

/** An `extraEnv` value that leaves the variable unset. */
const UNSET = "\u0000unset";

/** `baseRef` null leaves `PR_BASE_REF` unset. `PR_DEFAULT_BRANCH` is `main` unless `extraEnv` says otherwise. */
function runCheck(root: string, base: string, head: string, baseRef: string | null = "main", extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {
    ...baseEnv(),
    COMMIT_IDENTITY_REPO_ROOT: root,
    PR_BASE_SHA: base,
    PR_HEAD_SHA: head,
    PR_DEFAULT_BRANCH: "main",
    ...extraEnv,
  };
  if (baseRef !== null) env.PR_BASE_REF = baseRef;
  for (const [key, value] of Object.entries(env)) if (value === UNSET) delete env[key];
  const result = spawnSync("bash", [CHECK], { env, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Proves an output names no part of a foreign address (see the fixture's comment). */
function expectNoAddress(output: string, email: string) {
  if (email !== "" && email !== "@users.noreply.github.com") expect(output).not.toContain(email);
  expect(output).not.toContain("probe");
  expect(output).not.toContain("example.invalid");
}

const randomSha = () => randomBytes(20).toString("hex");

describe("check-pr-commit-identity.sh accepts noreply commits and refuses the rest", () => {
  it("passes a pull request whose author and committer emails are all noreply", () => {
    const repo = makeRepo();
    repo.commit("one");
    const head = repo.commit("two", { committer: "noreply@github.com" });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("All 2 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  it("refuses a foreign author, naming the commit and the field, never the address", () => {
    const repo = makeRepo();
    repo.commit("clean");
    const bad = repo.commit("the offending subject", { author: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.status).toBe(1);
    expect(run.output).toContain("1 of the 2 commits this pull request adds");
    expect(run.output).toContain(`${bad.slice(0, 12)} "the offending subject": author email is not a GitHub noreply address`);
    expect(run.output).toContain("git commit --amend --reset-author --no-edit");
    expect(run.output).toContain("never rewritten here");
    expect(run.output).toContain("fresh branch");
    expectNoAddress(run.output, FOREIGN);
  });

  // MUTATION: skipping the committer (`is_noreply "${committer}" || ...` removed) turned this red.
  it("refuses a foreign committer alone", () => {
    const repo = makeRepo();
    const bad = repo.commit("committed elsewhere", { committer: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`${bad.slice(0, 12)} "committed elsewhere": committer email is not a GitHub noreply address`);
    expectNoAddress(run.output, FOREIGN);
  });

  it("names both fields when both fail", () => {
    const repo = makeRepo();
    const bad = repo.commit("both", { author: FOREIGN, committer: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "both": author and committer email is not a GitHub noreply address`);
    expect(run.status).toBe(1);
  });

  // MUTATION: `--no-merges` on the rev-list turned this red.
  it("refuses a merge commit made under another address", () => {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "side"]);
    repo.commit("side work");
    repo.git(["checkout", "--quiet", "pr"]);
    repo.commit("pr work");
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "side"], { GIT_COMMITTER_EMAIL: FOREIGN, GIT_AUTHOR_EMAIL: FOREIGN });
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`${head.slice(0, 12)} "Merge branch 'side' into pr": author and committer email`);
    expect(run.output).toContain("1 of the 3 commits");
  });

  // Every parent path, not only the first: a foreign commit on a branch the
  // pull request merged in is still added by it.
  // MUTATION: `--first-parent` on the rev-list turned this red.
  it("refuses a foreign commit reached only through a merge's second parent", () => {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "side"]);
    const bad = repo.commit("side work", { author: FOREIGN });
    repo.git(["checkout", "--quiet", "pr"]);
    repo.commit("pr work");
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "side"]);
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`${bad.slice(0, 12)} "side work": author email`);
  });

  it("passes foreign commits that arrived from the base through a merge of it", () => {
    const repo = makeRepo();
    repo.commit("pr work");
    repo.git(["checkout", "--quiet", "main"]);
    repo.commit("main's own foreign commit", { author: FOREIGN, committer: FOREIGN });
    const base = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", base);
    repo.git(["checkout", "--quiet", "pr"]);
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "main"]);
    const head = repo.git(["rev-parse", "HEAD"]);

    const run = runCheck(repo.dir, base, head);

    expect(run.output).toContain("All 2 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  // A re-run reuses the event's base SHA; the base branch may have moved on
  // since, and the pull request merged its newer commits in.
  // MUTATION: dropping the remote-ref exclusion turned this red.
  it("passes base commits newer than the event's base SHA, through the base branch's remote ref", () => {
    const repo = makeRepo();
    repo.commit("pr work");
    const eventBase = repo.root;
    repo.git(["checkout", "--quiet", "main"]);
    const newer = repo.commit("main moved on under another address", { author: FOREIGN, committer: FOREIGN });
    repo.publish("main", newer);
    repo.git(["checkout", "--quiet", "pr"]);
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "main"]);
    const head = repo.git(["rev-parse", "HEAD"]);

    const run = runCheck(repo.dir, eventBase, head);

    expect(run.output).toContain("All 2 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  /*
    An exception epic's child: base `epic/x`, and the head merges `main`
    directly, bringing in a commit made under another address that the epic
    branch does not hold. Main's commits are already public; they are not this
    pull request's to answer for.
  */
  function epicChildMergingMain() {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "epic/x"]);
    const epicTip = repo.commit("epic work");
    repo.publish("epic/x", epicTip);
    repo.git(["checkout", "--quiet", "main"]);
    const mainTip = repo.commit("main's own commit under another address", { author: FOREIGN, committer: FOREIGN });
    repo.publish("main", mainTip);
    repo.git(["checkout", "--quiet", "-b", "child", epicTip]);
    repo.commit("child work");
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "main"]);
    return { repo, epicTip, head: repo.git(["rev-parse", "HEAD"]) };
  }

  // MUTATION: dropping the default-branch exclusion turned this red.
  it("passes an epic child that merges main directly, through the default branch's ref", () => {
    const { repo, epicTip, head } = epicChildMergingMain();

    const run = runCheck(repo.dir, epicTip, head, "epic/x");

    expect(run.output).toContain("All 2 commits this pull request adds");
    expect(run.output).toContain("refs/remotes/origin/epic/x or refs/remotes/origin/main");
    expect(run.status).toBe(0);
  });

  it("still refuses the epic child's own commit under another address", () => {
    const { repo, epicTip } = epicChildMergingMain();
    const bad = repo.commit("child's own commit under another address", { author: FOREIGN });

    const run = runCheck(repo.dir, epicTip, bad, "epic/x");

    expect(run.output).toContain("1 of the 3 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "child's own commit under another address": author email`);
    expect(run.status).toBe(1);
    expectNoAddress(run.output, FOREIGN);
  });

  it("notes a missing default branch ref and lets the base decide, without widening", () => {
    const { repo, epicTip, head } = epicChildMergingMain();

    const run = runCheck(repo.dir, epicTip, head, "epic/x", { PR_DEFAULT_BRANCH: "no-such-default" });

    expect(run.output).toContain("Note: refs/remotes/origin/no-such-default (the default branch) is not in the checkout");
    // Without the default exclusion, main's commit counts: the base alone decided.
    expect(run.output).toContain("1 of the 3 commits");
    expect(run.status).toBe(1);
  });

  it("treats a default branch that is the base as the same exclusion, with no extra note", () => {
    const repo = makeRepo();
    const head = repo.commit("work");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head, "main", { PR_DEFAULT_BRANCH: "main" });

    expect(run.output).not.toContain("Note:");
    expect(run.output.match(/refs\/remotes\/origin\/main/g)?.length).toBe(1);
    expect(run.status).toBe(0);
  });

  it.each([
    ["no default branch at all", UNSET],
    ["an empty default branch", ""],
    ["a malformed default branch", "bad..ref"],
  ])("fails on %s without checking", (_label, value) => {
    const repo = makeRepo();
    const head = repo.commit("work");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head, "main", { PR_DEFAULT_BRANCH: value });

    expect(run.output).toContain("PR_DEFAULT_BRANCH is");
    expect(run.output).toContain("not a branch name");
    expect(run.status).toBe(1);
  });

  it("works for a pull request into an epic branch", () => {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "epic/fixture-epic"]);
    const epicTip = repo.commit("epic work", { author: FOREIGN, committer: FOREIGN });
    repo.publish("epic/fixture-epic", epicTip);
    repo.publish("main", repo.root);
    repo.git(["checkout", "--quiet", "-b", "child"]);
    const head = repo.commit("child work");

    const passed = runCheck(repo.dir, epicTip, head, "epic/fixture-epic");
    expect(passed.output).toContain("All 1 commits this pull request adds");
    expect(passed.output).toContain("refs/remotes/origin/epic/fixture-epic");
    expect(passed.status).toBe(0);

    const bad = repo.commit("child work under another address", { author: FOREIGN });
    const failed = runCheck(repo.dir, epicTip, bad, "epic/fixture-epic");
    expect(failed.output).toContain("1 of the 2 commits");
    expect(failed.status).toBe(1);
  });

  it("lists at most 50 failing commits and counts the rest", () => {
    const repo = makeRepo();
    for (let i = 0; i < 52; i += 1) repo.rawCommit(`bad ${i}`, FOREIGN, NOREPLY);
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("52 of the 52 commits");
    expect(run.output.match(/: author email is not/g)?.length).toBe(50);
    expect(run.output).toContain("... and 2 more.");
    expect(run.status).toBe(1);
  });

  it("hides an address in a subject, strips control characters, and truncates", () => {
    const repo = makeRepo();
    const subject = `Revert work by ${FOREIGN} \u0007::error::forged ${"x".repeat(80)}`;
    const bad = repo.rawCommit(subject, FOREIGN, NOREPLY);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`${bad.slice(0, 12)} "Revert work by [address hidden] ::error::forged xxx`);
    expect(run.output).toContain('...": author email');
    expect(run.output).not.toContain("\u0007");
    // A forged workflow command never starts a line.
    expect(run.output.split("\n").filter((line) => line.trim().startsWith("::error::forged"))).toEqual([]);
    expectNoAddress(run.output, FOREIGN);
  });
});

/*
  The same table the hook is tested against, through this check. Each case is
  written as a raw commit object, so the address is exactly what a pushed
  commit could carry, once as the author and once as the committer.
*/
describe("the one noreply rule, through the CI check", () => {
  // MUTATION: replacing the rule with a substring match
  // (`*users.noreply.github.com*|*noreply@github.com*`) turned the suffix,
  // prefix, subdomain, white-space and case rows red here and in the hook's test.
  it.each(CASES)("treats '$email' as noreply=$noreply ($why)", ({ email, noreply }) => {
    for (const field of ["author", "committer"] as const) {
      const repo = makeRepo();
      const head =
        field === "author" ? repo.rawCommit("case", email, NOREPLY) : repo.rawCommit("case", NOREPLY, email);
      repo.publish("main", repo.root);

      const run = runCheck(repo.dir, repo.root, head);

      expect(run.status, `${field}: ${run.output}`).toBe(noreply ? 0 : 1);
      if (!noreply) {
        expect(run.output).toContain(`"case": ${field} email is not a GitHub noreply address`);
        expectNoAddress(run.output, email);
      }
    }
  });
});

/*
  Every commit is read, whatever its fields hold. An empty subject, author or
  committer email is a legal commit; `$(...)` strips trailing newlines, so a
  four-line record per commit once dropped the last commit's empty subject and
  stopped reading before it (found by review on dbd0a1cf1b). Each record now
  ends in a fixed line, and the records read must equal `rev-list --count`.
*/
describe("check-pr-commit-identity.sh reads every commit, empty fields included", () => {
  /** A real `git commit` with an empty message, as `--allow-empty-message -m ''` makes it. */
  function emptySubjectCommit(repo: ReturnType<typeof makeRepo>, identity: { author?: string; committer?: string }) {
    writeFileSync(path.join(repo.dir, `f-${randomUUID()}.txt`), "x\n");
    repo.git(["add", "--all"]);
    repo.git(["commit", "--quiet", "--no-gpg-sign", "--no-verify", "--allow-empty-message", "-m", ""], {
      GIT_AUTHOR_EMAIL: identity.author ?? NOREPLY,
      GIT_COMMITTER_EMAIL: identity.committer ?? NOREPLY,
    });
    return repo.git(["rev-parse", "HEAD"]);
  }

  // MUTATION: going back to four-line records without the END line turned this
  // and the next red (the count cross-check then failed them closed instead).
  it("refuses a lone empty-subject commit under another address", () => {
    const repo = makeRepo();
    const bad = emptySubjectCommit(repo, { author: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain("1 of the 1 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "": author email is not a GitHub noreply address`);
    expect(run.status).toBe(1);
    expectNoAddress(run.output, FOREIGN);
  });

  it("refuses an empty-subject commit under another address as the older of two, counting both", () => {
    const repo = makeRepo();
    const bad = emptySubjectCommit(repo, { author: FOREIGN });
    const head = repo.commit("later work");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("1 of the 2 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "": author email`);
    expect(run.status).toBe(1);
  });

  it("passes and counts an empty-subject commit under a noreply address", () => {
    const repo = makeRepo();
    const head = emptySubjectCommit(repo, {});
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("All 1 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  it("refuses an empty committer email with an empty subject", () => {
    const repo = makeRepo();
    const bad = repo.rawCommit("", NOREPLY, "");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "": committer email is not a GitHub noreply address`);
    expect(run.status).toBe(1);
  });

  it("refuses an empty author email", () => {
    const repo = makeRepo();
    const bad = repo.rawCommit("no author address", "", NOREPLY);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "no author address": author email is not a GitHub noreply address`);
    expect(run.status).toBe(1);
  });

  /*
    A listing that parses but is short (one whole record missing) cannot come
    from git today; the cross-check is there for the day it does. A `git` on
    PATH that drops the last record of the listing stands in for that day.
  */
  // MUTATION: removing the count cross-check turned this red (the check passed).
  it("fails closed when the commits read do not match git's count", () => {
    const repo = makeRepo();
    repo.commit("clean");
    const head = repo.commit("also clean");
    repo.publish("main", repo.root);
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const bin = path.join(WORK, `short-git-${randomUUID()}`);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *--format=*) "${realGit}" "$@" | head -n -5 ;;`,
        `  *) exec "${realGit}" "$@" ;;`,
        "esac",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const run = runCheck(repo.dir, repo.root, head, "main", { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });

    expect(run.output).toContain("read 1 commits but git counts 2 in the same range");
    expect(run.status).toBe(1);
  });

  // MUTATION: removing `--no-replace-objects` from `repo_git` turned this red.
  it("reads the commit itself, not a replacement for it", () => {
    const repo = makeRepo();
    const bad = repo.commit("work", { author: FOREIGN });
    repo.publish("main", repo.root);
    repo.git(["checkout", "--quiet", "-b", "decoy", repo.root]);
    const decoy = repo.commit("work");
    repo.git(["replace", bad, decoy]);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "work": author email`);
    expect(run.status).toBe(1);
  });

  it("prints the hook's shared remedy lines", () => {
    const repo = makeRepo();
    const bad = repo.commit("work", { author: FOREIGN });
    repo.publish("main", repo.root);
    const remedy = spawnSync("sh", [path.join(REPO_ROOT, "scripts/ci/commit-identity-hook.sh"), "--remedy"], { encoding: "utf8" });

    const run = runCheck(repo.dir, repo.root, bad);

    expect(remedy.status).toBe(0);
    expect(run.output).toContain(remedy.stdout.trimEnd());
  });
});

describe("check-pr-commit-identity.sh never reads the whole history and never passes on nothing", () => {
  /** `main` with a foreign commit in its history, as the real `main` has; a clean `pr` off it. */
  function dirtyHistoryCleanPr() {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "main"]);
    const fork = repo.commit("old foreign commit on main", { author: FOREIGN, committer: FOREIGN });
    repo.publish("main", fork);
    repo.git(["checkout", "--quiet", "-B", "pr"]);
    const head = repo.commit("pr work");
    return { repo, fork, head };
  }

  // MUTATION: treating zero commits as `gitleaks-pr-range.sh` does (checking
  // the head's whole history instead) turned this red.
  it("passes, and says so, when the head is already in the base", () => {
    const { repo, fork } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, fork, fork);

    expect(run.output).toContain("This pull request adds no commits: its head is already in the base");
    expect(run.status).toBe(0);
  });

  // MUTATION: falling back to the head's whole history when the base SHA is
  // missing (as `gitleaks-pr-range.sh` does) turned this red.
  it("checks only the added commits when the base SHA is gone but the base branch's ref is there", () => {
    const { repo, head } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, randomSha(), head);

    expect(run.output).toContain("only refs/remotes/origin/main is in the checkout; excluding what it reaches");
    expect(run.output).toContain("All 1 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  // MUTATION: replacing this refusal with an empty exclusion list (the whole history) turned this red.
  it("fails when neither the base SHA nor the base branch's ref is in the checkout", () => {
    const { repo, head } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, randomSha(), head, "no-such-branch");

    expect(run.output).toContain("nor refs/remotes/origin/no-such-branch is in the checkout");
    expect(run.output).not.toContain("is not a GitHub noreply address");
    expect(run.status).toBe(1);
  });

  it("uses the base SHA alone when the base branch's ref is missing", () => {
    const { repo, fork, head } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, fork, head, "deleted-branch");

    expect(run.output).toMatch(/only the base commit [0-9a-f]{12} is in the checkout; excluding what it reaches/);
    expect(run.output).toContain("All 1 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  it("checks genuinely unrelated history the pull request adds, rather than skipping it", () => {
    const { repo, fork } = dirtyHistoryCleanPr();
    repo.git(["checkout", "--quiet", "--orphan", "unrelated"]);
    const head = repo.commit("unrelated root under another address", { author: FOREIGN });

    const run = runCheck(repo.dir, fork, head);

    expect(run.output).toContain("1 of the 1 commits");
    expect(run.status).toBe(1);
  });

  it.each([
    ["no base ref at all", null],
    ["an empty base ref", ""],
    ["a malformed base ref", "bad..ref"],
    ["a base ref with a space", "has space"],
  ])("fails on %s without checking", (_label, baseRef) => {
    const { repo, fork, head } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, fork, head, baseRef);

    expect(run.output).toContain("not a branch name");
    expect(run.status).toBe(1);
  });

  // These come from `pr-range-preflight.sh`, shared with `gitleaks-pr-range.sh`.
  it.each([
    ["an empty base", "", "head"],
    ["an empty head", "fork", ""],
    ["a branch name", "main", "head"],
    ["a short SHA", "short", "head"],
  ])("fails on %s without checking", (_label, baseKind, headKind) => {
    const { repo, fork, head } = dirtyHistoryCleanPr();
    const pick = (kind: string) => ({ "": "", fork, head, main: "main", short: fork.slice(0, 12) })[kind] ?? kind;

    const run = runCheck(repo.dir, pick(baseKind), pick(headKind));

    expect(run.output).toContain("not a full commit SHA");
    expect(run.status).toBe(1);
  });

  it("fails when the head commit is not in the checkout", () => {
    const { repo, fork } = dirtyHistoryCleanPr();

    const run = runCheck(repo.dir, fork, randomSha());

    expect(run.output).toMatch(/the head commit [0-9a-f]{40} is not in the checkout/);
    expect(run.status).toBe(1);
  });

  it("fails on a shallow clone", () => {
    const { repo, fork, head } = dirtyHistoryCleanPr();
    const shallow = path.join(WORK, `shallow-${randomUUID()}`);
    const clone = spawnSync("git", ["clone", "--quiet", "--depth", "1", "--branch", "pr", `file://${repo.dir}`, shallow], {
      env: baseEnv(),
      encoding: "utf8",
    });
    expect(clone.status).toBe(0);

    const run = runCheck(shallow, fork, head);

    expect(run.output).toContain("the checkout is shallow");
    expect(run.status).toBe(1);
  });

  // MUTATION: answering 0 for any status other than 0 or 1 turned this red.
  it("fails when the noreply rule cannot be asked", () => {
    const { repo, fork, head } = dirtyHistoryCleanPr();
    // The check and its preflight alone, without the hook that holds the rule.
    const lonely = path.join(WORK, `no-rule-${randomUUID()}`);
    mkdirSync(lonely);
    for (const file of ["check-pr-commit-identity.sh", "pr-range-preflight.sh"]) {
      writeFileSync(path.join(lonely, file), readFileSync(path.join(REPO_ROOT, "scripts/ci", file)));
    }
    const result = spawnSync("bash", [path.join(lonely, "check-pr-commit-identity.sh")], {
      env: { ...baseEnv(), COMMIT_IDENTITY_REPO_ROOT: repo.dir, PR_BASE_SHA: fork, PR_HEAD_SHA: head, PR_BASE_REF: "main", PR_DEFAULT_BRANCH: "main" },
      encoding: "utf8",
    });
    expect(`${result.stdout}${result.stderr}`).toContain("did not answer");
    expect(result.status).toBe(1);
  });

  it("fails when the root is not a git repository", () => {
    const plain = path.join(WORK, `plain-${randomUUID()}`);
    mkdirSync(plain);

    const run = runCheck(plain, randomSha(), randomSha());

    expect(run.output).toContain("is not a git repository");
    expect(run.status).toBe(1);
  });
});

/*
  The workflow wiring, read from `ci.yml`. The job's own shape (required name,
  no job-level `if:` or `needs:`, a full-history checkout, every step condition
  one of two known shapes) is pinned in `gitleaks-pr-range.test.ts`; this pins
  the step, and runs its real `run:` and `env:` with only the `${{ }}` values
  filled in.
*/
describe("the Secret scan (gitleaks) job runs the check on every pull request", () => {
  const workflow = parseWorkflowYaml(readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"));
  const job = workflow.jobs["secret-scan"];
  const steps = job.steps ?? [];
  const NAME = "Check this pull request's commit emails are GitHub noreply addresses";
  const step = steps.find((each) => each.name === NAME);

  it("is a step of the required job, on pull requests, with its values from env", () => {
    expect(job.name).toBe("Secret scan (gitleaks)");
    expect(step).toBeDefined();
    expect(step?.if).toBe("github.event_name == 'pull_request'");
    expect(step?.run).toBe("bash scripts/ci/check-pr-commit-identity.sh");
    expect(step?.env).toEqual({
      PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      PR_BASE_REF: "${{ github.event.pull_request.base.ref }}",
      PR_DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
    });
    expect(step).not.toHaveProperty("continue-on-error");
    expect(steps.indexOf(step!)).toBe(steps.findIndex((each) => each.name === "Scan this pull request's own commits") + 1);
  });

  it("refuses a foreign commit when run exactly as the workflow runs it", () => {
    const repo = makeRepo();
    const head = repo.commit("work", { author: FOREIGN });
    repo.publish("main", repo.root);
    const values: Record<string, string> = {
      "github.event.pull_request.base.sha": repo.root,
      "github.event.pull_request.head.sha": head,
      "github.event.pull_request.base.ref": "main",
      "github.event.repository.default_branch": "main",
    };
    const fill = (text: string) =>
      text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_whole, expression: string) => {
        if (!(expression in values)) throw new Error(`no value for \${{ ${expression} }}`);
        return values[expression];
      });
    const stepEnv = Object.fromEntries(
      Object.entries((step?.env ?? {}) as Record<string, string>).map(([key, value]) => [key, fill(String(value))]),
    );
    const result = spawnSync("bash", ["-e", "-c", fill(String(step?.run))], {
      cwd: REPO_ROOT,
      env: { ...baseEnv(), COMMIT_IDENTITY_REPO_ROOT: repo.dir, ...stepEnv },
      encoding: "utf8",
    });
    expect(`${result.stdout}${result.stderr}`).toContain(`${head.slice(0, 12)} "work": author email`);
    expect(result.status).toBe(1);
  });
});
