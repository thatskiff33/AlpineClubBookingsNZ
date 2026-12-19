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
# repository's hooks directory as `prepare-commit-msg`, and only that. A copy,
# not a call into the checked-out tree, so it keeps running after a later
# checkout of a branch that lacks this file; setup skips the install, loudly,
# if its own tree lacks it. Any contributor may install it the same way
# (CONTRIBUTING.md has the commands). It sits beside the `commit-msg` hook
# setup writes (which strips Cursor's trailer) and does not touch it. Measured
# in git 2.56 (the cherry-pick, revert and rebase row also in git 2.47, the
# sandbox image's), `prepare-commit-msg` runs on every one of:
#
#   git commit -m, and with --no-verify
#   git merge --no-ff (a merge commit), and with --no-verify
#   cherry-pick, revert, rebase (its default merge backend)
#
# so a `pre-commit` or `pre-merge-commit` copy would add nothing.
#
# AN AID, AND THE CI CHECK ONLY REPORTS. Anyone can switch hooks off (for
# example with `core.hooksPath`). Since ALP-1019 the required CI check
# (`check-pr-commit-identity.sh`) warns about a commit under another address and
# no longer fails the pull request, so this hook is the only thing that stops
# such a commit being made. One exemption exists so the platform never loses
# work: when the identity is not noreply AND the message's first line is exactly
# `SEKRETON_WIP_SUBJECT` below, the subject Sekreton gives its own save of an
# agent's uncommitted changes, the commit goes through with a loud warning
# instead of being refused. How Sekreton makes that commit is not established;
# if it named its own identity, a refusal could lose the work. The exemption is
# the lane's choice, not an owner decision. The CI check still warns about such
# a commit; it does not fail the pull request.
#
# WHAT IT CHECKS. The author and the committer email exactly as git will write
# them, read with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`,
# which see `--author=`, `GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_EMAIL` as well as
# every config scope. An identity git cannot work out is refused, with the
# reason. The message never prints the address: sandbox logs can be public.
#
# STATED LIMITS, measured in git 2.56; the CI check reads the commits
# themselves and warns about each of these:
#   * a clean cherry-pick (or rebase) that git commits itself keeps the picked
#     commit's ORIGINAL author, and `git var` reports the configured one there,
#     so a commit picked from work under another address passes. With
#     `cherry-pick -e`, or a conflicted pick finished with `git commit`, the
#     hook does see the original author and refuses;
#   * `git am` runs only the applypatch hooks, and so does `git rebase --apply`,
#     which applies its commits with `git am` (measured: no run of this hook);
#     `git commit-tree` runs none.
#
# THE RULE, `is_github_noreply_email` below, is the one definition of "a GitHub
# noreply address" in this repository. `check-pr-commit-identity.sh` asks it
# through `--is-github-noreply <email>` (exit 0 yes, 1 no, 2 usage), and prints
# `--remedy`, the shared how-to-fix lines. `commit-identity-hook.test.ts` and
# `check-pr-commit-identity.test.ts` run one table of cases through both.

# The first line Sekreton gives its own commit of an agent's uncommitted work
# (see "AN AID, AND THE CI CHECK ONLY REPORTS"). Compared exactly: no prefix, no case folding.
SEKRETON_WIP_SUBJECT='WIP: uncommitted agent changes (Sekreton)'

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

# The how-to-fix lines the hook and the CI check both print (`INV-SSOT`).
print_remedy() {
  cat << 'EOF'
Commit under your GitHub noreply address (GitHub > Settings > Emails shows it;
it ends in @users.noreply.github.com):

  git config user.email '<id>+<login>@users.noreply.github.com'
EOF
}

if [ "${1:-}" = "--is-github-noreply" ]; then
  if [ "$#" -ne 2 ]; then
    echo "usage: $0 --is-github-noreply <email>" >&2
    exit 2
  fi
  is_github_noreply_email "$2"
  exit $?
fi

if [ "${1:-}" = "--remedy" ]; then
  print_remedy
  exit 0
fi

refuse() {
  {
    printf '%s\n\n' "commit-identity guard: refusing this commit. $1."
    echo "This repository is public: every commit's author and committer email is"
    echo "published with it, and history here is never rewritten."
    print_remedy
    cat << 'EOF'

If this repository has extensions.worktreeConfig on, use 'git config --worktree'
instead. To see which file and scope set user.email, without printing it:

  git config --show-origin --show-scope --name-only --get-regexp '^user\.email$'

The last line listed wins. GIT_AUTHOR_EMAIL and GIT_COMMITTER_EMAIL in the
environment override all of them. Then commit again; for a commit already made
and not yet pushed: git commit --amend --reset-author --no-edit
EOF
  } >&2
  exit 1
}

# The platform's own save of uncommitted work goes through, loudly (see the header).
# `$1` is the message file git passes `prepare-commit-msg`.
pass_platform_save_or_refuse() {
  if [ -n "${_cig_message_file:-}" ] && [ -f "$_cig_message_file" ] &&
    [ "$(sed -n 1p "$_cig_message_file")" = "$SEKRETON_WIP_SUBJECT" ]; then
    cat >&2 << EOF
commit-identity guard: WARNING. $1, but this commit is going through: it is the
platform's own save of uncommitted work ('$SEKRETON_WIP_SUBJECT'), and refusing
it could lose that work. The required CI check will warn about a pull request
that holds this commit, but does not fail it, so the branch need not be rebuilt
(it is never rewritten).
EOF
    exit 0
  fi
  refuse "$1"
}

_cig_message_file=${1:-}
for _cig_role in author committer; do
  case $_cig_role in
    author) _cig_var=GIT_AUTHOR_IDENT ;;
    *) _cig_var=GIT_COMMITTER_IDENT ;;
  esac
  # stderr is dropped: git's own message can carry an auto-detected address.
  if ! _cig_ident=$(git var "$_cig_var" 2> /dev/null); then
    pass_platform_save_or_refuse "git cannot work out the commit's $_cig_role identity (is user.email set?)"
  fi
  case $_cig_ident in
    *'<'*'>'*) ;;
    *) pass_platform_save_or_refuse "git reported a $_cig_role identity with no email in it" ;;
  esac
  _cig_email=${_cig_ident##*<}
  _cig_email=${_cig_email%%>*}
  if ! is_github_noreply_email "$_cig_email"; then
    pass_platform_save_or_refuse "The $_cig_role email is not a GitHub noreply address"
  fi
done
exit 0
