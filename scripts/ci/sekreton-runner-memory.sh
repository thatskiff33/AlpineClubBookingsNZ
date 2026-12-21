#!/usr/bin/env bash
# Usable memory on a Sekreton runner, for the jobs that size themselves to it
# (`sekreton-typecheck.sh`, `sekreton-related-tests.sh`). Sourced, not run:
# it sets `mem_kb`.
#
# Usable memory is the smaller of /proc/meminfo's MemTotal and the cgroup
# limit, because inside a container MemTotal can report the host's memory.
# SEKRETON_RUNNER_MEMINFO and SEKRETON_RUNNER_CGROUP_ROOT replace those two
# sources, for the scripts' tests only.

meminfo=${SEKRETON_RUNNER_MEMINFO:-/proc/meminfo}
cgroup_root=${SEKRETON_RUNNER_CGROUP_ROOT:-/sys/fs/cgroup}

mem_kb=$(awk '/^MemTotal:/ { print $2 }' "$meminfo")
limit_bytes=""
if [ -r "$cgroup_root/memory.max" ]; then
  limit_bytes=$(cat "$cgroup_root/memory.max")
elif [ -r "$cgroup_root/memory/memory.limit_in_bytes" ]; then
  limit_bytes=$(cat "$cgroup_root/memory/memory.limit_in_bytes")
fi
# "max" (v2) or a huge number (v1) means no limit.
if [[ "$limit_bytes" =~ ^[0-9]+$ ]]; then
  limit_kb=$((limit_bytes / 1024))
  if [ "$limit_kb" -lt "$mem_kb" ]; then
    mem_kb=$limit_kb
  fi
fi
