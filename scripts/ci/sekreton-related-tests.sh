#!/usr/bin/env bash
# Sekreton's related-tests job (ALP-1029): the unit tests that import a file
# this change touches, run before the change reaches diff review. PR CI runs
# the full suite either way; this catches a change whose own tests were never
# run against the files it edited (#5924).
#
# The changed files are `origin/main...HEAD`, deleted files left out, so run
# `sekreton-prepare-base.sh` first. A change with no changed file runs
# nothing: `vitest related` with no file would run the whole suite.
#
# A file nearly everything imports relates to more tests than fit in Sekreton's
# 30-minute job limit (ALP-1073). Over MAX_FILES test files, only those that
# changed or import a changed file directly run (`directly-related-tests.mjs`),
# and the output says how many are left to PR CI. The limit is sized on the
# slowest sandbox measured, 24 Dec 2026, two workers: 1,573 files took 1,958 s
# there, over the job limit, and 798 s on a faster one. At the slower rate, up to
# 1.3 s a file plus two minutes to generate and list, 1,000 files take about 24
# minutes. Of the last 80 merged pull requests, 18 relate to more than 1,000
# files. The narrowed list has no limit of its own: the most-imported file had
# 628 direct test importers, about 16 minutes at that rate.
#
# The memory rule: it skips below 7 GiB, and gives each Node process a heap ceiling of
# the runner's memory less 3 GiB, unless the caller already chose a heap size
# (a chosen size does not lift the floor). Measured 20 Dec 2026 on an 8 GiB
# sandbox: `src/lib/__tests__/typecheck-project-coverage.test.ts` builds the
# whole app's TypeScript program in one worker, ran out of heap under 3328 MiB
# (half of the memory less 1.5 GiB, the first sizing tried) and passed under
# 4096 MiB, about 3.7 GiB of process memory. No other suite builds a program.
# The 3 GiB left over is the typecheck job's 1.5 GiB for everything else plus
# 1.5 GiB for the second worker and vitest's own process. The ceiling is not a
# reservation: the other suites stay far below it. Usable memory comes from
# `sekreton-runner-memory.sh`, shared with the typecheck job.
#
# The inert environment the suites need merely to import their modules is
# `INERT_TEST_ENV` in `run-fast-censuses.mjs`, read from there (INV-SSOT); a
# variable already set wins. Run from the checkout root.
set -euo pipefail

MIN_GIB=7
MIN_KB=$((MIN_GIB * 1024 * 1024))
WORKERS=2
MAX_FILES=1000
# shellcheck source=scripts/ci/sekreton-runner-memory.sh
source "$(dirname "${BASH_SOURCE[0]}")/sekreton-runner-memory.sh"

if [ "$mem_kb" -lt "$MIN_KB" ]; then
  echo "SKIPPED related-tests: this runner has $((mem_kb / 1024)) MiB, under the $MIN_GIB GiB two test workers need. PR CI runs the full suite."
  exit 0
fi

# Through a variable, not a process substitution, so a failed diff stops the
# job instead of reading as a change with no files. Bash drops the NUL bytes
# from the variable, so the list is newline-separated here, and a path holding
# a newline is not supported.
changed_list=$(git -c core.quotePath=false diff --name-only --diff-filter=d origin/main...HEAD)
changed=()
if [ -n "$changed_list" ]; then mapfile -t changed <<< "$changed_list"; fi
if [ "${#changed[@]}" -eq 0 ]; then
  echo "SKIPPED related-tests: no changed files remain after excluding deletions against origin/main."
  exit 0
fi

heap_mb=$(( mem_kb / 1024 - 3072 ))
case " ${NODE_OPTIONS:-} " in
  *" --max-old-space-size="* | *" --max_old_space_size="*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$heap_mb" ;;
esac

# The module's path goes in an environment variable, not an argument: as
# argv[1] it would read as the main module and run every census.
inert_env=$(FAST_CENSUSES_MODULE="$(dirname "${BASH_SOURCE[0]}")/run-fast-censuses.mjs" node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const { INERT_TEST_ENV } = await import(pathToFileURL(process.env.FAST_CENSUSES_MODULE).href);
  for (const [key, value] of Object.entries(INERT_TEST_ENV)) {
    if (process.env[key] === undefined) console.log(`${key}=${value}`);
  }
')
while IFS= read -r assignment; do
  if [ -n "$assignment" ]; then export "${assignment?}"; fi
done <<< "$inert_env"

echo "Finding the tests related to ${#changed[@]} changed file(s)."
started=$SECONDS
pnpm run db:generate

# The status is checked before the names are counted: a list that failed part
# way would otherwise read as a small change. Every name the narrowed run gets
# comes from this list, never from the diff, so it never names a deleted test or
# a rename's old path.
if ! related_list=$(pnpm exec vitest list --filesOnly --changed origin/main); then
  echo "FAILED related-tests: Vitest could not list the related test files, so none were run."
  exit 1
fi
related_count=0
if [ -n "$related_list" ]; then related_count=$(wc -l <<< "$related_list"); fi

status=0
if [ "$related_count" -le "$MAX_FILES" ]; then
  echo "Running the $related_count test files related to this change with $WORKERS workers."
  pnpm run test:related "${changed[@]}" --passWithNoTests --maxWorkers=$WORKERS 2>&1 |
    awk '{ print; fflush() } /No (affected )?test files found/ { print "SKIPPED related-tests: no related tests were found." }' || status=$?
else
  if ! direct_list=$(node "$(dirname "${BASH_SOURCE[0]}")/directly-related-tests.mjs" "${changed[@]}" <<< "$related_list"); then
    echo "FAILED related-tests: could not pick out the directly related test files, so none were run."
    exit 1
  fi
  over_limit="$related_count test files relate to this change, over the limit of $MAX_FILES"
  if [ -z "$direct_list" ]; then
    echo "SKIPPED related-tests: $over_limit, and none of them changed or imports a changed file directly. All $related_count are left to PR CI, which runs the full suite."
    exit 0
  fi
  mapfile -t direct <<< "$direct_list"
  narrowed="the ${#direct[@]} that changed or import a changed file directly; the other $((related_count - ${#direct[@]})) are left to PR CI, which runs the full suite."
  echo "NARROWED related-tests: $over_limit. Running $narrowed"
  VITEST_MAX_WORKERS=$WORKERS pnpm run test:named "${direct[@]}" || status=$?
  outcome=Ran
  if [ "$status" -ne 0 ]; then outcome="Failed (exit $status) running"; fi
  echo "NARROWED related-tests: $over_limit. $outcome $narrowed"
fi
echo "Related tests took $((SECONDS - started)) s."
exit "$status"
