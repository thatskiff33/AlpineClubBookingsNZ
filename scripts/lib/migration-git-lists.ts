/**
 * Which files are migrations, and which a change adds since a base: the
 * TypeScript copy of the rule (ALP-1000, INV-SSOT), read by the epic deploy
 * rehearsal (`scripts/rehearse-epic-deploy.ts`).
 *
 * Its shell twin is `scripts/lib/migration-git-lists.sh`, which
 * `scripts/check-migration-safety-coverage.sh` sources for checks 4 and 6. There
 * are two copies because neither side can call the other: that gate runs with no
 * Node, before `pnpm install`, and this one runs on Windows lanes where `bash`
 * is WSL and cannot open a git worktree.
 * `scripts/__tests__/migration-git-lists-parity.test.ts` runs both on the same
 * repositories and fails when they disagree, so a change to the rule here is a
 * change to the twin in the same pull request.
 */
import { execFileSync } from "node:child_process";

/** The migrations directory as git names it: the pathspec and the prefix. */
export const MIGRATIONS_GIT_PREFIX = "prisma/migrations/";

/** Global, and used with `replace` alone, so it keeps no position between calls. */
const CONTROL_CHARACTERS = /[\x01-\x1f\x7f]/g;

/** Throws on a byte sequence that is not UTF-8, rather than writing U+FFFD for it. */
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * git, asked for a list of paths under the migrations directory: the one way
 * this module asks, so each list is narrowed and spelled the same way.
 *
 * The listing is read NUL-separated (`-z`), because in line output git prints
 * a path holding a non-ASCII byte, a double quote or a backslash in quotes with
 * escapes, and the folder would drop out of the list silently. Under `-z` git
 * prints every path as it is. A failing git throws, so an unreadable list is
 * never an empty one.
 *
 * So does a path that is not UTF-8. The shell twin carries such a name byte for
 * byte; a JavaScript string cannot, and the folder name this returned would name
 * no folder on disk. This is the one input the two copies answer differently,
 * and this copy's answer is to stop.
 */
function gitMigrationPaths(
  root: string,
  command: "diff" | "ls-files" | "ls-tree",
  args: string[],
): string[] {
  const output = execFileSync("git", [command, "-z", ...args, "--", MIGRATIONS_GIT_PREFIX], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let listing: string;
  try {
    listing = STRICT_UTF8.decode(output);
  } catch {
    throw new Error(
      `Migration list FAILED: git ${command} named a path under ${MIGRATIONS_GIT_PREFIX} that is not UTF-8, so its folder name cannot be read.`,
    );
  }
  return listing.split("\0");
}

/** Byte order, as `LC_ALL=C sort` orders names: not UTF-16 code units, and not a claim about Prisma's own order. */
function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/**
 * The folder names of the migrations among a list of repository paths. A folder
 * counts only through its own `migration.sql`, so a `rollback.sql` or a stray
 * file never reads as a migration. Sorted by byte, as the shell twin
 * sorts.
 *
 * A path holding a control character (such as a tab, a carriage return or a
 * newline) throws. Prisma names hold none, so such a path is a mistake or an attempt to
 * hide a migration, and skipping it would report a change that adds one as
 * adding nothing, which passes.
 */
function migrationNamesFromPaths(paths: string[]): string[] {
  const names = new Set<string>();
  for (const filePath of paths) {
    const shown = filePath.replace(CONTROL_CHARACTERS, "?");
    if (shown !== filePath) {
      throw new Error(
        `Migration list FAILED: a path under the migrations directory holds a control character (such as a tab, a carriage return or a newline; shown here as ?): ${shown}`,
      );
    }
    if (!filePath.startsWith(MIGRATIONS_GIT_PREFIX)) continue;
    const rest = filePath.slice(MIGRATIONS_GIT_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || rest.slice(slash + 1) !== "migration.sql") continue;
    names.add(rest.slice(0, slash));
  }
  return [...names].sort(compareBytes);
}

/**
 * Every migration whose own `migration.sql` this branch ADDS since the base:
 * keyed on `migration.sql` (a pre-existing migration that merely gains a
 * `rollback.sql` here is not new), `--no-renames` so a folder renamed into
 * existence reads as an addition, and untracked files included so a rehearsal
 * can be run before the commit.
 */
export function addedMigrationsSinceBase(root: string, baseSha: string): string[] {
  const tracked = gitMigrationPaths(root, "diff", [
    "--name-only",
    "--diff-filter=A",
    "--no-renames",
    baseSha,
  ]);
  const untracked = gitMigrationPaths(root, "ls-files", ["--others", "--exclude-standard"]);
  return migrationNamesFromPaths([...tracked, ...untracked]);
}

/** Every migration present at the base ref, in the order PostgreSQL will see them. */
export function baseMigrations(root: string, baseSha: string): string[] {
  return migrationNamesFromPaths(gitMigrationPaths(root, "ls-tree", ["-r", "--name-only", baseSha]));
}
