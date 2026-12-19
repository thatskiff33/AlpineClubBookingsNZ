#!/bin/sh
# Refuses a commit whose author or committer email is not a GitHub noreply
# address (ALP-1007).
#
# WHY. This repository is public, and every commit publishes its author and
# committer email with it, permanently: history here is never rewritten
# (`AGENTS.md` "Safety"). A commit made under any other address puts that
# address on the public record. Requiring a noreply address of every
# contributor, not only of agents, is the lane's choice, not an owner decision.
#
# WHERE IT RUNS. `.sekreton/config.toml` `[setup]` COPIES this file into the
# repository's hooks directory as `pre-commit`, `pre-merge-commit` and
# `prepare-commit-msg`. A copy, not a call into the checked-out tree, so it
# keeps running after a later checkout of a branch that lacks this file;
# setup skips the install, loudly, if its own tree lacks it. Any contributor
# may install it the same way (CONTRIBUTING.md has the commands). It sits beside
# the `commit-msg` hook setup writes (which strips Cursor's trailer) and does
# not touch it. Which of the three git runs (the first three rows measured in
# git 2.47, the sandbox image's; the last in git 2.56):
#
#   git commit                       pre-commit, prepare-commit-msg
#   git merge (a merge commit)       pre-merge-commit, prepare-commit-msg
#   cherry-pick, revert, rebase      prepare-commit-msg
#   commit or merge --no-verify      prepare-commit-msg only
#
# so every ordinary way a commit is made passes through at least one copy. A
# hook is a local aid, not a gate: anyone can switch hooks off (for example
# with `core.hooksPath`). The gate is the required CI check below.
#
# WHAT IT CHECKS. The author and the committer email exactly as git will write
# them, read with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`,
# which see `--author=`, `GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_EMAIL` as well as
# every config scope. An identity git cannot work out is refused, with the
# reason. The message never prints the address: sandbox logs can be public.
#
# STATED LIMIT: a cherry-pick (or rebase) keeps the picked commit's ORIGINAL
# author, and the hook cannot see it: `git var` reports the configured author
# there. So a commit picked from someone else's work under another address
# passes this hook. The required CI check (`check-pr-commit-identity.sh`) reads
# the commits themselves and refuses it.
#
# THE RULE, `is_github_noreply_email` below, is the one definition of "a GitHub
# noreply address" in this repository. `check-pr-commit-identity.sh` asks it
# through `--is-github-noreply <email>` (exit 0 yes, 1 no, 2 usage), and
# `commit-identity-hook.test.ts` runs one table of cases through both.

# A GitHub noreply address: `<anything>@users.noreply.github.com` (GitHub's
# per-account address, `<id>+<login>@` or the older `<login>@`), or exactly
# `noreply@github.com` (GitHub's own committer on web and API merges). Only the
# domain is case-insensitive. The local part must be non-empty, without `@` or
# white space, so neither `x@users.noreply.github.com.example.invalid` nor
# `users.noreply.github.com@example.invalid` passes.
is_github_noreply_email() {
  case $1 in
    *@*) ;;
    *) return 1 ;;
  esac
  _cig_local=${1%@*}
  _cig_domain=$(printf '%s' "${1##*@}" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz')
  case $_cig_local in
    '' | *@* | *[[:space:]]*) return 1 ;;
  esac
  case $_cig_domain in
    users.noreply.github.com) return 0 ;;
    github.com) [ "$_cig_local" = noreply ] && return 0 ;;
  esac
  return 1
}

if [ "${1:-}" = "--is-github-noreply" ]; then
  if [ "$#" -ne 2 ]; then
    echo "usage: $0 --is-github-noreply <email>" >&2
    exit 2
  fi
  is_github_noreply_email "$2"
  exit $?
fi

refuse() {
  cat >&2 << EOF
commit-identity guard: refusing this commit. $1.

This repository is public: every commit's author and committer email is
published with it, and history here is never rewritten. Commit under your
GitHub noreply address (GitHub > Settings > Emails shows it; it ends in
@users.noreply.github.com):

  git config user.email '<id>+<login>@users.noreply.github.com'

If this repository has extensions.worktreeConfig on, use 'git config --worktree'
instead. To see which file and scope set user.email, without printing it:

  git config --show-origin --show-scope --name-only --get-regexp '^user\\.email\$'

The last line listed wins. GIT_AUTHOR_EMAIL and GIT_COMMITTER_EMAIL in the
environment override all of them. Then commit again; for a commit already made
and not yet pushed: git commit --amend --reset-author --no-edit
EOF
  exit 1
}

for _cig_role in author committer; do
  case $_cig_role in
    author) _cig_var=GIT_AUTHOR_IDENT ;;
    *) _cig_var=GIT_COMMITTER_IDENT ;;
  esac
  # stderr is dropped: git's own message can carry an auto-detected address.
  if ! _cig_ident=$(git var "$_cig_var" 2> /dev/null); then
    refuse "git cannot work out the commit's $_cig_role identity (is user.email set?)"
  fi
  case $_cig_ident in
    *'<'*'>'*) ;;
    *) refuse "git reported a $_cig_role identity with no email in it" ;;
  esac
  _cig_email=${_cig_ident##*<}
  _cig_email=${_cig_email%%>*}
  if ! is_github_noreply_email "$_cig_email"; then
    refuse "The $_cig_role email is not a GitHub noreply address"
  fi
done
exit 0
