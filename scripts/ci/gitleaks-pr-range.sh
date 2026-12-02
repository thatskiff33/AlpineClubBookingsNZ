#!/usr/bin/env bash
# Works out which commits a pull request ADDS, and scans exactly those (#5673).
#
# WHY THIS FILE EXISTS. Until #5673 the required `Secret scan (gitleaks)` gate
# scanned the whole history of `main` on every pull request as well as the
# pull request's own commits. The history of `main` is the same for every pull
# request and is scanned on every push to `main` (and weekly, with every other
# branch, by `gitleaks-scheduled.yml`), so on a pull request that step was 6.7
# of the job's 7.6 minutes spent re-reading commits that cannot change. The
# pull request step is now the only git scan a pull request runs, which makes
# its RANGE the whole of what the gate reads from history. A range that is
# wrong, empty or unresolvable must therefore never read as a clean scan. This
# script is where that decision lives, so it can be tested; the workflow step
# only calls it.
#
# THE RANGE is `${PR_BASE_SHA}..${PR_HEAD_SHA}`, scanned with
# `--diff-merges=first-parent`, which `gitleaks-scan.sh` adds to every git scan:
#
#   * `base..head` is every commit reachable from the head and not from the base
#     branch's tip. That is every commit the pull request adds, on EVERY parent
#     path, not only the first-parent line: a commit that adds a secret and a
#     later one that removes it are both walked, and each patch is scanned on
#     its own, so the removal does not hide the addition. Commits that arrived
#     from `main` through a merge are reachable from the base and are skipped,
#     which is the point. `PR_BASE_SHA` is the base branch's TIP, not the fork
#     point, so it is usually NOT an ancestor of the head (the branch is behind
#     `main`); that is normal and `base..head` handles it.
#   * `--diff-merges=first-parent` makes `git log -p` emit a patch for each
#     merge commit, against its first parent. Without it a merge commit has no
#     patch, gitleaks skips it, and a secret written while resolving a conflict
#     exists nowhere it looks (#2686; `ci.yml` has the measurement). It changes
#     only what a merge commit's patch shows, never which commits are walked.
#
# FAIL CLOSED. Each way the range can be unusable either fails with a message
# that says why, or falls back to scanning the head's whole history, which is
# a superset of the range. It never passes having scanned nothing:
#
#   missing or malformed SHA      fail   the workflow wiring is broken
#   not a git repository          fail   nothing to scan
#   shallow clone                 fail   neither the range nor a fallback is whole
#   head commit not present       fail   the commits to scan are not here
#   base commit not present       full   e.g. the base branch was force-pushed
#   no common ancestor            full   `base..head` would be all of it anyway
#   range holds zero commits      full   e.g. the head is already in the base
#
# After that, `gitleaks-scan.sh` refuses a scan that walked zero commits or
# logged a git error, so a range that git rejects at scan time still fails.
#
# STATED LIMIT: a changed base. Changing only a pull request's base branch (a
# child of an `epic/**` branch retargeted at `main`, say) starts no new run,
# and a plain re-run reuses the old event's base and head, so the last result
# covers the OLD base's range. Before #5673 the history step read the base
# branch's whole history on every run, which hid this. Such a pull request
# needs a fresh run before it merges: a new push, or close and reopen
# (`SECURITY.md` and `docs/agents/EPIC_PLAYBOOK.md` say so). Whatever slips
# through is still caught afterwards, by the push run on `main`, which scans
# its whole history, and by the weekly sweep of every branch.
#
# Usage, as `ci.yml` calls it. The SHAs come in through `env:`, never spliced
# into the program (the GitHub Actions script-injection class):
#
#   PR_BASE_SHA=<base sha> PR_HEAD_SHA=<head sha> \
#     bash scripts/ci/gitleaks-pr-range.sh
#
# `GITLEAKS_SCAN_ROOT` is `gitleaks-scan.sh`'s self-test seam. Read here, and
# passed on to that script once resolved, so the range is worked out in the
# repository the scan mounts. No workflow sets it.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${GITLEAKS_SCAN_ROOT:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"
DEFAULT_LABEL="this pull request's own commits"
LABEL="${GITLEAKS_SCAN_LABEL:-${DEFAULT_LABEL}}"

fail() {
  echo "::error::Cannot scan ${LABEL}: $*. The required secret gate never passes on a scan of nothing, so it fails here instead." >&2
  exit 1
}

repo_git() { git -C "${REPO_ROOT}" "$@"; }

# 1. The inputs. A SHA is the only thing either value may be; anything else
#    (an empty value on a non-pull-request event, a branch name) means the
#    caller's wiring is wrong, and guessing a range from it would be worse.
for name in PR_BASE_SHA PR_HEAD_SHA; do
  value="${!name:-}"
  if ! [[ "${value}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    fail "${name} is '${value}', not a full commit SHA"
  fi
done

# 2. The repository. A shallow clone fails rather than falling back: the walk
#    would stop at the shallow boundary and treat that commit as a root, so
#    neither the range nor the whole history would be what it claims.
#    `ci.yml` checks out with `fetch-depth: 0` for this reason.
if ! shallow="$(repo_git rev-parse --is-shallow-repository 2>/dev/null)"; then
  fail "'${REPO_ROOT}' is not a git repository"
fi
if [ "${shallow}" != "false" ]; then
  fail "the checkout is shallow, so the commit history is incomplete (check out with fetch-depth: 0)"
fi

# 3. The head. Without it there is nothing to scan and nothing to fall back to.
if ! repo_git cat-file -e "${PR_HEAD_SHA}^{commit}" 2>/dev/null; then
  fail "the head commit ${PR_HEAD_SHA} is not in the checkout"
fi

# 4. The base, and what the range holds. Each problem here has a safe answer
#    that still scans: the head's whole history, which contains every commit
#    the pull request could have added.
fallback=""
if ! repo_git cat-file -e "${PR_BASE_SHA}^{commit}" 2>/dev/null; then
  fallback="the base commit ${PR_BASE_SHA} is not in the checkout (was the base branch force-pushed?)"
elif ! repo_git merge-base "${PR_BASE_SHA}" "${PR_HEAD_SHA}" >/dev/null 2>&1; then
  fallback="the base ${PR_BASE_SHA} and the head ${PR_HEAD_SHA} share no history"
else
  if ! count="$(repo_git rev-list --count "${PR_BASE_SHA}..${PR_HEAD_SHA}")"; then
    fail "git could not count the commits in ${PR_BASE_SHA}..${PR_HEAD_SHA}"
  fi
  if [ "${count}" -eq 0 ]; then
    fallback="the range ${PR_BASE_SHA}..${PR_HEAD_SHA} holds no commits"
  fi
fi

if [ -n "${fallback}" ]; then
  if ! count="$(repo_git rev-list --count "${PR_HEAD_SHA}")" || [ "${count}" -eq 0 ]; then
    fail "${fallback}, and the head's own history could not be counted either"
  fi
  echo "::warning::${fallback}. Scanning the head's whole history (${count} commits) instead of the pull request's range, so nothing it adds goes unscanned."
  export GITLEAKS_LOG_OPTS="${PR_HEAD_SHA}"
  export GITLEAKS_SCAN_LABEL="the whole history of ${PR_HEAD_SHA} (fallback for ${LABEL})"
else
  echo "Scanning ${LABEL}: ${PR_BASE_SHA}..${PR_HEAD_SHA}, ${count} commits."
  export GITLEAKS_LOG_OPTS="${PR_BASE_SHA}..${PR_HEAD_SHA}"
  export GITLEAKS_SCAN_LABEL="${LABEL}"
fi

# The one invocation of the scanner (#2852, `INV-SSOT`), handed the root this
# script resolved so the scan reads the repository the range was worked out in.
# `exec` so its exit status, and its zero-commit and truncation refusals, are
# this script's.
export GITLEAKS_SCAN_ROOT="${REPO_ROOT}"
exec bash "${SCRIPT_DIR}/gitleaks-scan.sh" git
