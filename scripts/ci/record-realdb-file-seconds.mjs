#!/usr/bin/env node
// Rewrite scripts/ci/realdb-file-seconds.mjs from CI runs' logs, so the
// real-PostgreSQL shards stay level as suites are added and grow (ALP-1461):
//
//   gh run view <run-id> --repo thatskiff33/AlpineClubBookingsNZ --log > run-1.log
//   node scripts/ci/record-realdb-file-seconds.mjs "CI runs <ids>, <date>" run-1.log run-2.log
//
// Give it several recent runs, main's included: one runner can be much slower
// than another, so each file's time is its mean over the logs that finished it.
//
// A shard's files take turns on one database, so the time Vitest prints for a
// file includes its wait. A file is charged the time since the file before it
// finished (`secondsByGap`), and the first one the time since the step started.
// A cancelled shard's finished files count; a file that failed does not. A file
// no log finished keeps the time it had, and the script names it; one with no
// time at all fails the census until you add it by hand.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { isMainModule } from "../lib/is-main-module.mjs";
import { REALDB_FILE_SECONDS } from "./realdb-file-seconds.mjs";
import { realdbFilesToRun } from "./realdb-files.mjs";
import { renderSecondsEntries, secondsByGap } from "./seconds-by-gap.mjs";

const SECONDS_FILE = path.join(import.meta.dirname, "realdb-file-seconds.mjs");
// `<job>\t<step>\t<ISO timestamp> <line>`. Only the shards' own job counts: the
// data-migration jobs run a few of the same files on a database to themselves.
const LOG_LINE = /^(Real-PostgreSQL suites \([^\t]*\))\t[^\t]*\t\uFEFF?(\S+) (.*)$/;
// What the step echoes before Vitest starts (ci.yml), and Vitest's line for a finished file.
const STEP_START = /^Running \d+ real-PostgreSQL files /;
const FILE_END = /^\s*(\S) (src\/\S+) \(\d+ tests?\b.*\)/;

/** Seconds per file in one run, from `gh run view --log` text. */
export function realdbSecondsFromLog(text) {
  const entries = text.split("\n").flatMap((raw) => {
    const match = LOG_LINE.exec(stripVTControlCharacters(raw.trimEnd()));
    if (!match) return [];
    const [, job, stamp, line] = match;
    const at = Date.parse(stamp);
    if (STEP_START.test(line)) return [{ job, at }];
    const end = FILE_END.exec(line);
    return end ? [{ job, at, file: end[1] === "✓" ? end[2] : undefined }] : [];
  });
  return secondsByGap(entries);
}

/**
 * Each listed file's mean over the runs that timed it, in whole seconds and at
 * least 1, else its `current` time (and it is in `kept`); `untimed` has neither.
 */
export function meanRealdbSeconds(runs, listed, current = {}) {
  const seconds = {};
  const kept = [];
  const untimed = [];
  for (const file of listed) {
    const times = runs.flatMap((run) => run[file] ?? []);
    if (times.length === 0 && current[file] === undefined) untimed.push(file);
    else if (times.length === 0) {
      seconds[file] = current[file];
      kept.push(file);
    } else seconds[file] = Math.max(1, Math.round(times.reduce((sum, time) => sum + time, 0) / times.length));
  }
  return { seconds, kept, untimed };
}

export function renderRealdbSecondsModule(seconds, source) {
  return [
    "// Measured seconds per real-PostgreSQL file, which scripts/ci/realdb-files.mjs",
    "// uses to balance the shards. scripts/ci/record-realdb-file-seconds.mjs writes it",
    "// from CI logs. By hand, only add a new file's own seconds, or rename or drop an",
    "// entry with its file; the census (realdb-ci-coverage-census.test.ts) says which.",
    `// Source: ${source}.`,
    "export const REALDB_FILE_SECONDS = {",
    ...renderSecondsEntries(seconds),
    "};",
    "",
  ].join("\n");
}

if (isMainModule(import.meta.url)) {
  const [source, ...logs] = process.argv.slice(2);
  if (logs.length === 0) {
    console.error('Usage: node scripts/ci/record-realdb-file-seconds.mjs "<source note>" <gh-run-log-file> [more logs]');
    process.exit(1);
  }
  const runs = logs.map((log) => realdbSecondsFromLog(readFileSync(log, "utf8")));
  const empty = logs.filter((_, i) => Object.keys(runs[i]).length === 0);
  if (empty.length > 0) {
    console.error(`No finished real-PostgreSQL files found in ${empty.join(", ")}.`);
    process.exit(1);
  }
  const { seconds, kept, untimed } = meanRealdbSeconds(runs, realdbFilesToRun(), REALDB_FILE_SECONDS);
  writeFileSync(SECONDS_FILE, renderRealdbSecondsModule(seconds, source));
  console.log(`Wrote ${Object.keys(seconds).length} file times to ${path.relative(process.cwd(), SECONDS_FILE)}.`);
  if (kept.length > 0) console.log(`Finished in no log, so the time it had is kept (was its shard cancelled?):\n  ${kept.join("\n  ")}`);
  if (untimed.length > 0) console.log(`No time yet, so the census fails until you add one:\n  ${untimed.join("\n  ")}`);
}
