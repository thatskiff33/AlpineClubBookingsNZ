/**
 * Where a pull request's notes file lives (#5308, owner decision D1,
 * 29 Nov 2026): `pr-notes/<branch-name>.md`, with each `/` in the branch name
 * written `--`. The `verify` gates for `## Plan Deviation` and
 * `## Concurrency And Lock Impact` read it when the PR description lacks the
 * section (`readPrNotes` in `scripts/ci/pr-body.mjs`), and the release
 * compiler deletes the merged ones. `pr-notes/README.md` is the format.
 *
 * This module is the one home of the path rule (INV-SSOT). It runs before
 * `pnpm install` in the `verify` job, so it uses nothing outside this
 * directory's dependency-free modules.
 */
import { isReservedAllowanceName, isSafeAllowanceName } from "./allowance-dir.mjs";

/** The one directory used by the PR-body gates and the release compiler. */
export const PR_NOTES_DIR = "pr-notes";

/**
 * The characters a branch name may hold to have a notes file. Deliberately
 * narrow: the name becomes a path, and it arrives from the pull request event,
 * so anything a shell, a pathspec or a file system could read as more than a
 * literal character has no notes file at all.
 */
const BRANCH_NAME = /^[\w./-]+$/;

/**
 * The notes path for `branch`, or `null` when that branch can have none: no
 * name, a character outside `BRANCH_NAME`, or a file name the directory
 * reserves or no platform can hold (`README`, `CON`).
 *
 * `a/b` and `a--b` share a path. That is safe: a gate reads the file only at
 * its own pull request's head commit, and only when that pull request changed
 * it (`readPrNotes`).
 */
export function prNotesPath(branch) {
  if (typeof branch !== "string" || !BRANCH_NAME.test(branch)) return null;
  const name = `${branch.replaceAll("/", "--")}.md`;
  if (isReservedAllowanceName(name) || !isSafeAllowanceName(name)) return null;
  return `${PR_NOTES_DIR}/${name}`;
}
