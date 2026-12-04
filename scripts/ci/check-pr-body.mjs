#!/usr/bin/env node
/**
 * Run the PR-body gates against a LOCAL file, before the PR exists.
 *
 *   pnpm run pr:check path/to/body.md
 *   pnpm run pr:check path/to/body.md --base origin/main
 *   pnpm run pr:check path/to/body.md --branch lane/issue-5308
 *
 * `verify` runs gates that read the PR body rather than the code: the
 * concurrency declaration and the changelog fragment, (#4463) the plan
 * deviation section and the soft size limit, and (#5379) the after-deploy
 * steps. Only the size check reports WARN
 * where CI prints a `::warning::`. All fetch the live body
 * from GitHub, so before this script the only way to test a body was to open or
 * edit a PR and wait ~15 minutes for the answer — one field per attempt, because
 * each gate stops at its first failure. That loop cost four CI cycles on #2634
 * and #2640 for what turned out to be wrapped lines.
 *
 * This runs the SAME exported validators the CI gates use, offline, in about a
 * second. It is deliberately not a reimplementation: if these ever disagree with
 * CI, that is a bug in this file.
 *
 * Changed files default to the diff against the merge-base with origin/main,
 * which is what both gates key their "is this sensitive / code-bearing?"
 * decisions on.
 *
 * #5308: the concurrency declaration and the plan deviation may instead be
 * committed as `pr-notes/<branch>.md`, which the gates read when the body lacks
 * the section. This runner reads that file as CI will, from HEAD and not the
 * working tree. CI names the file from the pull request's head ref, the name
 * the branch has on GitHub, so this runner names it from `--branch <name>`
 * when given, else the current branch's upstream (its name on the remote),
 * else the current branch (`notesBranch`). Every line for those two gates
 * says where its section came from and which branch name it used:
 * `(from description; branch x)`, `(from pr-notes/x.md; branch x)`,
 * `(missing; branch x)`, or `(not required; branch x)` when the diff owes none.
 */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import {
  ConcurrencyDeclarationError,
  gitContentsReader,
  validateConcurrencyDeclaration,
} from "./check-pr-concurrency-declaration.mjs";
import { validateChangelogFragment } from "./check-pr-changelog-fragment.mjs";
import { validateDeployFragment } from "./check-pr-deploy-fragment.mjs";
import { planDeviationVerdict } from "./check-pr-plan-deviation.mjs";
import { measurePrSize, prSizeVerdict } from "./check-pr-size.mjs";
import { describeSectionSource, gitDiffChangedFiles, parseNameStatus, readPrNotes } from "./pr-body.mjs";
import { gitTreeEntryAt } from "../lib/git-tree-entry.mjs";
import { misnamedPrNotesHint, prNotesPath } from "../lib/pr-notes.mjs";

function parseArgs(argv) {
  const args = { file: null, base: "origin/main", branch: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") {
      args.base = argv[++i];
    } else if (argv[i] === "--branch") {
      args.branch = argv[++i] ?? "";
    } else if (!args.file) {
      args.file = argv[i];
    }
  }
  return args;
}

/**
 * The diff, as `[{ status, path }]` records.
 *
 * This MUST go through the same `gitDiffChangedFiles` / `parseNameStatus` pair
 * the CI gates use, for two reasons that both fail OPEN when it does not:
 *
 *  - `validateChangelogFragment` reads `change.path` off each element. Handing
 *    it bare `--name-only` strings makes every path `undefined`, so
 *    `isCodeBearing` sees nothing, the gate returns `not-code-bearing`, and it
 *    reports PASS for any body at all — including one with no fragment and no
 *    `changelog: none` marker. That is what this script did until #2664's
 *    review caught it, which means every local PASS on that gate was hollow
 *    while the CI gate went on failing the same PRs for real.
 *  - `gitDiffChangedFiles` pins `core.quotePath=false`. Without it git escapes
 *    non-ASCII paths, which anchor patterns like `^src/` and `^prisma/` then
 *    fail to match — so a sensitive file stops being seen and a bare `N/A`
 *    declaration is accepted.
 *
 * Status is also what distinguishes an ADDED fragment from the deletions a
 * release-compile PR makes, and what keeps a renamed sensitive file visible by
 * both its old and new path, so `--name-status` is required, not a nicety.
 *
 * Returns `null` — NOT `[]` — when the diff cannot be resolved. Since #2726 the
 * concurrency gate waives a missing section for a diff it can see is
 * non-sensitive, so "I could not look" and "I looked and found nothing" have to
 * stay distinguishable: collapsing them would make this runner print PASS for
 * any body at all the moment `origin/main` is unfetched, which is the same
 * hollow-PASS failure #2666 fixed on the changelog gate.
 */
function changesAgainst(base) {
  try {
    const mergeBase = execFileSync("git", ["merge-base", "HEAD", base], {
      encoding: "utf8",
    }).trim();
    return parseNameStatus(gitDiffChangedFiles(mergeBase, "HEAD"));
  } catch {
    console.warn(
      `! Could not diff against ${base}; the diff-dependent rules cannot be checked.\n` +
        "  BOTH gates decide what they ask for from the changed files, so with no\n" +
        "  diff this runner cannot reach CI's verdict — it reports failure rather\n" +
        "  than a green it has no evidence for. Fetch the base branch (git fetch\n" +
        "  origin main) or pass --base <ref> naming a ref that exists.",
    );
    return null;
  }
}

const gitText = (args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * The branch name the notes file is named from (#5308), and where it came
 * from. CI uses the pull request's head ref, which is the branch's name on
 * GitHub and can differ from the local name (a tool may push `alp-1` as
 * `task/club/alp-1`). So, in order: `--branch <name>`; the upstream's name on
 * its remote (`branch.<b>.merge` without `refs/heads/`) when the upstream
 * is a real remote; the current branch. A detached HEAD with no `--branch`
 * has no name, and so no notes file.
 */
function notesBranch(explicit) {
  if (explicit !== null) return { name: explicit, from: "--branch" };
  let current = "";
  try {
    current = gitText(["branch", "--show-current"]);
  } catch {
    // Not a branch checkout; treated as detached below.
  }
  if (current === "") return { name: null, from: "detached HEAD" };
  try {
    const remote = gitText(["config", "--get", `branch.${current}.remote`]);
    const merge = gitText(["config", "--get", `branch.${current}.merge`]);
    if (remote !== "" && remote !== "." && merge.startsWith("refs/heads/")) {
      return { name: merge.slice("refs/heads/".length), from: `upstream ${remote}` };
    }
  } catch {
    // No upstream configured: `git config --get` exits 1.
  }
  return { name: current, from: "current branch" };
}

/**
 * The branch's notes file as CI will read it (#5308): from HEAD, under
 * `branch`'s name, and only when this branch changed it. Returned as a
 * reader the gates call only when the body lacks their section, as CI's do
 * (`sectionSource`); it reads once. It gives `null` when there is none to
 * read, and throws, failing the gate that needed it, when a file exists but
 * cannot be read.
 */
function committedPrNotes(base, branch) {
  let read;
  return () => {
    read ??= { notes: readCommittedPrNotes(base, branch) };
    return read.notes;
  };
}

function readCommittedPrNotes(base, branch) {
  const path = prNotesPath(branch);
  if (path === null) return null;
  // CI reads the commit. An edit still in the working tree would otherwise
  // pass or fail here on text that `verify` never sees.
  const uncommitted = execFileSync("git", ["--literal-pathspecs", "status", "--porcelain", "--", path], {
    encoding: "utf8",
  });
  if (uncommitted.trim() !== "") {
    console.warn(`! ${path} has uncommitted changes. CI reads the committed file, and so does this check.`);
  }
  return readPrNotes({ branch, base, head: "HEAD", warn: (message) => console.warn(`! ${message}`) });
}

const { file, base, branch: branchArg } = parseArgs(process.argv.slice(2));

if (!file) {
  console.error(
    "Usage: pnpm run pr:check <body-file> [--base origin/main] [--branch <pushed-branch-name>]\n\n" +
      "Checks a PR body against the same validators the `verify` job runs, before\n" +
      "you open or edit the PR. Write the body to a file, check it, then pass that\n" +
      "same file to `gh pr create --body-file`.",
  );
  process.exit(2);
}

let body;
try {
  body = readFileSync(file, "utf8");
} catch (error) {
  console.error(`Could not read ${file}: ${error.message}`);
  process.exit(2);
}

const changes = changesAgainst(base);
const diffKnown = changes !== null;
// The concurrency gate takes paths (and reads their content itself, #5038); the
// changelog gate needs the status as well. `parseNameStatus` expands a rename into its delete + add pair, so the
// path list is deduped before the concurrency gate counts or matches it.
//
// `null` is passed straight through when the diff could not be resolved: that is
// the concurrency gate's "diff unknown" input, and it keeps the section required
// AND refuses a ticked `N/A`, rather than granting either on evidence this runner
// does not have. This is the SAME verdict CI reaches in the same state —
// `PR_BASE_SHA` and `PR_HEAD_SHA` missing makes the CI entrypoint pass `null` too.
const changedFiles = diffKnown ? [...new Set(changes.map((change) => change.path))] : null;
// #5038: the same reader the CI entrypoint builds, over the same range this
// runner diffs (`merge-base(HEAD, base)...HEAD`), so a name-matched file is
// judged sensitive or exempt here exactly as `verify` judges it.
const contentsOf = gitContentsReader({ base, head: "HEAD" });
const diffSummary = diffKnown
  ? `${changedFiles.length} changed file(s) vs ${base}`
  : `an unresolved diff vs ${base}, so no diff context`;
const failures = [];
const branch = notesBranch(branchArg);
const notes = diffKnown ? committedPrNotes(base, branch.name) : null;
const notesHint = misnamedPrNotesHint({ changes, branch: branch.name });
// Only these two gates read the notes file, so only their lines name a source
// and the branch name the file was looked up under.
const branchLabel = branch.name ? `branch ${branch.name}` : `no branch (${branch.from})`;
const from = (source) => ` (${describeSectionSource(source)}; ${branchLabel})`;

for (const [label, run] of [
  [
    "Concurrency declaration",
    () => from(validateConcurrencyDeclaration(body, changedFiles, { contentsOf, notes, notesHint }).source),
  ],
  [
    "Changelog fragment",
    () => {
      // An unknown diff must never be laundered into `[]` here. `isCodeBearing`
      // would see nothing, the gate would return `not-code-bearing`, and this
      // runner would print PASS for a body with no fragment and no marker — the
      // hollow PASS #2666 fixed, arriving by a different route. CI refuses the
      // same state outright (the changelog gate's entrypoint throws when
      // PR_BASE_SHA/PR_HEAD_SHA are missing), so refusing here is what keeps the
      // two in step.
      if (!diffKnown) {
        throw new Error(
          "The PR diff could not be resolved, so whether this PR changes application " +
            "source — and therefore owes a changelog entry — cannot be decided. Make the " +
            "diff readable (fetch the base branch, or pass --base <ref>) and run this again.",
        );
      }
      validateChangelogFragment(body, changes);
    },
  ],
  [
    "After-deploy steps",
    // #5379: the same refusal as the changelog gate on an unknown diff. The
    // validator refuses `null` itself, as CI does with no PR_BASE_SHA/PR_HEAD_SHA.
    () => {
      validateDeployFragment(body, changes, { contentsOf });
    },
  ],
]) {
  try {
    console.log(`  PASS  ${label}${run() ?? ""}`);
  } catch (error) {
    // Report EVERY gate rather than stopping at the first. Each CI run only
    // ever tells you about one failure, which is what makes the remote loop so
    // slow; there is no reason to reproduce that here.
    failures.push(`${label}: ${error.message}`);
    const suffix =
      error instanceof ConcurrencyDeclarationError
        ? from(error.source)
        : label === "Concurrency declaration"
          ? ` (${branchLabel})`
          : "";
    console.log(`  FAIL  ${label}${suffix}`);
  }
}

// #4633: the enforced plan-deviation gate and the soft size gate (never FAIL).
// Same verdict functions the CI
// entrypoints print, so WARN here is a `::warning::` there.
const warnings = [];
let size = null;
try {
  const mergeBase = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" }).trim();
  size = measurePrSize(mergeBase, "HEAD");
} catch {
  // An unresolved base is reported once already by `changesAgainst`, and the
  // size verdict says it could not measure — a WARN, never a PASS.
}
let planDeviation;
let planDeviationSuffix;
try {
  // The same head-commit entry check as CI, at the commit this runner checks.
  const notesEntryAt = (path) => gitTreeEntryAt({ commit: "HEAD", path });
  planDeviation = planDeviationVerdict(body, { changedFiles, changes, notes, notesHint, notesEntryAt });
  // A refusal that judged no section (an unretirable or non-regular notes path) names only the branch.
  planDeviationSuffix =
    planDeviation.source === undefined && planDeviation.status !== "pass"
      ? ` (${branchLabel})`
      : from(planDeviation.source);
} catch (error) {
  // A notes file that exists but cannot be read fails the gate, as in CI.
  planDeviation = { status: "fail", message: error.message };
  planDeviationSuffix = ` (${branchLabel})`;
}
for (const [label, verdict, suffix] of [
  ["Plan deviation", planDeviation, planDeviationSuffix],
  ["PR size", prSizeVerdict(body, size), ""],
]) {
  if (verdict.status === "fail") {
    failures.push(`${label}: ${verdict.message}`);
    console.log(`  FAIL  ${label}${suffix}`);
  } else if (verdict.status === "warn") {
    warnings.push(`${label}: ${verdict.message}`);
    console.log(`  WARN  ${label}${suffix}`);
  } else {
    console.log(`  PASS  ${label}${suffix}`);
  }
}

if (warnings.length > 0) {
  console.warn(`\nWarnings (verify reports these as ::warning:: and stays green):\n${warnings.map((w) => `- ${w}`).join("\n\n")}`);
}

if (failures.length > 0) {
  console.error(`\n${failures.map((f) => `- ${f}`).join("\n\n")}`);
  console.error(`\nChecked against ${diffSummary}.`);
  process.exit(1);
}

console.log(
  `\nPR body passes every enforced gate${warnings.length > 0 ? `, with ${warnings.length} warning(s)` : ""} (${diffSummary}).`,
);
