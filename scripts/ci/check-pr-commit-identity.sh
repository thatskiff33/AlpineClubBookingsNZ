#!/usr/bin/env bash
# Refuses a pull request that adds a commit whose author or committer email is
# not a GitHub noreply address (ALP-1007).
#
# WHY. This repository is public. Every commit publishes its author and
# committer email, and history here is never rewritten (`AGENTS.md` "Safety"),
# so a commit merged under another address stays public for good. The rule
# applies to every contributor, not only agents: that is the lane's choice, not
# an owner decision. Sandboxes also pin a noreply identity and install
# `commit-identity-hook.sh` at setup, but a hook is a local aid anyone can
# switch off. This required check is the gate.
#
# THE RULE is `is_github_noreply_email` in `commit-identity-hook.sh`, asked
# through `--is-github-noreply`: one definition for the hook and this check
# (`INV-SSOT`). In short: `<anything>@users.noreply.github.com`, or exactly
# `noreply@github.com` (GitHub's own committer on web and API merges); the
# domain is case-insensitive. Both the author and the committer must pass.
#
# THE RANGE is every commit reachable from the head and not from the base: the
# same `base..head` rule `gitleaks-pr-range.sh` uses (its header has the
# reasoning), so merge commits and every parent path are included, and commits
# that arrived from the base through a merge of it are not. Two additions,
# each applied when its ref exists:
#
#   * whatever `refs/remotes/origin/<base ref>` reaches, so a re-run after the
#     base branch moved on does not count the base's newer commits (merged in
#     since) as this pull request's;
#   * whatever `refs/remotes/origin/<default branch>` reaches. A child of an
#     exception epic targets `epic/<n>-<slug>`; if it merges `main` directly,
#     main's commits (already public, thousands under other addresses) are not
#     in the epic branch and would otherwise count as added. When the default
#     branch is the base, this is the same exclusion. When its ref is absent,
#     the check notes it and the base exclusions alone decide: it never fails
#     for that, and never widens.
#
# NEVER THE WHOLE HISTORY. `gitleaks-pr-range.sh` falls back to the head's whole
# history when the range is unusable; that is safe for a secret scan and wrong
# here, because `main`'s history already holds thousands of commits under
# other addresses and would fail every pull request. So:
#
#   missing or malformed SHA          fail   the workflow wiring is broken
#   missing or malformed base ref     fail   the workflow wiring is broken
#   missing or malformed default      fail   the workflow wiring is broken
#   not a git repository              fail   nothing to read
#   shallow clone                     fail   the range would not be whole
#   head commit not present           fail   the commits to check are not here
#   base SHA and base ref both absent fail   which commits are added is unknown
#   base SHA absent, base ref present check  excluding what the ref reaches
#   default branch ref absent         check  note it; the base exclusions decide
#   zero commits added                pass   the head is already in the base
#
# The first four and the head check are `pr-range-preflight.sh`, shared with
# `gitleaks-pr-range.sh`.
#
# STATED LIMITS.
#   * The merge commit GitHub makes when a pull request is merged is not in the
#     pull request, so this check never sees it, and this step does not run on
#     a push. Whoever merges on GitHub needs "Keep my email addresses private"
#     on (GitHub > Settings > Emails), or that merge commit carries their own
#     address.
#   * A pull request runs its own copy of this script and of `ci.yml`, so a
#     change to either is caught by review, not by this check. A
#     `pull_request_target` workflow would close that gap, but was rejected: a
#     privileged trigger running on pull requests is a bigger risk than the gap.
#
# OUTPUT. For each failing commit: its short SHA, its subject (truncated, with
# anything shaped like an email address replaced) and which of author or
# committer failed. NEVER the address, its local part or its domain: this
# repository's Actions logs are public.
#
# Usage, as `ci.yml` calls it. The values come in through `env:`, never spliced
# into the program (the GitHub Actions script-injection class):
#
#   PR_BASE_SHA=<base sha> PR_HEAD_SHA=<head sha> PR_BASE_REF=<base branch> \
#   PR_DEFAULT_BRANCH=<default branch> bash scripts/ci/check-pr-commit-identity.sh
#
# `COMMIT_IDENTITY_REPO_ROOT` is the test seam: the repository to read. No
# workflow sets it.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${COMMIT_IDENTITY_REPO_ROOT:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"
RULE="${SCRIPT_DIR}/commit-identity-hook.sh"
# How many failing commits are listed before the rest are only counted.
MAX_LISTED=50
SUBJECT_WIDTH=72

fail() {
  echo "::error::Cannot check the commit identities of this pull request: $*. This required check never passes on a check of nothing, so it fails here instead." >&2
  exit 1
}

# `--no-replace-objects`: a `refs/replace/*` entry must not swap in another
# commit's author or committer for the one the pull request really holds.
repo_git() { git --no-replace-objects -C "${REPO_ROOT}" "$@"; }

# 1. The SHAs, the repository and the head (shared with gitleaks-pr-range.sh).
# shellcheck source=scripts/ci/pr-range-preflight.sh
source "${SCRIPT_DIR}/pr-range-preflight.sh"
pr_range_preflight "${REPO_ROOT}"

# 2. The base branch's name and the repository's default branch's name. The
#    workflow always passes both; a missing or malformed one is broken wiring,
#    not a reason to read less.
require_branch_name() {
  if [ -z "$2" ] || ! git check-ref-format "refs/heads/$2"; then
    fail "$1 is '$2', not a branch name"
  fi
}
base_ref="${PR_BASE_REF:-}"
require_branch_name PR_BASE_REF "${base_ref}"
default_branch="${PR_DEFAULT_BRANCH:-}"
require_branch_name PR_DEFAULT_BRANCH "${default_branch}"

# 3. What to exclude: the base commit and the base branch's remote ref, each
#    when present. Neither present means the base cannot be resolved at all.
exclude=()
excluded_names=()
if repo_git cat-file -e "${PR_BASE_SHA}^{commit}" 2>/dev/null; then
  exclude+=("^${PR_BASE_SHA}")
  excluded_names+=("the base commit ${PR_BASE_SHA:0:12}")
fi
remote_ref="refs/remotes/origin/${base_ref}"
if remote_sha="$(repo_git rev-parse --verify --quiet "${remote_ref}^{commit}")"; then
  exclude+=("^${remote_sha}")
  excluded_names+=("${remote_ref}")
fi
case "${#exclude[@]}" in
  0) fail "neither the base commit ${PR_BASE_SHA} nor ${remote_ref} is in the checkout, so which commits this pull request adds cannot be worked out" ;;
  1) echo "Note: of the base commit ${PR_BASE_SHA:0:12} and ${remote_ref}, only ${excluded_names[0]} is in the checkout; excluding what it reaches." ;;
esac

# 3b. The default branch, after the base has decided whether the range can be
#     worked out at all: it only ever narrows the range, never rescues it.
if [ "${default_branch}" != "${base_ref}" ]; then
  default_ref="refs/remotes/origin/${default_branch}"
  if default_sha="$(repo_git rev-parse --verify --quiet "${default_ref}^{commit}")"; then
    exclude+=("^${default_sha}")
    excluded_names+=("${default_ref}")
  else
    echo "Note: ${default_ref} (the default branch) is not in the checkout; the base exclusions alone decide."
  fi
fi

range_text="reachable from ${PR_HEAD_SHA:0:12} and not from ${excluded_names[0]}"
for name in "${excluded_names[@]:1}"; do
  range_text="${range_text} or ${name}"
done

# 4. The commits, five lines each: SHA, author email, committer email, subject
#    and a fixed END line. None of the first four can hold a newline, but any of
#    them can be EMPTY, and `$(...)` strips trailing newlines: without the END
#    line, a last commit with an empty subject would lose its fourth line and
#    never be read. Every record must end in END, and the number of records
#    must equal `rev-list --count` over the same range; anything else fails
#    closed. Raw `%ae`/`%ce`, never the mailmapped forms: the check is about
#    what the commit itself publishes.
RECORD_END="END-OF-COMMIT-RECORD"
if ! listing="$(repo_git rev-list --no-commit-header --format="%H%n%ae%n%ce%n%s%n${RECORD_END}" "${PR_HEAD_SHA}" "${exclude[@]}")"; then
  fail "git could not list the commits reachable from ${PR_HEAD_SHA} and not from the base"
fi
if ! expected="$(repo_git rev-list --count "${PR_HEAD_SHA}" "${exclude[@]}")"; then
  fail "git could not count the commits reachable from ${PR_HEAD_SHA} and not from the base"
fi

# 0 yes, 1 no; anything else (the rule file missing, a usage error) fails closed.
is_noreply() {
  local status=0
  sh "${RULE}" --is-github-noreply "$1" || status=$?
  case "${status}" in
    0) return 0 ;;
    1) return 1 ;;
    *) fail "the noreply rule in ${RULE} did not answer (exit ${status})" ;;
  esac
}

# A subject is printed, but never an address that happens to be in it, and
# never a control character that could start a workflow command.
safe_subject() {
  local subject
  subject="$(printf '%s' "$1" | tr -d '\000-\037\177' | sed -E 's/[^[:space:]]*@[^[:space:]]*/[address hidden]/g')"
  if [ "${#subject}" -gt "${SUBJECT_WIDTH}" ]; then
    subject="${subject:0:$((SUBJECT_WIDTH - 3))}..."
  fi
  printf '%s' "${subject}"
}

total=0
failed=0
listed=()
if [ -n "${listing}" ]; then
  while IFS= read -r sha; do
    if ! { IFS= read -r author && IFS= read -r committer && IFS= read -r subject && IFS= read -r end; } ||
      [ "${end}" != "${RECORD_END}" ] || ! [[ "${sha}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      fail "git's commit list did not parse as five-line records (after ${total} commits)"
    fi
    total=$((total + 1))
    which=()
    is_noreply "${author}" || which+=("author")
    is_noreply "${committer}" || which+=("committer")
    if [ "${#which[@]}" -gt 0 ]; then
      failed=$((failed + 1))
      if [ "${failed}" -le "${MAX_LISTED}" ]; then
        if [ "${#which[@]}" -eq 2 ]; then
          parts="author and committer"
        else
          parts="${which[0]}"
        fi
        listed+=("  - ${sha:0:12} \"$(safe_subject "${subject}")\": ${parts} email is not a GitHub noreply address")
      fi
    fi
  done <<< "${listing}"
fi

if [ "${total}" -ne "${expected}" ]; then
  fail "read ${total} commits but git counts ${expected} in the same range"
fi

if [ "${total}" -eq 0 ]; then
  echo "This pull request adds no commits: its head is already in the base (${range_text}). Nothing to check."
  exit 0
fi

if [ "${failed}" -eq 0 ]; then
  echo "All ${total} commits this pull request adds (${range_text}) have a GitHub noreply author and committer email."
  exit 0
fi

echo "::error::${failed} of the ${total} commits this pull request adds have an author or committer email that is not a GitHub noreply address. This repository is public: every commit publishes both emails."
printf '%s\n' "${listed[@]}"
if [ "${failed}" -gt "${MAX_LISTED}" ]; then
  echo "  ... and $((failed - MAX_LISTED)) more."
fi
echo
echo "How to fix it:"
# The shared lines come from the hook, so the two never drift apart (`INV-SSOT`).
if ! remedy="$(sh "${RULE}" --remedy)"; then
  fail "the remedy text in ${RULE} could not be printed"
fi
printf '%s\n' "${remedy}"
cat << 'EOF'

Then:
  * Commits NOT yet pushed: make them again under that address. For the last
    commit: git commit --amend --reset-author --no-edit
  * A branch ALREADY pushed is never rewritten here (AGENTS.md "Safety"): no
    force-push. Build the change again on a fresh branch from the base, under
    the noreply address, and open a new pull request from it.
Commits made on GitHub's website (its "Update branch" button, say) use the
email your GitHub account commits with: see GitHub > Settings > Emails.
CONTRIBUTING.md "Commit under your GitHub noreply address" has the detail.
EOF
exit 1
