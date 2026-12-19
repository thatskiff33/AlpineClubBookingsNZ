import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/*
  ALP-1007, layers 1 and 2: a Sekreton sandbox pins a GitHub noreply identity
  at worktree scope and installs `commit-identity-hook.sh`, which refuses a
  commit whose author or committer email is not a GitHub noreply address.

  The rule is `is_github_noreply_email` in the hook, the one definition the CI
  check (`check-pr-commit-identity.sh`, layer 3) also asks. Both test files run
  the same table, `fixtures/github-noreply-emails.json`, through their own
  entry point, so the hook and the gate cannot disagree on an address.

  Every repository here is built at run time with no host git config, and every
  commit carries the frozen test instant. No real address is written: foreign
  addresses are `example.invalid` or carry `probe`; the agents' own address is
  read from `.sekreton/config.toml`, never restated.
*/

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HOOK = path.join(REPO_ROOT, "scripts/ci/commit-identity-hook.sh");
const WORK = mkdtempSync(path.join(os.tmpdir(), "commit-identity-hook-"));
const NOREPLY = "0+fixture-login@users.noreply.github.com";
const FOREIGN = "probe-person@example.invalid";

type Case = { email: string; noreply: boolean; why: string };
const CASES = (
  JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/ci/fixtures/github-noreply-emails.json"), "utf8")) as {
    cases: Case[];
  }
).cases;

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

/** Git with no host config, the frozen test instant, and a noreply identity unless a case overrides it. */
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: WORK,
  GIT_AUTHOR_NAME: "hook test",
  GIT_COMMITTER_NAME: "hook test",
  GIT_AUTHOR_DATE: "2026-07-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-07-01T00:00:00Z",
};

/** The environment without anything a developer's shell might set for git. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || ["CURSOR_CONFIG_DIR", "EMAIL"].includes(key)) delete env[key];
  }
  return env;
}

let repoCount = 0;

/** A throwaway repository with the hook installed as `.sekreton/config.toml` installs it, and one commit on `main`. */
function makeRepo({ install = true } = {}) {
  const dir = path.join(WORK, `repo-${(repoCount += 1)}`);
  mkdirSync(dir);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync("git", args, { cwd: dir, env: { ...cleanEnv(), ...GIT_ENV, ...env }, encoding: "utf8" });
    return { status: result.status, output: `${result.stdout}${result.stderr}`, stdout: result.stdout.trim() };
  };
  const git = (...args: string[]) => {
    const result = run(args);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.output}`);
    return result.stdout;
  };
  git("init", "--quiet", "-b", "main");
  git("config", "user.email", NOREPLY);
  git("config", "user.name", "hook test");
  if (install) {
    const hooks = git("rev-parse", "--git-path", "hooks");
    mkdirSync(path.join(dir, hooks), { recursive: true });
    copyFileSync(HOOK, path.join(dir, hooks, "prepare-commit-msg"));
  }
  const commit = (file: string, message: string, env: Record<string, string> = {}, extra: string[] = []) => {
    writeFileSync(path.join(dir, file), `${message}\n`);
    git("add", file);
    return run(["commit", "--quiet", "--no-gpg-sign", "-m", message, ...extra], env);
  };
  expect(commit("base.txt", "base").status).toBe(0);
  return { dir, run, git, commit };
}

/** Proves an output names no part of a foreign address (see the fixture's comment). */
function expectNoAddress(output: string, email: string) {
  if (email !== "" && email !== "@users.noreply.github.com") expect(output).not.toContain(email);
  expect(output).not.toContain("probe");
  expect(output).not.toContain("example.invalid");
}

describe("the one noreply rule, through the hook", () => {
  it("has a table with both directions in it", () => {
    expect(CASES.some((each) => each.noreply)).toBe(true);
    expect(CASES.some((each) => !each.noreply)).toBe(true);
  });

  // MUTATION: replacing the rule with a substring match
  // (`*users.noreply.github.com*|*noreply@github.com*`) turned the suffix,
  // prefix, subdomain, white-space and case rows red here and in
  // check-pr-commit-identity.test.ts.
  it.each(CASES)("answers $noreply for '$email' ($why)", ({ email, noreply }) => {
    const result = spawnSync("sh", [HOOK, "--is-github-noreply", email], { encoding: "utf8" });
    expect(result.status).toBe(noreply ? 0 : 1);
    expect(`${result.stdout}${result.stderr}`).toBe("");
  });

  it("answers 2, not 1, to a malformed question, so a caller can fail closed", () => {
    expect(spawnSync("sh", [HOOK, "--is-github-noreply"], { encoding: "utf8" }).status).toBe(2);
    expect(spawnSync("sh", [HOOK, "--is-github-noreply", "a", "b"], { encoding: "utf8" }).status).toBe(2);
  });

  it.each(CASES)("commits as '$email' only if it is noreply ($why)", ({ email, noreply }) => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", { GIT_AUTHOR_EMAIL: email });
    expect(result.status, result.output).toBe(noreply ? 0 : 1);
    if (!noreply) expectNoAddress(result.output, email);
  });
});

describe("commit-identity-hook.sh refuses a commit under another address", () => {
  it("lets a noreply author and committer commit", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work");
    expect(result.status, result.output).toBe(0);
    expect(repo.git("log", "-1", "--format=%ae %ce")).toBe(`${NOREPLY} ${NOREPLY}`);
  });

  it("refuses a foreign author, says what to run, and never prints the address", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", { GIT_AUTHOR_EMAIL: FOREIGN });
    expect(result.status).toBe(1);
    expect(result.output).toContain("The author email is not a GitHub noreply address");
    expect(result.output).toContain("git config user.email '<id>+<login>@users.noreply.github.com'");
    expect(result.output).toContain("--name-only");
    expectNoAddress(result.output, FOREIGN);
    expect(repo.git("rev-list", "--count", "HEAD")).toBe("1");
  });

  // MUTATION: looping over `author` only turned this red.
  it("refuses a foreign committer alone", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", { GIT_COMMITTER_EMAIL: FOREIGN });
    expect(result.status).toBe(1);
    expect(result.output).toContain("The committer email is not a GitHub noreply address");
    expectNoAddress(result.output, FOREIGN);
  });

  it("refuses an `--author=` override", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", {}, [`--author=probe <${FOREIGN}>`]);
    expect(result.status).toBe(1);
    expectNoAddress(result.output, FOREIGN);
  });

  // `--no-verify` skips pre-commit, but git still runs prepare-commit-msg.
  it("still refuses with --no-verify", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", { GIT_AUTHOR_EMAIL: FOREIGN }, ["--no-verify"]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("The author email is not a GitHub noreply address");
  });

  it("refuses a merge commit made under another address", () => {
    const repo = makeRepo();
    repo.git("checkout", "--quiet", "-b", "side");
    expect(repo.commit("side.txt", "side").status).toBe(0);
    repo.git("checkout", "--quiet", "main");
    expect(repo.commit("main.txt", "main moves on").status).toBe(0);
    const result = repo.run(["merge", "--no-edit", "--no-gpg-sign", "side"], { GIT_COMMITTER_EMAIL: FOREIGN });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("The committer email is not a GitHub noreply address");
    expectNoAddress(result.output, FOREIGN);
  });

  it("refuses when git cannot work out an identity at all, and says why", () => {
    const repo = makeRepo();
    repo.git("config", "--unset", "user.email");
    repo.git("config", "user.useConfigOnly", "true");
    // With no email configured and auto-detection off, `git var` itself fails.
    // `git commit` refuses before any hook runs then, so the hook is run the
    // way git would run it, to prove its own refusal.
    const result = spawnSync("sh", [HOOK], { cwd: repo.dir, env: { ...cleanEnv(), ...GIT_ENV }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("git cannot work out the commit's author identity");
  });

  // The stated limit in the hook's header: a cherry-pick keeps the picked
  // commit's author, which `git var` cannot see. The CI check warns about it
  // (check-pr-commit-identity.test.ts, "warns about a foreign author ...").
  it("cannot see a cherry-picked commit's preserved author (a stated limit, reported by CI)", () => {
    const repo = makeRepo({ install: false });
    repo.git("checkout", "--quiet", "-b", "side");
    expect(repo.commit("side.txt", "side", { GIT_AUTHOR_EMAIL: FOREIGN }).status).toBe(0);
    repo.git("checkout", "--quiet", "main");
    const hooks = repo.git("rev-parse", "--git-path", "hooks");
    mkdirSync(path.join(repo.dir, hooks), { recursive: true });
    copyFileSync(HOOK, path.join(repo.dir, hooks, "prepare-commit-msg"));
    const result = repo.run(["cherry-pick", "side"]);
    expect(result.status, result.output).toBe(0);
    expect(repo.git("log", "-1", "--format=%ae")).toBe(FOREIGN);
  });

  // The other half of that limit, as measured: when the pick stops for an edit,
  // git hands the hook the original author, and it refuses.
  it("refuses a cherry-pick -e of a commit under another address", () => {
    const repo = makeRepo({ install: false });
    repo.git("checkout", "--quiet", "-b", "side");
    expect(repo.commit("side.txt", "side", { GIT_AUTHOR_EMAIL: FOREIGN }).status).toBe(0);
    repo.git("checkout", "--quiet", "main");
    const hooks = repo.git("rev-parse", "--git-path", "hooks");
    mkdirSync(path.join(repo.dir, hooks), { recursive: true });
    copyFileSync(HOOK, path.join(repo.dir, hooks, "prepare-commit-msg"));
    const result = repo.run(["cherry-pick", "-e", "side"], { GIT_EDITOR: "true" });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("The author email is not a GitHub noreply address");
    expectNoAddress(result.output, FOREIGN);
  });

  it("prints the shared remedy lines inside its refusal", () => {
    const remedy = spawnSync("sh", [HOOK, "--remedy"], { encoding: "utf8" });
    expect(remedy.status).toBe(0);
    expect(remedy.stdout).toContain("git config user.email '<id>+<login>@users.noreply.github.com'");
    const repo = makeRepo();
    const result = repo.commit("f.txt", "work", { GIT_AUTHOR_EMAIL: FOREIGN });
    expect(result.output).toContain(remedy.stdout.trimEnd());
  });
});

/*
  The one exemption (the hook's header, "AN AID, AND THE CI CHECK ONLY
  REPORTS"): Sekreton's own save of an agent's uncommitted work, recognised by
  its exact first line, goes through under any identity with a loud warning, so
  the platform never loses work. The CI check still warns about it. The subject
  is read from the hook, its one definition.
*/
describe("commit-identity-hook.sh lets the platform's own save of uncommitted work through", () => {
  const WIP = /^SEKRETON_WIP_SUBJECT='([^']+)'$/m.exec(readFileSync(HOOK, "utf8"))?.[1] ?? "";

  it("reads the subject from the hook", () => {
    expect(WIP).toBe("WIP: uncommitted agent changes (Sekreton)");
  });

  // MUTATION: removing the exemption (always refusing) turned this red.
  it("lets the exact subject through under another address, warning without the address", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", WIP, { GIT_AUTHOR_EMAIL: FOREIGN, GIT_COMMITTER_EMAIL: FOREIGN });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("commit-identity guard: WARNING. The author email is not a GitHub noreply address");
    expect(result.output).toContain("The required CI check will warn about a pull request");
    expectNoAddress(result.output, FOREIGN);
    expect(repo.git("log", "-1", "--format=%s")).toBe(WIP);
  });

  // MUTATION: widening the exemption to a prefix match turned the trailing-text row red.
  it.each([
    ["trailing text", (s: string) => `${s} and more`],
    ["a different case", (s: string) => s.toLowerCase()],
    ["a later line", (s: string) => `other subject\n\n${s}`],
  ])("refuses the subject with %s", (_label, shape) => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", shape(WIP), { GIT_AUTHOR_EMAIL: FOREIGN });
    expect(result.status).toBe(1);
    expect(result.output).toContain("refusing this commit");
    expectNoAddress(result.output, FOREIGN);
  });

  it("lets the subject through silently under a noreply address", () => {
    const repo = makeRepo();
    const result = repo.commit("f.txt", WIP);
    expect(result.status).toBe(0);
    expect(result.output).not.toContain("commit-identity guard");
  });
});

/*
  Layer 1, from the file itself: the `[setup]` block of `.sekreton/config.toml`
  is run, up to the system packages step, in a throwaway repository. It must
  pin the identity at worktree scope, so a later repository-level write of
  another address changes nothing, and install the hook beside the existing
  `commit-msg` hook.
*/
describe(".sekreton/config.toml setup pins the identity and installs the hook", () => {
  const config = readFileSync(path.join(REPO_ROOT, ".sekreton/config.toml"), "utf8");
  const setupStart = config.indexOf("[setup]\nrun = '''\n");
  const stop = "bash scripts/ci/sekreton-system-packages.sh &&";
  const identityBlock = config.slice(config.indexOf("'''\n", setupStart) + 4, config.indexOf(stop, setupStart));

  /** `withHook: false` is a tree that lacks the hook file, as a branch cut before it would. */
  function runSetup({ withHook = true } = {}) {
    const repo = makeRepo({ install: false });
    const home = path.join(WORK, `home-${repoCount}`);
    mkdirSync(home);
    mkdirSync(path.join(repo.dir, "scripts/ci"), { recursive: true });
    if (withHook) copyFileSync(HOOK, path.join(repo.dir, "scripts/ci/commit-identity-hook.sh"));
    // Untracked, as a checkout's own file would be committed; keep it out of `git add`.
    writeFileSync(path.join(repo.dir, ".git/info/exclude"), "scripts/\n");
    const globalConfig = path.join(home, ".gitconfig");
    const env = { ...cleanEnv(), ...GIT_ENV, HOME: home, GIT_CONFIG_GLOBAL: globalConfig };
    const result = spawnSync("sh", ["-c", `${identityBlock}true`], { cwd: repo.dir, env, encoding: "utf8" });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const inSetup = (...args: string[]) =>
      spawnSync("git", args, { cwd: repo.dir, env, encoding: "utf8" }).stdout.trim();
    return { repo, env, inSetup, stderr: result.stderr };
  }

  it("runs the identity and hooks before anything that can fail to install", () => {
    expect(setupStart).toBeGreaterThan(-1);
    expect(identityBlock).toContain("git config --worktree user.email");
    expect(identityBlock).toContain('"$hooks_dir/prepare-commit-msg"');
    expect(identityBlock).not.toMatch(/pnpm|curl|apt|npm install/);
  });

  // MUTATION: deleting the two `git config --worktree` lines turned this red
  // (the repository-level write then won).
  it("keeps the noreply identity after another address is written at repository level", () => {
    const { repo, env, inSetup } = runSetup();
    const pinned = inSetup("config", "--global", "user.email");
    expect(spawnSync("sh", [HOOK, "--is-github-noreply", pinned]).status).toBe(0);
    // What was seen in sandboxes: a later repository-level write of another address.
    spawnSync("git", ["config", "--local", "user.email", FOREIGN], { cwd: repo.dir, env });
    expect(inSetup("config", "user.email")).toBe(pinned);
    expect(inSetup("config", "--show-origin", "--name-only", "--get-regexp", "^user\\.email$").split("\n").at(-1)).toBe(
      "file:.git/config.worktree\tuser.email",
    );
    writeFileSync(path.join(repo.dir, "f.txt"), "work\n");
    spawnSync("git", ["add", "f.txt"], { cwd: repo.dir, env });
    const commit = spawnSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "work"], { cwd: repo.dir, env, encoding: "utf8" });
    expect(commit.status, `${commit.stdout}${commit.stderr}`).toBe(0);
    expect(inSetup("log", "-1", "--format=%ae %ce")).toBe(`${pinned} ${pinned}`);
  });

  // MUTATION: deleting the `cp` line for prepare-commit-msg turned this red.
  it("installs the hook as one executable prepare-commit-msg copy beside the commit-msg hook", () => {
    const { repo, env, inSetup } = runSetup();
    const hooks = path.join(repo.dir, inSetup("rev-parse", "--git-path", "hooks"));
    expect(readFileSync(path.join(hooks, "prepare-commit-msg"), "utf8")).toBe(readFileSync(HOOK, "utf8"));
    expect(statSync(path.join(hooks, "prepare-commit-msg")).mode & 0o111).not.toBe(0);
    for (const name of ["pre-commit", "pre-merge-commit"]) expect(existsSync(path.join(hooks, name)), name).toBe(false);
    expect(readFileSync(path.join(hooks, "commit-msg"), "utf8")).toContain("Co-authored-by");
    // The installed copy refuses on its own, with the checkout's file gone.
    rmSync(path.join(repo.dir, "scripts"), { recursive: true });
    writeFileSync(path.join(repo.dir, "f.txt"), "work\n");
    spawnSync("git", ["add", "f.txt"], { cwd: repo.dir, env });
    const refused = spawnSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "work"], {
      cwd: repo.dir,
      env: { ...env, GIT_AUTHOR_EMAIL: FOREIGN },
      encoding: "utf8",
    });
    expect(refused.status).toBe(1);
    expectNoAddress(`${refused.stdout}${refused.stderr}`, FOREIGN);
    // ...and both hooks run on an ordinary commit, which goes through intact.
    const accepted = spawnSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "work"], { cwd: repo.dir, env, encoding: "utf8" });
    expect(accepted.status, `${accepted.stdout}${accepted.stderr}`).toBe(0);
    expect(inSetup("log", "-1", "--format=%s")).toBe("work");
  });

  // MUTATION: removing the `[ -f ... ]` existence test (copying unconditionally)
  // turned this red: setup stopped at the first `cp`.
  it("carries on, loudly, when the tree lacks the hook file, with the pin still set", () => {
    const { repo, inSetup, stderr } = runSetup({ withHook: false });
    expect(stderr).toContain("commit-identity hook: scripts/ci/commit-identity-hook.sh is not in this tree");
    expect(stderr).toContain("the worktree-scope identity pin and the required CI check still apply");
    expect(inSetup("config", "--show-origin", "--name-only", "--get-regexp", "^user\\.email$").split("\n").at(-1)).toBe(
      "file:.git/config.worktree\tuser.email",
    );
    const hooks = path.join(repo.dir, inSetup("rev-parse", "--git-path", "hooks"));
    for (const name of ["pre-commit", "pre-merge-commit", "prepare-commit-msg"]) {
      expect(existsSync(path.join(hooks, name)), name).toBe(false);
    }
    expect(existsSync(path.join(hooks, "commit-msg"))).toBe(true);
  });

  it("writes the agents' address once, in the setup block", () => {
    const pinned = /agent_email="([^"]+)"/.exec(identityBlock)?.[1] ?? "";
    expect(spawnSync("sh", [HOOK, "--is-github-noreply", pinned]).status).toBe(0);
    expect(config.split(pinned).length - 1).toBe(1);
  });
});
