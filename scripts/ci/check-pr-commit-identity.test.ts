import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseWorkflowYaml } from "../lib/workflow-yaml.mjs";

/*
  ALP-1007, layer 3, made advisory by ALP-1019: the required
  `Secret scan (gitleaks)` job REPORTS a pull request that adds a commit whose
  author or committer email is not a GitHub noreply address: a `::warning::`
  summary, exit 0. It still fails (exit 1) on broken wiring or an unreadable
  range. `check-pr-commit-identity.sh` decides, against real git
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

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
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
  const env: NodeJS.ProcessEnv = {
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

/** The lines of an output that GitHub would read as a workflow command (a line starting with `::`). */
const commandLines = (output: string) => output.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("::"));

/**
 * The check reports an offending commit and does not block it (ALP-1019): exit
 * 0, a `::warning::` summary (with these exact counts when given, as "1 of the
 * 2"), and no `::error::` command.
 */
function expectAdvisory(run: { status: number | null; output: string }, counts?: string) {
  expect(run.status, run.output).toBe(0);
  const summary = commandLines(run.output).filter((line) => line.startsWith("::warning::"));
  expect(summary, run.output).toHaveLength(1);
  const tail = "commits this pull request adds have an author or committer email that is not a GitHub noreply address";
  if (counts === undefined) expect(summary[0]).toMatch(new RegExp(`^::warning::\\d+ of the \\d+ ${tail}`));
  else expect(summary[0]).toContain(`::warning::${counts} ${tail}`);
  expect(commandLines(run.output).filter((line) => line.startsWith("::error::"))).toEqual([]);
}

describe("check-pr-commit-identity.sh passes noreply commits and warns about the rest", () => {
  it("passes a pull request whose author and committer emails are all noreply", () => {
    const repo = makeRepo();
    repo.commit("one");
    const head = repo.commit("two", { committer: "noreply@github.com" });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("All 2 commits this pull request adds");
    expect(run.status).toBe(0);
    expect(commandLines(run.output)).toEqual([]);
  });

  it("warns about a foreign author, naming the commit and the field, never the address", () => {
    const repo = makeRepo();
    repo.commit("clean");
    const bad = repo.commit("the offending subject", { author: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expectAdvisory(run, "1 of the 2");
    expect(run.output).toContain("1 of the 2 commits this pull request adds");
    expect(run.output).toContain(`${bad.slice(0, 12)} "the offending subject": author email is not a GitHub noreply address`);
    expect(run.output).toContain("git commit --amend --reset-author --no-edit");
    expect(run.output).toContain("never rewritten here");
    expect(run.output).toContain("fresh branch");
    expectNoAddress(run.output, FOREIGN);
  });

  // MUTATION: skipping the committer (`is_noreply "${committer}" || ...` removed) turned this red.
  it("warns about a foreign committer alone", () => {
    const repo = makeRepo();
    const bad = repo.commit("committed elsewhere", { committer: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expectAdvisory(run, "1 of the 1");
    expect(run.output).toContain(`${bad.slice(0, 12)} "committed elsewhere": committer email is not a GitHub noreply address`);
    expectNoAddress(run.output, FOREIGN);
  });

  it("names both fields when both fail", () => {
    const repo = makeRepo();
    const bad = repo.commit("both", { author: FOREIGN, committer: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "both": author and committer email is not a GitHub noreply address`);
    expectAdvisory(run, "1 of the 1");
  });

  // MUTATION: `--no-merges` on the rev-list turned this red.
  it("warns about a merge commit made under another address", () => {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "side"]);
    repo.commit("side work");
    repo.git(["checkout", "--quiet", "pr"]);
    repo.commit("pr work");
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "side"], { GIT_COMMITTER_EMAIL: FOREIGN, GIT_AUTHOR_EMAIL: FOREIGN });
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expectAdvisory(run, "1 of the 3");
    expect(run.output).toContain(`${head.slice(0, 12)} "Merge branch 'side' into pr": author and committer email`);
    expect(run.output).toContain("1 of the 3 commits");
  });

  // Every parent path, not only the first: a foreign commit on a branch the
  // pull request merged in is still added by it.
  // MUTATION: `--first-parent` on the rev-list turned this red.
  it("warns about a foreign commit reached only through a merge's second parent", () => {
    const repo = makeRepo();
    repo.git(["checkout", "--quiet", "-b", "side"]);
    const bad = repo.commit("side work", { author: FOREIGN });
    repo.git(["checkout", "--quiet", "pr"]);
    repo.commit("pr work");
    repo.git(["merge", "--quiet", "--no-edit", "--no-gpg-sign", "--no-verify", "side"]);
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expectAdvisory(run);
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

  it("still warns about the epic child's own commit under another address", () => {
    const { repo, epicTip } = epicChildMergingMain();
    const bad = repo.commit("child's own commit under another address", { author: FOREIGN });

    const run = runCheck(repo.dir, epicTip, bad, "epic/x");

    expect(run.output).toContain("1 of the 3 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "child's own commit under another address": author email`);
    expectAdvisory(run, "1 of the 3");
    expectNoAddress(run.output, FOREIGN);
  });

  it("notes a missing default branch ref and lets the base decide, without widening", () => {
    const { repo, epicTip, head } = epicChildMergingMain();

    const run = runCheck(repo.dir, epicTip, head, "epic/x", { PR_DEFAULT_BRANCH: "no-such-default" });

    expect(run.output).toContain("Note: refs/remotes/origin/no-such-default (the default branch) is not in the checkout");
    // Without the default exclusion, main's commit counts: the base alone decided.
    expect(run.output).toContain("1 of the 3 commits");
    expectAdvisory(run, "1 of the 3");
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
    const warned = runCheck(repo.dir, epicTip, bad, "epic/fixture-epic");
    expect(warned.output).toContain("1 of the 2 commits");
    expectAdvisory(warned, "1 of the 2");
  });

  it("lists at most 50 offending commits and counts the rest", () => {
    const repo = makeRepo();
    for (let i = 0; i < 52; i += 1) repo.rawCommit(`bad ${i}`, FOREIGN, NOREPLY);
    const head = repo.git(["rev-parse", "HEAD"]);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("52 of the 52 commits");
    expect(run.output.match(/: author email is not/g)?.length).toBe(50);
    expect(run.output).toContain("... and 2 more.");
    expectAdvisory(run, "52 of the 52");
  });

  // An address can never be printed: no line about an offending commit holds an
  // `@`, however many fields fail and whatever the subject holds. The remedy
  // lines are not about a commit, and do print the placeholder noreply shape.
  // MUTATION: printing the author email on a commit's line turned this red.
  it("prints no @ on the summary or on any line about an offending commit", () => {
    const repo = makeRepo();
    repo.rawCommit(`author only, and a subject holding ${FOREIGN}`, FOREIGN, NOREPLY);
    repo.rawCommit("committer only", NOREPLY, FOREIGN);
    const head = repo.rawCommit("both", FOREIGN, FOREIGN);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expectAdvisory(run, "3 of the 3");
    const commitLines = run.output.split("\n").filter((line) => /^\s+- [0-9a-f]{12} /.test(line));
    expect(commitLines).toHaveLength(3);
    const summary = commandLines(run.output).filter((line) => line.startsWith("::warning::"));
    for (const line of [...summary, ...commitLines]) expect(line).not.toContain("@");
    expectNoAddress(run.output, FOREIGN);
  });

  it("hides an address in a subject, strips control characters, and truncates", () => {
    const repo = makeRepo();
    // BEL, a carriage return and a line feed, each in front of or inside a forged command.
    const subject = `Revert work by ${FOREIGN} \u0007\r::error::forged\n::warning::next ${"x".repeat(80)}`;
    const bad = repo.rawCommit(subject, FOREIGN, NOREPLY);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expectAdvisory(run, "1 of the 1");
    expect(run.output).toContain(`${bad.slice(0, 12)} "Revert work by [address hidden] ::error::forged ::warning::next xxx`);
    expect(run.output).toContain('...": author email');
    // MUTATION: stripping only BEL (`tr -d '\007'`) turned this red.
    expect(run.output).not.toContain("\u0007");
    expect(run.output).not.toContain("\r");
    // A forged workflow command never starts a line: the one summary is the only command.
    expect(run.output.split("\n").filter((line) => line.trim().startsWith("::error::forged"))).toEqual([]);
    expect(run.output.split("\n").filter((line) => line.trim().startsWith("::warning::next"))).toEqual([]);
    expect(commandLines(run.output)).toHaveLength(1);
    expectNoAddress(run.output, FOREIGN);
  });

  /*
    GitHub's runner may also read the legacy \`##[command]\` form anywhere in a
    line (from its source, not verified here), so a subject cannot carry one
    even in the middle of a line: every \`##[\` is printed as \`## [\`.
  */
  // MUTATION: removing the \`##[\` replacement in \`safe_subject\` turned this red.
  it("prints no legacy ##[ command from a subject, wherever it sits", () => {
    const repo = makeRepo();
    repo.rawCommit("##[error]forged at the start", FOREIGN, NOREPLY);
    repo.rawCommit("in the middle ##[add-mask]x of a subject", FOREIGN, NOREPLY);
    repo.rawCommit("a doubled ###[error]forged and a trailing ##[", FOREIGN, NOREPLY);
    const head = repo.rawCommit("an ordinary subject", FOREIGN, NOREPLY);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expectAdvisory(run, "4 of the 4");
    expect(run.output).not.toContain("##[");
    expect(run.output).toContain('"## [error]forged at the start"');
    expect(run.output).toContain('"in the middle ## [add-mask]x of a subject"');
    expect(run.output).toContain('"a doubled ### [error]forged and a trailing ## ["');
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

      // Either way the check passes (exit 0); only a non-noreply address is reported.
      expect(run.status, `${field}: ${run.output}`).toBe(0);
      if (noreply) {
        expect(run.output).toContain("All 1 commits this pull request adds");
        expect(commandLines(run.output)).toEqual([]);
      } else {
        expectAdvisory(run, "1 of the 1");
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
  it("warns about a lone empty-subject commit under another address", () => {
    const repo = makeRepo();
    const bad = emptySubjectCommit(repo, { author: FOREIGN });
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain("1 of the 1 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "": author email is not a GitHub noreply address`);
    expectAdvisory(run, "1 of the 1");
    expectNoAddress(run.output, FOREIGN);
  });

  it("warns about an empty-subject commit under another address as the older of two, counting both", () => {
    const repo = makeRepo();
    const bad = emptySubjectCommit(repo, { author: FOREIGN });
    const head = repo.commit("later work");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("1 of the 2 commits");
    expect(run.output).toContain(`${bad.slice(0, 12)} "": author email`);
    expectAdvisory(run, "1 of the 2");
  });

  it("passes and counts an empty-subject commit under a noreply address", () => {
    const repo = makeRepo();
    const head = emptySubjectCommit(repo, {});
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, head);

    expect(run.output).toContain("All 1 commits this pull request adds");
    expect(run.status).toBe(0);
  });

  it("warns about an empty committer email with an empty subject", () => {
    const repo = makeRepo();
    const bad = repo.rawCommit("", NOREPLY, "");
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "": committer email is not a GitHub noreply address`);
    expectAdvisory(run, "1 of the 1");
  });

  it("warns about an empty author email", () => {
    const repo = makeRepo();
    const bad = repo.rawCommit("no author address", "", NOREPLY);
    repo.publish("main", repo.root);

    const run = runCheck(repo.dir, repo.root, bad);

    expect(run.output).toContain(`${bad.slice(0, 12)} "no author address": author email is not a GitHub noreply address`);
    expectAdvisory(run, "1 of the 1");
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
    expectAdvisory(run, "1 of the 1");
  });

  it("prints the hook's shared remedy lines", () => {
    const repo = makeRepo();
    const bad = repo.commit("work", { author: FOREIGN });
    repo.publish("main", repo.root);
    const remedy = spawnSync("sh", [path.join(REPO_ROOT, "scripts/ci/commit-identity-hook.sh"), "--remedy"], { encoding: "utf8" });

    const run = runCheck(repo.dir, repo.root, bad);

    expect(remedy.status).toBe(0);
    expectAdvisory(run, "1 of the 1");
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
    expectAdvisory(run, "1 of the 1");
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

  /*
    ALP-1019: an offending commit is reported, not refused, but only on a range
    that was read correctly. Each of these ranges also holds an offending head
    commit, and each still fails with exit 1 and no `::warning::`.
  */
  describe("still fails, with an offending commit in the range", () => {
    const sansWarning = (output: string) => expect(commandLines(output).filter((line) => line.startsWith("::warning::"))).toEqual([]);

    it("when neither the base SHA nor the base branch's ref is in the checkout", () => {
      const repo = makeRepo();
      const head = repo.commit("offending work", { author: FOREIGN });
      repo.publish("main", repo.root);

      const run = runCheck(repo.dir, randomSha(), head, "no-such-branch");

      expect(run.output).toContain("nor refs/remotes/origin/no-such-branch is in the checkout");
      sansWarning(run.output);
      expect(run.status).toBe(1);
    });

    it("when the commits read do not match git's count", () => {
      const repo = makeRepo();
      repo.commit("clean");
      const head = repo.commit("offending work", { author: FOREIGN });
      repo.publish("main", repo.root);
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      const bin = path.join(WORK, `short-git-${randomUUID()}`);
      mkdirSync(bin);
      // Drops the last (oldest) record of the listing, so the offending head is read and one commit is not.
      writeFileSync(
        path.join(bin, "git"),
        ["#!/bin/sh", 'case "$*" in', `  *--format=*) "${realGit}" "$@" | head -n -5 ;;`, `  *) exec "${realGit}" "$@" ;;`, "esac"].join("\n") + "\n",
        { mode: 0o755 },
      );

      const run = runCheck(repo.dir, repo.root, head, "main", { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });

      expect(run.output).toContain("read 1 commits but git counts 2 in the same range");
      sansWarning(run.output);
      expect(run.status).toBe(1);
    });

    it("when the rule cannot be asked", () => {
      const repo = makeRepo();
      const head = repo.commit("offending work", { author: FOREIGN });
      repo.publish("main", repo.root);
      const lonely = path.join(WORK, `no-rule-offending-${randomUUID()}`);
      mkdirSync(lonely);
      for (const name of ["check-pr-commit-identity.sh", "pr-range-preflight.sh"]) {
        writeFileSync(path.join(lonely, name), readFileSync(path.join(REPO_ROOT, "scripts/ci", name)));
      }

      const result = spawnSync("bash", [path.join(lonely, "check-pr-commit-identity.sh")], {
        env: { ...baseEnv(), COMMIT_IDENTITY_REPO_ROOT: repo.dir, PR_BASE_SHA: repo.root, PR_HEAD_SHA: head, PR_BASE_REF: "main", PR_DEFAULT_BRANCH: "main" },
        encoding: "utf8",
      });

      const output = `${result.stdout}${result.stderr}`;
      expect(output).toContain("did not answer");
      sansWarning(output);
      expect(result.status).toBe(1);
    });

    it("when the remedy text cannot be printed", () => {
      const repo = makeRepo();
      const head = repo.commit("offending work", { author: FOREIGN });
      repo.publish("main", repo.root);
      const lonely = path.join(WORK, `no-remedy-${randomUUID()}`);
      mkdirSync(lonely);
      for (const name of ["check-pr-commit-identity.sh", "pr-range-preflight.sh"]) {
        writeFileSync(path.join(lonely, name), readFileSync(path.join(REPO_ROOT, "scripts/ci", name)));
      }
      // A copy of the rule that answers the question but cannot print its remedy.
      const rule = readFileSync(path.join(REPO_ROOT, "scripts/ci/commit-identity-hook.sh"), "utf8");
      expect(rule).toContain("print_remedy() {\n");
      writeFileSync(path.join(lonely, "commit-identity-hook.sh"), rule.replace("print_remedy() {\n", "print_remedy() {\n  exit 3\n"));

      const result = spawnSync("bash", [path.join(lonely, "check-pr-commit-identity.sh")], {
        env: { ...baseEnv(), COMMIT_IDENTITY_REPO_ROOT: repo.dir, PR_BASE_SHA: repo.root, PR_HEAD_SHA: head, PR_BASE_REF: "main", PR_DEFAULT_BRANCH: "main" },
        encoding: "utf8",
      });

      expect(`${result.stdout}${result.stderr}`).toContain("the remedy text in");
      expect(result.status).toBe(1);
    });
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

  it("warns about a foreign commit, and passes, when run exactly as the workflow runs it", () => {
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
    // The workflow runs the step under `bash -e`: an exit 0 is what keeps the job green.
    expectAdvisory({ status: result.status, output: `${result.stdout}${result.stderr}` }, "1 of the 1");
  });
});
