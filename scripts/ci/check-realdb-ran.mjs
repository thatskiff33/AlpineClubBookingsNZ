#!/usr/bin/env node
// Fails a real-PostgreSQL CI job when a file it is responsible for did not
// really run (#4458): a `realdb-all` shard (#5670), or a job that runs a file
// of its own instead of a shard (`OWN_JOB_FILES`, ALP-1137).
//
// A realdb suite skips itself with `describe.skip` when its gate (an env var, a
// database URL) is unset, and Vitest reports that as a green file. Vitest also
// ignores a path that matches nothing, so a listed file can drop out of the run
// without a failure. Either way the job would read green and prove nothing, so
// the run's JSON report is measured against the file list: every listed file
// must be in the report, have at least one passing test, and have no skipped,
// pending or todo test.
//
// Usage: node scripts/ci/check-realdb-ran.mjs <vitest-json-report> [--shard <i>/<n> | --job <job id>]
//   (the file list is `scripts/ci/realdb-files.mjs` with the same arguments,
//   the one the job ran; a job checked against another list fails on the files
//   its run never collected)

import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { realdbFilesForArgs } from "./realdb-files.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * One line per listed file that did not really run: absent from the report,
 * zero passing tests, or any test that did not run. Empty means all ran.
 * @param {{ testResults?: Array<{ name: string, assertionResults?: Array<{ status: string }> }> }} report
 * @param {string[]} files repo-relative paths with `/` separators
 */
export function unexercisedRealdbFiles(report, files, repoRoot = REPO_ROOT) {
  const byFile = new Map(
    (report.testResults ?? []).map((result) => [
      relative(repoRoot, result.name).split(sep).join("/"),
      result.assertionResults ?? [],
    ]),
  );
  const problems = [];
  for (const file of files) {
    const tests = byFile.get(file);
    if (tests === undefined) {
      problems.push(`${file}: not in the Vitest report (the run never collected it)`);
      continue;
    }
    const count = (status) => tests.filter((test) => test.status === status).length;
    const notRun = tests.length - count("passed") - count("failed");
    if (count("passed") === 0) {
      problems.push(`${file}: no test passed (${tests.length} reported, ${notRun} not run)`);
    } else if (notRun > 0) {
      problems.push(`${file}: ${notRun} of ${tests.length} tests did not run (skipped or todo)`);
    }
  }
  return problems;
}

function main(reportPath, listArgs) {
  if (!reportPath || reportPath.startsWith("--")) {
    console.error("usage: node scripts/ci/check-realdb-ran.mjs <vitest-json-report> [--shard <i>/<n> | --job <job id>]");
    return 2;
  }
  let files;
  try {
    files = realdbFilesForArgs(listArgs);
  } catch (error) {
    console.error(`check-realdb-ran.mjs: ${error.message}`);
    return 2;
  }
  const scope = listArgs.length > 0 ? ` (${listArgs.join(" ")})` : "";
  const problems = unexercisedRealdbFiles(JSON.parse(readFileSync(reportPath, "utf8")), files);
  if (problems.length > 0) {
    // An own-job file cannot simply be quarantined: the census refuses a file in both places.
    const otherwise =
      listArgs[0] === "--job"
        ? "No shard runs this file, so fix it here. Do not add it to scripts/ci/realdb-quarantine.txt while OWN_JOB_FILES (scripts/ci/realdb-files.mjs) names it. If a suite it imports is what skipped, that suite can be quarantined with its issue once its import is removed"
        : "Or quarantine it in scripts/ci/realdb-quarantine.txt with its issue";
    console.error(
      `${problems.length} of ${files.length} real-PostgreSQL files${scope} did not really run. A suite that skips itself reads as green and proves nothing; wire what it needs in the job that ran it (.github/workflows/ci.yml). ${otherwise}.`,
    );
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(`All ${files.length} real-PostgreSQL files${scope} ran: each has passing tests and none skipped.`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv[2], process.argv.slice(3));
}
