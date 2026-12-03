#!/usr/bin/env bash
# Show from a `next build` log that Next's own type check was not skipped and
# finished (#5675).
#
#   scripts/ci/check-build-type-checked.sh <build log>
#
# The `Production build` job runs this on its own build's output. The E2E test
# image's build skips the check on purpose (a Dockerfile build argument), so the
# required `Typecheck` and `Production build` jobs are what check the app
# project's types before a merge. If a later change turned the
# skip on for this build too, by a condition a unit test cannot see (Vitest runs
# with NODE_ENV=test, `next build` with production), or because Next read the
# switch from a `.env` file, this job would still go green. The log is what
# tells the truth, so this fails when it says the check was skipped, and when it
# never says the check finished. It does not show that the check read the app:
# Next prints "Finished TypeScript in" even when it is given no files, so
# next-config-skip-typecheck.test.ts also pins `next.config.ts` to name
# `tsconfigPath` not at all.
#
# Next prints "Skipping validation of types" when `typescript.ignoreBuildErrors`
# is on, and "Finished TypeScript in <time>" when the check ran; with the skip on
# it prints "Finished TypeScript config validation in" instead, which is not that
# text. Both strings are Next's own (`build/type-check.js`); the test in
# scripts/ci/e2e-image-skips-typecheck.test.ts reads them from the installed
# Next.js, so an upgrade that rewords either fails there rather than here.
# Terminal colour codes are removed first, in case colour is forced.
set -euo pipefail

log="${1:-}"
if [[ -z "$log" || ! -f "$log" ]]; then
  echo "Usage: $0 <build log>" >&2
  exit 2
fi

# `$'\033'` is the escape character; the pattern removes `ESC [ ... letter`.
plain="$(sed $'s/\033\\[[0-9;]*[A-Za-z]//g' "$log")"

if grep -qF "Skipping validation of types" <<<"$plain"; then
  echo "check-build-type-checked: the build log says \"Skipping validation of types\"." >&2
  echo "The required Production build must type check. Something set typescript.ignoreBuildErrors (see next.config.ts and the Dockerfile)." >&2
  exit 1
fi
if ! grep -qF "Finished TypeScript in" <<<"$plain"; then
  echo "check-build-type-checked: the build log never says \"Finished TypeScript in\"." >&2
  echo "The required Production build must show Next's type check finishing." >&2
  exit 1
fi
echo "check-build-type-checked: the build log shows Next's type check was not skipped and finished."
