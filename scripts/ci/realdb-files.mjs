#!/usr/bin/env node
// The real-PostgreSQL test files the `realdb-all` CI job runs (#4458), each
// shard's share of them (#5670), and the files a required job of their own runs
// instead (ALP-1137).
//
// ONE SOURCE (INV-SSOT): this module is both the jobs' file list and what
// `src/lib/__tests__/realdb-ci-coverage-census.test.ts` measures the jobs
// against. Each shard passes its printed paths to one `vitest run`; the census
// walks the tree on its own and fails when a `*.realdb.test.*` file is not in
// exactly one of: one shard, `realdb-quarantine.txt`, `OWN_JOB_FILES` below.
//
// Usage: node scripts/ci/realdb-files.mjs [--shard <i>/<n> | --job <job id>]
//   (one repo-relative path per line: every file the shards run; with --shard,
//   only shard i of n; with --job, the files that job runs instead of a shard)

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../lib/is-main-module.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REALDB_FILE = /\.realdb\.test\.[cm]?[jt]sx?$/;
export const QUARANTINE_FILE = "scripts/ci/realdb-quarantine.txt";
// The only place Vitest collects tests from (vitest.config.mts excludes e2e/).
const SEARCH_ROOT = "src";

/** The `ci.yml` job that runs the advisory-lock race protocol (#5672), and nothing else. */
export const RACE_PROTOCOL_JOB_ID = "advisory-lock-races";

/**
 * Files a required job of their own runs, so no shard runs them again
 * (ALP-1137). The race protocol imports about 180 of the suites the shards run,
 * so a second run of it made its shard twice as long as any other.
 *
 * `job` is the `ci.yml` job id. The census fails unless that job runs the file,
 * checks with `check-realdb-ran.mjs --job <job>` that it really ran, and is
 * required through `verify`'s poll. A suite that is red, or that no required
 * job proves this way, belongs in the quarantine instead.
 */
export const OWN_JOB_FILES = Object.freeze([
  Object.freeze({ file: "src/lib/__tests__/concurrency-lock-races.realdb.test.ts", job: RACE_PROTOCOL_JOB_ID }),
]);

/** Every `*.realdb.test.ts` under `src/`, repo-relative with `/` separators. */
export function findRealdbFiles(repoRoot = REPO_ROOT) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (REALDB_FILE.test(entry.name)) {
        found.push(relative(repoRoot, full).split(sep).join("/"));
      }
    }
  };
  walk(join(repoRoot, SEARCH_ROOT));
  return found.sort();
}

/**
 * Paths named in the quarantine file: one per line, `#` starts a comment.
 * A quarantined suite is red for a reason that has its own issue; put the
 * issue number in the comment.
 */
export function readQuarantine(repoRoot = REPO_ROOT) {
  return readFileSync(join(repoRoot, QUARANTINE_FILE), "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);
}

/** What the shards run between them: every realdb file minus the quarantine and `OWN_JOB_FILES`. */
export function realdbFilesToRun(repoRoot = REPO_ROOT) {
  const elsewhere = new Set([...readQuarantine(repoRoot), ...OWN_JOB_FILES.map(({ file }) => file)]);
  return findRealdbFiles(repoRoot).filter((file) => !elsewhere.has(file));
}

/** The `OWN_JOB_FILES` one job runs. Throws on a job that has none: checking no files would pass. */
export function realdbFilesForJob(job) {
  const files = OWN_JOB_FILES.filter((entry) => entry.job === job).map(({ file }) => file);
  if (files.length === 0) throw new Error(`No realdb file has a job of its own called ${JSON.stringify(job)} (OWN_JOB_FILES)`);
  return files;
}

/**
 * `<i>/<n>` as `{ index, total }`, 1 <= i <= n <= 999. Anything else throws:
 * a shard value the job got wrong must stop it, never run all files or none.
 */
export function parseRealdbShard(value) {
  const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/.exec(String(value ?? ""));
  if (!match || Number(match[1]) > Number(match[2])) {
    throw new Error(`Invalid realdb shard: ${JSON.stringify(value ?? null)} (expected <i>/<n>, 1 <= i <= n)`);
  }
  return { index: Number(match[1]), total: Number(match[2]) };
}

/**
 * Shard `index` of `total`: the sorted list dealt round-robin, so file k goes
 * to shard (k mod total) + 1. A pure function of the list, so every shard
 * computes the same partition: the shares are disjoint and together are the
 * whole list, for any shard count. It may be empty when there are fewer files
 * than shards; `realdbFilesForShard` refuses that.
 */
export function dealRealdbShard(files, { index, total }) {
  return [...files].sort().filter((_, position) => position % total === index - 1);
}

/**
 * What one shard of the job runs. Throws on an empty share: `vitest run` with
 * no paths runs the whole unit suite, so a shard must never be handed none.
 */
export function realdbFilesForShard(shard, repoRoot = REPO_ROOT) {
  const files = realdbFilesToRun(repoRoot);
  const share = dealRealdbShard(files, shard);
  if (share.length === 0) {
    throw new Error(`Realdb shard ${shard.index}/${shard.total} has no files (${files.length} to run in all)`);
  }
  return share;
}

/**
 * The CLI's file list: every file the shards run with no arguments, one shard's
 * share with `--shard <i>/<n>`, one job's own files with `--job <job id>`. Any
 * other argument throws.
 */
export function realdbFilesForArgs(argv, repoRoot = REPO_ROOT) {
  if (argv.length === 0) return realdbFilesToRun(repoRoot);
  if (argv.length === 2 && argv[0] === "--shard") return realdbFilesForShard(parseRealdbShard(argv[1]), repoRoot);
  if (argv.length === 2 && argv[0] === "--job") return realdbFilesForJob(argv[1]);
  throw new Error(`Unexpected arguments: ${argv.join(" ")} (usage: realdb-files.mjs [--shard <i>/<n> | --job <job id>])`);
}

if (isMainModule(import.meta.url)) {
  try {
    process.stdout.write(`${realdbFilesForArgs(process.argv.slice(2)).join("\n")}\n`);
  } catch (error) {
    console.error(`realdb-files.mjs: ${error.message}`);
    process.exitCode = 2;
  }
}
