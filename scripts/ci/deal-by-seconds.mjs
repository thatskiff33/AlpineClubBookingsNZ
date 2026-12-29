// One home for dealing test files to CI shards by measured time (INV-SSOT):
// the E2E spec shards (#4397) and the real-PostgreSQL shards (ALP-1321). Kept
// free of `import.meta` and side effects: playwright.config.ts loads it, via
// e2e-spec-shard.mjs, as CommonJS.

/**
 * `total` shards, each `{ files, seconds }` with its files in sorted order:
 * the files dealt longest first, each to the shard with the least time so far.
 * Ties go to the lower-numbered shard, and equal times deal in name order, so
 * the deal is a pure function of the list and the times, whatever order the
 * list came in. Every file lands in exactly one shard. `starting` is the time
 * a shard is already charged with before the deal.
 */
export function dealBySeconds(files, total, secondsFor, starting = []) {
  const shards = Array.from({ length: total }, (_, i) => ({ files: [], seconds: starting[i] ?? 0 }));
  const order = [...files].sort((a, b) => secondsFor(b) - secondsFor(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of order) {
    const lightest = shards.reduce((least, shard) => (shard.seconds < least.seconds ? shard : least));
    lightest.files.push(file);
    lightest.seconds += secondsFor(file);
  }
  for (const shard of shards) shard.files.sort();
  return shards;
}
