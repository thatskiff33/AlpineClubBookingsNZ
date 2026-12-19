#!/usr/bin/env node
/**
 * Cut a tagged public release (issue #4465): `pnpm run release:cut`.
 *
 * `main` is protected and only moves through pull requests, so a release is
 * cut in two phases with a pull request between them — the same order v0.13.2
 * was cut in (`release/v0.13.2` → PR #2225 → annotated tag on its merge commit):
 *
 *   pnpm run release:cut prepare [--bump patch|minor|major] [--date YYYY-MM-DD] [--execute]
 *     From a clean checkout of a freshly fetched `origin/main`: works out the
 *     next version from origin's tags, creates `release/v<version>`, bumps
 *     `package.json`, folds `changelog.d/` into `CHANGELOG.md` with
 *     `compile-changelog.mjs`, folds `docs/UPGRADING.md`'s `## Unreleased`
 *     steps into `## v<previous> → v<version>` (#4979), writes a
 *     `docs/releases/` notes stub with its index line (#4983), and commits. It
 *     never pushes. It refuses while the upgrade documents break the rules in
 *     `upgrade-docs.mjs`.
 *
 *   pnpm run release:cut prepare --amend [--execute]
 *     When fragments or upgrade steps merged while the release-prep pull
 *     request was open: from a fresh `origin/main`, creates
 *     `release/v<version>-late` and appends them to the existing, untagged
 *     `## <version>` changelog and upgrade-guide sections.
 *
 *   pnpm run release:cut publish [--commit <sha>] [--carry-late-fragments] [--checklist-assignee <login>] [--execute]
 *     After the pull request merges: tags the merged commit (default
 *     `origin/main`), pushes the tag, and publishes the GitHub release on the
 *     repository `origin` names. The commit must be on `main`'s first-parent
 *     chain AND its `ci.yml` push run must have published its images (the
 *     `Publish GHCR images` job succeeded) — GitHub is asked, not git history
 *     (#4989). It refuses a commit whose upgrade guide or notes page does
 *     not record the release (#4983). A re-run after a partial failure resumes
 *     where it stopped. When the release has after-deploy steps
 *     (`changelog.d/*.deploy.md`, #5379), it opens the "v<version> post-deploy
 *     checklist" issue, assigned to the repository's owner (or
 *     `--checklist-assignee`), and links it from the release.
 *
 * Both phases print the whole plan and change nothing unless `--execute` is
 * given. With `--execute`, local steps run first and remote ones (tag push,
 * `gh release create`) only after every local step succeeded; a failure part
 * way stops with the exact commands to recover or retry.
 *
 * The version is the latest `vX.Y.Z` tag on origin plus a bump chosen from the
 * fragment types (`changelog.d/README.md`, "Patch or minor"): any
 * `*.feature.md` fragment makes it a minor release, otherwise a patch.
 * `--bump` overrides it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

import { ALLOWANCE_DIR } from "../lib/allowance-dir.mjs";
import { CI_WORKFLOW_FILE } from "../lib/ci-workflow.mjs";
import {
  AFTER_DEPLOY_TITLE,
  countDeploySteps,
  DEPLOY_FRAGMENT_SUFFIX,
  findDeploySteps,
  isDeployFragmentName,
  renderDeployStepItems,
} from "../lib/deploy-fragments.mjs";
import { githubHeadingAnchor } from "../lib/github-heading-anchor.mjs";
import {
  classifyUnreleased,
  compileChangelog,
  DATE_PATTERN,
  deployFragmentRefusal,
  FRAGMENTS_DIRNAME,
  isFragmentName,
  MAIN_REF,
  readDeployFragments,
  readFragments,
  releaseHeading,
  releaseHeadingDate,
  releaseSection,
  releaseDateToday,
} from "./compile-changelog.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";
import { PR_NOTES_DIR } from "../lib/pr-notes.mjs";
import {
  compareReleaseParts as compareParts,
  formatReleaseParts as formatParts,
  parseReleaseTag,
} from "./release-version.mjs";

// The one definition of a release tag lives in release-version.mjs (#4979).
// It stays reachable from here because the production deploy's shell copy is
// checked against it by `deploy-release-tag-guard-script-contract.test.ts`,
// which asks this module (#4978, INV-OPS-019).
export { parseReleaseTag };
import {
  addReleaseNotesIndexLine,
  fileNotesDeploySteps,
  NOTES_DEPLOY_STEPS_HEADING,
  PUBLISHED_NOTES_HEADING,
  RELEASE_NOTES_DIR,
  RELEASE_NOTES_INDEX_PATH,
  releaseNotesIndexLists,
  releaseNotesPath,
  releaseNotesStub,
  unfinishedStubParts,
} from "./release-notes.mjs";
import {
  fileUpgradeDeploySteps,
  foldUpgradingUnreleased,
  hasUpgradingSection,
  releasedSectionStepsProblem,
  RUNBOOK_PATH,
  takeUpgradeDeploySteps,
  UNRELEASED_HEADING,
  UNRELEASED_LINK,
  unreleasedBlock,
  UPGRADE_CHECKLIST_HEADING,
  upgradeDocsProblems,
  UPGRADING_PATH,
  upgradingReleaseHeading,
} from "./upgrade-docs.mjs";

const REPO_ROOT = path.resolve(path.join(import.meta.dirname, "..", ".."));

/** A fragment whose filename ends in this marks a feature: the release is minor. */
export const FEATURE_FRAGMENT_SUFFIX = ".feature.md";

/**
 * Longest release body published as-is. GitHub refuses a release body over
 * 125,000 characters; a section longer than this is published as a short
 * body that links to the section in CHANGELOG.md at the tag instead.
 */
export const MAX_RELEASE_NOTES_CHARS = 120_000;

/** That workflow's publishing job, by the display name GitHub's jobs API reports. */
export const PUBLISH_IMAGES_JOB_NAME = "Publish GHCR images";

/** The most runs or jobs one API page holds. */
const API_PAGE = 100;

/**
 * The most pages read for one answer. A run's jobs list counts every attempt's
 * jobs (`filter=all`), so a run re-run several times outgrows one page; past
 * this many pages the check refuses rather than reading on.
 */
const API_MAX_PAGES = 10;

/**
 * Every path `prepare` stages, so the only paths a release-prep pull request
 * changes. The after-deploy step gate exempts a pull request that stays inside
 * them (`scripts/ci/check-pr-deploy-fragment.mjs`, #5379).
 */
export const RELEASE_PREP_PATHS = Object.freeze([
  "CHANGELOG.md",
  "package.json",
  FRAGMENTS_DIRNAME,
  ALLOWANCE_DIR,
  PR_NOTES_DIR,
  UPGRADING_PATH,
  RELEASE_NOTES_DIR,
]);

/**
 * The label every post-deploy checklist issue carries (#5379). A re-run finds
 * the issue an earlier run opened by this label through GitHub's issues list,
 * which reads the issue at once; a title search goes through GitHub's search
 * index, which can lag behind a just-opened issue and so open a second one.
 */
const CHECKLIST_LABEL = "post-deploy-checklist";

/** A GitHub login, or `@me` (whoever `gh` is signed in as). */
const ASSIGNEE_PATTERN = /^(?:@me|[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})$/;

const BUMPS = ["patch", "minor", "major"];
const [REMOTE, MAIN_BRANCH] = MAIN_REF.split("/");
const MAIN_TRACKING_REF = `refs/remotes/${MAIN_REF}`;

/**
 * What marks a release merge on main: its message names the `release/v<version>`
 * or `release/v<version>-late` branch it merged, as GitHub's "Merge pull request
 * #N from owner/release/v…" does. The workflows' concurrency blocks test the
 * same text with `contains(github.event.head_commit.message, '/release/v')`, so
 * such a merge's CI run is never cancelled (INV-OPS-021); a test pins the two
 * together.
 */
export const RELEASE_MERGE_MARKER = "/release/v";

/** Whether a commit message marks a release merge. Case-insensitive, as GitHub's `contains()` is. */
export function isReleaseMergeMessage(message) {
  return String(message ?? "").toLowerCase().includes(RELEASE_MERGE_MARKER);
}

/** A refusal or a partial failure, carrying the operator's recovery text. */
export class ReleaseCutError extends Error {
  constructor(message, recovery = "") {
    super(message);
    this.name = "ReleaseCutError";
    this.recovery = recovery;
  }
}

/** The highest strict `vX.Y.Z` tag in `tags` by version (not by date), or `null`. */
export function latestReleaseTag(tags) {
  let best = null;
  for (const tag of tags) {
    const parts = parseReleaseTag(tag);
    if (parts && (best === null || compareParts(parts, best.parts) > 0)) {
      best = { tag: tag.trim(), parts, version: formatParts(parts) };
    }
  }
  return best;
}

/** The bump that took `from` (`{ major, minor, patch }` or `null`) to `to`. */
export function releaseBump(from, to) {
  const base = from ?? { major: 0, minor: 0, patch: 0 };
  if (to.major !== base.major) return "major";
  if (to.minor !== base.minor) return "minor";
  return "patch";
}

/** The bump the fragment types call for: minor when any fragment is a feature. */
export function fragmentBump(fragmentNames) {
  const features = fragmentNames.filter((name) => name.toLowerCase().endsWith(FEATURE_FRAGMENT_SUFFIX));
  return {
    bump: features.length > 0 ? "minor" : "patch",
    features,
  };
}

/** Apply `bump` to `version` (`X.Y.Z`); a missing previous version starts at 0.0.0. */
export function bumpVersion(version, bump) {
  const parts = version ? parseReleaseTag(`v${version}`) : { major: 0, minor: 0, patch: 0 };
  if (!parts) throw new ReleaseCutError(`Not a release version: ${version}`);
  if (bump === "major") return formatParts({ major: parts.major + 1, minor: 0, patch: 0 });
  if (bump === "minor") return formatParts({ major: parts.major, minor: parts.minor + 1, patch: 0 });
  if (bump === "patch") return formatParts({ ...parts, patch: parts.patch + 1 });
  throw new ReleaseCutError(`--bump must be one of ${BUMPS.join(", ")}, got: ${bump}`);
}

/**
 * Pure version plan: the previous tag, the suggested bump from the fragments,
 * the bump actually used (`override` wins), and the resulting version and tag.
 */
export function computeRelease({ tags, fragmentNames, override = null }) {
  const previous = latestReleaseTag(tags);
  const suggested = fragmentBump(fragmentNames);
  const bump = override ?? suggested.bump;
  const version = bumpVersion(previous?.version ?? null, bump);
  return {
    previousTag: previous?.tag ?? null,
    suggestedBump: suggested.bump,
    featureFragments: suggested.features,
    bump,
    overridden: override !== null && override !== suggested.bump,
    version,
    tag: `v${version}`,
    branch: `release/v${version}`,
  };
}

/**
 * `{ host, owner, name }` for a GitHub remote URL — https (with or without
 * credentials), scp-style `git@host:owner/name` or `ssh://` — or `null`.
 */
export function parseGitHubRemote(url) {
  const text = String(url ?? "").trim();
  const match =
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text) ??
    /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text);
  if (!match || !match[1].includes(".")) return null;
  const host = match[1].toLowerCase().replace(/^www\.github\.com$/, "github.com");
  return { host, owner: match[2], name: match[3] };
}

/** `url` with any `user:password@` / `token@` credentials replaced, safe to print. */
export function redactUrl(url) {
  return String(url ?? "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1***@");
}

/** The title of a release's post-deploy checklist issue (#5379). */
export function checklistIssueTitle(tag) {
  return `${tag} post-deploy checklist`;
}

/**
 * The paragraph a release body ends with when the release has after-deploy
 * steps (#5379): `checklist` is `{ count, url, issue }`, `issue` saying whether
 * `url` is the checklist issue or, when it could not be opened, the notes
 * page's list of the same steps.
 */
function afterDeployParagraph(checklist, tag) {
  const target = checklist.issue ? `the ${checklistIssueTitle(tag)}` : "the list in this release's notes page";
  return `\n## ${AFTER_DEPLOY_TITLE}\n\n${checklist.count} step(s) to do once ${tag} is deployed: work through [${target}](${checklist.url}).\n`;
}

/**
 * The GitHub release body for a section: the section itself, or — over
 * `MAX_RELEASE_NOTES_CHARS` — a short body with the entry count and a link to
 * the section in CHANGELOG.md at the tag. Either ends with a link to the
 * post-deploy checklist when `checklist` is given (#5379).
 */
export function releaseBody({ section, tag, repo, checklist = null }) {
  const after = checklist === null ? "" : afterDeployParagraph(checklist, tag);
  if (section.body.length <= MAX_RELEASE_NOTES_CHARS) {
    return { kind: "full", text: `${section.body}\n${after}` };
  }
  const entries = section.body.split("\n").filter((line) => line.startsWith("- ")).length;
  const url = `https://${repo.host}/${repo.owner}/${repo.name}/blob/${tag}/CHANGELOG.md#${githubHeadingAnchor(section.heading)}`;
  return {
    kind: "short",
    entries,
    text:
      `**${tag}** has ${entries} changelog entries — more than a GitHub release can hold.\n\n` +
      `Read them in [CHANGELOG.md](${url}).\n${after}`,
  };
}

/** Parse argv into `{ phase, execute, bump, date, commit, amend, carryLateFragments, checklistAssignee }`. */
export function parseArgs(argv) {
  const options = {
    phase: null,
    execute: false,
    dryRun: false,
    bump: null,
    date: null,
    commit: null,
    amend: false,
    carryLateFragments: false,
    checklistAssignee: null,
  };
  const flags = { "--execute": "execute", "--dry-run": "dryRun", "--amend": "amend", "--carry-late-fragments": "carryLateFragments" };
  const takesValue = { "--bump": "bump", "--date": "date", "--commit": "commit", "--checklist-assignee": "checklistAssignee" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (flags[arg]) options[flags[arg]] = true;
    else if (takesValue[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new ReleaseCutError(`${arg} needs a value.`);
      options[takesValue[arg]] = value;
      i += 1;
    } else if (arg.startsWith("--")) throw new ReleaseCutError(`Unknown option: ${arg}`);
    else if (options.phase === null) options.phase = arg;
    else throw new ReleaseCutError(`Unexpected argument: ${arg}`);
  }
  if (options.phase !== "prepare" && options.phase !== "publish") {
    throw new ReleaseCutError(`Name a phase: "prepare" or "publish" (got: ${options.phase ?? "nothing"}).`);
  }
  if (options.execute && options.dryRun) throw new ReleaseCutError("--execute and --dry-run contradict each other.");
  if (options.bump !== null && !BUMPS.includes(options.bump)) {
    throw new ReleaseCutError(`--bump must be one of ${BUMPS.join(", ")}, got: ${options.bump}`);
  }
  if (options.date !== null && !DATE_PATTERN.test(options.date)) {
    throw new ReleaseCutError(`--date must be YYYY-MM-DD, got: ${options.date}`);
  }
  if (options.phase === "prepare" && (options.commit !== null || options.carryLateFragments || options.checklistAssignee !== null)) {
    throw new ReleaseCutError("--commit, --carry-late-fragments and --checklist-assignee belong to publish.");
  }
  if (options.checklistAssignee !== null && !ASSIGNEE_PATTERN.test(options.checklistAssignee)) {
    throw new ReleaseCutError(`--checklist-assignee must be a GitHub login or @me, got: ${options.checklistAssignee}`);
  }
  if (options.amend && (options.bump !== null || options.date !== null)) {
    throw new ReleaseCutError("--amend keeps the prepared version and date; drop --bump and --date.");
  }
  if (options.phase === "publish" && (options.bump !== null || options.date !== null || options.amend)) {
    throw new ReleaseCutError("--bump, --date and --amend belong to prepare; publish reads the version from the merged commit.");
  }
  return options;
}

/** Default process runner: captures output, never throws on a non-zero exit. */
function defaultRun(repoRoot) {
  return (command, args) => {
    const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (result.error?.code === "ENOENT") {
      return { status: 127, stdout: "", stderr: `${command} is not on PATH.` };
    }
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

function display(command, args) {
  return [command, ...args.map((arg) => (/^[\w./:=@^{}+-]+$/.test(arg) ? arg : JSON.stringify(arg)))].join(" ");
}

/** Wrap a runner so callers can require success, test a status, or read stdout. */
function commands(run) {
  const call = (command, args) => run(command, args);
  const must = (command, args, recovery = "") => {
    const result = call(command, args);
    if (result.status !== 0) {
      const detail = `${result.stderr}${result.stdout}`.trim();
      throw new ReleaseCutError(`\`${display(command, args)}\` failed${detail ? `:\n${detail}` : "."}`, recovery);
    }
    return result.stdout.trim();
  };
  return {
    git: (args, recovery) => must("git", args, recovery),
    gitOk: (args) => call("git", args).status === 0,
    gh: (args, recovery) => must("gh", args, recovery),
    ghOk: (args) => call("gh", args).status === 0,
    run: call,
  };
}

/** Fetch `main` by an explicit refspec (no tags), then return its commit. */
function refreshMain(cmd) {
  cmd.git(["fetch", "--no-tags", REMOTE, `+refs/heads/${MAIN_BRANCH}:${MAIN_TRACKING_REF}`]);
  return cmd.git(["rev-parse", "--verify", `${MAIN_TRACKING_REF}^{commit}`]);
}

/** Release tags as origin has them — never this clone's local tags. */
function remoteReleaseTags(cmd) {
  return cmd
    .git(["ls-remote", "--tags", "--refs", REMOTE, "refs/tags/v*"])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/)[1].replace(/^refs\/tags\//, ""));
}

/** The commit origin's `tag` points at (peeled), or `null` when origin has no such tag. */
function remoteTagCommit(cmd, tag) {
  const lines = cmd.git(["ls-remote", "--tags", REMOTE, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).split("\n").filter(Boolean);
  if (lines.length === 0) return null;
  const peeled = lines.find((line) => line.endsWith(`refs/tags/${tag}^{}`));
  return (peeled ?? lines[0]).split(/\s+/)[0];
}

/** `relative` as `commit` holds it, or `null` when that commit has no such file. */
function fileAtCommit(cmd, commit, relative) {
  const result = cmd.run("git", ["show", `${commit}:${relative}`]);
  return result.status === 0 ? result.stdout : null;
}

/**
 * The upgrade guide as origin's `tag` released it, or `null` when there is no
 * such tag or its commit has no guide. Read by commit, since tags are never
 * fetched. A release tag is on main, so its commit is normally here; when it is
 * not (a shallow clone), the answer is unknown, not "no guide", so this refuses
 * rather than let the released-section check pass without looking.
 */
function upgradeGuideAtTag(cmd, tag) {
  const commit = tag ? remoteTagCommit(cmd, tag) : null;
  if (commit === null) return null;
  if (!cmd.gitOk(["cat-file", "-e", `${commit}^{commit}`])) {
    throw new ReleaseCutError(
      `${tag} is at ${commit.slice(0, 12)} on ${REMOTE}, but that commit is not in this clone, so ${UPGRADING_PATH} as ${tag} released it cannot be read.`,
      `Fetch it, then re-run: git fetch --no-tags ${REMOTE} ${commit} (a shallow clone needs git fetch --unshallow first).`,
    );
  }
  return fileAtCommit(cmd, commit, UPGRADING_PATH);
}

/** The commit this clone's `tag` points at, or `null`. */
function localTagCommit(cmd, tag) {
  return cmd.gitOk(["rev-parse", "-q", "--verify", `refs/tags/${tag}`])
    ? cmd.git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`])
    : null;
}

function configValues(cmd, key) {
  const result = cmd.run("git", ["config", "--get-all", key]);
  return result.status === 0 ? result.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

const repoSlug = (repo) => (repo.host === "github.com" ? `${repo.owner}/${repo.name}` : `${repo.host}/${repo.owner}/${repo.name}`);

/**
 * The GitHub repository the tag is pushed to: `origin`'s push URL(s), or its
 * URL when none is set. Read as configured (before `insteadOf` rewrites), and
 * refused when the push and fetch URLs name different repositories — the
 * release would land beside a tag that was pushed somewhere else.
 */
function originRepository(cmd) {
  const fetchUrls = configValues(cmd, `remote.${REMOTE}.url`);
  const pushUrls = configValues(cmd, `remote.${REMOTE}.pushurl`);
  const urls = [...(pushUrls.length > 0 ? pushUrls : fetchUrls), ...fetchUrls];
  if (urls.length === 0) throw new ReleaseCutError(`There is no "${REMOTE}" remote.`);
  const repos = urls.map((url) => {
    const repo = parseGitHubRemote(url);
    if (!repo) {
      throw new ReleaseCutError(
        `${REMOTE}'s URL is not a GitHub repository URL: ${redactUrl(url)}`,
        `Point ${REMOTE} at the GitHub repository the release belongs to.`,
      );
    }
    return { ...repo, slug: repoSlug(repo) };
  });
  const differ = repos.find((repo) => repo.slug.toLowerCase() !== repos[0].slug.toLowerCase());
  if (differ) {
    throw new ReleaseCutError(
      `${REMOTE}'s push and fetch URLs name different repositories (${repos[0].slug} and ${differ.slug}).`,
      `Make remote.${REMOTE}.pushurl and remote.${REMOTE}.url name the same repository, then re-run.`,
    );
  }
  return repos[0];
}

/** Refuse when `branch` exists here or on origin. */
function refuseExistingBranch(cmd, branch) {
  if (cmd.gitOk(["rev-parse", "-q", "--verify", `refs/heads/${branch}`])) {
    throw new ReleaseCutError(`Branch ${branch} already exists locally; finish or delete that release-prep branch first.`);
  }
  if (cmd.git(["ls-remote", "--heads", REMOTE, `refs/heads/${branch}`]) !== "") {
    throw new ReleaseCutError(`${REMOTE} already has branch ${branch}; finish or delete that release-prep branch first.`);
  }
}

/** Replace the top-level `"version"` in package.json text, keeping its formatting. */
export function bumpPackageJson(text, version) {
  const before = JSON.parse(text);
  const next = text.replace(/^(\s*"version"\s*:\s*")[^"]*(")/m, `$1${version}$2`);
  const after = JSON.parse(next);
  if (after.version !== version || JSON.stringify({ ...before, version }) !== JSON.stringify(after)) {
    throw new ReleaseCutError(`Could not rewrite the top-level "version" in package.json to ${version}.`);
  }
  return next;
}

/** Clean tree, fresh `origin/main`, HEAD exactly there; returns the main commit. */
function requireFreshMainCheckout(cmd) {
  const dirty = cmd.git(["status", "--porcelain", "--untracked-files=all"]);
  if (dirty !== "") {
    throw new ReleaseCutError(
      `The working tree is not clean; commit, move or delete these first (an untracked changelog.d/ draft would be released):\n${dirty}`,
    );
  }
  const main = refreshMain(cmd);
  const head = cmd.git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head !== main) {
    const behind = cmd.gitOk(["merge-base", "--is-ancestor", head, main]);
    throw new ReleaseCutError(
      behind
        ? `HEAD (${head.slice(0, 12)}) is behind ${MAIN_REF} (${main.slice(0, 12)}): the base is stale.`
        : `HEAD (${head.slice(0, 12)}) carries commits that are not on ${MAIN_REF} (${main.slice(0, 12)}).`,
      `Start release prep from ${MAIN_REF} itself: git switch --detach ${MAIN_REF}`,
    );
  }
  return main;
}

/** A repository file's text, or `null` when the file does not exist. */
function readOptional(repoRoot, relative) {
  const file = path.join(repoRoot, relative);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/**
 * Refuse while the upgrade documents are not ready for a release (#4979): the
 * guide's layout is broken, or the runbook names a release older than
 * `releaseVersion`, the release being cut. The rules are `upgrade-docs.mjs`'s,
 * shared with the census.
 */
function refuseUnreadyUpgradeDocs(upgradeDocs, releaseVersion) {
  const problems = upgradeDocsProblems({ ...upgradeDocs, releaseVersion });
  if (problems.length > 0) {
    throw new ReleaseCutError(
      `The upgrade documents are not ready for a release:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
      `Fix them in a pull request to ${MAIN_BRANCH} (docs/MAINTENANCE.md, "Public Reference Release Checklist"), then re-run.`,
    );
  }
}

/**
 * The `git grep` arguments that list the tracked files linking
 * `UNRELEASED_LINK`. `CHANGELOG.md` and `changelog.d/` are history, not
 * guidance. `prepare` runs this, and a test runs it over the checkout so a pull
 * request that adds such a link fails there and not on the day of a release.
 */
export const UNRELEASED_LINK_SEARCH = ["grep", "-l", "-F", UNRELEASED_LINK, "--", ".", ":(exclude)CHANGELOG.md", `:(exclude)${FRAGMENTS_DIRNAME}`];

/**
 * The upgrade guide folded for the release (`upgrade-docs.mjs`), or a
 * refusal: its heading already exists on a fresh prepare, or late steps cannot
 * join it on `--amend`.
 */
function foldUpgradingInto(text, { fromVersion, toVersion, amend }) {
  try {
    return foldUpgradingUnreleased(text, { fromVersion, toVersion, amend });
  } catch (error) {
    throw new ReleaseCutError(
      `Cannot fold ${UPGRADING_PATH}: ${error.message} Its "${UNRELEASED_HEADING}" steps would have nowhere to go.`,
      `Move the steps under "${UNRELEASED_HEADING}" into "${upgradingReleaseHeading(fromVersion, toVersion)}" in a pull request to ${MAIN_BRANCH}, then re-run.`,
    );
  }
}

/**
 * Read the release documents in `repoRoot` and work out what the release-prep
 * commit changes in them (#4979, #4983): the upgrade guide's fold and the notes
 * stub with its index line. `releasedGuide` is the upgrade guide at
 * `previousTag` (`null` when there is none to compare). Returns
 * `{ upgradeHeading, upgrade, notesPath, notesCreated, files, describe }`:
 * `upgrade` is `{ action: "roll" | "fold" | "none", steps, opensWithChecklist }`,
 * `files` lists `{ relative, text, created }` to write (empty when nothing
 * changes), `describe` the plan as printable lines. Throws, writing nothing, on
 * any document it cannot file safely.
 *
 * `deployItems` are the release's after-deploy steps, rendered
 * (`renderDeployStepItems`, #5379): they are filed at the end of the
 * release's upgrade-guide section and in the notes page, and on `--amend`
 * added to the steps already filed there.
 */
export function planReleaseDocs({
  repoRoot,
  version,
  previousTag,
  date,
  bump,
  changelogHeading,
  releasedGuide = null,
  amend = false,
  deployItems = [],
}) {
  const read = (relative) => {
    const file = path.join(repoRoot, relative);
    if (!fs.existsSync(file)) throw new Error(`${relative} is missing; the release documents cannot be filed.`);
    return fs.readFileSync(file, "utf8");
  };
  const fromVersion = previousTag === null ? null : previousTag.slice(1);
  const upgradeHeading = upgradingReleaseHeading(fromVersion, version);
  const guide = read(UPGRADING_PATH);
  const late = releasedSectionStepsProblem({ guide, releasedGuide, untaggedHeading: upgradeHeading, previousTag });
  if (late !== null) throw new Error(late);
  const block = unreleasedBlock(guide);
  if (block === null) throw new Error(`${UPGRADING_PATH} must have exactly one "${UNRELEASED_HEADING}" heading.`);
  const exists = hasUpgradingSection(guide, upgradeHeading);
  // A release's section is rolled once: a fresh prepare refuses one already
  // there even with nothing waiting, since that section was not written by
  // this prepare. Only --amend may add to it.
  if (exists && !amend) {
    throw new ReleaseCutError(
      `Cannot fold ${UPGRADING_PATH}: it already has "${upgradeHeading}". ` +
        (block.hasSteps
          ? `Its "${UNRELEASED_HEADING}" steps would have nowhere to go.`
          : "A release's upgrade section is only rolled once."),
      block.hasSteps
        ? `Move the steps under "${UNRELEASED_HEADING}" into "${upgradeHeading}" in a pull request to ${MAIN_BRANCH}, then re-run.`
        : `Remove "${upgradeHeading}" in a pull request to ${MAIN_BRANCH} if it was written by hand, then re-run; ` +
          `if the release was already prepared, publish it or fold late steps with pnpm run release:cut prepare --amend --execute.`,
    );
  }
  const upgrade = {
    action: !exists ? "roll" : block.hasSteps ? "fold" : "none",
    steps: block.stepTitles.length,
    opensWithChecklist: block.opensWithChecklist,
  };
  const files = [];
  const describe = [];
  const deploySteps = countDeploySteps(deployItems);
  // Steps already filed come out first, so a late fold sees only the section's
  // own upgrade steps, then go back at its end with any new ones after them —
  // even when the fold brings no new step, or late upgrade steps would land
  // under the after-deploy heading.
  const filed = takeUpgradeDeploySteps(guide, upgradeHeading);
  if (upgrade.action !== "none" || deploySteps > 0) {
    const folded = upgrade.action === "none" ? filed.text : foldUpgradingInto(filed.text, { fromVersion, toVersion: version, amend });
    const items = filed.items.length > 0 && deploySteps > 0 ? [...filed.items, "", ...deployItems] : [...filed.items, ...deployItems];
    files.push({
      relative: UPGRADING_PATH,
      text: items.length > 0 ? fileUpgradeDeploySteps(folded, upgradeHeading, items) : folded,
      created: false,
    });
  }
  if (deploySteps > 0) {
    describe.push(`${UPGRADING_PATH}: file ${deploySteps} after-deploy step(s) under "${upgradeHeading}" → "${AFTER_DEPLOY_TITLE}"`);
  }
  if (upgrade.action !== "none") {
    describe.push(
      upgrade.action === "fold"
        ? `${UPGRADING_PATH}: move ${upgrade.steps} late step(s) from "${UNRELEASED_HEADING}" into "${upgradeHeading}"`
        : upgrade.steps > 0 || block.hasSteps
          ? `${UPGRADING_PATH}: rename "${UNRELEASED_HEADING}" to "${upgradeHeading}" (${upgrade.steps} step(s)), with a fresh empty "${UNRELEASED_HEADING}" above it`
          : `${UPGRADING_PATH}: add "${upgradeHeading}" saying there are no manual steps, below a fresh empty "${UNRELEASED_HEADING}"`,
    );
  }

  const notesPath = releaseNotesPath(version);
  const notesExists = fs.existsSync(path.join(repoRoot, notesPath));
  if (notesExists && !amend) {
    throw new Error(`${notesPath} already exists; a release's notes page is only written once.`);
  }
  if (notesExists && deploySteps > 0) {
    files.push({ relative: notesPath, text: fileNotesDeploySteps(read(notesPath), deployItems), created: false });
    describe.push(`${notesPath}: add ${deploySteps} after-deploy step(s) under "${NOTES_DEPLOY_STEPS_HEADING}"`);
  }
  if (!notesExists) {
    const stub = releaseNotesStub({ version, previousTag, date, bump, changelogHeading, upgradeHeading, deployItems });
    files.push({ relative: notesPath, text: stub, created: true });
    describe.push(
      `${notesPath}: new notes stub, marked unfinished until it is written` +
        (deploySteps > 0 ? `, listing ${deploySteps} after-deploy step(s)` : ""),
    );
    // A page deleted or never committed can leave its index line behind: the fold writes the page only.
    const indexText = read(RELEASE_NOTES_INDEX_PATH);
    if (!(amend && releaseNotesIndexLists(indexText, version))) {
      files.push({ relative: RELEASE_NOTES_INDEX_PATH, text: addReleaseNotesIndexLine({ index: indexText, version, date, bump }), created: false });
      describe.push(`${RELEASE_NOTES_INDEX_PATH}: list v${version} first under "Published release notes"`);
    }
  }
  return { upgradeHeading, upgrade, notesPath, notesCreated: !notesExists, files, describe };
}

/** The by-hand upgrade-guide step that follows the release-prep commit (#4979, #4983). */
function upgradeDocsSteps(docs, previousTag) {
  const { action, steps, opensWithChecklist } = docs.upgrade;
  if (action === "none") return [];
  const read = `Read "${docs.upgradeHeading}" in ${UPGRADING_PATH}: drop steps that no longer apply`;
  if (action === "fold" || steps === 0) return [`${read} and commit.`];
  return [
    `${read}, check it opens with "${UPGRADE_CHECKLIST_HEADING}"` +
      (opensWithChecklist ? "" : " (it does NOT yet: write one)") +
      ` and that its in-window steps reach every windowed ledger row added since ${previousTag ?? "the start"}, and commit.`,
  ];
}

/** `origin`'s repository for links in the release documents, or `null` when origin names none. */
function linkRepository(cmd) {
  try {
    return originRepository(cmd);
  } catch {
    return null;
  }
}

/**
 * The pull request that brought `changelog.d/<name>` to main (#5379), for a
 * deploy fragment whose name carries no number: the merge on main's
 * first-parent chain that first contains the commit adding it ("Merge pull
 * request #N …"), or that commit's own "(#N)" when it was squashed onto main.
 * `null` when history says neither; the step then names its fragment.
 */
function mergedPullRequest(cmd, name) {
  const relative = `${FRAGMENTS_DIRNAME}/${name}`;
  const added = cmd.run("git", ["log", "--diff-filter=A", "--format=%H", "-1", "HEAD", "--", relative]);
  const commit = added.status === 0 ? added.stdout.trim() : "";
  if (commit === "") return null;
  const onMain = cmd.run("git", ["rev-list", "--first-parent", "HEAD"]).stdout.split("\n").includes(commit);
  const subject = onMain
    ? cmd.run("git", ["log", "-1", "--format=%s", commit]).stdout.trim()
    : cmd.run("git", ["log", "--first-parent", "--ancestry-path", "--reverse", "--format=%s", `${commit}..HEAD`]).stdout.split("\n")[0];
  const number = (onMain ? /\(#(\d+)\)\s*$/ : /^Merge pull request #(\d+)\b/).exec(subject ?? "");
  return number ? Number(number[1]) : null;
}

/**
 * Phase 1: build the release-prep commit locally (or, with `amend`, the
 * late-fragment fold into a prepared, untagged release).
 */
export function prepareRelease({
  repoRoot = REPO_ROOT,
  execute = false,
  bump = null,
  amend = false,
  date = releaseDateToday(),
  run = defaultRun(repoRoot),
  compile = compileChangelog,
  log = console.log,
} = {}) {
  const cmd = commands(run);
  const main = requireFreshMainCheckout(cmd);
  // A malformed after-deploy step refuses the cut before anything is planned,
  // so the release never ships without it (#5379).
  const deploy = readDeployFragments(path.join(repoRoot, FRAGMENTS_DIRNAME));
  if (deploy.problems.length > 0) {
    throw new ReleaseCutError(
      deployFragmentRefusal(deploy.problems),
      `Nothing was changed. Fix them in a pull request to ${MAIN_BRANCH}, then re-run.`,
    );
  }

  const fragmentNames = readFragments(path.join(repoRoot, FRAGMENTS_DIRNAME)).map((fragment) => fragment.name);
  const remoteTags = remoteReleaseTags(cmd);
  const packagePath = path.join(repoRoot, "package.json");
  const packageText = fs.readFileSync(packagePath, "utf8");
  const packageVersion = JSON.parse(packageText).version;
  const changelogText = fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");
  const upgradeDocs = {
    upgradingText: readOptional(repoRoot, UPGRADING_PATH),
    runbookText: readOptional(repoRoot, RUNBOOK_PATH),
  };
  const latest = latestReleaseTag(remoteTags);
  const packageParts = parseReleaseTag(`v${packageVersion}`);
  // A release prepared and merged but not yet tagged: package.json is ahead of
  // origin's latest tag and CHANGELOG.md already has that version's section.
  const pendingRelease =
    packageParts !== null &&
    (latest === null || compareParts(packageParts, latest.parts) > 0) &&
    releaseSection(changelogText, packageVersion) !== null;

  let plan;
  let nextPackageText = null;
  if (amend) {
    const tag = `v${packageVersion}`;
    if (!packageParts) throw new ReleaseCutError(`package.json has no X.Y.Z version: ${packageVersion}`);
    if (remoteTags.includes(tag)) {
      throw new ReleaseCutError(
        `${tag} is already released on ${REMOTE}, so there is no untagged release to amend.`,
        "Late fragments go into the next release: pnpm run release:cut prepare",
      );
    }
    const section = releaseSection(changelogText, packageVersion);
    if (section === null) {
      throw new ReleaseCutError(
        `CHANGELOG.md has no "## ${packageVersion}" section: nothing was prepared to amend.`,
        "Prepare the release first: pnpm run release:cut prepare",
      );
    }
    // A late feature cannot ride in a patch release: the version would understate it.
    const preparedBump = releaseBump(latest?.parts ?? null, packageParts);
    const late = fragmentBump(fragmentNames);
    if (late.bump === "minor" && preparedBump === "patch") {
      throw new ReleaseCutError(
        `${tag} was prepared as a patch release, but late fragment(s) ${late.features.join(", ")} are features, which need a minor release.`,
        [
          `Either carry them into the next release: publish ${tag} with pnpm run release:cut publish --carry-late-fragments --execute`,
          `Or re-prepare as a minor release: revert the release-prep pull request's merge (its fragments come back),`,
          `  merge the revert, then run pnpm run release:cut prepare --execute from a fresh ${MAIN_REF}`,
        ].join("\n"),
      );
    }
    const preparedDate = releaseHeadingDate(section.heading, packageVersion);
    if (preparedDate === null) {
      throw new ReleaseCutError(
        `CHANGELOG.md's "${section.heading}" is not shaped "${releaseHeading(packageVersion, "<YYYY-MM-DD>")}", so the date prepared for ${tag} cannot be read.`,
        `Restore the heading to that shape on main, then re-run.`,
      );
    }
    plan = {
      version: packageVersion,
      tag,
      branch: `release/${tag}-late`,
      heading: section.heading,
      previousTag: latest?.tag ?? null,
      bump: preparedBump,
      date: preparedDate,
    };
    log(`Late-fragment fold into ${tag} (${execute ? "EXECUTE" : "dry run — nothing is changed"})`);
    log(`  Base: ${MAIN_REF} ${main.slice(0, 12)}; appending to "${section.heading}"`);
  } else {
    if (pendingRelease) {
      throw new ReleaseCutError(
        `v${packageVersion} is prepared but not tagged: package.json is ahead of ${REMOTE}'s latest tag ` +
          `(${latest?.tag ?? "none"}) and CHANGELOG.md has its section. A new prepare would plan a version below it.`,
        [
          `Publish it: pnpm run release:cut publish --execute`,
          `Or, if fragments merged since its release-prep commit, fold them in first: pnpm run release:cut prepare --amend --execute`,
        ].join("\n"),
      );
    }
    plan = computeRelease({ tags: remoteTags, fragmentNames, override: bump });
    plan.heading = releaseHeading(plan.version, date);
    plan.date = date;
    nextPackageText = bumpPackageJson(packageText, plan.version);
    log(`Release prep for ${plan.tag} (${execute ? "EXECUTE" : "dry run — nothing is changed"})`);
    log(`  Base: ${MAIN_REF} ${main.slice(0, 12)}; latest release tag on ${REMOTE}: ${plan.previousTag ?? "none (starting from 0.0.0)"}`);
    log(
      `  Fragment types suggest a ${plan.suggestedBump} release` +
        (plan.featureFragments.length > 0
          ? ` (${plan.featureFragments.length} *${FEATURE_FRAGMENT_SUFFIX}: ${plan.featureFragments.join(", ")})`
          : ` (no *${FEATURE_FRAGMENT_SUFFIX} fragment among ${fragmentNames.length})`),
    );
    if (bump !== null) log(`  --bump ${bump} ${plan.overridden ? "OVERRIDES" : "matches"} that suggestion.`);
    if (plan.previousTag && packageVersion !== plan.previousTag.slice(1)) {
      log(`  Note: package.json says ${packageVersion}, not the latest tag's ${plan.previousTag.slice(1)}.`);
    }
  }
  // The runbook must not predate the release being cut: package.json carries
  // that version once the release-prep pull request is open, which is what the
  // census (`upgrade-docs-scope.test.ts`) compares against.
  refuseUnreadyUpgradeDocs(upgradeDocs, plan.version);
  if (localTagCommit(cmd, plan.tag) !== null) {
    throw new ReleaseCutError(
      `This clone has a tag ${plan.tag} that ${REMOTE} does not; it would collide with the release.`,
      `Inspect it with git show ${plan.tag}; if it is a leftover, delete it with git tag -d ${plan.tag}`,
    );
  }
  refuseExistingBranch(cmd, plan.branch);

  // The compiler's own dry run validates the CHANGELOG and prints what it would fold.
  const preview = compile({ repoRoot, version: plan.version, date, dryRun: true, append: amend, consumeDeployFragments: true, log });
  const changelogWork = preview.fragments.length > 0 || preview.foldedLegacyEntries;
  const deploySteps = deploy.fragments.map(({ step }) => (step.pr === null ? { ...step, pr: mergedPullRequest(cmd, step.name) } : step));
  const deployItems = deploySteps.length > 0 ? renderDeployStepItems(deploySteps, linkRepository(cmd)) : [];
  const compileWork = changelogWork || deploySteps.length > 0;
  if (!amend && !changelogWork) {
    throw new ReleaseCutError("Nothing to release: changelog.d/ is empty and \"## Unreleased\" has no entries.");
  }
  // The upgrade guide and notes page record the same release boundary
  // (#4979, #4983): a fresh prepare folds the guide's "## Unreleased" steps
  // into the release's own heading, as the compiler folds the changelog, and
  // --amend folds late ones into it.
  const releasedGuide = upgradeGuideAtTag(cmd, plan.previousTag);
  let docs;
  try {
    docs = planReleaseDocs({
      repoRoot,
      version: plan.version,
      previousTag: plan.previousTag,
      date: plan.date,
      bump: plan.bump,
      changelogHeading: plan.heading,
      releasedGuide,
      amend,
      deployItems,
    });
  } catch (error) {
    if (error instanceof ReleaseCutError) throw error;
    throw new ReleaseCutError(`Release documents: ${error.message}`, "Nothing was changed. Fix the named file on main, then re-run.");
  }
  if (docs.upgrade.steps > 0) refuseLinksToUnreleased(cmd, docs.upgradeHeading);
  if (amend && !changelogWork && docs.files.length === 0) {
    throw new ReleaseCutError(
      `Nothing to fold: changelog.d/ is empty, neither CHANGELOG.md nor ${UPGRADING_PATH} has entries under "${UNRELEASED_HEADING}", and ${docs.notesPath} exists.`,
    );
  }
  log("Release documents:");
  if (docs.describe.length === 0) log("  - nothing to change");
  docs.describe.forEach((line) => log(`  - ${line}`));

  // Stage deletions too: the compiler removes consumed fragments, spent allowances
  // and merged PR notes files (#5308).
  const stagePaths = RELEASE_PREP_PATHS.filter(
    (relative) => fs.existsSync(path.join(repoRoot, relative)),
  );
  // A docs-only fold (late upgrade steps, or a notes page that was never written) compiles nothing.
  const message = !amend
    ? `release: cut ${plan.tag}`
    : changelogWork
      ? `release: fold late fragments into ${plan.tag}`
      : `release: fold late documents into ${plan.tag}`;
  const notesFiles = docs.files.filter((file) => file.relative !== UPGRADING_PATH).map((file) => file.relative);
  const steps = [
    `git switch -c ${plan.branch}`,
    ...(amend ? [] : [`set package.json "version" ${packageVersion} -> ${plan.version}`]),
    ...(changelogWork
      ? [
          amend
            ? `node scripts/release/compile-changelog.mjs ${plan.version} --append`
            : `node scripts/release/compile-changelog.mjs ${plan.version} ${date}`,
        ]
      : []),
    ...(deploySteps.length > 0
      ? [`file ${deploySteps.length} after-deploy step(s) in the release documents and delete their ${FRAGMENTS_DIRNAME}/*${DEPLOY_FRAGMENT_SUFFIX} fragments`]
      : []),
    ...(docs.upgrade.action === "roll"
      ? [`fold ${UPGRADING_PATH} "${UNRELEASED_HEADING}" into "${docs.upgradeHeading}", leaving an empty "${UNRELEASED_HEADING}"`]
      : docs.upgrade.action === "fold"
        ? [`move ${UPGRADING_PATH}'s late "${UNRELEASED_HEADING}" steps to the end of "${docs.upgradeHeading}"`]
        : []),
    ...(notesFiles.length > 0 ? [`write ${notesFiles.join(", ")}`] : []),
    `git add --all -- ${stagePaths.join(" ")}`,
    `git commit -m "${message}"`,
  ];
  log("Local steps:");
  steps.forEach((step, index) => log(`  ${index + 1}. ${step}`));
  const next = [
    ...(changelogWork ? [`Read "${plan.heading}" end to end; edit it for order and duplication and commit.`] : []),
    ...upgradeDocsSteps(docs, plan.previousTag),
    ...(docs.notesCreated
      ? [`Finish ${docs.notesPath}: write the overview, then delete the stub note, its marker and the placeholder before merging; publish refuses while any is there.`]
      : []),
    `git push -u ${REMOTE} ${plan.branch}, then open its pull request (body checked with pnpm run pr:check).`,
    `After it merges: pnpm run release:cut publish (dry run), then pnpm run release:cut publish --execute.`,
  ];
  log("Then, by hand (this phase never pushes):");
  next.forEach((step) => log(`  - ${step}`));

  if (!execute) {
    log("Dry run: nothing was changed. Re-run with --execute to make the local commit.");
    return { ...plan, amend, executed: false, date };
  }

  cmd.git(["switch", "-c", plan.branch]);
  const recovery = [
    `You are on ${plan.branch}, which may hold part of the change.`,
    `Inspect it with: git status`,
    `To abandon it and start again: git switch --discard-changes --detach ${main} && git branch -D ${plan.branch}`,
    ...(docs.notesCreated ? [`  and delete the new, untracked notes page: rm -f ${docs.notesPath}`] : []),
  ].join("\n");
  try {
    if (nextPackageText !== null) fs.writeFileSync(packagePath, nextPackageText);
    if (compileWork) compile({ repoRoot, version: plan.version, date, dryRun: false, append: amend, consumeDeployFragments: true, log });
    for (const { relative, text, created } of docs.files) {
      fs.writeFileSync(path.join(repoRoot, relative), text, created ? { flag: "wx" } : undefined);
    }
  } catch (error) {
    throw new ReleaseCutError(`Release prep failed: ${error.message}`, recovery);
  }
  cmd.git(["add", "--all", "--", ...stagePaths], recovery);
  cmd.git(["commit", "-m", message], recovery);
  const commit = cmd.git(["rev-parse", "HEAD"]);
  log(`Committed ${commit.slice(0, 12)} on ${plan.branch}. Nothing was pushed; continue with the steps above.`);
  return { ...plan, amend, executed: true, date, commit };
}

/**
 * `sha` when it is on main's first-parent chain. Only a commit pushed to main
 * gets a CI run that can publish GHCR images; a release-prep branch commit
 * inside a merge is on main but never was main's tip. Being on the chain is
 * necessary, not sufficient: `requirePublishedImages` checks the run itself.
 */
function requireFirstParent(firstParent, sha) {
  if (!firstParent.includes(sha)) {
    throw new ReleaseCutError(
      `${sha.slice(0, 12)} is not on ${MAIN_REF}'s first-parent chain: it was never a commit CI pushed to ${MAIN_BRANCH}, ` +
        `so no image was built for it and a deploy of its tag could not pull one.`,
      "Tag a merge commit on main: the release-prep pull request's merge commit, or origin/main (the default).",
    );
  }
  return sha;
}

/**
 * `{ sha, subject }` of the newest release merge on `main`'s first-parent
 * chain when its package.json is at `version`, else `null`: the commit to tag
 * when the default target is a later ordinary merge whose run a newer merge
 * cancelled. An older release's merge is not offered; it would tag the wrong
 * version. Whether its own run published is left to `publish --commit`.
 * Any failure here returns `null`: the hint is optional, and the refusal it
 * would decorate must still be the "no images" refusal.
 */
function newestReleaseMerge(cmd, main, version) {
  try {
    // git narrows the search; the one rule then judges the whole message.
    const found = cmd.git([
      "log", "--first-parent", "-n", "1", "--regexp-ignore-case", "--fixed-strings",
      `--grep=${RELEASE_MERGE_MARKER}`, "--format=%H%x00%s%x00%B", main,
    ]);
    const [sha, subject, message] = found.split("\0");
    if (!sha || !isReleaseMergeMessage(message)) return null;
    const pkg = JSON.parse(cmd.git(["show", `${sha}:package.json`]));
    return String(pkg.version ?? "") === version ? { sha, subject } : null;
  } catch {
    return null;
  }
}

/**
 * The `main` push run of `CI_WORKFLOW_FILE` for `sha` whose
 * `PUBLISH_IMAGES_JOB_NAME` job succeeded: the only evidence that the images a
 * deploy of its tag pulls exist (INV-OPS-021). A cancelled, failed or
 * unfinished run published nothing, and a newer merge cancels an intermediate
 * non-release commit's run (only a release merge's always finishes), so this
 * asks GitHub rather than trusting the first-parent chain. Any answer it cannot
 * read refuses, never passes.
 */
function requirePublishedImages(cmd, repo, sha, findReleaseMerge = () => null) {
  const short = sha.slice(0, 12);
  // One page of `endpoint`: its items and the total GitHub says the answer holds.
  const page = (endpoint, number) => {
    const args = ["api", "--hostname", repo.host, `repos/${repo.owner}/${repo.name}/${endpoint}${number > 1 ? `&page=${number}` : ""}`];
    const text = cmd.gh(
      args,
      `Nothing was created. GitHub could not say whether CI published images for ${short}; gh's login needs read access to ${repo.slug}'s ` +
        `Actions (a fine-grained token: "Actions: Read"). Fix it, then re-run.`,
    );
    const unexpected = () =>
      new ReleaseCutError(
        `\`${display("gh", args)}\` answered in a shape this script does not read, so it cannot tell whether CI published images for ${short}.`,
        "Nothing was created. Re-run; if it persists, GitHub's API has changed and this check needs updating.",
      );
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      throw unexpected();
    }
    const list = answer?.[endpoint.startsWith("actions/workflows/") ? "workflow_runs" : "jobs"];
    if (!Array.isArray(list) || !Number.isInteger(answer.total_count)) throw unexpected();
    if (list.some((item) => !Number.isInteger(item?.id) || typeof item.status !== "string")) throw unexpected();
    return { list, total: answer.total_count, unexpected };
  };
  // Every page of `endpoint`. A page shorter than a full one while GitHub
  // promises more is an answer this cannot read, and refuses.
  const api = (endpoint) => {
    const items = [];
    for (let number = 1; number <= API_MAX_PAGES; number += 1) {
      const { list, total, unexpected } = page(endpoint, number);
      items.push(...list);
      if (items.length >= total) return items;
      if (list.length < API_PAGE) throw unexpected();
    }
    throw new ReleaseCutError(
      `GitHub's answer to repos/${repo.owner}/${repo.name}/${endpoint} holds more than ${API_MAX_PAGES} pages of ${API_PAGE}, ` +
        `more than this script reads, so it cannot tell whether CI published images for ${short}.`,
      `Nothing was created. A run re-run this many times is unusual: check the run on GitHub, and if its "${PUBLISH_IMAGES_JOB_NAME}" job succeeded, raise API_MAX_PAGES in scripts/release/cut-release.mjs.`,
    );
  };

  const runs = api(`actions/workflows/${CI_WORKFLOW_FILE}/runs?head_sha=${sha}&event=push&branch=${MAIN_BRANCH}&per_page=${API_PAGE}`);
  const found = [];
  for (const ciRun of runs) {
    // Every attempt: a re-run of a run that already published must not hide
    // the images an earlier attempt pushed. Otherwise report the latest one.
    const attempts = api(`actions/runs/${ciRun.id}/jobs?filter=all&per_page=${API_PAGE}`).filter((job) => job.name === PUBLISH_IMAGES_JOB_NAME);
    if (attempts.some((job) => job.conclusion === "success")) return { runId: ciRun.id, conclusion: "success" };
    const publish = attempts.reduce((latest, job) => (latest && (latest.run_attempt ?? 0) >= (job.run_attempt ?? 0) ? latest : job), null);
    const outcome = publish ? (publish.conclusion ?? publish.status) : "never ran";
    found.push(`run ${ciRun.id} (${ciRun.conclusion ?? ciRun.status}): "${PUBLISH_IMAGES_JOB_NAME}" ${outcome}`);
  }
  // A later ordinary merge's run may have been cancelled for good; the
  // release merge's never is, so name it when it is not the commit refused.
  // A throwing callback loses only the hint: this refusal is the safety message.
  let newest = null;
  try {
    newest = findReleaseMerge();
  } catch {
    newest = null;
  }
  const releaseMerge = newest?.sha === sha ? null : newest;
  const tagReleaseMerge = releaseMerge
    ? ` ${short} is not the newest release merge. The newest release merge on ${MAIN_BRANCH} is ${releaseMerge.sha.slice(0, 12)} ` +
      `(${releaseMerge.subject}); a newer merge never cancels its run, though that run may still have failed or been cancelled by hand. ` +
      `Tag it: pnpm run release:cut publish --commit ${releaseMerge.sha} (dry run; this confirms its run published), then ` +
      `pnpm run release:cut publish --execute --commit ${releaseMerge.sha}.`
    : "";
  throw new ReleaseCutError(
    `${short} has no ${CI_WORKFLOW_FILE} push run on ${MAIN_BRANCH} whose "${PUBLISH_IMAGES_JOB_NAME}" job succeeded, ` +
      `so no images were published for it and a deploy of its tag could not pull them. ` +
      (found.length > 0 ? `Found: ${found.join("; ")}.` : "GitHub has no such run for it."),
    found.length > 0
      ? `Nothing was created. Wait for the run to finish, or re-run it if it was cancelled or failed: ` +
          `gh run rerun ${runs[0].id} --repo ${repo.slug}. A re-run of a release merge's run cancels nothing; any other ` +
          `${MAIN_BRANCH} commit's re-run joins ${MAIN_BRANCH}'s shared group, cancels the run in progress there and is cancelled ` +
          `by the next merge, so start it when no ${MAIN_BRANCH} run is queued or in progress ` +
          `(gh run list --workflow ${CI_WORKFLOW_FILE} --branch ${MAIN_BRANCH} --limit 5 --repo ${repo.slug}). ` +
          `Publish once "${PUBLISH_IMAGES_JOB_NAME}" has succeeded.${tagReleaseMerge}`
      : `Nothing was created. Tag a ${MAIN_BRANCH} commit whose ${CI_WORKFLOW_FILE} run published its images.${tagReleaseMerge}`,
  );
}

/** Recovery for fragments that reached the target after the release-prep commit. */
function lateFragmentRecovery(tag) {
  return [
    `Either fold them into ${tag}, then publish the fold's merge commit:`,
    `  git switch --detach ${MAIN_REF} && pnpm run release:cut prepare --amend --execute`,
    `  push release/${tag}-late, merge its pull request, then pnpm run release:cut publish --execute`,
    `Or publish ${tag} without them; they are carried into the next release:`,
    `  pnpm run release:cut publish --carry-late-fragments --execute`,
  ].join("\n");
}

/**
 * Refuse while a tracked document links to the upgrade guide's `## Unreleased`
 * heading (`UNRELEASED_LINK`). Filing the steps leaves that link on the fresh,
 * empty heading, and the link check still resolves it, so a reader following
 * it finds nothing.
 */
function refuseLinksToUnreleased(cmd, upgradeHeading) {
  const result = cmd.run("git", UNRELEASED_LINK_SEARCH);
  if (result.status > 1) {
    throw new ReleaseCutError(`Could not search for links to ${UNRELEASED_LINK}: ${result.stderr.trim() || "git grep failed"}.`, "Nothing was changed.");
  }
  const files = result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  if (files.length === 0) return;
  throw new ReleaseCutError(
    `${files.join(", ")} link${files.length === 1 ? "s" : ""} to ${UNRELEASED_LINK}, which would point at an empty section once the steps are filed under "${upgradeHeading}".`,
    "Nothing was changed. In each file, link the step's own heading instead (its anchor does not move), merge that pull request, then re-run.",
  );
}

/** Recovery for upgrade-guide steps that are not filed under the release. */
function upgradeGuideRecovery(tag) {
  return [
    `File them under ${tag} (prepare --amend rolls or folds ${UPGRADING_PATH}), then publish the fold's merge commit:`,
    `  git switch --detach ${MAIN_REF} && pnpm run release:cut prepare --amend --execute`,
    `  push release/${tag}-late, merge its pull request, then pnpm run release:cut publish --execute`,
    `Or, when --amend refuses (a late feature in a patch release), move them under ${tag}'s heading by hand in a pull request.`,
    `--carry-late-fragments does not carry upgrade steps: a step a club never sees under ${tag} is the harm this check stops.`,
  ].join("\n");
}

/**
 * Refuse a target commit whose upgrade guide or notes page does not record the
 * release (#4983): every tag needs its own upgrade section, nothing may still
 * wait under `## Unreleased` (it would ship in this tag but read as the next
 * release's), and the notes page must exist and be finished. Returns what
 * was checked, for the plan.
 */
function refuseUnfiledReleaseDocs(cmd, { target, tag, version, previousTag }) {
  const at = target.slice(0, 12);
  const guide = fileAtCommit(cmd, target, UPGRADING_PATH) ?? "";
  const heading = upgradingReleaseHeading(previousTag === null ? null : previousTag.slice(1), version);
  const late = releasedSectionStepsProblem({ guide, releasedGuide: upgradeGuideAtTag(cmd, previousTag), untaggedHeading: heading, previousTag });
  if (late !== null) {
    throw new ReleaseCutError(
      `At ${at}: ${late}`,
      [
        `Move them under "${UNRELEASED_HEADING}" with a pull request, then file them under ${tag}:`,
        `  git switch --detach ${MAIN_REF} && pnpm run release:cut prepare --amend --execute`,
        `  push release/${tag}-late, merge its pull request, then pnpm run release:cut publish --execute`,
      ].join("\n"),
    );
  }
  if (!hasUpgradingSection(guide, heading)) {
    throw new ReleaseCutError(
      `${UPGRADING_PATH} at ${at} has no "${heading}" section, so a club upgrading to ${tag} would find no steps for it.`,
      upgradeGuideRecovery(tag),
    );
  }
  const waiting = unreleasedBlock(guide);
  if (waiting?.hasSteps) {
    const titles = waiting.stepTitles;
    throw new ReleaseCutError(
      `${UPGRADING_PATH} at ${at} still has upgrade steps under "${UNRELEASED_HEADING}"` +
        (titles.length > 0 ? ` (${titles.slice(0, 3).join("; ")}${titles.length > 3 ? "; …" : ""})` : "") +
        `; they would ship in ${tag} but read as the next release's.`,
      upgradeGuideRecovery(tag),
    );
  }
  const notesPath = releaseNotesPath(version);
  const notes = fileAtCommit(cmd, target, notesPath);
  if (notes === null) {
    throw new ReleaseCutError(
      `${notesPath} is missing at ${at}: ${tag} has no release-notes page.`,
      [
        `Write it through a pull request, linked first under "${PUBLISHED_NOTES_HEADING.slice(3)}" in ${RELEASE_NOTES_INDEX_PATH},`,
        `  or let prepare write the stub: git switch --detach ${MAIN_REF} && pnpm run release:cut prepare --amend --execute`,
        `Finish the page and delete its stub note, marker and placeholder, merge it, then run pnpm run release:cut publish --execute`,
      ].join("\n"),
    );
  }
  const unfinished = unfinishedStubParts(notes);
  if (unfinished.length > 0) {
    throw new ReleaseCutError(
      `${notesPath} at ${at} is still the unfinished stub (it still has ${unfinished.join(", ")}).`,
      `Write the page, delete the stub note, its marker line and the placeholder, merge that pull request, then run pnpm run release:cut publish --execute`,
    );
  }
  return `"${heading}" in ${UPGRADING_PATH}, and ${notesPath}`;
}

/**
 * Phase 2: tag the merged release-prep commit and publish the GitHub release.
 * Resumable: a tag already at the target (local, or pushed) or an existing
 * release is detected and the run continues from the first step not done.
 * `writeNotes(tag, text)` returns the path of the body file `gh` reads.
 */
export function publishRelease({
  repoRoot = REPO_ROOT,
  execute = false,
  commit = null,
  carryLateFragments = false,
  checklistAssignee = null,
  run = defaultRun(repoRoot),
  writeNotes = defaultWriteNotes,
  log = console.log,
} = {}) {
  const cmd = commands(run);

  const repo = originRepository(cmd);
  const main = refreshMain(cmd);
  const firstParent = cmd.git(["rev-list", "--first-parent", main]).split("\n");
  let target = requireFirstParent(firstParent, cmd.git(["rev-parse", "--verify", `${commit ?? MAIN_TRACKING_REF}^{commit}`]));
  const versionAt = (sha) => {
    const pkg = JSON.parse(cmd.git(["show", `${sha}:package.json`]));
    const version = String(pkg.version ?? "");
    if (!parseReleaseTag(`v${version}`)) throw new ReleaseCutError(`package.json at ${sha.slice(0, 12)} has no X.Y.Z version: ${version}`);
    return { pkg, version };
  };
  const { version } = versionAt(target);
  let { pkg } = versionAt(target);
  const tag = `v${version}`;
  const ghRepo = ["--repo", repo.slug];

  const local = localTagCommit(cmd, tag);
  const remote = remoteTagCommit(cmd, tag);
  if (remote !== null && remote !== target) {
    // Released, or an earlier publish pushed the tag and stopped before the
    // release — after which main may have moved on. Only the release decides.
    if (cmd.ghOk(["release", "view", tag, ...ghRepo])) {
      throw new ReleaseCutError(
        `${REMOTE} already has ${tag} on ${remote.slice(0, 12)}, not ${target.slice(0, 12)}: ${tag} is released, and nothing newer is prepared here.`,
        "Run pnpm run release:cut prepare and merge its pull request first.",
      );
    }
    if (commit !== null) {
      throw new ReleaseCutError(
        `${REMOTE}'s ${tag} is on ${remote.slice(0, 12)}, not ${target.slice(0, 12)}, and its GitHub release is missing: an earlier publish stopped after pushing the tag.`,
        `Resume against the tagged commit: pnpm run release:cut publish --execute --commit ${remote}`,
      );
    }
    log(`  ${REMOTE}'s ${tag} is on ${remote.slice(0, 12)} and its release is missing; ${MAIN_REF} has moved since. Resuming on ${remote.slice(0, 12)}.`);
    target = requireFirstParent(firstParent, remote);
    const resumed = versionAt(target);
    if (resumed.version !== version) {
      throw new ReleaseCutError(`${REMOTE}'s ${tag} is on ${target.slice(0, 12)}, whose package.json is not ${version}.`);
    }
    pkg = resumed.pkg;
  }
  if (remote === null && local !== null && local !== target) {
    throw new ReleaseCutError(
      `This clone's tag ${tag} is on ${local.slice(0, 12)}, not ${target.slice(0, 12)}, and ${REMOTE} has no ${tag}: ` +
        `an earlier publish stopped before pushing it, and ${MAIN_REF} has moved since.`,
      `Resume against the tagged commit: pnpm run release:cut publish --execute --commit ${local}`,
    );
  }
  if (remote !== null && local !== null && local !== target) {
    throw new ReleaseCutError(
      `${REMOTE}'s ${tag} is on ${target.slice(0, 12)}, but this clone's ${tag} is on ${local.slice(0, 12)}.`,
      `Replace the local tag with origin's, then re-run: git tag -d ${tag} && git fetch ${REMOTE} tag ${tag}`,
    );
  }
  // fresh: nothing done; tagged: local tag at the target; pushed: origin has it.
  const state = remote !== null ? "pushed" : local !== null ? "tagged" : "fresh";
  if (state === "tagged" && cmd.git(["cat-file", "-t", `refs/tags/${tag}`]) !== "tag") {
    throw new ReleaseCutError(
      `This clone's ${tag} is a lightweight tag; a release tag must be annotated.`,
      `Delete it and re-run, and publish creates the annotated tag: git tag -d ${tag} && pnpm run release:cut publish --execute --commit ${target}`,
    );
  }
  // After every resume decision and tag refusal, so it judges the commit that
  // would be tagged — and before anything is created, in the dry run too.
  // Only before anything is tagged: once a tag exists, `--commit` elsewhere
  // would be refused as a different commit, so the hint would mislead.
  const published = requirePublishedImages(cmd, repo, target, () => (state === "fresh" ? newestReleaseMerge(cmd, main, version) : null));

  const changelog = cmd.git(["show", `${target}:CHANGELOG.md`]);
  const section = releaseSection(changelog, version);
  if (section === null || section.body.trim() === "") {
    throw new ReleaseCutError(
      `CHANGELOG.md at ${target.slice(0, 12)} has no "## ${version}" section with entries.`,
      state === "fresh" ? "Run pnpm run release:cut prepare and merge its pull request first." : "",
    );
  }
  const previous = latestReleaseTag(remoteReleaseTags(cmd).filter((name) => name !== tag));
  const late = cmd
    .git(["ls-tree", "--name-only", target, `${FRAGMENTS_DIRNAME}/`])
    .split("\n")
    .filter(Boolean)
    .map((file) => path.posix.basename(file))
    .filter((file) => isFragmentName(file) || isDeployFragmentName(file));
  // Pushed is past the point of no return: the checks below already passed
  // when that tag was created. A local tag has not left this clone yet.
  let filedDocs = null;
  if (state !== "pushed") {
    if (previous && compareParts(parseReleaseTag(tag), previous.parts) <= 0) {
      throw new ReleaseCutError(
        `${tag} is not newer than the latest release tag on ${REMOTE}, ${previous.tag}: there is no prepared release to publish.`,
        "Run pnpm run release:cut prepare and merge its pull request first.",
      );
    }
    const unreleased = classifyUnreleased(changelog);
    if (unreleased && unreleased.legacy.length > 0) {
      throw new ReleaseCutError(
        `CHANGELOG.md at ${target.slice(0, 12)} still has entries written directly under "## Unreleased"; ${tag}'s notes would leave them out.`,
        `Fold them into ${tag} first:\n  git switch --detach ${MAIN_REF} && pnpm run release:cut prepare --amend --execute\n` +
          `  push release/${tag}-late, merge its pull request, then pnpm run release:cut publish --execute`,
      );
    }
    if (late.length > 0 && !carryLateFragments) {
      throw new ReleaseCutError(
        `${target.slice(0, 12)} holds ${late.length} fragment(s) that merged after the release-prep commit ` +
          `(${late.slice(0, 5).join(", ")}${late.length > 5 ? ", …" : ""}), so ${tag} would ship changes its notes leave out.`,
        lateFragmentRecovery(tag),
      );
    }
    filedDocs = refuseUnfiledReleaseDocs(cmd, { target, tag, version, previousTag: previous?.tag ?? null });
  }

  let body = releaseBody({ section, tag, repo });
  const checklist = releaseChecklist(cmd, { target, tag, version, repo });
  const name = String(pkg.name ?? path.basename(repoRoot));
  const message = `${name} ${tag}\n\nRelease notes: the "## ${version}" section of CHANGELOG.md.`;

  log(`Publish ${tag} (${execute ? "EXECUTE" : "dry run — nothing is changed"})`);
  log(`  Commit: ${target} (on ${MAIN_REF}'s first-parent chain); latest release tag on ${REMOTE}: ${previous?.tag ?? "none"}`);
  log(`  CI: ${CI_WORKFLOW_FILE} run ${published.runId} published its images ("${PUBLISH_IMAGES_JOB_NAME}": ${published.conclusion}).`);
  log(`  Repository: ${repo.slug} (from ${REMOTE})`);
  if (filedDocs) log(`  Release documents: ${filedDocs}.`);
  log(
    body.kind === "full"
      ? `  Release body: the "${section.heading}" section, ${section.body.length} characters.`
      : `  Release body: a SHORT body with ${body.entries} entries counted and a link to CHANGELOG.md — the section is ` +
          `${section.body.length} characters, over the ${MAX_RELEASE_NOTES_CHARS} limit.`,
  );
  if (late.length > 0) {
    log(`  Carried into the next release (not in ${tag}'s notes): ${late.join(", ")}`);
  }
  if (checklist === null) {
    log(`  Post-deploy checklist: none — ${releaseNotesPath(version)} lists no after-deploy steps, so no issue is opened.`);
  } else {
    checklist.assignee = resolveChecklistAssignee(cmd, repo, checklistAssignee);
    log(
      `  Post-deploy checklist: ${checklist.count} after-deploy step(s); the "${checklist.title}" issue is opened (or reused), ` +
        `assigned to ${checklist.assignee.login} (${checklist.assignee.why}), and linked from the release body.`,
    );
  }
  if (state !== "fresh") log(`  Resuming: ${state === "tagged" ? `the local tag ${tag} is already on the commit` : `${REMOTE} already has ${tag} on the commit`}.`);

  const releaseExists = state === "pushed" && cmd.ghOk(["release", "view", tag, ...ghRepo]);
  if (releaseExists) {
    // An earlier run may have published the release and stopped before the
    // checklist existed: make sure of it, without touching the release.
    if (checklist !== null) {
      if (execute) ensureChecklistIssue(cmd, { repo, tag, checklist, writeNotes, log });
      else previewChecklistIssue(cmd, { repo, checklist, log });
    }
    log(`Done already: the GitHub release ${tag} exists on ${repo.slug}. Nothing to do.`);
    return { version, tag, commit: target, state: "published", executed: false, body };
  }

  const steps = [
    `gh auth status --hostname ${repo.host}; gh repo view ${repo.slug}`,
    `write the release body to a file`,
    ...(state === "fresh" ? [`git tag -a ${tag} -m "${name} ${tag} …" ${target.slice(0, 12)}`] : []),
    ...(state !== "pushed" ? [`git push ${REMOTE} refs/tags/${tag}`] : []),
    ...(checklist !== null
      ? [
          `gh issue create --repo ${repo.slug} --title "${checklist.title}" --label ${CHECKLIST_LABEL} ` +
            `--assignee ${checklist.assignee.login} (unless it exists), then rewrite the body with its link`,
        ]
      : []),
    `gh release create ${tag} --repo ${repo.slug} --verify-tag --title ${tag} --notes-file <body>`,
  ];
  log("Steps (local first, then remote):");
  steps.forEach((step, index) => log(`  ${index + 1}. ${step}`));
  log(`Then deploy the tag: DEPLOY_REF=${tag} ./scripts/run-production-blue-green-deploy.sh (DEPLOYMENT.md).`);

  // Read-only checks run in the dry run too: they decide whether publishing can work.
  cmd.gh(["auth", "status", "--hostname", repo.host], "Nothing was created. Run gh auth login, then re-run.");
  cmd.gh(
    ["repo", "view", repo.slug, "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    `Nothing was created. ${repo.slug} (from ${REMOTE}'s URL) is not a repository gh can reach; fix ${REMOTE} or gh's login, then re-run.`,
  );
  if (!execute) {
    if (checklist !== null) previewChecklistIssue(cmd, { repo, checklist, log });
    log("Dry run: nothing was changed. Re-run with --execute to tag and publish.");
    return { version, tag, commit: target, state, executed: false, body };
  }

  let notesFile = writeNotes(tag, body.text);
  const releaseCreate = (file) => ["release", "create", tag, ...ghRepo, "--verify-tag", "--title", tag, "--notes-file", file];
  let releaseArgs = releaseCreate(notesFile);
  const rerun = `Re-run: pnpm run release:cut publish --execute --commit ${target} — it resumes from this step.`;
  if (state === "fresh") {
    cmd.git(["tag", "-a", tag, "-m", message, target], "Nothing was pushed or published; fix the cause and re-run.");
  }
  if (state !== "pushed") {
    cmd.git(
      ["push", REMOTE, `refs/tags/${tag}`],
      [
        `The annotated tag ${tag} exists locally but was NOT pushed, and no release was published.`,
        rerun,
        `Or by hand: git push ${REMOTE} refs/tags/${tag} && ${display("gh", releaseArgs)}`,
        `Or discard it: git tag -d ${tag}`,
      ].join("\n"),
    );
  }
  // After the tag is pushed and before the release exists: a failure here
  // never stops the release, which then links the notes page's list instead.
  let opened = null;
  if (checklist !== null) {
    opened = ensureChecklistIssue(cmd, { repo, tag, checklist, writeNotes, log });
    body = releaseBody({
      section,
      tag,
      repo,
      checklist: { count: checklist.count, url: opened.url ?? checklist.notesUrl, issue: opened.url !== null },
    });
    notesFile = writeNotes(tag, body.text);
    releaseArgs = releaseCreate(notesFile);
  }
  cmd.gh(
    releaseArgs,
    [
      `Tag ${tag} IS pushed, but the GitHub release was NOT published. Do not delete or move the tag.`,
      rerun,
      `Or by hand: ${display("gh", releaseArgs)}`,
    ].join("\n"),
  );
  log(`Published ${tag} on ${target.slice(0, 12)} to ${repo.slug}.`);
  return { version, tag, commit: target, state, executed: true, body, notesFile, checklist: opened };
}

/**
 * The release's post-deploy checklist (#5379), or `null` when its notes page
 * at `target` lists no after-deploy steps: `{ title, count, items, text,
 * notesUrl }`, `text` being the issue body. The notes page is read, not the
 * fragments, because `prepare` consumed them into it.
 */
function releaseChecklist(cmd, { target, tag, version, repo }) {
  const notesPath = releaseNotesPath(version);
  const notes = fileAtCommit(cmd, target, notesPath);
  let found = null;
  try {
    found = notes === null ? null : findDeploySteps(notes);
  } catch (error) {
    throw new ReleaseCutError(
      `${notesPath} at ${target.slice(0, 12)}: its "${NOTES_DEPLOY_STEPS_HEADING}" list is broken (${error.message}).`,
      "Nothing was created. Restore the list's two marker comments through a pull request, then re-run.",
    );
  }
  const count = found === null ? 0 : countDeploySteps(found.items);
  if (count === 0) return null;
  const base = `https://${repo.host}/${repo.owner}/${repo.name}`;
  const notesUrl = `${base}/blob/${tag}/${notesPath}#${githubHeadingAnchor(NOTES_DEPLOY_STEPS_HEADING)}`;
  const text = [
    `Everything to do once \`${tag}\` is deployed, one step per box. Each step was written by the pull request that needs it`,
    `(\`changelog.d/*${DEPLOY_FRAGMENT_SUFFIX}\`), and \`release:cut publish\` opened this issue from the release notes.`,
    "Tick each step when it is done, and comment with anything you find.",
    "",
    `- Release: ${base}/releases/tag/${tag}`,
    `- Release notes: [${notesPath}](${notesUrl})`,
    "",
    ...found.items,
    "",
  ].join("\n");
  return { title: checklistIssueTitle(tag), count, items: found.items, text, notesUrl };
}

/**
 * Who the checklist issue is assigned to, as `{ login, why }`. Owner decision
 * D2 on #5379 (22 Nov 2026) assigns it to the owner. So: `--checklist-assignee`
 * when given; otherwise the repository's owner when that is a person's
 * account; otherwise `@me`, whoever runs this, with the reason named. A
 * repository owned by an organisation has no one owner to name, and an
 * unanswered lookup is not a reason to stop a release.
 */
function resolveChecklistAssignee(cmd, repo, override) {
  if (override !== null) return { login: override, why: "--checklist-assignee" };
  const result = cmd.run("gh", ["api", "--hostname", repo.host, `users/${repo.owner}`, "--jq", ".type"]);
  const type = (result.status === 0 && result.stdout.trim()) || null;
  if (type === "User") return { login: repo.owner, why: `the owner of ${repo.slug}` };
  const reason =
    type === null
      ? `gh could not say whether ${repo.owner} is a person's account`
      : `${repo.slug} is owned by ${repo.owner}, which is not a person's account`;
  return { login: "@me", why: `whoever runs this: ${reason}; name someone with --checklist-assignee <login>` };
}

/**
 * The checklist issue already on `repo` with exactly `title`, open or closed,
 * as `{ status: "found", url }`, `{ status: "none" }`, or `{ status: "unknown",
 * detail }` when `gh` could not answer. A re-run reuses the issue it finds. It
 * lists the issues carrying `CHECKLIST_LABEL` through the REST issues list,
 * not `gh issue list`, which sends a label filter through the search index too.
 */
function findChecklistIssue(cmd, repo, title) {
  const args = [
    "api", "--hostname", repo.host,
    `repos/${repo.owner}/${repo.name}/issues?labels=${CHECKLIST_LABEL}&state=all&per_page=${API_PAGE}`,
  ];
  const result = cmd.run("gh", args);
  if (result.status !== 0) return { status: "unknown", detail: `${result.stderr}${result.stdout}`.trim() || "gh api failed" };
  const unreadable = { status: "unknown", detail: `\`${display("gh", args)}\` answered in a shape this script does not read` };
  let issues;
  try {
    issues = JSON.parse(result.stdout);
  } catch {
    return unreadable;
  }
  if (!Array.isArray(issues)) return unreadable;
  // The issues list includes pull requests, which carry a `pull_request` key.
  const match = issues.find((issue) => !issue?.pull_request && issue?.title === title && typeof issue.html_url === "string");
  return match ? { status: "found", url: match.html_url } : { status: "none" };
}

/** The dry run's view of the checklist issue: whether it exists, then its title and body. */
function previewChecklistIssue(cmd, { repo, checklist, log }) {
  const found = findChecklistIssue(cmd, repo, checklist.title);
  log(
    found.status === "found"
      ? `Post-deploy checklist: "${checklist.title}" already exists (${found.url}); it would be reused.`
      : found.status === "none"
        ? `Post-deploy checklist: would open "${checklist.title}", labelled ${CHECKLIST_LABEL} and assigned to ${checklist.assignee.login}, with this body:`
        : `Post-deploy checklist: could not check for "${checklist.title}" (${found.detail}); with --execute it would print the command to open it instead. Its body:`,
  );
  if (found.status !== "found") checklist.text.trimEnd().split("\n").forEach((line) => log(`    | ${line}`));
}

/**
 * Open the checklist issue, or reuse the one a previous run opened: returns
 * `{ url }`, `url` `null` when it could not be opened. That never stops the
 * release: the body is written to a file and the exact `gh issue create`
 * command is printed to run by hand.
 */
function ensureChecklistIssue(cmd, { repo, tag, checklist, writeNotes, log }) {
  const found = findChecklistIssue(cmd, repo, checklist.title);
  if (found.status === "found") {
    log(`Post-deploy checklist: reusing ${found.url}.`);
    return { url: found.url };
  }
  const file = writeNotes(`${tag}-post-deploy-checklist`, checklist.text);
  // `gh issue create --label` refuses a label the repository lacks; --force makes this idempotent.
  const labelArgs = [
    "label", "create", CHECKLIST_LABEL, "--repo", repo.slug, "--force",
    "--color", "0E8A16", "--description", "A release's post-deploy checklist, opened by release:cut publish",
  ];
  const args = [
    "issue", "create", "--repo", repo.slug, "--title", checklist.title, "--body-file", file,
    "--label", CHECKLIST_LABEL, "--assignee", checklist.assignee.login,
  ];
  const failure = (result, step) => `${step} failed${`${result.stderr}${result.stdout}`.trim() ? `: ${`${result.stderr}${result.stdout}`.trim()}` : ""}`;
  let why = `gh could not say whether it already exists (${found.detail})`;
  if (found.status === "none") {
    const labelled = cmd.run("gh", labelArgs);
    const created = labelled.status === 0 ? cmd.run("gh", args) : null;
    const url = created?.status === 0 ? created.stdout.split("\n").map((line) => line.trim()).find((line) => /^https:\/\//.test(line)) : null;
    if (url) {
      log(`Post-deploy checklist: opened ${url}, assigned to ${checklist.assignee.login}.`);
      return { url };
    }
    why = created === null ? failure(labelled, "gh label create") : failure(created, "gh issue create");
  }
  log(`!! The "${checklist.title}" issue was NOT opened: ${why}.`);
  log("!! The release is still published; its body links the notes page's list of the steps instead.");
  log(`!! Open the issue by hand (its body is in ${file}), checking first that it does not already exist:`);
  log(`!!   ${display("gh", labelArgs)}`);
  log(`!!   ${display("gh", args)}`);
  return { url: null };
}

/** Write the body where a retry can find it again; the path is printed on failure. */
function defaultWriteNotes(tag, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `release-notes-${tag}-`));
  const file = path.join(dir, `${tag}.md`);
  fs.writeFileSync(file, text);
  return file;
}

export function main(argv = process.argv.slice(2), { log = console.log, error = console.error } = {}) {
  try {
    const options = parseArgs(argv);
    if (options.phase === "prepare") {
      prepareRelease({
        execute: options.execute,
        bump: options.bump,
        amend: options.amend,
        date: options.date ?? releaseDateToday(),
        log,
      });
    } else {
      publishRelease({
        execute: options.execute,
        commit: options.commit,
        carryLateFragments: options.carryLateFragments,
        checklistAssignee: options.checklistAssignee,
        log,
      });
    }
    return 0;
  } catch (failure) {
    error(`release:cut stopped: ${failure.message}`);
    if (failure.recovery) error(`\nRecovery:\n${failure.recovery}`);
    error("\nUsage: pnpm run release:cut prepare [--bump patch|minor|major] [--date YYYY-MM-DD] [--execute]");
    error("       pnpm run release:cut prepare --amend [--execute]");
    error("       pnpm run release:cut publish [--commit <sha>] [--carry-late-fragments] [--checklist-assignee <login>] [--execute]");
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main();
}
