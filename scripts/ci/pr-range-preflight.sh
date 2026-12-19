# shellcheck shell=bash
# Sourced, never run. The checks a pull request's commit range must pass before
# any script trusts it (#5673, ALP-1007).
#
# Two required gates in the `Secret scan (gitleaks)` job read "the commits a
# pull request adds": `gitleaks-pr-range.sh` scans their patches, and
# `check-pr-commit-identity.sh` checks their author and committer emails. Both
# take the range from the same two SHAs, and both must refuse the same broken
# inputs rather than guess. This file is the one definition of those refusals,
# so the two gates cannot drift apart on what counts as a usable range.
#
# What each script does AFTER these checks differs on purpose, and lives in the
# script: `gitleaks-pr-range.sh` falls back to the head's whole history when the
# base is missing, unrelated or the range is empty, which is safe for a scan;
# `check-pr-commit-identity.sh` never does, because `main`'s history already
# holds commits under other addresses. Their headers have the reasons.
#
# The caller defines, before calling `pr_range_preflight`:
#   fail <reason>    print why and exit non-zero; it must not return
#   repo_git <args>  git in the repository the range is read from
# and passes that repository's path, used only in a message. The two SHAs come
# in as `PR_BASE_SHA` and `PR_HEAD_SHA`, through the workflow step's `env:`.

pr_range_preflight() {
  local repo_root="$1" name value shallow

  # 1. The inputs. A SHA is the only thing either value may be; anything else
  #    (an empty value on a non-pull-request event, a branch name) means the
  #    caller's wiring is wrong, and guessing a range from it would be worse.
  for name in PR_BASE_SHA PR_HEAD_SHA; do
    value="${!name:-}"
    if ! [[ "${value}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      fail "${name} is '${value}', not a full commit SHA"
    fi
  done

  # 2. The repository. A shallow clone fails: the walk would stop at the shallow
  #    boundary and treat that commit as a root, so no range read from it is
  #    what it claims. `ci.yml` checks out with `fetch-depth: 0` for this reason.
  if ! shallow="$(repo_git rev-parse --is-shallow-repository 2>/dev/null)"; then
    fail "'${repo_root}' is not a git repository"
  fi
  if [ "${shallow}" != "false" ]; then
    fail "the checkout is shallow, so the commit history is incomplete (check out with fetch-depth: 0)"
  fi

  # 3. The head. Without it there is nothing to read.
  if ! repo_git cat-file -e "${PR_HEAD_SHA}^{commit}" 2>/dev/null; then
    fail "the head commit ${PR_HEAD_SHA} is not in the checkout"
  fi
}
