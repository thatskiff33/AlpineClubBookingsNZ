#!/usr/bin/env bash
# Sekreton's production typecheck job (#5053), run only where it can finish.
#
# Owner decision (12 Nov 2026): run it on runners with enough memory, skip it
# with a clear message elsewhere, and prefer the owner's own runners in the
# project's compute order. PR CI runs the full typecheck either way.
#
# The rule: it skips below 7 GiB. Measured 20 Dec 2026 on main (186d3945ed),
# cold: `pnpm run typecheck:src` ran out of heap under
# --max-old-space-size=4864 and passed under 5120, peaking at 5.5 GiB of
# process memory. A 6 GiB runner's 4608 MiB heap aborted (exit 134), and
# raising its heap would leave no room under the runner's limit. A 7 GiB
# runner's 5632 MiB heap passed, peaking at 5.6 GiB. (12 Nov 2026 the figure
# was a 4.6 GB peak and a 6 GiB floor; the tree has grown since.)
#
# Usable memory comes from `sekreton-runner-memory.sh`, shared with the
# related-tests job.
set -euo pipefail

MIN_GIB=7
MIN_KB=$((MIN_GIB * 1024 * 1024))
# shellcheck source=scripts/ci/sekreton-runner-memory.sh
source "$(dirname "${BASH_SOURCE[0]}")/sekreton-runner-memory.sh"

if [ "$mem_kb" -lt "$MIN_KB" ]; then
  echo "Skipped the production typecheck: this runner has $((mem_kb / 1024)) MiB, under the $MIN_GIB GiB a cold run needs. PR CI runs the full typecheck."
  exit 0
fi

# Passing the memory check is not enough on its own: Node caps its heap at
# about 2 GiB unless told otherwise, so a run on an 8 GiB runner still died
# out of memory (#5234). Give tsc the runner's memory less 1.5 GiB of headroom
# for everything else, unless the caller already chose a heap size. A chosen
# heap size does not lift the memory floor above.
heap_mb=$(( mem_kb / 1024 - 1536 ))
case " ${NODE_OPTIONS:-} " in
  *" --max-old-space-size="* | *" --max_old_space_size="*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$heap_mb" ;;
esac

pnpm run typecheck:src
