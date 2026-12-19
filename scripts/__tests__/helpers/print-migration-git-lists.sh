#!/usr/bin/env bash
# The shell side of scripts/__tests__/migration-git-lists-parity.test.ts: runs
# read_migration_lists from scripts/lib/migration-git-lists.sh and prints its two
# lists, one `added<TAB>name` or `base<TAB>name` line per migration. It holds no
# rule of its own.
#
# Usage: print-migration-git-lists.sh <git root> <migrations prefix> <base sha>
set -Eeuo pipefail
export LC_ALL=C
# shellcheck source=scripts/lib/migration-git-lists.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../lib/migration-git-lists.sh"

migrations_git_root="$1"
migrations_prefix="$2"
if ! read_migration_lists "$3"; then
  echo "read_migration_lists failed: git ${migration_list_failure}" >&2
  exit 1
fi
while IFS= read -r name; do
  [ -z "$name" ] || printf 'added\t%s\n' "$name"
done <<<"$added_migrations"
while IFS= read -r name; do
  [ -z "$name" ] || printf 'base\t%s\n' "$name"
done <<<"$base_migrations"
