/**
 * One `git ls-tree -z` entry, and whether it is a regular file (#5308). The PR
 * notes reader in `scripts/ci/pr-body.mjs` and the release compiler's merged
 * size-allowance and PR-notes retirement share it, so the two can never
 * disagree about what a committed file is. Node built-ins only: the `verify`
 * job runs its readers before `pnpm install`.
 */
import { execFileSync } from "node:child_process";

/**
 * `"<mode> <type> <oid>\t<path>"`, with any trailing NUL, as
 * `{ mode, type, oid, path }`, or `null` when the entry has no tab.
 */
export function parseTreeEntry(entry) {
  const record = entry.endsWith("\0") ? entry.slice(0, -1) : entry;
  const separator = record.indexOf("\t");
  if (separator < 0) return null;
  const [mode, type, oid] = record.slice(0, separator).split(" ");
  return { mode, type, oid, path: record.slice(separator + 1) };
}

/** A blob with an ordinary file mode: never a symlink, directory or submodule. */
export function isRegularFileEntry({ mode, type }) {
  return type === "blob" && (mode === "100644" || mode === "100755");
}

/**
 * The tree entry for `path` at `commit` (`parseTreeEntry`), or `null` when the
 * commit has no such path. The commit is peeled explicitly so a value that is
 * not a commit is an error rather than a different tree; `--` and
 * `--literal-pathspecs` keep the path a literal path. A git failure throws.
 */
export function gitTreeEntryAt({ commit, path, cwd }) {
  const listed = execFileSync("git", ["--literal-pathspecs", "ls-tree", "-z", `${commit}^{commit}`, "--", path], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(cwd ? { cwd } : {}),
  });
  if (listed === "") return null;
  const entry = parseTreeEntry(listed);
  if (entry === null) throw new Error(`git ls-tree printed a malformed entry for ${commit}`);
  return entry;
}
