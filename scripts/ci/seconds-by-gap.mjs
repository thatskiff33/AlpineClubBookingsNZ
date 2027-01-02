/**
 * Seconds per file from a CI log's finish lines, for the scripts that record
 * the shards' file times (INV-SSOT): the browser specs and the real-PostgreSQL
 * suites. Each entry, in log order, is one finish line `{ job, at, file }` with
 * `at` in milliseconds, and is charged the time since the line before it in the
 * same job. A job's first line has none before it, so it is charged its own
 * `seconds`; without one it only starts the clock. An entry with no `file` is
 * charged to nobody, and still moves the clock on.
 */
export function secondsByGap(entries) {
  const seconds = {};
  const lastSeen = new Map();
  for (const { job, at, file, seconds: own } of entries) {
    const previous = lastSeen.get(job);
    lastSeen.set(job, at);
    const spent = previous === undefined ? own : (at - previous) / 1000;
    if (file !== undefined && spent !== undefined) seconds[file] = (seconds[file] ?? 0) + spent;
  }
  return seconds;
}

/** A generated module's `"file": seconds,` lines, in name order. */
export function renderSecondsEntries(seconds) {
  return Object.entries(seconds)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, value]) => `  ${JSON.stringify(file)}: ${value},`);
}
