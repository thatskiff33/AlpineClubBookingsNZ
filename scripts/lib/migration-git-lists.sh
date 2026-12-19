# shellcheck shell=bash
#
# Which files are migrations, and which a change adds since a base: the shell
# copy of the rule (ALP-1000, INV-SSOT).
#
# SOURCED, NEVER RUN. It defines functions and nothing else, so sourcing it has no
# side effect. Its caller is scripts/check-migration-safety-coverage.sh, checks 4
# and 6 and --main-push.
#
# Its TypeScript twin is scripts/lib/migration-git-lists.ts, which the epic deploy
# rehearsal (scripts/rehearse-epic-deploy.ts) reads. There are two copies because
# neither side can call the other: this gate runs with no Node, before
# `pnpm install`, and the rehearsal runs on Windows lanes where `bash` is WSL and
# cannot open a git worktree. scripts/__tests__/migration-git-lists-parity.test.ts
# runs both on the same repositories and fails when they disagree, so a change to
# the rule here is a change to the twin in the same pull request.
#
# The functions read two variables the caller sets:
#   migrations_git_root  the work tree holding the migrations directory;
#   migrations_prefix    the migrations directory as git names it, with its
#                        trailing slash (`prisma/migrations/`), or empty when it
#                        is the top of the work tree.
#
# Requires bash (it uses `local` and PIPESTATUS).

# The folder names of the migrations among a list of repository paths.
# stdin = paths one a line, as git_migration_paths prints them, $1 = the
# migrations directory as git names it (empty when it is the top of the work
# tree). A folder counts only through its own migration.sql, so a rollback.sql
# or a stray file never reads as a migration. One definition for both lists taken
# from git: what the change adds, and what the base already holds. Sorted by
# byte (LC_ALL=C), whatever locale the caller runs in. That is this check's own
# order, not a claim about Prisma's: Prisma's CLI sorts folder names with a
# locale comparison, and the two agree wherever the 14-digit stamps differ.
#
# A path holding a control character (such as a tab, a carriage return, or the
# \001 git_migration_paths writes for a newline) FAILS the listing: awk says which
# path on stderr and this returns its non-zero status. Prisma names hold none,
# so such a path is a mistake or an attempt to hide a migration, and skipping it
# would report a change that adds one as adding nothing, which passes.
#
# Returns awk's status, or sort's, whatever the caller's pipefail setting, and
# prints nothing when either fails: every caller checks it.
migration_names_from_paths() {
  local names
  names="$(
    awk -v prefix="$1" '
      $0 == "" { next }
      /[\001-\037\177]/ {
        gsub(/[\001-\037\177]/, "?")
        printf "Migration list FAILED: a path under the migrations directory holds a control character (such as a tab, a carriage return or a newline; shown here as ?): %s\n", $0 > "/dev/stderr"
        exit 3
      }
      {
        rest = $0
        if (prefix != "") {
          if (index($0, prefix) != 1) { next }
          rest = substr($0, length(prefix) + 1)
        }
        slash = index(rest, "/")
        if (slash == 0) { next }
        if (substr(rest, slash + 1) != "migration.sql") { next }
        print substr(rest, 1, slash - 1)
      }
    '
  )" || return
  [ -z "$names" ] || printf '%s\n' "$names" | LC_ALL=C sort -u
}

# git, asked for a list of paths under the migrations directory: the one way
# this script asks, so each list is narrowed and spelled the same way. $1 is the
# git command (diff, ls-tree or ls-files), the rest its arguments.
#
# The listing is read NUL-separated (-z) and turned into lines here, because in
# line output git prints a path holding a non-ASCII byte, a double quote or a
# backslash in quotes with escapes, which migration_names_from_paths would not
# recognise as lying under the migrations directory: the folder would drop out
# of the list silently, and a list missing the base's newest migration reads as
# a pass. Under -z git prints every path as it is. A newline inside a path is
# turned into \001 first, so the path stays one line and
# migration_names_from_paths fails on it.
#
# Returns the first non-zero status of the two, git's then tr's, whatever the
# caller's pipefail setting: a listing tr did not finish is as unreadable as one
# git did not.
#
# The pathspec is left off when the migrations directory is the top of the work
# tree: its git name is then empty, and an empty pathspec is an error to git.
git_migration_paths() {
  local subcommand="$1" listing
  shift
  listing="$(
    git -C "$migrations_git_root" "$subcommand" -z "$@" ${migrations_prefix:+-- "$migrations_prefix"} | tr '\n\0' '\001\n'
    statuses=("${PIPESTATUS[@]}")
    [ "${statuses[0]}" -eq 0 ] || exit "${statuses[0]}"
    exit "${statuses[1]}"
  )" || return
  [ -z "$listing" ] || printf '%s\n' "$listing"
}

# The paths added since a commit: $1 is that commit, and $2 the later commit to
# stop at (left off, the work tree as it stands). The one spelling of "added"
# for the whole change and for each change --main-push judges on its own.
#
# A migration counts as added when its own migration.sql is added: a
# pre-existing migration that merely gains a rollback.sql is not new, and must
# not read as new. --no-renames so a folder renamed into existence reads as an
# addition (it lands in this deploy either way) rather than as a rename git
# pairs off and reports as neither.
added_migration_paths() {
  git_migration_paths diff --name-only --diff-filter=A --no-renames "$@"
}

# The two lists checks 4 and 6 work from, read against the commit $1:
#   base_migrations   the migrations that commit already holds;
#   added_migrations  the migrations this change adds since it, tracked or not.
# Both are folder names, one a line, sorted by byte.
#
# Each git command is checked, so one that exits non-zero is a failure with its
# own reason rather than an empty list: an empty added set reads as "this change
# adds nothing", and an empty base as "nothing to sort after", and both of those
# pass. On a failure it returns non-zero with migration_list_failure naming the
# step that failed: ls-tree, ls-files or diff, or names when reading the folder
# names out of the listings did (a path holding a control character, which
# migration_names_from_paths names on stderr, or a failing awk or sort).
read_migration_lists() {
  local base_migration_paths untracked_paths tracked_added_paths
  base_migrations=""
  added_migrations=""
  migration_list_failure=""
  if ! base_migration_paths="$(git_migration_paths ls-tree -r --name-only "$1" 2>/dev/null)"; then
    migration_list_failure="ls-tree"
    return 1
  fi
  if ! untracked_paths="$(git_migration_paths ls-files --others --exclude-standard 2>/dev/null)"; then
    migration_list_failure="ls-files"
    return 1
  fi
  if ! tracked_added_paths="$(added_migration_paths "$1" 2>/dev/null)"; then
    migration_list_failure="diff"
    return 1
  fi
  # No migrations on the base at all is a real answer: git exits zero and prints
  # nothing.
  # Checked too: called as a condition, this function runs with set -e off, so a
  # failing awk or sort would otherwise leave an empty list behind.
  if ! base_migrations="$(printf '%s\n' "$base_migration_paths" | migration_names_from_paths "$migrations_prefix")"; then
    migration_list_failure="names"
    return 1
  fi
  # Untracked files are included so a local run catches a new migration before
  # the commit that would carry it.
  if ! added_migrations="$(printf '%s\n%s\n' "$tracked_added_paths" "$untracked_paths" | migration_names_from_paths "$migrations_prefix")"; then
    migration_list_failure="names"
    return 1
  fi
}
