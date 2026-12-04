/**
 * One `git ls-tree -z` entry, and whether it is a regular file (#5308). The PR
 * notes reader in `scripts/ci/pr-body.mjs` and the release compiler's merged
 * size-allowance and PR-notes retirement share it, so the two can never
 * disagree about what a committed file is. Node built-ins only: the `verify`
 * job runs its readers before `pnpm install`.
 */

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
