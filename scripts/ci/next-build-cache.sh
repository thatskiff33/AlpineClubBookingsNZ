#!/usr/bin/env bash
# Carry the type checker's build file between CI runners (#5675).
#
#   scripts/ci/next-build-cache.sh seed <dir>     # <dir>/.tsbuildinfo -> the builder's cache mount
#   scripts/ci/next-build-cache.sh export <dir>   # the builder's cache mount -> <dir>/.tsbuildinfo
#
# The Dockerfile builds with `.next/cache` as a BuildKit cache mount (id
# `tacbookings-next-build`). `next build` writes two things there that a later
# build can reuse: Turbopack's compile cache (`.next/cache/turbopack`, about
# 3.5 GB) and the type checker's incremental build file
# (`.next/cache/.tsbuildinfo`; Next.js passes it as `tsBuildInfoFile` from
# `lib/typescript/runTypeCheck.js` and `runTypeCheckCli.js`). A hosted runner
# starts with an empty builder, so `e2e.yml` restores the file with
# actions/cache, seeds it into the mount before the image build, and exports it
# back afterwards for the next run. A cache mount cannot be reached any other
# way: it is not part of any image or layer.
#
# Only that one file is carried, and nothing else, whatever <dir> holds.
# Restoring and seeding the whole directory (a 3.5 GB cache entry) took 81 to
# 90 seconds per run on 2 Dec 2026; the evidence and what the first runs must
# show are in docs/E2E_PLAYWRIGHT.md. The type checker re-checks any source
# file whose content differs from the file's record, and an unusable file
# makes it start cold, so a stale file costs time. The required Typecheck and
# Production build jobs check types without the carried file.
#
# Both directions are throwaway builds on the current buildx builder, the one
# the image build uses. The cache-bust argument makes the copy run every time
# rather than being satisfied from the layer cache. A missing <dir> or file
# seeds nothing; a mount without the file exports an empty <dir>. Neither is an
# error: the image build is correct either way, only slower.
set -euo pipefail

cd "$(dirname "$0")/../.."

# The one file carried, relative to `.next/cache`. The test in
# next-build-cache.test.mjs checks it against the name Next.js itself writes.
CARRIED_FILE=".tsbuildinfo"
# The Dockerfile's own `.next/cache` mount, read from it so the seed and the
# export always use the mount the image build does (INV-SSOT). It must be found
# exactly once: a rename or a second match stops here rather than seeding a
# different mount and silently carrying nothing.
MOUNT="$(sed -n 's/^RUN --mount=\(type=cache,[^ ]*target=\/app\/\.next\/cache[^ ]*\) .*$/\1/p' Dockerfile)"
if [[ -z "$MOUNT" || "$MOUNT" == *$'\n'* ]]; then
  echo "next-build-cache: could not find exactly one .next/cache mount in Dockerfile." >&2
  exit 1
fi
# The Dockerfile's own base image, so these builds pull nothing the image build
# does not.
BASE_IMAGE="$(sed -n 's/^FROM \([^ ]*\) AS base$/\1/p' Dockerfile)"
if [[ -z "$BASE_IMAGE" ]]; then
  echo "next-build-cache: could not read the base image from Dockerfile." >&2
  exit 1
fi

mode="${1:-}"
dir="${2:-}"
if [[ -z "$dir" || ( "$mode" != "seed" && "$mode" != "export" ) ]]; then
  echo "Usage: $0 {seed|export} <dir>" >&2
  exit 1
fi
bust="$(date +%s%N)"

if [[ "$mode" == "seed" ]]; then
  mkdir -p "$dir"
  # Empties the mount, then copies in the one named file if <dir> has it.
  docker buildx build --progress=plain --output type=cacheonly --build-arg "CACHE_BUST=$bust" -f - "$dir" <<EOF
FROM $BASE_IMAGE
ARG CACHE_BUST
RUN --mount=$MOUNT --mount=type=bind,source=.,target=/seed \\
  set -e; \\
  find /app/.next/cache -mindepth 1 -delete; \\
  if [ -f /seed/$CARRIED_FILE ]; then \\
    cp -p /seed/$CARRIED_FILE /app/.next/cache/$CARRIED_FILE; \\
    ls -l /app/.next/cache/$CARRIED_FILE; \\
  else echo "next-build-cache: no $CARRIED_FILE to seed"; fi; \\
  du -sh /app/.next/cache
EOF
else
  rm -rf "$dir"
  mkdir -p "$dir"
  empty="$(mktemp -d)"
  # Copies out the one named file if the mount has it; anything else in the
  # mount (Turbopack's cache) stays behind.
  docker buildx build --progress=plain --output "type=local,dest=$dir" --build-arg "CACHE_BUST=$bust" -f - "$empty" <<EOF
FROM $BASE_IMAGE AS copy
ARG CACHE_BUST
RUN --mount=$MOUNT \\
  set -e; \\
  mkdir /out; \\
  if [ -f /app/.next/cache/$CARRIED_FILE ]; then \\
    cp -p /app/.next/cache/$CARRIED_FILE /out/$CARRIED_FILE; \\
    ls -l /out/$CARRIED_FILE; \\
  else echo "next-build-cache: no $CARRIED_FILE in the cache mount to export"; fi; \\
  du -sh /out
FROM scratch
COPY --from=copy /out /
EOF
  rmdir "$empty"
  ls -la "$dir"
fi
