#!/usr/bin/env node
/**
 * Release-time changelog compiler (issue #2452).
 *
 * Every branch used to write its entry straight into the top of
 * `## Unreleased` in `CHANGELOG.md`, so concurrent lanes conflicted on that one
 * file daily (AGENTS.md "Change discipline", the fragment-directory rule). Each PR
 * now drops a self-contained fragment into `changelog.d/` instead — one new
 * file per PR, which git merges without a conflict — and this script folds the
 * collected fragments into a real release section when a release is cut.
 *
 *   node scripts/release/compile-changelog.mjs 0.14.0                # date = today (NZ)
 *   node scripts/release/compile-changelog.mjs 0.14.0 2026-08-04     # explicit date
 *   node scripts/release/compile-changelog.mjs 0.14.0 --dry-run      # print, change nothing
 *   node scripts/release/compile-changelog.mjs 0.14.0 --append       # fold late fragments into
 *                                                                    # the untagged 0.14.0 section
 *
 * What it does, in order:
 *   1. Reads every `changelog.d/*.md` fragment except the reserved
 *      `README.md` / `.gitkeep`, in a deterministic filename order, and
 *      rewrites each relative link so it resolves from the repository root
 *      rather than from `changelog.d/` (`rebaseFragmentLinks`, #5214).
 *   2. Folds any entries written directly under `## Unreleased` into the same
 *      new release section, so a stray direct entry is released rather than
 *      lost. The changelog gate no longer accepts one from a code-bearing PR
 *      (#5263), but a non-code PR can still add one.
 *   3. Inserts `## <version> - <date>` above the existing releases, leaving the
 *      `## Unreleased` heading in place with its pointer note and nothing else.
 *      The note is identified by its `<!-- changelog-pointer-note:start -->`
 *      sentinel, never by position, and is re-emitted directly under the
 *      heading every time — see the sentinel constants below for why.
 *   4. Deletes the changelog fragments it consumed and committed, clean
 *      `size-allowances.d/*.md` files made inert by their merge to main.
 *      Untracked or locally edited allowance files are never deleted. The
 *      merged `pr-notes/*.md` files go the same way, on the same terms (#5308):
 *      a pull request's notes are read only while it is open.
 *   5. Validates every `changelog.d/*.deploy.md` after-deploy step (#5379)
 *      before anything is written, and refuses on a malformed one. Those are
 *      never changelog entries: `release:cut prepare` files them in the
 *      release documents and has this compile delete them
 *      (`consumeDeployFragments`); the plain CLI leaves them in place.
 *   6. Prints exactly what it did,
 *      including a loud warning for anything left under `## Unreleased` that is
 *      neither the note nor an entry.
 *
 * It never rewrites historical sections: everything from the next `## ` heading
 * down is copied through byte-for-byte.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { ALLOWANCE_DIR, isReservedAllowanceName, isSafeAllowanceName } from "../lib/allowance-dir.mjs";
import { deployFragmentProblems, isDeployFragmentName, parseDeployFragment } from "../lib/deploy-fragments.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";
import { PR_NOTES_DIR } from "../lib/pr-notes.mjs";
import { FRAGMENTS_DIRNAME, rebaseFragmentLinks } from "./fragment-links.mjs";

const REPO_ROOT = path.resolve(path.join(import.meta.dirname, "..", ".."));

// Re-exported for `cut-release.mjs`; it is defined beside the link rebasing.
export { FRAGMENTS_DIRNAME };

/**
 * Files in `changelog.d/` that are part of the convention rather than entries.
 * Compared case-insensitively so `readme.md` is never compiled into a release.
 */
const RESERVED_FRAGMENT_NAMES = new Set(["readme.md", ".gitkeep"]);

/** The merged branch every release is cut from, as `<remote>/<branch>`. */
export const MAIN_REF = "origin/main";
const MERGED_ALLOWANCE_REF = MAIN_REF;

/**
 * Whether a `changelog.d/` filename is a compilable changelog fragment: not
 * README.md or .gitkeep, and not an after-deploy step (`*.deploy.md`, #5379),
 * which `readDeployFragments` reads instead.
 */
export function isFragmentName(name) {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") && !RESERVED_FRAGMENT_NAMES.has(lower) && !isDeployFragmentName(lower);
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The pending-changes heading. `CHANGELOG.md` and `docs/UPGRADING.md` both
 * collect the next release's material under it; `upgrade-docs.mjs` takes the
 * upgrade guide's from here (#4983, `INV-SSOT`).
 */
export const UNRELEASED_TITLE = "## Unreleased";
const UNRELEASED_HEADING = new RegExp(`^${UNRELEASED_TITLE}[ \\t]*$`);
const ANY_HEADING = /^## /;
/** A top-level changelog entry bullet. Continuation paragraphs are indented. */
const ENTRY_BULLET = /^- /;

/**
 * Sentinel comments anchoring the "entries live in `changelog.d/`" pointer note
 * under `## Unreleased`.
 *
 * The note MUST be identified by these markers rather than by its position in
 * the section. `CHANGELOG.md` is declared `merge=union` (#2451), so a branch
 * that still writes its entry directly under `## Unreleased` can have that
 * entry land ABOVE the note after a union merge. A positional rule ("everything
 * above the first bullet is the note") then reads the note as part of the
 * entries, publishes it inside a release section, and deletes it from
 * `## Unreleased` — permanently, and in a way no test of the happy path sees.
 * Marker-anchored, the note is recognised wherever it sits and is re-emitted
 * canonically directly under `## Unreleased` on every compile.
 */
export const POINTER_NOTE_START = "<!-- changelog-pointer-note:start -->";
export const POINTER_NOTE_END = "<!-- changelog-pointer-note:end -->";
const POINTER_NOTE_START_RE = /^[ \t]*<!--[ \t]*changelog-pointer-note:start[ \t]*-->[ \t]*$/;
const POINTER_NOTE_END_RE = /^[ \t]*<!--[ \t]*changelog-pointer-note:end[ \t]*-->[ \t]*$/;

/**
 * The note written back when `## Unreleased` carries no sentinel-marked one —
 * an older CHANGELOG.md, or one whose note was lost before this anchoring
 * existed. Compiling restores it, so the pointer cannot stay missing.
 */
const DEFAULT_POINTER_NOTE = [
  POINTER_NOTE_START,
  "",
  "Entries for the next release are written as one file per pull request in",
  "[`changelog.d/`](changelog.d/README.md), not added here by hand (#2452);",
  "`scripts/release/compile-changelog.mjs` folds them into a version section when a",
  "release is cut. Any entries still listed below were written before that change",
  "and are folded in the same way.",
  "",
  POINTER_NOTE_END,
];

/** The heading a compiled release section carries: `## <version> - <date>`. */
export function releaseHeading(version, date) {
  return `## ${version} - ${date}`;
}

/**
 * The date in `heading`, or `null` when it is not `releaseHeading(version, date)`
 * with a well-formed date. `releaseSection` finds a section by version alone, so
 * a hand-edited heading (`## 0.14.0 (2026-11-20)`) reaches callers that read the date.
 */
export function releaseHeadingDate(heading, version) {
  const prefix = releaseHeading(version, "");
  const text = heading.trimEnd();
  const date = text.startsWith(prefix) ? text.slice(prefix.length) : null;
  return date !== null && DATE_PATTERN.test(date) ? date : null;
}

/** `text` as lines, whatever its line endings. */
export function toLines(text) {
  return text.replace(/\r\n/g, "\n").split("\n");
}

/**
 * `{ start, end }` of the first `## ` section whose heading line passes
 * `isHeading`: `start` is the heading, `end` the next `## ` heading or EOF.
 */
export function locateSection(lines, isHeading) {
  const start = lines.findIndex(isHeading);
  if (start < 0) return null;
  const nextOffset = lines.slice(start + 1).findIndex((line) => ANY_HEADING.test(line));
  return { start, end: nextOffset >= 0 ? start + 1 + nextOffset : lines.length };
}

const isVersionHeading = (version) => (line) => line.startsWith(`## ${version} `);

/**
 * The `## <version> - <date>` section in `changelog` as `{ heading, body }`
 * (body without blank edges), or `null` when there is none. The one reader of
 * a compiled section: the compiler refuses or appends to it, and
 * `cut-release.mjs` publishes it as the GitHub release notes.
 */
export function releaseSection(changelog, version) {
  const lines = toLines(changelog);
  const found = locateSection(lines, isVersionHeading(version));
  if (!found) return null;
  return {
    heading: lines[found.start],
    body: stripBlankEdges(lines.slice(found.start + 1, found.end)).join("\n"),
  };
}

/**
 * `classifyUnreleasedSection` applied to `changelog`'s `## Unreleased`
 * section, or `null` when it has none. `cut-release.mjs` uses it to refuse a
 * release while direct entries still wait there.
 */
export function classifyUnreleased(changelog) {
  const lines = toLines(changelog);
  const found = locateSection(lines, (line) => UNRELEASED_HEADING.test(line));
  return found ? classifyUnreleasedSection(lines.slice(found.start + 1, found.end)) : null;
}

/**
 * Deterministic fragment order: ascending, comparing runs of digits
 * numerically so `999-x.md` sorts before `2448-x.md` rather than after it
 * (plain lexicographic order would put a three-digit PR number last forever).
 * Ties fall back to a plain codepoint compare so the order never depends on
 * locale or on the order the filesystem happened to list the directory in.
 */
export function compareFragmentNames(a, b) {
  const chunksA = a.match(/\d+|\D+/g) ?? [];
  const chunksB = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(chunksA.length, chunksB.length); i += 1) {
    const left = chunksA[i];
    const right = chunksB[i];
    const bothNumeric = /^\d/.test(left) && /^\d/.test(right);
    if (bothNumeric) {
      if (Number(left) !== Number(right)) {
        return Number(left) - Number(right);
      }
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  if (chunksA.length !== chunksB.length) {
    return chunksA.length - chunksB.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Read every compilable fragment from `dir`, in `compareFragmentNames` order. */
export function readFragments(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isFragmentName(entry.name))
    .map((entry) => entry.name)
    .sort(compareFragmentNames)
    .map((name) => {
      const bytes = fs.readFileSync(path.join(dir, name));
      return {
        name,
        bytes,
        // Fragments are pinned to LF by .gitattributes, but a file created by a
        // Windows editor before it is committed can still arrive as CRLF; the
        // compiled CHANGELOG.md must stay LF-only.
        body: bytes.toString("utf8").replace(/\r\n/g, "\n"),
      };
    });
}

/**
 * Every after-deploy step fragment in `dir` (#5379), in `compareFragmentNames`
 * order, as `{ fragments, problems }`: each fragment is `{ name, bytes, step }`
 * with `step` from `parseDeployFragment` (`null` when malformed), and
 * `problems` names every malformed one, one line each. Reading never refuses;
 * the callers do, before they write anything.
 */
export function readDeployFragments(dir) {
  if (!fs.existsSync(dir)) return { fragments: [], problems: [] };
  const fragments = [];
  const problems = [];
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => isDeployFragmentName(entry.name))
    .map((entry) => {
      if (!entry.isFile()) problems.push(`${FRAGMENTS_DIRNAME}/${entry.name}: it must be a regular file.`);
      return entry;
    })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareFragmentNames);
  for (const name of names) {
    const bytes = fs.readFileSync(path.join(dir, name));
    const text = bytes.toString("utf8");
    const found = deployFragmentProblems(name, text);
    if (found.length > 0) problems.push(`${FRAGMENTS_DIRNAME}/${name}: ${found.join("; ")}.`);
    fragments.push({ name, bytes, step: found.length > 0 ? null : parseDeployFragment(name, text) });
  }
  return { fragments, problems };
}

/** The refusal for malformed after-deploy step fragments, naming each one. */
export function deployFragmentRefusal(problems) {
  return (
    `${problems.length} after-deploy step fragment(s) in ${FRAGMENTS_DIRNAME}/ are malformed ` +
    `(${FRAGMENTS_DIRNAME}/README.md, "After-deploy steps"):\n${problems.map((problem) => `  - ${problem}`).join("\n")}`
  );
}

/**
 * The files in one per-PR directory that a release retires: `dirname`'s direct
 * children as merged to origin/main, less the reserved names. `label` names
 * one such file in a refusal.
 *
 * Release-prep starts from current origin/main. Only that ref's files have
 * merged, even if a release-prep branch contains its own new commits. Never
 * include untracked or locally edited drafts.
 * Preflight the whole removal set before CHANGELOG.md is written.
 */
function retiredMergedPaths(repoRoot, { dirname, label }) {
  const dir = path.join(repoRoot, dirname);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) return [];
  if (!dirStat.isDirectory()) {
    throw new Error(`${dirname}/ must be a real directory, not a link or file.`);
  }

  let tracked;
  try {
    execFileSync("git", ["-C", repoRoot, "merge-base", "--is-ancestor", MERGED_ALLOWANCE_REF, "HEAD"], {
      stdio: "ignore",
    });
    tracked = execFileSync(
      "git",
      ["-C", repoRoot, "ls-tree", "-r", "-z", MERGED_ALLOWANCE_REF, "--", dirname],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    throw new Error(
      `Cannot inspect merged ${dirname}/ files: fetch ${MERGED_ALLOWANCE_REF} and start release-prep from it (${error.message}).`,
    );
  }

  const paths = [];
  for (const entry of tracked.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    if (separator < 0) throw new Error(`Malformed ${MERGED_ALLOWANCE_REF} ${label} tree entry.`);
    const [mode, type] = entry.slice(0, separator).split(" ");
    const relative = entry.slice(separator + 1);
    const parts = relative.split("/");
    if (parts[0] !== dirname || parts.length !== 2) {
      throw new Error(`Unsafe ${label} path in ${MERGED_ALLOWANCE_REF}: ${relative}`);
    }
    const name = parts[1];
    if (isReservedAllowanceName(name)) continue;
    if (!isSafeAllowanceName(name)) {
      throw new Error(`Unsafe ${label} filename in ${MERGED_ALLOWANCE_REF}: ${relative}`);
    }
    if (type !== "blob" || !["100644", "100755"].includes(mode)) {
      throw new Error(`Committed ${label} must not be a symlink: ${relative}`);
    }
    try {
      execFileSync("git", ["-C", repoRoot, "diff", "--quiet", MERGED_ALLOWANCE_REF, "HEAD", "--", relative], {
        stdio: "ignore",
      });
    } catch {
      throw new Error(`Merged ${label} has branch edits; preserve it and re-run: ${relative}`);
    }
    const absolute = path.join(dir, name);
    if (!fs.lstatSync(absolute).isFile()) {
      throw new Error(`Committed ${label} must be a regular file: ${relative}`);
    }
    try {
      execFileSync("git", ["-C", repoRoot, "diff", "--quiet", "HEAD", "--", relative], {
        stdio: "ignore",
      });
    } catch {
      throw new Error(`Committed ${label} has local edits; preserve it and re-run: ${relative}`);
    }
    paths.push(relative);
  }
  return paths.sort((a, b) => compareFragmentNames(path.basename(a), path.basename(b)));
}

export function retiredAllowancePaths(repoRoot) {
  return retiredMergedPaths(repoRoot, { dirname: ALLOWANCE_DIR, label: "allowance" });
}

/**
 * The pull-request notes files a release deletes (#5308, owner decision D3,
 * 29 Nov 2026). The `verify` gates read a notes file only at its own pull
 * request's head commit, so one that has merged is never read again; the
 * directory's `README.md` is reserved and stays.
 */
export function retiredPrNotesPaths(repoRoot) {
  return retiredMergedPaths(repoRoot, { dirname: PR_NOTES_DIR, label: "PR note" });
}

function stripBlankEdges(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start += 1;
  while (end > start && lines[end - 1].trim() === "") end -= 1;
  return lines.slice(start, end);
}

/**
 * Split the body of `## Unreleased` into three buckets, by MARKER not position:
 *
 *   - `note` — the sentinel-anchored pointer note, wherever it sits;
 *   - `legacy` — top-level `- ` entries (with their indented continuations),
 *     which the compile releases;
 *   - `unrecognised` — anything else, which is neither released nor deleted but
 *     reported loudly, because silently keeping unknown prose under
 *     `## Unreleased` forever is how an entry goes missing without a trace.
 *
 * Exported for tests. Throws on a malformed sentinel, which is the only
 * situation where guessing could swallow real entries into the note.
 */
export function classifyUnreleasedSection(sectionLines) {
  const note = [];
  const legacy = [];
  const unrecognised = [];
  let inNote = false;
  let sawNote = false;
  let target = null;
  let pendingBlanks = [];

  for (const line of sectionLines) {
    if (inNote) {
      note.push(line);
      if (POINTER_NOTE_END_RE.test(line)) inNote = false;
      continue;
    }
    if (POINTER_NOTE_START_RE.test(line)) {
      if (sawNote) {
        throw new Error(
          `CHANGELOG.md has more than one "${POINTER_NOTE_START}" sentinel under "## Unreleased" — ` +
            "keep exactly one and re-run.",
        );
      }
      inNote = true;
      sawNote = true;
      note.push(line);
      pendingBlanks = [];
      target = null;
      continue;
    }
    if (line.trim() === "") {
      pendingBlanks.push(line);
      continue;
    }
    if (ENTRY_BULLET.test(line)) {
      target = legacy;
    } else if (!/^[ \t]/.test(line) || target === null) {
      // A non-indented line that is not a bullet starts something we do not
      // recognise. An indented line continues whatever bucket is open.
      target = unrecognised;
    }
    if (target.length > 0) target.push(...pendingBlanks);
    pendingBlanks = [];
    target.push(line);
  }

  if (inNote) {
    throw new Error(
      `CHANGELOG.md has an unterminated "${POINTER_NOTE_START}" sentinel under "## Unreleased" — ` +
        `close it with "${POINTER_NOTE_END}" and re-run.`,
    );
  }

  return { note, legacy, unrecognised, hasNote: sawNote };
}

/**
 * Pure composer: returns the new CHANGELOG.md text plus whether any legacy
 * `## Unreleased` entries were folded in, any unrecognised content left behind,
 * and whether the pointer note had to be restored. `fragments` is an ordered
 * list of `{ name, body }`; `changelog` is the current file text.
 */
export function composeChangelog({ changelog, version, date, fragments, append = false }) {
  const lines = changelog.split("\n");
  const unreleased = locateSection(lines, (line) => UNRELEASED_HEADING.test(line));

  let head;
  let note = [];
  let legacy = [];
  let unrecognised = [];
  let restoredPointerNote = false;
  let tail;

  if (unreleased) {
    const { start: unreleasedIndex, end: sectionEnd } = unreleased;
    const section = lines.slice(unreleasedIndex + 1, sectionEnd);
    const classified = classifyUnreleasedSection(section);
    ({ legacy, unrecognised } = classified);
    // The note is re-emitted directly under `## Unreleased` regardless of where
    // it was found, so a union merge that lands an entry above it cannot carry
    // it into the release section or lose it.
    note = classified.hasNote ? classified.note : [...DEFAULT_POINTER_NOTE];
    restoredPointerNote = !classified.hasNote;
    head = lines.slice(0, unreleasedIndex + 1);
    tail = lines.slice(sectionEnd);
  } else {
    // No `## Unreleased` heading at all: insert directly above the newest
    // release section (or, failing that, at the end of the file).
    const firstVersionIndex = lines.findIndex((line) => ANY_HEADING.test(line));
    const splitAt = firstVersionIndex >= 0 ? firstVersionIndex : lines.length;
    head = stripBlankEdges(lines.slice(0, splitAt));
    tail = lines.slice(splitAt);
  }

  const entryLines = [...legacy];
  for (const fragment of fragments) {
    entryLines.push(...stripBlankEdges(rebaseFragmentLinks(fragment.body, fragment.name).split("\n")));
  }

  const out = [...head];
  if (note.length > 0) {
    out.push("", ...note);
  }
  if (unrecognised.length > 0) {
    out.push("", ...unrecognised);
  }
  if (append) {
    // Late fragments join the end of the existing, not yet tagged, section;
    // its heading and date stay as they were.
    const history = stripBlankEdges(tail);
    const found = locateSection(history, isVersionHeading(version));
    if (!found) throw new Error(`CHANGELOG.md has no "## ${version}" section to append to.`);
    // Only the newest section can still be untagged; appending to any older
    // one would rewrite a released version's notes.
    if (found.start !== 0) {
      throw new Error(
        `"${history[found.start]}" is not the newest release section in CHANGELOG.md (that is "${history[0]}"); ` +
          "--append only adds to the newest, untagged one.",
      );
    }
    const body = stripBlankEdges(history.slice(found.start + 1, found.end));
    const rest = history.slice(found.end);
    out.push("", ...history.slice(0, found.start), history[found.start], "", ...body, ...entryLines);
    out.push(...(rest.length > 0 ? ["", ...rest, ""] : [""]));
  } else {
    out.push("", releaseHeading(version, date), "", ...entryLines);
    if (stripBlankEdges(tail).length > 0) {
      out.push("", ...stripBlankEdges(tail), "");
    } else {
      out.push("");
    }
  }

  return {
    changelog: out.join("\n"),
    foldedLegacyEntries: legacy.length > 0,
    unrecognised,
    restoredPointerNote,
  };
}

/**
 * Today's date for whoever cuts the release, as `YYYY-MM-DD` (#4571). A release
 * date is not a club civil date, and the club's zone lives in the database,
 * which release tooling never reads (`INV-CONFIG-002`), so nothing here names a
 * zone: `RELEASE_TIME_ZONE` when set, otherwise this machine's own zone.
 * `--date` / the date argument still sets it outright.
 */
export function releaseDateToday(now = new Date(), timeZone = process.env.RELEASE_TIME_ZONE || undefined) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Compile `changelog.d/` into a new release section in CHANGELOG.md.
 * Returns a summary; throws on bad input or an already-released version.
 */
export function compileChangelog({
  repoRoot = REPO_ROOT,
  version,
  date = releaseDateToday(),
  dryRun = false,
  append = false,
  consumeDeployFragments = false,
  log = console.log,
  removeFile = fs.rmSync,
  beforeApplySnapshot = () => {},
} = {}) {
  if (!VERSION_PATTERN.test(String(version ?? ""))) {
    throw new Error(`Version must look like 0.14.0, got: ${version ?? "(missing)"}`);
  }
  if (!DATE_PATTERN.test(date)) {
    throw new Error(`Date must be YYYY-MM-DD, got: ${date}`);
  }

  const changelogPath = path.join(repoRoot, "CHANGELOG.md");
  const fragmentsDir = path.join(repoRoot, FRAGMENTS_DIRNAME);
  const originalChangelog = fs.readFileSync(changelogPath);
  const changelog = originalChangelog.toString("utf8").replace(/\r\n/g, "\n");

  // Appending is the one way into an existing section: it folds late
  // fragments into a release prepared but not yet tagged (`release:cut
  // prepare --amend`). Without it, an existing section means "already done".
  const existing = releaseSection(changelog, version);
  if (!append && existing !== null) {
    throw new Error(`CHANGELOG.md already has a "## ${version}" section — nothing to compile.`);
  }
  if (append && existing === null) {
    throw new Error(`CHANGELOG.md has no "## ${version}" section to append to.`);
  }
  const target = append ? existing.heading : releaseHeading(version, date);

  // Before anything else that could write: a malformed after-deploy step
  // refuses the compile, in a dry run too, so no release is cut without it.
  const deploy = readDeployFragments(fragmentsDir);
  if (deploy.problems.length > 0) throw new Error(deployFragmentRefusal(deploy.problems));
  const deploySteps = deploy.fragments.map((fragment) => fragment.step);
  const deployNames = deploy.fragments.map((fragment) => fragment.name);
  const consumed = consumeDeployFragments ? deploy.fragments : [];

  const fragments = readFragments(fragmentsDir);
  const composed = composeChangelog({ changelog, version, date, fragments, append });

  // Loud, before anything else in the output: content under `## Unreleased`
  // that is neither the pointer note nor a `- ` entry is NOT released and NOT
  // deleted, and a maintainer who never sees this would never learn that an
  // entry they wrote has been sitting there unreleased.
  if (composed.unrecognised.length > 0) {
    log("");
    log('!! WARNING: unrecognised content left under "## Unreleased".');
    log("!! It was NOT released and NOT deleted. Nothing here is a changelog entry");
    log("!! (a top-level `- ` bullet) or the pointer note, so the compiler cannot");
    log("!! tell what to do with it:");
    for (const line of composed.unrecognised) {
      log(`!!   | ${line}`);
    }
    log("!! Fix it by moving a real entry into a changelog.d/ fragment, or by");
    log(`!! wrapping explanatory prose in ${POINTER_NOTE_START} ... ${POINTER_NOTE_END}.`);
    log("");
  }

  // Only a fold that consumes after-deploy steps writes without entries; it
  // then deletes them and leaves CHANGELOG.md as it is.
  const hasEntries = fragments.length > 0 || composed.foldedLegacyEntries;
  if (!hasEntries && consumed.length === 0) {
    log(
      `Nothing to compile: ${FRAGMENTS_DIRNAME}/ holds no fragments and "## Unreleased" has no ` +
        "entries. CHANGELOG.md was left unchanged.",
    );
    log("  Any spent allowance fragments and merged PR notes remain until a release is compiled.");
    logDeployFragments({ log, names: deployNames, consumed: false, dryRun });
    return { written: false, version, date, fragments: [], retiredAllowances: [], retiredPrNotes: [], foldedLegacyEntries: false, deploySteps };
  }

  const retiredAllowances = hasEntries ? retiredAllowancePaths(repoRoot) : [];
  const retiredPrNotes = hasEntries ? retiredPrNotesPaths(repoRoot) : [];
  const retiredMerged = [...retiredAllowances, ...retiredPrNotes];
  const names = fragments.map((fragment) => fragment.name);
  if (dryRun) {
    log(`  Source is local ${MERGED_ALLOWANCE_REF}; refresh it before release prep.`);
    log(
      hasEntries
        ? `[dry run] Would ${append ? "append to" : "add"} "${target}" ${append ? "in" : "to"} CHANGELOG.md with:`
        : "[dry run] Would leave CHANGELOG.md unchanged (no entries) and:",
    );
    if (composed.restoredPointerNote) {
      log('  - a restored changelog.d pointer note under "## Unreleased" (it is missing)');
    }
    if (composed.foldedLegacyEntries) {
      log('  - the entries currently written directly under "## Unreleased"');
    }
    for (const name of names) {
      log(`  - ${FRAGMENTS_DIRNAME}/${name} (would be deleted)`);
    }
    for (const relative of retiredAllowances) {
      log(`  - ${relative} (spent allowance; would be deleted)`);
    }
    for (const relative of retiredPrNotes) {
      log(`  - ${relative} (spent PR notes; would be deleted)`);
    }
    logDeployFragments({ log, names: deployNames, consumed: consumed.length > 0, dryRun });
    log("[dry run] No files were changed.");
    return { written: false, version, date, fragments: names, retiredAllowances, retiredPrNotes, deploySteps, ...composed };
  }

  // Snapshot every planned deletion before the first write. An ordinary I/O
  // failure must not leave a new version heading with half its source files
  // still present, which would make a safe retry impossible.
  beforeApplySnapshot(); // deterministic race hook in fixture tests; no-op in the CLI
  const removalPaths = [
    ...names.map((name) => path.join(fragmentsDir, name)),
    ...consumed.map(({ name }) => path.join(fragmentsDir, name)),
    ...retiredMerged.map((relative) => path.join(repoRoot, relative)),
  ];
  const fragmentBytes = new Map(
    [...fragments, ...consumed].map(({ name, bytes }) => [path.join(fragmentsDir, name), bytes]),
  );
  const originals = removalPaths.map((file) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error(`Release fragment must be a regular file: ${file}`);
    const bytes = fs.readFileSync(file);
    const composedFrom = fragmentBytes.get(file);
    if (composedFrom && !bytes.equals(composedFrom)) {
      throw new Error(`Changelog fragment changed after it was read; preserve and rerun: ${file}`);
    }
    return { file, bytes, mode: stat.mode };
  });
  if (retiredMerged.length > 0) {
    try {
      execFileSync("git", ["-C", repoRoot, "diff", "--quiet", "HEAD", "--", ...retiredMerged], {
        stdio: "ignore",
      });
    } catch {
      throw new Error(`Merged allowance or PR note changed during release preflight; preserve it and rerun.`);
    }
  }
  if (!fs.readFileSync(changelogPath).equals(originalChangelog)) {
    throw new Error(`CHANGELOG.md changed after it was read; preserve and rerun: ${changelogPath}`);
  }

  try {
    if (hasEntries) fs.writeFileSync(changelogPath, composed.changelog);
    for (const { file, bytes } of originals) {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!current?.isFile() || !fs.readFileSync(file).equals(bytes)) {
        throw new Error(`Release input changed before removal; left untouched: ${file}`);
      }
      try {
        removeFile(file);
      } catch (removeError) {
        throw new Error(`Could not remove ${file}: ${removeError.message}`, { cause: removeError });
      }
    }
  } catch (error) {
    const restoreErrors = [];
    for (const { file, bytes, mode } of originals) {
      try {
        const current = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!current) {
          fs.writeFileSync(file, bytes, { mode, flag: "wx" });
        } else if (!current.isFile() || !fs.readFileSync(file).equals(bytes)) {
          throw new Error(`Release input changed during rollback; left untouched: ${file}`);
        }
      } catch (restoreError) {
        restoreErrors.push(restoreError);
      }
    }
    try {
      const current = fs.lstatSync(changelogPath, { throwIfNoEntry: false });
      if (!current) {
        fs.writeFileSync(changelogPath, originalChangelog, { flag: "wx" });
      } else if (!current.isFile()) {
        throw new Error(`CHANGELOG.md changed during rollback; left untouched: ${changelogPath}`);
      } else {
        const currentBytes = fs.readFileSync(changelogPath);
        if (!currentBytes.equals(originalChangelog)) {
          if (!currentBytes.equals(Buffer.from(composed.changelog))) {
            throw new Error(`CHANGELOG.md changed during rollback; left untouched: ${changelogPath}`);
          }
          fs.writeFileSync(changelogPath, originalChangelog);
        }
      }
    } catch (restoreError) {
      restoreErrors.push(restoreError);
    }
    if (restoreErrors.length > 0) {
      throw new AggregateError(
        [error, ...restoreErrors],
        `Release compilation failed (${error.message}); automatic restoration was incomplete: ${restoreErrors.map((item) => item.message).join("; ")}. Inspect these files before retrying.`,
      );
    }
    throw new Error(`Release compilation failed (${error.message}); original files restored and the release can be retried.`, {
      cause: error,
    });
  }

  log(`  Source was local ${MERGED_ALLOWANCE_REF}; it must be refreshed before release prep.`);
  log(hasEntries ? `${append ? "Appended to" : "Added"} "${target}" ${append ? "in" : "to"} CHANGELOG.md.` : "CHANGELOG.md is unchanged: no entries.");
  if (composed.restoredPointerNote) {
    log('  Restored the changelog.d pointer note under "## Unreleased" (it was missing).');
  }
  if (composed.foldedLegacyEntries) {
    log('  Folded in the entries that were written directly under "## Unreleased".');
  }
  log(
    names.length > 0
      ? `  Compiled and deleted ${names.length} fragment(s): ${names.join(", ")}`
      : "  No fragments were present.",
  );
  log(`  Retired ${retiredAllowances.length} committed size-allowance fragment(s).`);
  log(`  Deleted ${retiredPrNotes.length} merged PR notes file(s).`);
  logDeployFragments({ log, names: deployNames, consumed: consumed.length > 0, dryRun });
  return { written: hasEntries, version, date, fragments: names, retiredAllowances, retiredPrNotes, deploySteps, ...composed };
}

/** Say what happened to the after-deploy step fragments: consumed for `release:cut`, or left for it. */
function logDeployFragments({ log, names, consumed, dryRun }) {
  if (names.length === 0) return;
  if (consumed) {
    log(`  ${dryRun ? "Would delete" : "Deleted"} ${names.length} after-deploy step fragment(s), filed by release:cut: ${names.join(", ")}`);
  } else {
    log(`  Left ${names.length} after-deploy step fragment(s) in place: ${names.join(", ")}`);
    log("  They are not changelog entries; pnpm run release:cut prepare files them in the release documents and deletes them.");
  }
}

/** Parse argv into `{ version, date, dryRun }`. Exported for tests. */
export function parseArgs(argv) {
  const dryRun = argv.includes("--dry-run");
  const append = argv.includes("--append");
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  const [version, date] = positional;
  return { version, date, dryRun, append };
}

// Run directly only when this file IS the script node was given, compared by
// real path: unresolved, a run through a symlinked checkout or launcher matched
// nothing and exited 0 having compiled nothing (#4569, #4598).
if (isMainModule(import.meta.url)) {
  try {
    const { version, date, dryRun, append } = parseArgs(process.argv.slice(2));
    compileChangelog({ version, date: date ?? releaseDateToday(), dryRun, append });
  } catch (error) {
    console.error(`compile-changelog failed: ${error.message}`);
    console.error("Usage: node scripts/release/compile-changelog.mjs <version> [YYYY-MM-DD] [--dry-run] [--append]");
    process.exitCode = 1;
  }
}
