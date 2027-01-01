#!/usr/bin/env node
// Every real-PostgreSQL file outside quarantine runs in one shard (#5679).
// Print the whole list or one share with --shard <i>/<n>.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../lib/is-main-module.mjs";
import { dealBySeconds } from "./deal-by-seconds.mjs";
import { REALDB_FILE } from "./realdb-file-pattern.mjs";
import { REALDB_FILE_SECONDS } from "./realdb-file-seconds.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const QUARANTINE_FILE = "scripts/ci/realdb-quarantine.txt";
// The only place Vitest collects tests from (vitest.config.mts excludes e2e/).
const SEARCH_ROOT = "src";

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

/** What the shards run between them: every realdb file minus the quarantine. */
export function realdbFilesToRun(repoRoot = REPO_ROOT) {
  const elsewhere = new Set(readQuarantine(repoRoot));
  return findRealdbFiles(repoRoot).filter((file) => !elsewhere.has(file));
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
 * What a file with no measured time is dealt as (ALP-1461): a slow one, so it
 * leaves room in its shard. The census fails until the file has a time; until
 * then its branch's shards, and a log refresh that misses it, still deal safely.
 */
export const UNMEASURED_FILE_SECONDS = 60;

/**
 * All `total` shards of the list as `{ files, seconds }`: dealt by
 * `dealBySeconds` with each file at its measured seconds (ALP-1321), or at
 * `UNMEASURED_FILE_SECONDS` when it has none.
 * A pure function of the list, so every shard computes the same partition: the
 * shares are disjoint and together are the whole list, for any shard count. A
 * share may be empty when there are fewer files than shards;
 * `realdbFilesForShard` refuses that.
 */
export function dealRealdbShards(files, total, seconds = REALDB_FILE_SECONDS) {
  return dealBySeconds(files, total, (file) => seconds[file] ?? UNMEASURED_FILE_SECONDS);
}

/**
 * What one shard of the job runs. Throws on an empty share: `vitest run` with
 * no paths runs the whole unit suite, so a shard must never be handed none.
 */
export function realdbFilesForShard(shard, repoRoot = REPO_ROOT) {
  const files = realdbFilesToRun(repoRoot);
  const share = dealRealdbShards(files, shard.total)[shard.index - 1].files;
  if (share.length === 0) {
    throw new Error(`Realdb shard ${shard.index}/${shard.total} has no files (${files.length} to run in all)`);
  }
  return share;
}

export function realdbFilesForArgs(argv, repoRoot = REPO_ROOT) {
  if (argv.length === 0) return realdbFilesToRun(repoRoot);
  if (argv.length === 2 && argv[0] === "--shard") return realdbFilesForShard(parseRealdbShard(argv[1]), repoRoot);
  throw new Error(`Unexpected arguments: ${argv.join(" ")} (usage: realdb-files.mjs [--shard <i>/<n>])`);
}

if (isMainModule(import.meta.url)) {
  try {
    process.stdout.write(`${realdbFilesForArgs(process.argv.slice(2)).join("\n")}\n`);
  } catch (error) {
    console.error(`realdb-files.mjs: ${error.message}`);
    process.exitCode = 2;
  }
}
