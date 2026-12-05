/**
 * A push to `main` that covers several merges, judged one merge at a time
 * (#5686).
 *
 * Both size ratchets judge one change: the tree against a base, with the
 * allowance fragments that change's diff carries counted as live. On a push to
 * `main` the base is the last commit `main` was judged at (INV-OPS-021), and a
 * newer merge cancels an in-progress `main` run (#5589), so one run can cover
 * several merges. Judged as ONE change, that range fails where every merge in
 * it passed: two merges each declare an allowance for the same file ("one
 * file, one allowance"), or a later merge shortens a file an earlier one had
 * an allowance to grow, leaving that allowance unused. Each pull request was
 * green and `main` is red, with no way for a lane to check before merging.
 *
 * So this splits the range along `main`'s first-parent history and hands each
 * change to the SAME judgement a pull request gets, unchanged: its own tree,
 * checked out into a scratch worktree, against its own first parent. Nothing
 * about the rule is restated here (INV-SSOT). "Live" stays what it always
 * meant, a fragment in the judged change's own diff, and the diff is now one
 * merge's ("in its diff" means any added, copied, modified, renamed or
 * type-changed fragment, so a merge that rewords an earlier fragment and keeps
 * its entry has that entry live; trimming it to prose or deleting it does not).
 * The run is red if any change would be red on its own, and green only if
 * every one is green on its own.
 *
 * ONE LIMIT. Every change's files are judged by the checking code at the
 * newest commit, the code this run is executing, not the code at that change.
 * If a later merge in the range changes the ratchets' own rules (say, tightens
 * the allowance parser), an earlier merge is judged by the newer rules and can
 * be red where its own push run would have been green; the next push clears
 * it. Rewinding the code per change would mean running an older gate, so the
 * mechanism stays, and the run prints one line when the range touches the
 * ratchets' own sources, so a red run can be read correctly.
 *
 * That is stricter than the whole-range verdict in one way, deliberately: a
 * merge that grew a file with no allowance stays red even when a later merge
 * in the range shrinks it back. Growth split across two merges, neither
 * allowing it, is red at the merge that crosses the line.
 *
 * WHAT ONE CHANGE IS. A merge commit on the first-parent chain is one change:
 * this repository lands every pull request with a merge commit (AGENTS.md,
 * "Completion and Merge", step 4), so that is one pull request. A run of
 * commits pushed straight to `main` between merges is one change too, judged
 * from the commit before the run to its last commit, as it always has been:
 * git cannot say where one direct push ended and the next began, and judging
 * each of those commits alone would fail a push whose second commit adds the
 * allowance its first one needed.
 *
 * A range with a single change, the usual case, is handed to the ordinary
 * judgement in place, with nothing printed and nothing checked out, once the
 * checkout is known not to be shallow (CI's is not: `fetch-depth: 0`).
 *
 * FAILS CLOSED. A shallow checkout cannot prove the range is whole, and a
 * range git cannot list or a merge it cannot check out is not evidence of a
 * pass: each exits 1 with one plain line. A base that is not on HEAD's
 * first-parent history (a rewritten `main`) cannot be split, so it gets the
 * whole-range judgement it got before this existed, and a line says so.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { firstLine, git, resolveBaseRef } from "./file-size-base";
import { CHECK_COMMAND } from "./file-size-budget";

/** One change `main` took: a merge, or a run of commits pushed straight to it. */
export interface MainPushChange {
  /** The commit whose tree is judged: the merge, or the last commit of a run. */
  sha: string;
  /** What it is judged against: the first parent of the change's oldest commit. */
  parent: string;
  /** The subject of `sha`, so a verdict names the merge in words. */
  subject: string;
  /** Whether `sha` is a merge commit. */
  merge: boolean;
  /** How many first-parent commits the change holds: 1 for a merge. */
  commits: number;
}

export type MainPushRange =
  /** Judge the checkout as it is, against the base as given. */
  | { kind: "one-change"; note: string | null }
  | { kind: "changes"; base: string; changes: MainPushChange[]; gateSources: string[] }
  | { kind: "unreadable"; error: string };

/** Judges one change: the tree at `root` against `baseRef`. Returns the exit code. */
export type JudgeChange = (root: string, baseRef: string) => number;

/**
 * The ratchets' own sources: every local module the entry point reaches. A
 * range that changes one is judged by the newest commit's version of the rules
 * for every change in it, and the run says so. `main-push-budget.test.ts`
 * walks the entry point's relative imports and fails if one is missing here.
 */
export const RATCHET_SOURCE_PATHSPECS: readonly string[] = [
  "scripts/ci/check-file-size-budget.ts",
  "scripts/lib/file-size-*",
  "scripts/lib/function-length*",
  "scripts/lib/budget-*",
  "scripts/lib/main-push-budget.ts",
  "scripts/lib/allowance-dir.*",
  "scripts/lib/ts-unwrap.ts",
  "scripts/lib/is-main-module.mjs",
];

/** A range that could not be read or checked out, as distinct from a judgement that threw. */
class MainPushUnreadable extends Error {}

const short = (sha: string): string => sha.slice(0, 12);

/**
 * The changes between the base and `HEAD`, oldest first.
 *
 * `one-change` covers every case the ordinary judgement already answers: one
 * change, an empty range, a base it will report as unresolvable itself, and a
 * base the range cannot be split from (with a note saying which).
 */
export function readMainPushRange(root: string, baseRef: string): MainPushRange {
  let shallow: string;
  try {
    shallow = git(root, ["rev-parse", "--is-shallow-repository"]).trim();
  } catch {
    // Not a git checkout at all: the ordinary judgement says so, and fails.
    return { kind: "one-change", note: null };
  }
  if (shallow !== "false") {
    return {
      kind: "unreadable",
      error:
        "this is a shallow checkout, so the merges this push covers cannot all be read.\n" +
        "  Fix with:  git fetch --unshallow (in CI, check out with fetch-depth: 0)",
    };
  }

  // An unresolvable base is the ordinary judgement's finding, with its remedies.
  if (!resolveBaseRef(root, baseRef).ok) return { kind: "one-change", note: null };

  let base: string;
  let lines: string[];
  try {
    base = git(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]).trim();
    lines = git(root, [
      "log",
      "--first-parent",
      "--reverse",
      "--format=%H%x00%P%x00%s",
      `${base}..HEAD`,
    ])
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    return {
      kind: "unreadable",
      error: `git could not list the commits since \`${baseRef}\` (${firstLine(error)}).`,
    };
  }

  const commits = lines.map((line) => {
    const [sha = "", parents = "", subject = ""] = line.split("\0");
    return { sha, parents: parents.split(" ").filter(Boolean), subject };
  });
  if (commits.some((commit) => !/^[0-9a-f]{40,64}$/.test(commit.sha))) {
    return { kind: "unreadable", error: `git listed a commit since \`${baseRef}\` it could not name.` };
  }
  if (commits.length <= 1) return { kind: "one-change", note: null };

  // The oldest commit's first parent being the base is what puts the base on
  // the first-parent chain rather than down a side branch some merge brought
  // in; a base HEAD does not contain fails this too.
  if (commits[0]?.parents[0] !== base) {
    return {
      kind: "one-change",
      note:
        `Size ratchets: \`${baseRef}\` is not on HEAD's first-parent history, so the ` +
        `${commits.length} commits since it cannot be told apart as merges and are judged ` +
        "together, as one change.",
    };
  }

  const changes: MainPushChange[] = [];
  let run: MainPushChange | null = null;
  for (const commit of commits) {
    const merge = commit.parents.length > 1;
    if (!merge && run) {
      run.sha = commit.sha;
      run.subject = commit.subject;
      run.commits += 1;
      continue;
    }
    const change = {
      sha: commit.sha,
      parent: commit.parents[0] as string,
      subject: commit.subject,
      merge,
      commits: 1,
    };
    changes.push(change);
    run = merge ? null : change;
  }
  if (changes.length === 1) return { kind: "one-change", note: null };

  let gateSources: string[];
  try {
    gateSources = git(root, ["diff", "--name-only", base, "HEAD", "--", ...RATCHET_SOURCE_PATHSPECS])
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    return {
      kind: "unreadable",
      error: `git could not diff the commits since \`${baseRef}\` (${firstLine(error)}).`,
    };
  }
  return { kind: "changes", base, changes, gateSources };
}

function describe(change: MainPushChange): string {
  const named = `${short(change.sha)} "${change.subject}"`;
  if (change.merge) return `merge ${named}`;
  if (change.commits === 1) return `commit ${named}`;
  return `${change.commits} commits pushed straight to main, ending at ${named}`;
}

/**
 * Check each change out in turn and judge it there.
 *
 * One scratch worktree, moved from change to change: the judgement reads the
 * working tree (line counts, the function parser, the allowance directory), so
 * it needs real files, and a worktree shares the object store and refs with
 * the checkout it came from, including a fetched `--upstream-ref`.
 */
function judgeEachChange(
  root: string,
  changes: readonly MainPushChange[],
  judgeChange: JudgeChange,
): MainPushChange[] {
  const scratch = mkdtempSync(path.join(tmpdir(), "main-push-budget-"));
  const tree = path.join(scratch, "tree");
  const failed: MainPushChange[] = [];
  try {
    try {
      git(root, ["worktree", "add", "--quiet", "--detach", "--no-checkout", tree, "HEAD"]);
    } catch (error) {
      throw new MainPushUnreadable(`git could not add a scratch worktree (${firstLine(error)}).`);
    }
    changes.forEach((change, index) => {
      const heading = `Change ${index + 1} of ${changes.length}: ${describe(change)}`;
      process.stdout.write(`\n${heading}, against ${short(change.parent)}\n`);
      try {
        // A sparse checkout would hide files from a scan that must see them all.
        git(tree, ["-c", "core.sparseCheckout=false", "reset", "--quiet", "--hard", change.sha]);
      } catch (error) {
        throw new MainPushUnreadable(
          `git could not check out ${describe(change)} (${firstLine(error)}).`,
        );
      }
      if (judgeChange(tree, change.parent) === 0) return;
      failed.push(change);
      // On stderr, after the findings it attributes, for a reader of that stream alone.
      process.stderr.write(`Size ratchets: the findings above are for ${heading}.\n\n`);
    });
    return failed;
  } finally {
    try {
      git(root, ["worktree", "remove", "--force", tree]);
    } catch {
      // Never added, or already gone: removing the directory below is enough.
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The size ratchets for a push to `main`: `judgeChange` once per change the
 * push covers. Returns the exit code, 1 if any change failed or the range
 * could not be read. `reproduceArgs` are the run's other arguments (a trusted
 * `--upstream-ref`), repeated in each failed change's reproduce line so that
 * line gives the verdict CI gave.
 */
export function judgeMainPush(
  root: string,
  baseRef: string,
  judgeChange: JudgeChange,
  reproduceArgs: readonly string[] = [],
): number {
  const range = readMainPushRange(root, baseRef);
  if (range.kind === "one-change") {
    if (range.note) process.stdout.write(`${range.note}\n`);
    return judgeChange(root, baseRef);
  }

  let failed: MainPushChange[];
  try {
    if (range.kind === "unreadable") throw new MainPushUnreadable(range.error);
    const count = range.changes.length;
    process.stdout.write(
      `Size ratchets: this push to main covers ${count} changes since ${short(range.base)}. ` +
        "Each is judged on its own, against its own first parent, with only its own " +
        "allowances live (#5686).\n",
    );
    if (range.gateSources.length > 0) {
      process.stdout.write(
        `Size ratchets: this push changes the ratchets' own code (${range.gateSources.join(", ")}), ` +
          `and every change in it is judged by that code as it is at ${short(range.changes[range.changes.length - 1]?.sha ?? "")}, ` +
          "so an earlier merge's findings may come from a later merge's rules.\n",
      );
    }
    failed = judgeEachChange(root, range.changes, judgeChange);
    if (failed.length === 0) {
      process.stdout.write(
        `\nSize ratchets OK for this push to main: each of its ${count} changes passes on its own.\n`,
      );
      return 0;
    }
    process.stderr.write(
      [
        `Size ratchets FAILED for this push to main: ${failed.length} of its ${count} ` +
          "changes would fail on its own.",
        ...failed.flatMap((change) => [
          `  ${describe(change)}`,
          `      reproduce: git checkout ${short(change.sha)} && ${CHECK_COMMAND} --base ${[short(change.parent), ...reproduceArgs].join(" ")}`,
        ]),
        "",
        "  Each one's findings are above, under its own heading. A change is judged",
        "  alone, so a later merge that undoes the growth does not clear it.",
        ...(reproduceArgs.includes("--upstream-ref")
          ? [
              "  --upstream-ref names the upstream commit this run trusted: fetch it",
              "  first, as scripts/ci/run-budget-gate.mjs does.",
            ]
          : []),
        "",
      ].join("\n"),
    );
    return 1;
  } catch (error) {
    if (!(error instanceof MainPushUnreadable)) throw error;
    process.stderr.write(
      `Size ratchets: could not judge this push to main: ${error.message}\n` +
        "  Nothing was checked, so this fails rather than passing.\n",
    );
    return 1;
  }
}
