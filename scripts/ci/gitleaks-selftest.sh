#!/usr/bin/env bash
# Failure injection for the required `Secret scan (gitleaks)` gate (#2686).
#
# A secret scanner has one failure mode that matters and it is silent: a scanner
# that cannot fail looks exactly like a repository with nothing to find. This
# repository has now hit that failure three separate ways —
#
#   * `.gitleaks.toml` did not carry `[extend] useDefault = true`, which REPLACES
#     the built-in rules with the (empty) set the file declares, so every
#     gitleaks job in CI passed unconditionally for months;
#   * a global allowlist written as a SHAPE (`^(?:pk|sk)_test_…$`, a bare UUID)
#     applies to every rule, not the one its description names, and silently
#     swallowed whole default rules;
#   * `git log -p` emits no patch for a merge commit, so the history scan never
#     looked at a third of this repository's commits, and a secret written while
#     resolving a conflict was invisible.
#
# Each of those turned the gate green. So the gate now proves it can go red
# before it is allowed to go green. Everything below is generated at run time and
# deleted at exit: nothing here is committed, and this file deliberately contains
# no literal that any rule matches — the samples are assembled from a prefix and
# fresh randomness so the script itself is not a finding.
#
# Run it yourself exactly as CI does:
#
#   bash scripts/ci/gitleaks-selftest.sh
#
# It needs Docker and the pinned gitleaks image, nothing else.
set -Eeuo pipefail

# The pinned scanner comes from the one file that names it (#2852), so the
# injection proves the gate can fail using the SAME binary the gate runs. A
# self-test on a different version proves nothing about the gate.
# shellcheck source=scripts/ci/gitleaks-image.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gitleaks-image.sh"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CONFIG="${REPO_ROOT}/.gitleaks.toml"

if [ ! -f "$CONFIG" ]; then
  echo "FAIL: ${CONFIG} does not exist. The gate cannot be self-tested." >&2
  exit 1
fi

# Docker takes host paths in the host's own spelling. On a Linux runner that is
# what the shell already has; under Git Bash on Windows — where an agent
# reproducing a CI failure actually sits — the shell reports `/c/Users/…`, which
# the daemon cannot resolve, so a run there fails with "0 findings" and looks
# like the scanner is broken rather than the mount. `cygpath -m` is what turns it
# back into `C:/Users/…`; on Linux the command does not exist and the path passes
# through unchanged.
host_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "${WORK}/reports"
CONFIG_MOUNT="$(host_path "$CONFIG")"
REPORTS_MOUNT="$(host_path "${WORK}/reports")"

failures=0
fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}
pass() { echo "  ok: $*"; }

# Random material, from the kernel rather than from a literal in this file.
rand() {
  # $1 = length, $2 = character class for `tr -dc`
  # `head` closing the pipe makes `tr` exit on SIGPIPE, which `pipefail` reports
  # as a failure. That is expected, so the pipeline's status is ignored and the
  # LENGTH is checked instead: a short or empty value still fails loudly.
  # (Assigned at top level, `x="$(rand …)"` would otherwise trip `set -e`, #4766.)
  local value
  value="$(LC_ALL=C tr -dc "$2" </dev/urandom 2>/dev/null | head -c "$1" || true)"
  if [ "${#value}" -ne "$1" ]; then
    echo "FAIL: rand produced ${#value} of $1 characters" >&2
    exit 1
  fi
  printf '%s' "${value}"
}

scan_dir() {
  # $1 = directory to scan, $2 = report name. Prints the JSON report to stdout.
  # The report goes to a mounted FILE, never to `/dev/stdout`: gitleaks opens
  # the report path with create-and-truncate, which silently produces nothing on
  # a character device, and an empty report reads as "no findings" — the exact
  # false green this whole script exists to prevent.
  docker run --rm \
    -v "${CONFIG_MOUNT}:/cfg.toml:ro" \
    -v "$(host_path "$1"):/probe:ro" \
    -v "${REPORTS_MOUNT}:/out" \
    "${GITLEAKS_IMAGE}" \
    dir /probe -c /cfg.toml \
    --exit-code=0 --no-banner --redact \
    --report-format=json --report-path="/out/$2.json" >/dev/null 2>&1
  cat "${WORK}/reports/$2.json"
}

# ---------------------------------------------------------------------------
# 1. A planted credential must be REPORTED.
# ---------------------------------------------------------------------------
# One sample per class this repository could plausibly leak. Each is asserted by
# RULE ID, not by count, so a rule going quiet is named in the failure rather
# than hidden in an arithmetic mismatch.
echo "1. planted credentials must be reported"
mkdir -p "${WORK}/planted"
{
  printf 'AWS_ACCESS_KEY_ID=AKIA%s\n' "$(rand 16 'A-Z0-9')"
  printf 'aws_secret_access_key = "%s"\n' "$(rand 40 'A-Za-z0-9+/')"
  printf 'STRIPE_SECRET_KEY=sk_%s_%s\n' 'live' "$(rand 24 'A-Za-z0-9')"
  printf 'GITHUB_TOKEN=ghp_%s\n' "$(rand 36 'A-Za-z0-9')"
  printf 'DATABASE_URL=postgresql://appuser:%s@db.example.com:5432/app\n' "$(rand 32 'a-f0-9')"
  printf 'REDIS_URL=redis://default:%s@cache.example.net:6379\n' "$(rand 28 'A-Za-z0-9')"
  # `.gitleaks.toml` adds an allowlist to this default rule. A hash, because a
  # random value could hold one of the words the rule itself ignores.
  printf 'PARTNER_API_KEY=%s\n' "$(printf 'gitleaks self-test' | sha256sum | cut -c1-40)"
} >"${WORK}/planted/planted.env"

planted_report="$(scan_dir "${WORK}/planted" planted)"
for rule in stripe-access-token github-pat generic-api-key acb-connection-string-password; do
  if printf '%s' "$planted_report" | grep -q "\"RuleID\": *\"${rule}\""; then
    pass "${rule} fired on its planted sample"
  else
    fail "${rule} did not fire on a planted sample. The rule set is not enforcing what it claims."
  fi
done
# The AWS pair and any high-entropy generic value are covered together: at least
# one finding beyond the four named rules must come back, or the entropy-based
# half of the default rule set has stopped working.
planted_count="$(printf '%s' "$planted_report" | grep -c '"RuleID"' || true)"
if [ "${planted_count:-0}" -ge 5 ]; then
  pass "planted sample produced ${planted_count} findings"
else
  fail "planted sample produced only ${planted_count:-0} findings; expected at least 5"
fi

# ---------------------------------------------------------------------------
# 2. This repository's development connection strings must NOT be reported.
# ---------------------------------------------------------------------------
# `acb-connection-string-password` is the one rule this repository owns, and the
# way it fails is by becoming noise: there are hundreds of local development
# connection strings in docs, Compose files and CI env blocks, and a rule that
# reports those trains everyone to suppress it. These are the real shapes.
echo "2. development connection strings must not be reported"
mkdir -p "${WORK}/quiet"
{
  echo 'DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tacbookings'
  echo 'DATABASE_URL=postgresql://tac:password@localhost:5432/tacbookings'
  echo 'DATABASE_URL=postgresql://codex:codex@127.0.0.1:5432/codex_local'
  echo 'SHADOW_DATABASE_URL=postgresql://user:pass@localhost:5432/drift_shadow'
  echo 'STAGING_URL=postgresql://tac:staging-password-change-me@localhost:5433/tacbookings'
  echo 'TEMPLATED=postgresql://tac:${DB_PASSWORD}@postgres:5432/tacbookings'
  echo 'DOCUMENTED=postgresql://ai_diagnostics_ro:<password>@postgres:5432/tacbookings'
  echo 'REDIS_URL=redis://default:pw@localhost:6379'
} >"${WORK}/quiet/dev.env"

quiet_report="$(scan_dir "${WORK}/quiet" quiet)"
quiet_count="$(printf '%s' "$quiet_report" | grep -c '"RuleID"' || true)"
if [ "${quiet_count:-0}" -eq 0 ]; then
  pass "development connection strings produced no findings"
else
  fail "development connection strings produced ${quiet_count} findings; the rule is noise"
  printf '%s\n' "$quiet_report" >&2
fi

# ---------------------------------------------------------------------------
# 3. A secret introduced by a MERGE COMMIT must be reported.
# ---------------------------------------------------------------------------
# This repository merges with merge commits by house rule, and `git log -p`
# emits no patch for a merge commit — so without `--diff-merges=first-parent`,
# gitleaks skips every one of them, and a secret written into a file while
# RESOLVING A CONFLICT exists nowhere else. This builds exactly that repository
# and asserts the flag the workflow uses catches it.
echo "3. a secret in a merge resolution must be reported"
mkdir -p "${WORK}/merge"
# Kept in a variable so section 4 can prove this exact value never reaches the log.
merge_secret="$(rand 24 'A-Za-z0-9')"
(
  cd "${WORK}/merge"
  git init --quiet -b main .
  git config user.email "selftest@invalid"
  git config user.name "gitleaks selftest"
  git config commit.gpgsign false
  echo 'value = placeholder' >conf.env
  git add -A && git commit --quiet -m "base"
  git checkout --quiet -b side
  echo 'value = side' >conf.env
  git add -A && git commit --quiet -m "side"
  git checkout --quiet main
  echo 'value = main' >conf.env
  git add -A && git commit --quiet -m "main"
  git merge --no-commit side >/dev/null 2>&1 || true
  # The conflict resolution — and the ONLY place this value ever appears.
  printf 'STRIPE_SECRET_KEY=sk_%s_%s\n' 'live' "${merge_secret}" >conf.env
  git add -A && git commit --quiet --no-edit
)
merge_sha="$(git -C "${WORK}/merge" rev-parse HEAD)"

merge_exit=0
docker run --rm -v "$(host_path "${WORK}/merge"):/repo:ro" -v "${CONFIG_MOUNT}:/cfg.toml:ro" \
  "${GITLEAKS_IMAGE}" git /repo -c /cfg.toml \
  --log-opts="--diff-merges=first-parent main" \
  --exit-code=1 --redact --no-banner >/dev/null 2>&1 || merge_exit=$?
if [ "$merge_exit" -eq 1 ]; then
  pass "--diff-merges=first-parent caught the secret in the merge resolution"
else
  fail "the merge-resolution secret was NOT caught (exit ${merge_exit}). A third of this repository's commits are merges."
fi

# Informational only, deliberately not asserted: this is the behaviour the flag
# exists to work around. If gitleaks ever starts reporting it without the flag,
# this line changes and nothing breaks.
plain_exit=0
docker run --rm -v "$(host_path "${WORK}/merge"):/repo:ro" -v "${CONFIG_MOUNT}:/cfg.toml:ro" \
  "${GITLEAKS_IMAGE}" git /repo -c /cfg.toml \
  --log-opts="main" \
  --exit-code=1 --redact --no-banner >/dev/null 2>&1 || plain_exit=$?
echo "  note: the same scan without --diff-merges=first-parent exits ${plain_exit} (0 means the merge commit is still invisible to a plain scan)"

# ---------------------------------------------------------------------------
# 4. A failed run's LOG must locate the finding and must not print its value.
# ---------------------------------------------------------------------------
# #4766. The required gate reads its result from the exit code, but the person
# fixing it reads the log, and for a long time the log said "leaks found: N" and
# nothing else while the error text claimed the file, commit and rule were shown
# above it. Sections 1 to 3 cannot see that: they read a JSON report, which has
# always carried those fields. This runs the SAME script CI runs (the one
# invocation, `gitleaks-scan.sh`) over the section 3 repository, so it covers the
# real flag set rather than a copy of it, and asserts on what a contributor sees.
#
# Both directions matter and both are asserted. Losing `--verbose` removes the
# locator; losing `--redact` would print the credential into a public log.
echo "4. a finding's log output must name the file, rule and commit, and never the value"
# The config goes in as the scan root's own `.gitleaks.toml`, exactly as gitleaks
# discovers it in CI. Untracked, so it is not part of any scanned commit.
cp "$CONFIG" "${WORK}/merge/.gitleaks.toml"
gate_exit=0
gate_log="$(
  GITLEAKS_SCAN_ROOT="${WORK}/merge" \
    GITLEAKS_SCAN_LABEL="the self-test merge repository" \
    GITLEAKS_LOG_OPTS="main" \
    bash "${SCRIPT_DIR}/gitleaks-scan.sh" git 2>&1
)" || gate_exit=$?
# Only the error line goes to the log on a failure below; the captured text
# holds the planted (random, fake) value only if redaction has broken.
if [ "$gate_exit" -ne 1 ]; then
  fail "gitleaks-scan.sh exited ${gate_exit} over a planted finding; expected 1 (findings)."
elif ! printf '%s\n' "$gate_log" | grep -q 'gitleaks reported findings in'; then
  fail "gitleaks-scan.sh failed over a planted finding but did not report it as a finding; it looks like a scanner failure."
else
  pass "gitleaks-scan.sh failed on the planted finding, as a finding"
fi
if printf '%s\n' "$gate_log" | grep -qF 'conf.env'; then
  pass "the log names the file that holds the finding"
else
  fail "the log does not name the file (conf.env) that holds the finding. A contributor cannot find the line."
fi
if printf '%s\n' "$gate_log" | grep -q 'stripe-access-token'; then
  pass "the log names the rule id"
else
  fail "the log does not name the rule id (stripe-access-token)."
fi
if printf '%s\n' "$gate_log" | grep -qF "$merge_sha"; then
  pass "the log names the commit"
else
  fail "the log does not name the commit (${merge_sha})."
fi
if printf '%s\n' "$gate_log" | grep -qF "$merge_secret"; then
  fail "the planted secret value appears in the gate's log. Redaction is not holding on a PUBLIC log."
else
  pass "the planted secret value is not in the log"
fi
if [ "$failures" -ne 0 ]; then
  echo "--- gitleaks-scan.sh output the section 4 checks read, with any planted value masked ---" >&2
  printf '%s\n' "$gate_log" | sed "s/${merge_secret}/<PLANTED-VALUE>/g" >&2
fi

# ---------------------------------------------------------------------------
# 5. The pull-request range must catch what a pull request ADDS (#5673).
# ---------------------------------------------------------------------------
# Since #5673 a pull request's run scans only its own commits, through
# `gitleaks-pr-range.sh`, and no longer the history of `main`. So the range is
# everything a pull request's run reads from history, and this proves, with the
# pinned scanner and the gate's own scripts, the cases the issue names: a secret
# added and then removed inside the range, a secret written while resolving a
# merge conflict inside the range, a clean range passing without re-reading
# `main`, and an unusable range scanning everything rather than nothing.
# `gitleaks-pr-range.test.ts` covers every fail-closed branch with a stub
# scanner; this is the half that needs the real one.
echo "5. the pull-request range must catch what a pull request adds"

# A throwaway repository on `main` with one placeholder commit.
range_repo() {
  mkdir -p "$1"
  git -C "$1" init --quiet -b main
  git -C "$1" config user.email "selftest@invalid"
  git -C "$1" config user.name "gitleaks selftest"
  git -C "$1" config commit.gpgsign false
  printf 'value = placeholder\n' >"$1/conf.env"
  git -C "$1" add -A && git -C "$1" commit --quiet -m "base"
}
# $1 repo, $2 file, $3 content, $4 message.
range_commit() {
  printf '%s\n' "$3" >"$1/$2"
  git -C "$1" add -A && git -C "$1" commit --quiet -m "$4"
}
# $1 repo, $2 base SHA, $3 head SHA. Sets range_exit and range_log. The rule
# set goes in untracked as the scan root's `.gitleaks.toml`, as in section 4.
# `env -u` because the checks below read the range script's default label, and
# a GITLEAKS_SCAN_LABEL exported in the caller's shell would replace it.
range_scan() {
  cp "$CONFIG" "$1/.gitleaks.toml"
  range_exit=0
  range_log="$(
    env -u GITLEAKS_SCAN_LABEL GITLEAKS_SCAN_ROOT="$1" PR_BASE_SHA="$2" PR_HEAD_SHA="$3" \
      bash "${SCRIPT_DIR}/gitleaks-pr-range.sh" 2>&1
  )" || range_exit=$?
}
# $1 what was expected, $2 the planted value to mask. The scan log is redacted;
# the mask is a second guard on a public log.
range_show() {
  echo "--- gitleaks-pr-range.sh output for: $1 (planted value masked) ---" >&2
  printf '%s\n' "$range_log" | sed "s/$2/<PLANTED-VALUE>/g" >&2
}

# 5a. Added in one commit, removed in the next, and `main` has moved on, so
#     the base is not an ancestor of the head. The head's tree is clean.
added_secret="$(rand 24 'A-Za-z0-9')"
range_repo "${WORK}/pr-add-remove"
git -C "${WORK}/pr-add-remove" checkout --quiet -b pr
range_commit "${WORK}/pr-add-remove" conf.env "$(printf 'STRIPE_SECRET_KEY=sk_%s_%s' 'live' "${added_secret}")" "add"
range_commit "${WORK}/pr-add-remove" conf.env 'value = placeholder' "remove"
add_head="$(git -C "${WORK}/pr-add-remove" rev-parse HEAD)"
git -C "${WORK}/pr-add-remove" checkout --quiet main
range_commit "${WORK}/pr-add-remove" other.txt 'unrelated' "main moves on"
add_base="$(git -C "${WORK}/pr-add-remove" rev-parse HEAD)"
range_scan "${WORK}/pr-add-remove" "${add_base}" "${add_head}"
if [ "$range_exit" -eq 1 ] && printf '%s\n' "$range_log" | grep -q "gitleaks reported findings in this pull request's own commits"; then
  pass "a secret added and then removed inside the range was reported"
else
  fail "a secret added and then removed inside a pull request's range was NOT reported (exit ${range_exit})."
  range_show "added then removed" "${added_secret}"
fi

# 5b. Written while resolving a conflict, in a merge of `main` INTO the pull
#     request branch: the value exists only in that merge commit.
resolved_secret="$(rand 24 'A-Za-z0-9')"
range_repo "${WORK}/pr-merge"
git -C "${WORK}/pr-merge" checkout --quiet -b pr
range_commit "${WORK}/pr-merge" conf.env 'value = side' "pr edits"
git -C "${WORK}/pr-merge" checkout --quiet main
range_commit "${WORK}/pr-merge" conf.env 'value = main' "main edits the same line"
resolve_base="$(git -C "${WORK}/pr-merge" rev-parse HEAD)"
git -C "${WORK}/pr-merge" checkout --quiet pr
git -C "${WORK}/pr-merge" merge --no-commit main >/dev/null 2>&1 || true
range_commit "${WORK}/pr-merge" conf.env "$(printf 'STRIPE_SECRET_KEY=sk_%s_%s' 'live' "${resolved_secret}")" "resolve"
resolve_head="$(git -C "${WORK}/pr-merge" rev-parse HEAD)"
range_scan "${WORK}/pr-merge" "${resolve_base}" "${resolve_head}"
if [ "$range_exit" -eq 1 ] && printf '%s\n' "$range_log" | grep -q "gitleaks reported findings in this pull request's own commits"; then
  pass "a secret written while resolving a merge conflict inside the range was reported"
else
  fail "a secret written while resolving a merge conflict inside a pull request's range was NOT reported (exit ${range_exit})."
  range_show "merge resolution" "${resolved_secret}"
fi

# 5c. A secret already on `main` before the fork is not the pull request's: a
#     clean range passes without re-reading it. Then the same pull request
#     with a base commit that is not in the checkout must fall back to the
#     head's whole history and find it, never pass on nothing.
old_secret="$(rand 24 'A-Za-z0-9')"
range_repo "${WORK}/pr-narrow"
range_commit "${WORK}/pr-narrow" old.env "$(printf 'STRIPE_SECRET_KEY=sk_%s_%s' 'live' "${old_secret}")" "old main commit"
git -C "${WORK}/pr-narrow" checkout --quiet -b pr
range_commit "${WORK}/pr-narrow" feature.txt 'feature' "pr work"
narrow_head="$(git -C "${WORK}/pr-narrow" rev-parse HEAD)"
narrow_base="$(git -C "${WORK}/pr-narrow" rev-parse main)"
range_scan "${WORK}/pr-narrow" "${narrow_base}" "${narrow_head}"
if [ "$range_exit" -eq 0 ] && printf '%s\n' "$range_log" | grep -q "gitleaks found nothing in this pull request's own commits"; then
  pass "a clean range passed without re-reading main's history"
else
  fail "a clean pull request range did not pass (exit ${range_exit}); the range is reading more than the pull request adds."
  range_show "clean range" "${old_secret}"
fi
missing_base="$(rand 40 'a-f0-9')"
range_scan "${WORK}/pr-narrow" "${missing_base}" "${narrow_head}"
if [ "$range_exit" -eq 1 ] && printf '%s\n' "$range_log" | grep -q "gitleaks reported findings in the whole history of"; then
  pass "an unusable range fell back to the head's whole history and found what it holds"
else
  fail "a pull request range with a missing base did not fall back to the whole history (exit ${range_exit})."
  range_show "missing base" "${old_secret}"
fi

echo
if [ "$failures" -ne 0 ]; then
  echo "gitleaks self-test FAILED with ${failures} problem(s). The required secret-scanning gate is not enforcing what it claims." >&2
  exit 1
fi
echo "gitleaks self-test passed: the gate can fail, it is not noise, it can see merge commits, its log locates a finding without printing it, and a pull request's range catches what the pull request adds."
