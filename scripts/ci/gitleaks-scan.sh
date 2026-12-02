#!/usr/bin/env bash
# One invocation of the pinned gitleaks scanner, shared by the required gate and
# the advisory sweep (#2852).
#
# WHY THIS FILE EXISTS. Two workflows scan this repository for secrets:
#
#   * `.github/workflows/ci.yml` -> `secret-scan`, the REQUIRED
#     `Secret scan (gitleaks)` gate: on a pull request, the pull request's own
#     commits (worked out by `gitleaks-pr-range.sh`, #5673) and the checked-out
#     tree; on a push, the history of `main` and the checked-out tree;
#   * `.github/workflows/gitleaks-scheduled.yml`, the advisory weekly sweep, over
#     EVERY branch's history plus the tree.
#
# They must agree about the scanner version, the repository config and the
# allowlist policy, and #2686 is the proof that they will not agree on their own:
# the two jobs that used to sit in `ci.yml` ran 8.24.3 and 8.28.0 over the same
# commits for months. The version lives in `gitleaks-image.sh`; the invocation
# lives here; the config and allowlists are `.gitleaks.toml` and `.gitleaksignore`
# at the repository root, which gitleaks discovers from the scan root, so both
# callers get them without either naming them.
#
# WHY THE EXIT CODE IS 2. gitleaks exits 1 both when it finds a leak and when it
# fails to run at all, and a required security gate cannot afford those to look
# alike — "scanner failure cannot masquerade as a clean result" is #2852's
# acceptance criterion. `--exit-code=2` moves FINDINGS to 2 and leaves every
# other non-zero meaning "the scan did not complete". Both still fail the caller,
# so nothing about what blocks a merge changes; what changes is that the log now
# says which of the two happened. The discrimination is fail-CLOSED in both
# directions: if gitleaks ever reported a finding as 1, this script would call it
# a scanner failure and still exit non-zero.
#
# The exit MATRIX, measured against v8.28.0 rather than read off the manual:
#
#   clean                       0
#   findings                    2   (because of `--exit-code=2`)
#   unreadable scan path        1
#   unparseable .gitleaks.toml  1
#   unknown flag              126
#   image cannot be resolved  125   (docker, not gitleaks)
#   THE GIT SOURCE FAILED       0   <- see the two checks at the bottom
#
# That last row is why exit 0 is not sufficient on its own, and it has two
# shapes: the walk produced NOTHING (`0 commits scanned`), or it stopped
# PART WAY and reported the commits it had already seen. Both exit 0 and both
# read as clean. So the path to exit 0 here is gitleaks exiting 0 AND, in
# `git` mode, at least one commit scanned AND no git `fatal:`/`error:` in the
# log — plus, in both modes, a mount that passed the preflight below.
#
# Usage — every knob is an environment variable, never an argument spliced into a
# shell program, because these workflows interpolate `${{ }}` values and the
# GitHub Actions script-injection class is what that habit prevents:
#
#   GITLEAKS_SCAN_LABEL="the history of main" \
#   GITLEAKS_LOG_OPTS="origin/main" \
#     bash scripts/ci/gitleaks-scan.sh git
#
# In `git` mode this script adds `--diff-merges=first-parent` itself, ahead of
# the caller's options, and refuses any caller option that changes how merge
# commits are walked or shown (#5673, `INV-SSOT`). The flag is what makes a
# merge commit's patch, and so a secret written while resolving a conflict,
# visible at all (#2686; `ci.yml` has the measurement). Callers pass only the
# range or ref to walk.
#
#   GITLEAKS_SCAN_LABEL="the checked-out tree" \
#     bash scripts/ci/gitleaks-scan.sh dir
#
# Set `GITLEAKS_REPORT_PATH` to a host path to also write a JSON report. The
# report is written by the same `--redact`ed run, so it carries the file, the
# commit, the line and the rule id and NOT the matched value.
#
# WHAT A FAILED RUN PRINTS (#4766). `--verbose` makes gitleaks print each
# finding to the log, and `--redact` (always passed, in the same invocation)
# replaces the matched value in that output as well as in a report: `Secret` and
# `Match` read `REDACTED`. What is left is the non-secret locator — `RuleID`,
# `File`, `Line`, `Commit`, `Fingerprint` — which is what a contributor without
# Docker needs to find the line. Without `--verbose` the run printed only
# `leaks found: N`, so the old error text pointed at details that were not
# there. `gitleaks-selftest.sh` runs THIS script over a planted finding and
# asserts the file name, rule id and commit are in its output and the planted
# value is not, so dropping either flag turns the required gate red rather than
# leaking quietly or going back to saying nothing.
#
# `GITLEAKS_SCAN_ROOT` is a host directory to mount at `/repo` in place of this
# checkout. The self-test sets it to a throwaway repository, and
# `gitleaks-pr-range.sh` passes on the root it already resolved, so the range
# and the scan read the same repository and the default below is the one place
# it is derived. It must hold a `.gitleaks.toml`, which the preflight below
# still demands. No workflow sets it.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/gitleaks-image.sh
. "${SCRIPT_DIR}/gitleaks-image.sh"
REPO_ROOT="${GITLEAKS_SCAN_ROOT:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"

MODE="${1:-}"
LABEL="${GITLEAKS_SCAN_LABEL:-${MODE}}"

# Docker takes host paths in the host's own spelling. Under Git Bash on Windows —
# where somebody reproducing a CI failure actually sits — the shell reports
# `/c/Users/...`, which the daemon cannot resolve, so the run comes back with
# "0 findings" and looks like a clean repository rather than a broken mount.
# Same helper, same reason, as `gitleaks-selftest.sh`.
host_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

# The other half of the same Windows problem, and it fails the same silent way.
# Git Bash rewrites an argument that LOOKS like a POSIX path before the child
# process sees it, so the container-side `/repo` arrives as
# `C:/Program Files/Git/repo` and gitleaks exits with a fatal "no such file or
# directory" that reads like a broken scanner. Measured here, not assumed. The
# variable is MSYS-only and is ignored everywhere CI runs.
export MSYS_NO_PATHCONV=1

# `--exit-code` is the whole point of this script; see the header.
LEAK_EXIT=2

# Owned here for every `git` scan; see the usage note in the header.
MERGE_DIFF_OPT="--diff-merges=first-parent"

# `--verbose` and `--redact` travel together and must not be separated: verbose
# output prints each finding, and `--redact` is what keeps the value out of it.
args=(--exit-code="${LEAK_EXIT}" --redact --verbose)
host_repo="$(host_path "${REPO_ROOT}")"
mounts=(-v "${host_repo}:/repo:ro")

# PREFLIGHT, and it exists because a bad mount is silent. Docker Desktop
# CREATES a bind-mount source that does not exist, as an empty directory — so
# `dir /repo` walks an empty tree, gitleaks reports no leaks, and exits 0.
# There is no output to catch it with either: gitleaks logs a byte count but
# never a file count, and an empty directory scans in the same shape as a
# clean one. `git` mode has the zero-commit check below; `dir` mode has
# nothing, so the check has to happen HOST-side, before the container runs.
#
# Two things are asserted, and both are about the path rather than the scan:
# that the rule set exists at the MOUNTED source, and that under Git Bash the
# path has been converted to the drive-lettered spelling the daemon can
# resolve. A `/c/Users/...` path is the exact input that gets auto-created as
# an empty directory.
#
# `${host_repo}`, not `${REPO_ROOT}`. Testing `${REPO_ROOT}` proves something
# that is true by construction — it is this checkout, so its `.gitleaks.toml`
# is there — while the thing actually being mounted is the converted path.
# The two are the same string on Linux, and on Git Bash `C:/Users/...` is
# equally usable as a path from the shell, so one test covers both hosts and
# is the only one of the two that can fail for the reason that matters.
if [ ! -f "${host_repo}/.gitleaks.toml" ]; then
  echo "::error::no .gitleaks.toml at the mount source '${host_repo}', so the scan would run against no rule set. SCANNER FAILURE, not a clean scan." >&2
  exit 1
fi
if command -v cygpath >/dev/null 2>&1; then
  case "${host_repo}" in
    [A-Za-z]:/*) ;;
    *)
      echo "::error::the mount source resolved to '${host_repo}', which the Docker daemon cannot resolve on this host — it would be auto-created as an EMPTY directory and scan clean. SCANNER FAILURE, not a clean scan." >&2
      exit 1
      ;;
  esac
fi

if [ -n "${GITLEAKS_REPORT_PATH:-}" ]; then
  report_dir="$(cd "$(dirname "${GITLEAKS_REPORT_PATH}")" && pwd)"
  report_name="$(basename "${GITLEAKS_REPORT_PATH}")"
  # A mounted FILE, never `/dev/stdout`: gitleaks opens the report path with
  # create-and-truncate, which silently produces nothing on a character device,
  # and an empty report reads as "no findings".
  mounts+=(-v "$(host_path "${report_dir}"):/out")
  args+=(--report-format=json --report-path="/out/${report_name}")
fi

case "${MODE}" in
  git)
    if [ -z "${GITLEAKS_LOG_OPTS:-}" ]; then
      echo "::error::gitleaks-scan.sh git needs GITLEAKS_LOG_OPTS. A history scan with no scope is the empty-range false green #2686 exists to close." >&2
      exit 1
    fi
    # A caller option that changes merge handling would override or undo
    # MERGE_DIFF_OPT (git takes the last `--diff-merges`), or narrow the walk to
    # first parents, either of which hides commits. Refused, never dropped.
    read -r -a caller_opts <<<"${GITLEAKS_LOG_OPTS}"
    for opt in "${caller_opts[@]}"; do
      case "${opt}" in
        --diff-merges* | --no-diff-merges | --first-parent | --remerge-diff | --cc | --dd | -m | -c)
          echo "::error::GITLEAKS_LOG_OPTS carries '${opt}', which changes how merge commits are walked or shown. gitleaks-scan.sh adds ${MERGE_DIFF_OPT} to every git scan itself; pass only the range or ref." >&2
          exit 1
          ;;
      esac
    done
    scan=(git /repo --log-opts="${MERGE_DIFF_OPT} ${GITLEAKS_LOG_OPTS}")
    ;;
  dir)
    if [ -n "${GITLEAKS_LOG_OPTS:-}" ]; then
      echo "::error::gitleaks-scan.sh dir takes no GITLEAKS_LOG_OPTS; a directory scan would ignore it and the caller would think it had scoped something." >&2
      exit 1
    fi
    scan=(dir /repo)
    ;;
  *)
    echo "::error::gitleaks-scan.sh takes one argument, 'git' or 'dir'; got '${MODE}'." >&2
    exit 1
    ;;
esac

echo "gitleaks ${GITLEAKS_IMAGE} scanning ${LABEL}"

# The output is captured rather than streamed because exit status alone cannot
# answer the questions below, and then printed in full so a reader loses
# nothing.
#
# `NO_COLOR=1` does take effect — zerolog reads the variable rather than
# ignoring it — and with colour ON the LEVEL token arrives wrapped in ANSI as
# `\x1b[31mERR\x1b[0m`. An earlier version of the truncation grep anchored on
# a bare `ERR ` and would therefore have matched nothing at all the moment
# anything set the colour back on. The greps below now anchor ONLY on message
# body, which zerolog never colours, so they no longer depend on this variable
# at all; it stays because a log with escape codes in it is worse to read in
# CI, not because a check hangs off it.
log="$(mktemp)"
trap 'rm -f "${log}"' EXIT

status=0
docker run --rm -e NO_COLOR=1 "${mounts[@]}" "${GITLEAKS_IMAGE}" "${scan[@]}" "${args[@]}" \
  >"${log}" 2>&1 || status=$?
cat "${log}"

if [ "${status}" -eq "${LEAK_EXIT}" ]; then
  echo "::error::gitleaks reported findings in ${LABEL}. Each finding's rule id, file, line and (for a history scan) commit are printed above; the secret values are redacted." >&2
  exit 1
fi

if [ "${status}" -ne 0 ]; then
  echo "::error::gitleaks did NOT complete over ${LABEL} (exit ${status}). This is a SCANNER FAILURE, not a clean scan — nothing has been checked." >&2
  exit 1
fi

# THE ZERO-COMMIT FALSE GREEN, and it is the reason exit 0 is not trusted on its
# own. When the git source itself fails — an unresolvable range, or
# `detected dubious ownership` — gitleaks logs the git error, decides it
# completed, and exits 0:
#
#   ERR [git] fatal: ambiguous argument 'deadbeef..cafebabe': unknown revision…
#   INF 0 commits scanned.
#   INF no leaks found
#
# Measured on v8.28.0. `--exit-code` never applies, because from gitleaks' point
# of view there was nothing to find. That lands on the REQUIRED gate: the
# pull-request scope's `${PR_BASE_SHA}..${PR_HEAD_SHA}` is unresolvable whenever
# the base commit is missing from the checkout, and the gate would report a
# clean scan of nothing at all.
#
# Zero commits is never a legitimate result for any caller here — every scope
# this repository scans contains at least one commit — so it is treated as the
# scanner failure it is.
if [ "${MODE}" = "git" ] && ! grep -Eq '(^|[^0-9])[1-9][0-9]* commits scanned' "${log}"; then
  echo "::error::gitleaks completed but walked ZERO commits over ${LABEL} — the range is empty or git rejected it; either way nothing was scanned. This is a SCANNER FAILURE, not a clean scan." >&2
  exit 1
fi

# THE OTHER HALF, and the zero-commit check does not cover it. A git error
# does not have to happen at the START of the walk. In v8.28.0 the git source
# streams commits to the detector and a failure mid-stream simply stops
# producing them; gitleaks then reports however many it had already seen and
# exits 0. A bad object twenty percent into `--all` therefore prints
#
#   ERR [git] fatal: bad object <sha>
#   INF 1500 commits scanned.
#   INF no leaks found
#
# Measured on this repository at v8.28.0 for the zero-commit case, where the
# same shape appears with `0 commits scanned` and an `error="stderr is not
# empty"` line beside it.
#
# which passes the zero-commit check and reads as a clean sweep of the whole
# repository. A TRUNCATED scan reported as complete is the same defect class as
# a zero-commit one, only harder to notice.
#
# MATCHED ON THE `[git] ` TAG ITSELF, because in v8.28.0 the tag IS the abort
# marker. `sources/git.go` -> `listenForStdErr` allowlists five benign git
# messages and emits those as `WRN <text>` with NO tag; every other stderr
# line goes out as `logging.Error().Msgf("[git] %s", …)` and sets
# `errEncountered`, which stops the walk. So a tagged line — whatever its
# prefix — means the scan was cut short.
#
# An earlier version of this check matched only `(fatal|error):` on the
# theory that gitleaks surfaced ordinary git `warning:` chatter through the
# same channel. That was wrong twice over: the benign messages are the
# untagged `WRN` ones, and a line like
# `[git] warning: unable to access '/root/.gitconfig'` — or git's `hint:`
# lines — is NOT allowlisted, aborts the walk, and slipped straight through
# the narrower pattern. Narrowing here trades a false red for a false GREEN
# on a required secret gate, which is the wrong direction.
#
# `stderr is not empty` is the one-to-one abort event `detect.go` logs when it
# sees `errEncountered`, and is matched too so the check does not rest on a
# single log format.
#
# Neither pattern anchors on the level token; see the `NO_COLOR` note above.
if [ "${MODE}" = "git" ] && grep -Eq '\[git\] |stderr is not empty' "${log}"; then
  echo "::error::gitleaks logged a git error over ${LABEL}; the commit walk stopped there, so the scan is TRUNCATED even though gitleaks exited 0. This is a SCANNER FAILURE, not a clean scan." >&2
  exit 1
fi

echo "gitleaks found nothing in ${LABEL}."
exit 0
