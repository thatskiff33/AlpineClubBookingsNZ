import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { run } from "../ci/check-file-size-budget";
import { MAIN_PUSH_FLAG } from "../lib/budget-base-ref.mjs";
import { ALLOWANCE_DIR } from "../lib/file-size-allowances";
import { FUNCTION_LENGTH_LIMIT } from "../lib/function-length-ratchet";
import { RATCHET_SOURCE_PATHSPECS, readMainPushRange } from "../lib/main-push-budget";

/**
 * A push to `main` that covers several merges (#5686).
 *
 * Every case builds real merges in a throwaway repository and drives the real
 * entry point over them, the way `file-size-budget.test.ts` does, because the
 * verdict depends on git's first-parent history and on each merge's own diff.
 * Most cases also run the same range WITHOUT `--main-push`, as one change: that
 * is the control that shows the range is one the old judgement got wrong (or,
 * for real growth, one the new judgement must not let through).
 */

// Each case spawns git a few dozen times; the default 5 s is not a budget for that.
vi.setConfig({ testTimeout: 60_000 });

const REASON =
  "the new branch is four lines of policy inside an existing decision tree, " +
  "and lifting that tree out is a refactor of its own.";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const ROOTS: string[] = [];

afterEach(() => {
  for (const root of ROOTS) rmSync(root, { force: true, recursive: true });
  ROOTS.length = 0;
  vi.restoreAllMocks();
});

function tempDir(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "acb-main-push-budget-"));
  ROOTS.push(root);
  return root;
}

function newRepo() {
  const root = tempDir();
  git(root, "init", "--quiet");
  git(root, "symbolic-ref", "HEAD", "refs/heads/main");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, ".gitattributes"), "* text eol=lf\n", "utf8");

  const writeText = (file: string, text: string) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text, "utf8");
  };
  const write = (file: string, lines: number) => writeText(file, "line\n".repeat(lines));
  const commit = (message: string) => {
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", message);
    return git(root, "rev-parse", "HEAD").trim();
  };
  /** Declare an allowance the way a pull request would. */
  const allow = (name: string, body: string) => writeText(`${ALLOWANCE_DIR}/${name}`, body);
  const unallow = (name: string) => unlinkSync(path.join(root, ALLOWANCE_DIR, name));
  /** Land a lane on `main` the way a pull request lands: with a merge commit. */
  const merge = (lane: string, change: () => void) => {
    git(root, "checkout", "--quiet", "-b", lane);
    change();
    commit(`${lane} work`);
    git(root, "checkout", "--quiet", "main");
    git(root, "merge", "--quiet", "--no-ff", "-m", `Merge ${lane}`, lane);
    return git(root, "rev-parse", "HEAD").trim();
  };

  return { root, write, writeText, commit, allow, unallow, merge };
}

function captureRun(
  root: string,
  argv: readonly string[],
): { code: number; stdout: string; stderr: string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const text = (chunk: string | Uint8Array) =>
    typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(text(chunk));
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(text(chunk));
    return true;
  });
  try {
    return { code: run(root, argv), stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

/** The range as CI's push-to-`main` run judges it, and as one change. */
function judgeBothWays(root: string, base: string) {
  return {
    perMerge: captureRun(root, ["--base", base, MAIN_PUSH_FLAG]),
    together: captureRun(root, ["--base", base]),
  };
}

const short = (sha: string) => sha.slice(0, 12);
const fileAllowance = (file: string, lines: number) =>
  `file: ${file}\nlines: ${lines}\nreason: ${REASON}\n`;

/** One domain module already over its 700-line budget, and one small one. */
function overBudgetRepo() {
  const repo = newRepo();
  repo.write("src/lib/big.ts", 1200);
  repo.write("src/lib/keep.ts", 10);
  return { repo, base: repo.commit("base") };
}

describe("a main push covering several merges: each judged on its own (#5686)", () => {
  it("passes two merges that each declared an allowance for the same file", () => {
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    });
    const second = repo.merge("lane-b", () => {
      repo.write("src/lib/big.ts", 1400);
      repo.allow("102-big.md", fileAllowance("src/lib/big.ts", 1400));
    });

    const { perMerge, together } = judgeBothWays(repo.root, base);
    // The fault: as one change, the second fragment collides with the first.
    expect(together.code).toBe(1);
    expect(together.stderr).toContain("src/lib/big.ts");

    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
    expect(perMerge.stdout).toContain(`this push to main covers 2 changes since ${short(base)}`);
    expect(perMerge.stdout).toContain(
      `Change 1 of 2: merge ${short(first)} "Merge lane-a", against ${short(base)}`,
    );
    expect(perMerge.stdout).toContain(
      `Change 2 of 2: merge ${short(second)} "Merge lane-b", against ${short(first)}`,
    );
    // Each merge's own allowance is the one applied to it, and said out loud.
    expect(perMerge.stdout).toContain("src/lib/big.ts  ->  1300 LOC");
    expect(perMerge.stdout).toContain("src/lib/big.ts  ->  1400 LOC");
    expect(perMerge.stdout).toContain("each of its 2 changes passes on its own");
  });

  it("passes an allowance that a later merge in the range made unneeded", () => {
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    });
    repo.merge("lane-b", () => {
      repo.write("src/lib/big.ts", 600);
      repo.write("src/lib/big-part.ts", 650);
    });

    const { perMerge, together } = judgeBothWays(repo.root, base);
    expect(together.code).toBe(1);
    expect(together.stderr).toContain("101-big.md");

    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
  });

  it("passes a spent fragment a later merge deleted", () => {
    // What a release does: the compiler sweeps merged fragments.
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    });
    repo.merge("release", () => repo.unallow("101-big.md"));

    const { perMerge, together } = judgeBothWays(repo.root, base);
    // As one change the growth has lost the allowance that declared it.
    expect(together.code).toBe(1);
    expect(together.stderr).toContain("an already-oversized file grew");

    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
  });

  it("passes a fragment a later merge trimmed to prose, or re-measured for its own growth", () => {
    const { repo, base } = overBudgetRepo();
    repo.write("src/lib/other.ts", 900);
    const start = repo.commit("a second over-budget module");
    expect(start).not.toBe(base);
    repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
      repo.write("src/lib/other.ts", 950);
      repo.allow("101-other.md", fileAllowance("src/lib/other.ts", 950));
    });
    repo.merge("lane-b", () => {
      // Trimmed: the entry is gone and only prose is left.
      repo.allow("101-other.md", "# Spent: other.ts was allowed to 950 lines here.\n");
      // Edited: the same fragment now declares this merge's own growth.
      repo.write("src/lib/big.ts", 1350);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1350));
    });

    const perMerge = captureRun(repo.root, ["--base", start, MAIN_PUSH_FLAG]);
    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
    expect(perMerge.stdout).toContain("src/lib/big.ts  ->  1350 LOC");
  });

  it("fails a merge that rewords a spent fragment and keeps its entry: a touched fragment is live", () => {
    // "Live" means a fragment this merge's diff touches (added, copied,
    // modified, renamed or type-changed), not only one it added: that is what
    // the merge's own pull request run says. So a merge that rewords an
    // earlier fragment and keeps its entry is judged with that entry live, and
    // nothing this merge did needs it. Trimming it to prose or deleting it is
    // not live (the two cases above).
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    });
    const second = repo.merge("lane-b", () => {
      repo.allow("101-big.md", `# Reworded.\n\n${fileAllowance("src/lib/big.ts", 1300)}`);
    });

    const alone = captureRun(repo.root, ["--base", first]);
    expect(alone.code).toBe(1);
    expect(alone.stderr).toContain("101-big.md");

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain(`the findings above are for Change 2 of 2: merge ${short(second)}`);
    expect(perMerge.stderr).not.toContain("for Change 1 of 2");
  });

  it("fails real growth no allowance covers, and names the merge that made it", () => {
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    const second = repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1300));
    const third = repo.merge("lane-c", () => repo.write("src/lib/keep.ts", 30));

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain("an already-oversized file grew");
    expect(perMerge.stderr).toContain(
      `the findings above are for Change 2 of 3: merge ${short(second)} "Merge lane-b"`,
    );
    expect(perMerge.stderr).toContain(
      "Size ratchets FAILED for this push to main: 1 of its 3 changes would fail on its own.",
    );
    expect(perMerge.stderr).toContain(
      `reproduce: git checkout ${short(second)} && pnpm run quality:budget --base ${short(first)}`,
    );
    expect(perMerge.stderr).not.toContain(short(third));
    expect(perMerge.stdout).not.toContain("passes on its own");
  });

  it("repeats a trusted --upstream-ref in the reproduce line as the commit it names", () => {
    const { repo, base } = overBudgetRepo();
    git(repo.root, "branch", "upstream", base);
    const first = repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    const second = repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1300));

    const perMerge = captureRun(repo.root, [
      "--base",
      base,
      MAIN_PUSH_FLAG,
      "--upstream-ref",
      "upstream",
    ]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain(
      `reproduce: git checkout ${short(second)} && pnpm run quality:budget --base ${short(first)} --upstream-ref ${short(base)}`,
    );
    expect(perMerge.stderr).toContain("fetch it\n  first, as scripts/ci/run-budget-gate.mjs does.");
  });

  it("says when the range changes the ratchets' own code, and not otherwise", () => {
    // Every change is judged by the newest commit's rules, so a red earlier
    // merge may be red under a later merge's rules: the run says so.
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    const head = repo.merge("lane-b", () => repo.write("scripts/lib/budget-rules.ts", 5));

    const touched = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(touched.code).toBe(0);
    expect(touched.stdout).toContain(
      "Size ratchets: this push changes the ratchets' own code (scripts/lib/budget-rules.ts), " +
        `and every change in it is judged by that code as it is at ${short(head)}`,
    );

    repo.merge("lane-c", () => repo.write("src/lib/keep.ts", 30));
    repo.merge("lane-d", () => repo.write("src/lib/keep.ts", 40));
    const untouched = captureRun(repo.root, ["--base", head, MAIN_PUSH_FLAG]);
    expect(untouched.stdout).toContain("covers 2 changes");
    expect(untouched.stdout).not.toContain("ratchets' own code");
  });

  it("fails growth split across two merges when neither allows it", () => {
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => repo.write("src/lib/big.ts", 1250));
    const second = repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1300));

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain(`for Change 1 of 2: merge ${short(first)}`);
    expect(perMerge.stderr).toContain(`for Change 2 of 2: merge ${short(second)}`);
    expect(perMerge.stderr).toContain("2 of its 2 changes would fail on its own");
  });

  it("fails the merge that carries a file over its budget when an earlier one brought it close", () => {
    const repo = newRepo();
    repo.write("src/lib/mid.ts", 650);
    const base = repo.commit("base");
    const first = repo.merge("lane-a", () => repo.write("src/lib/mid.ts", 690));
    const second = repo.merge("lane-b", () => repo.write("src/lib/mid.ts", 720));

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain("src/lib/mid.ts");
    expect(perMerge.stderr).toContain(`for Change 2 of 2: merge ${short(second)}`);
    expect(perMerge.stderr).not.toContain(`merge ${short(first)}`);
  });

  it("fails an allowance borrowed from the other merge: only a merge's own fragments are live", () => {
    // The first merge declares the growth the SECOND one makes. As one change
    // that reads as a declared increase; each merge alone has it wrong.
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300)));
    repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1300));

    const { perMerge, together } = judgeBothWays(repo.root, base);
    expect(together.code).toBe(0);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain("2 of its 2 changes would fail on its own");
  });

  it("keeps a merge red when a later merge in the range shrinks the file back", () => {
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => repo.write("src/lib/big.ts", 1300));
    repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1200));

    const { perMerge, together } = judgeBothWays(repo.root, base);
    expect(together.code).toBe(0);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain(`for Change 1 of 2: merge ${short(first)}`);
    expect(perMerge.stderr).toContain("1 of its 2 changes would fail on its own");
  });
});

describe("the function-length ratchet over the same range (#5686)", () => {
  const door = (lines: number) =>
    ["export function cancel(n: number) {", ...Array(lines - 2).fill("  n += 1;"), "}", ""].join("\n");
  const functionAllowance = (lines: number) =>
    `function: src/lib/door.ts#cancel\nlines: ${lines}\nreason: ${REASON}\n`;

  function longFunctionRepo() {
    const repo = newRepo();
    repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT + 10));
    return { repo, base: repo.commit("base") };
  }

  it("passes two merges that each declared an allowance for the same function", () => {
    const { repo, base } = longFunctionRepo();
    repo.merge("lane-a", () => {
      repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT + 20));
      repo.allow("101-door.md", functionAllowance(FUNCTION_LENGTH_LIMIT + 20));
    });
    repo.merge("lane-b", () => {
      repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT + 30));
      repo.allow("102-door.md", functionAllowance(FUNCTION_LENGTH_LIMIT + 30));
    });

    const { perMerge, together } = judgeBothWays(repo.root, base);
    expect(together.code).toBe(1);
    expect(together.stderr).toContain("Function-length ratchet: FAILED");

    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
  });

  it("passes a function allowance a later merge made unneeded", () => {
    const { repo, base } = longFunctionRepo();
    repo.merge("lane-a", () => {
      repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT + 20));
      repo.allow("101-door.md", functionAllowance(FUNCTION_LENGTH_LIMIT + 20));
    });
    repo.merge("lane-b", () => repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT - 50)));

    const { perMerge, together } = judgeBothWays(repo.root, base);
    expect(together.code).toBe(1);
    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
  });

  it("fails a function one merge grew with no allowance, and names that merge", () => {
    const { repo, base } = longFunctionRepo();
    const first = repo.merge("lane-a", () =>
      repo.writeText("src/lib/door.ts", door(FUNCTION_LENGTH_LIMIT + 20)),
    );
    repo.merge("lane-b", () => repo.write("src/lib/keep.ts", 10));

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toContain("Function-length ratchet: FAILED");
    expect(perMerge.stderr).toContain("src/lib/door.ts#cancel");
    expect(perMerge.stderr).toContain(`for Change 1 of 2: merge ${short(first)}`);
    expect(perMerge.stderr).toContain("1 of its 2 changes would fail on its own");
  });
});

describe("what the main-push mode leaves exactly as it was (#5686)", () => {
  it("judges a single merge in place, byte for byte as without the flag", () => {
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => {
      repo.write("src/lib/big.ts", 1300);
      repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    });
    const green = judgeBothWays(repo.root, base);
    expect(green.perMerge).toEqual(green.together);
    expect(green.together.code).toBe(0);

    const before = git(repo.root, "rev-parse", "HEAD").trim();
    repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1400));
    const red = judgeBothWays(repo.root, before);
    expect(red.perMerge).toEqual(red.together);
    expect(red.together.code).toBe(1);
  });

  it("judges an empty range, and a base it cannot resolve, as without the flag", () => {
    const { repo, base } = overBudgetRepo();
    const empty = judgeBothWays(repo.root, base);
    expect(empty.perMerge).toEqual(empty.together);
    expect(empty.together.code).toBe(0);

    const missing = judgeBothWays(repo.root, "0123456789abcdef0123456789abcdef01234567");
    expect(missing.perMerge).toEqual(missing.together);
    expect(missing.together.code).toBe(1);
    expect(missing.together.stderr).toContain("Could not resolve the base ref");
  });

  it("judges commits pushed straight to main together, as one change", () => {
    // Git cannot say where one direct push ended, and the second commit here
    // adds the allowance the first one needed: alone, each would fail.
    const { repo, base } = overBudgetRepo();
    repo.write("src/lib/big.ts", 1300);
    repo.commit("grow it");
    repo.allow("101-big.md", fileAllowance("src/lib/big.ts", 1300));
    repo.commit("declare it");

    const both = judgeBothWays(repo.root, base);
    expect(both.perMerge).toEqual(both.together);
    expect(both.together.code).toBe(0);
  });

  it("leaves the checkout and its worktree list as it found them", () => {
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    const head = repo.merge("lane-b", () => repo.write("src/lib/keep.ts", 30));

    expect(captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]).code).toBe(0);
    expect(git(repo.root, "rev-parse", "HEAD").trim()).toBe(head);
    expect(git(repo.root, "status", "--porcelain")).toBe("");
    expect(git(repo.root, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });
});

describe("splitting the range into changes (#5686)", () => {
  it("makes each merge one change and each run of direct commits between merges one change", () => {
    const { repo, base } = overBudgetRepo();
    repo.write("src/lib/keep.ts", 11);
    repo.commit("direct one");
    repo.write("src/lib/keep.ts", 12);
    const direct = repo.commit("direct two");
    const first = repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 13));
    const second = repo.merge("lane-b", () => repo.write("src/lib/keep.ts", 14));
    repo.write("src/lib/keep.ts", 15);
    const last = repo.commit("direct three");

    expect(readMainPushRange(repo.root, base)).toEqual({
      kind: "changes",
      base,
      changes: [
        { sha: direct, parent: base, subject: "direct two", merge: false, commits: 2 },
        { sha: first, parent: direct, subject: "Merge lane-a", merge: true, commits: 1 },
        { sha: second, parent: first, subject: "Merge lane-b", merge: true, commits: 1 },
        { sha: last, parent: second, subject: "direct three", merge: false, commits: 1 },
      ],
      gateSources: [],
    });

    const perMerge = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(perMerge.stderr).toBe("");
    expect(perMerge.code).toBe(0);
    expect(perMerge.stdout).toContain(
      `Change 1 of 4: 2 commits pushed straight to main, ending at ${short(direct)} "direct two"`,
    );
    expect(perMerge.stdout).toContain(`Change 4 of 4: commit ${short(last)} "direct three"`);
  });

  it("follows first parents only: a merged lane's own commits are not changes", () => {
    const { repo, base } = overBudgetRepo();
    git(repo.root, "checkout", "--quiet", "-b", "lane-a");
    repo.write("src/lib/keep.ts", 11);
    repo.commit("lane-a one");
    repo.write("src/lib/keep.ts", 12);
    repo.commit("lane-a two");
    git(repo.root, "checkout", "--quiet", "main");
    git(repo.root, "merge", "--quiet", "--no-ff", "-m", "Merge lane-a", "lane-a");

    expect(readMainPushRange(repo.root, base)).toEqual({ kind: "one-change", note: null });
  });

  it("judges a range it cannot split together, and says so", () => {
    // The base is a lane's own commit: an ancestor of HEAD, but reached through
    // a merge's second parent, so main's first-parent history never meets it.
    const { repo, base } = overBudgetRepo();
    git(repo.root, "checkout", "--quiet", "-b", "lane-a");
    repo.write("src/lib/keep.ts", 11);
    const side = repo.commit("lane-a work");
    git(repo.root, "checkout", "--quiet", "main");
    repo.write("src/lib/other.ts", 10);
    repo.commit("main moves");
    git(repo.root, "merge", "--quiet", "--no-ff", "-m", "Merge lane-a", "lane-a");
    repo.merge("lane-b", () => repo.write("src/lib/big.ts", 1300));
    expect(base).not.toBe(side);

    const range = readMainPushRange(repo.root, side);
    expect(range.kind).toBe("one-change");

    const { perMerge, together } = judgeBothWays(repo.root, side);
    expect(perMerge.stdout).toContain("is not on HEAD's first-parent history");
    expect(perMerge.stdout).toContain("judged together, as one change");
    // The whole-range verdict, unchanged: red here, for the unallowed growth.
    expect(perMerge.code).toBe(1);
    expect(perMerge.stderr).toBe(together.stderr);
  });
});

describe("a range that cannot be read fails closed (#5686)", () => {
  it("refuses a shallow checkout with a plain message", () => {
    const { repo, base } = overBudgetRepo();
    repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    repo.merge("lane-b", () => repo.write("src/lib/keep.ts", 30));
    const shallow = path.join(tempDir(), "clone");
    git(repo.root, "clone", "--quiet", "--depth", "1", `file://${repo.root}`, shallow);

    const result = captureRun(shallow, ["--base", base, MAIN_PUSH_FLAG]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("could not judge this push to main");
    expect(result.stderr).toContain("this is a shallow checkout");
    expect(result.stderr).toContain("git fetch --unshallow");
    expect(result.stderr).toContain("Nothing was checked, so this fails rather than passing.");
  });

  it("refuses a merge it cannot check out", () => {
    const { repo, base } = overBudgetRepo();
    const first = repo.merge("lane-a", () => repo.write("src/lib/keep.ts", 20));
    repo.merge("lane-b", () => repo.write("src/lib/keep.ts", 30));
    // Lose the first merge's copy of the file: its tree can no longer be read.
    const blob = git(repo.root, "rev-parse", `${first}:src/lib/keep.ts`).trim();
    unlinkSync(path.join(repo.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

    const result = captureRun(repo.root, ["--base", base, MAIN_PUSH_FLAG]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not judge this push to main");
    expect(result.stderr).toContain(`git could not check out merge ${short(first)}`);
    expect(result.stdout).not.toContain("passes on its own");
    expect(git(repo.root, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });
});

describe("RATCHET_SOURCE_PATHSPECS", () => {
  const REPO_ROOT = path.resolve(__dirname, "..", "..");
  const ENTRY = "scripts/ci/check-file-size-budget.ts";
  const LOCAL_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

  /** The repo-relative file a relative specifier names, as Node or TypeScript resolves it. */
  function resolveLocal(fromFile: string, specifier: string): string {
    const bare = path.join(path.dirname(fromFile), specifier);
    const candidates = [
      bare,
      `${bare}.ts`,
      bare.replace(/\.m?js$/, ".ts"),
      path.join(bare, "index.ts"),
    ];
    const isFile = (file: string) =>
      existsSync(path.join(REPO_ROOT, file)) && statSync(path.join(REPO_ROOT, file)).isFile();
    const found = candidates.find(isFile);
    if (!found) throw new Error(`${fromFile}: cannot resolve ${specifier}`);
    return found;
  }

  function reachedFrom(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
      for (const match of source.matchAll(LOCAL_IMPORT)) queue.push(resolveLocal(file, match[1]));
    }
    return [...seen].sort();
  }

  it("covers every local module the entry point reaches", () => {
    // A helper added to the ratchets' import graph without a pathspec would let
    // a range change the rules without the run saying so (#5699 review).
    // Every reached file counts, wherever it lives: a helper imported from
    // outside `scripts/` would change the rules just the same.
    const reached = reachedFrom(ENTRY);
    expect(reached).toContain("scripts/lib/allowance-dir.mjs");
    expect(reached).toContain("scripts/lib/ts-unwrap.ts");
    // git matches the pathspecs here exactly as `readMainPushRange` does.
    const covered = new Set(
      git(REPO_ROOT, "ls-files", "--", ...RATCHET_SOURCE_PATHSPECS).trim().split("\n"),
    );
    expect(reached.filter((file) => !covered.has(file))).toEqual([]);
  });
});
