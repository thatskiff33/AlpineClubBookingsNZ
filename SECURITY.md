# Security Policy

## Supported Version

Security fixes are accepted for the current `main` branch. Public releases are
reference snapshots of the application and should be updated before production
use.

## Reporting a Vulnerability

Do not open a public issue for a suspected vulnerability.

Report it privately through GitHub's private vulnerability reporting form for
this repository:
<https://github.com/thatskiff33/AlpineClubBookingsNZ/security/advisories/new>.
If private reporting is unavailable, contact the repository
maintainers through a private channel first and avoid including secrets,
personal data, or exploit details in public comments.

Reports should include:

- affected route, API endpoint, job, or integration
- expected and observed behaviour
- reproduction steps using non-production data
- impact assessment and any relevant logs with secrets redacted

## Security Baseline

This project uses:

- Next.js App Router with server-side route handlers
- Auth.js / NextAuth credentials sessions
- Prisma and PostgreSQL
- Stripe PaymentIntents, SetupIntents, and webhooks
- Xero OAuth and webhook integrations
- AWS SES email and SNS feedback ingestion
- gitleaks, Semgrep, pnpm audit, Trivy and CodeQL in CI

### Database roles

By default the Compose stack connects every service as the PostgreSQL superuser.
A deployment can switch to least-privilege roles (#4453): a migration role that owns
the schema, and an application role that may only INSERT and SELECT the append-only
tables, whose records are corrected by adding a row and never by rewriting one (the
booking ledger, `BookingLedgerLine`, and the audit log, `AuditLog`, are two examples;
the list is `APPEND_ONLY_RELATIONS` in `src/lib/database-roles.ts`). A narrow
audit-retention role, given to the cron leader only, is the only credential that can
anonymise or delete audit rows. A trigger lets it clear request data but never write a value.
None of the roles is a superuser or a member of a wider role. The superuser is kept
for people, and the app is never given a superuser connection string, not even for
backup restore-validation.

With the split, a leaked application credential or an injected query cannot UPDATE a
ledger line or an audit row by any route. Views over them are read-only,
`SECURITY DEFINER` routines are refused, and a trigger refuses any change to a
booking's or lodge's key. It also cannot truncate a table, change the schema, or run a
superuser-only statement. **It can still delete a booking, and deleting a booking
deletes that booking's ledger lines** through the foreign key's `ON DELETE CASCADE`.
That route is documented, not closed (#4482). `src/lib/__tests__/database-roles.realdb.test.ts`
proves all of this against PostgreSQL, in a required CI job.

To switch, follow [`DEPLOYMENT.md` → "Least-privilege database roles"](DEPLOYMENT.md#least-privilege-database-roles).
The AI Diagnostics role stays SELECT-only on its own allowlist
([ADR-007](docs/ai-diagnostics/decisions/ADR-007-least-privilege-select-only-database-credential.md)).

## Which CI security checks block a merge

Two are required protected-branch checks on `main` today, and three more are
pending an owner action (#2686, #2946) — see `AGENTS.md` → "Completion and
Merge" for the applied list, the rollout order, and the `gh api` call that reads
the live configuration rather than trusting a document:

- **`Static analysis gate`** (required today) — Semgrep, running four registry
  packs plus this repository's own rules in `.semgrep/rules/`. The same job
  first runs each custom rule against its must-fail/must-pass fixtures in
  `.semgrep/tests/`.
- **`verify`** (required today) — lint, types, `pnpm test` and the build.
- **`Dependency audit`** (**pending**) — `pnpm audit --audit-level=high` over the
  committed lockfile, run through `scripts/ci/audit-dependencies.mjs` so that
  "the advisory service was unreachable" and "this branch ships a
  vulnerability" are told apart on the first line of the output rather than
  looking identical. An unreachable service is retried and then still fails
  (#3254): green means the audit really ran. Its one non-clean pass is
  MITIGATED (#3843), under an expiring owner-approved record whose conditions
  are in [`dependency-mitigations.d/README.md`](dependency-mitigations.d/README.md);
  the advisory stays printed and the verdict never says CLEAN. It used to be a step inside `verify`, where a published
  advisory in a transitive dependency skipped every gate behind it — lint, the
  file-size ratchet, `prisma generate`, typecheck, knip, `npm test` and the
  build — on every branch, while the other required checks stayed green (#2945,
  split out in #2946). It is a job of its own for that reason and must stay one.
- **`Secret scan (gitleaks)`** (**pending**): gitleaks in one pinned container.
  On a pull request it scans the commits the pull request adds and the
  checked-out tree; on every push it scans the whole history of `main` and the
  tree (#5673). Suppressions are exact-literal, content-scoped
  allowlists in `.gitleaks.toml`; `.gitleaksignore` is deliberately empty and its
  header explains why a fingerprint is not durable here. On a pull request the
  same job also warns about any commit it adds whose author or committer email
  is not a GitHub noreply address (ALP-1007, ALP-1019), because a commit's
  emails are as public as its patch. The warning does not block the pull
  request; a commit range the step cannot read or judge still fails it.
  [`CONTRIBUTING.md`](CONTRIBUTING.md#commit-under-your-github-noreply-address)
  has the rule and the fix.
- **`Image security gate (Trivy CRITICAL)`** (**pending**) — a CRITICAL
  vulnerability in the built container image. HIGH findings are reported in the
  same job but are advisory and cannot block.

### The scheduled sweep is a different job with a different remit

`Secret scan (gitleaks)` above is the **gate**: it decides whether a change may
merge, so it is scoped to what a merge can affect.

| Event | History it scans | Also |
| --- | --- | --- |
| Pull request | every commit the pull request adds (`base..head`, merge commits included) | the checked-out tree (the merge preview); each added commit's author and committer email is reported (a warning, not a failure) if it is not a GitHub noreply address |
| Pull request whose base branch is changed | nothing new: changing the base starts no run, and a plain re-run reuses the old base and head | **needs a fresh run before it merges** (push a commit, or close and reopen); anything missed is found later by the push run on `main` and the weekly sweep |
| Push (to `main` or `epic/**`) | the whole history of `main`, merge commits included | the checked-out tree |
| Weekly sweep | every branch's whole history (`--all`) | the checked-out tree |

A pull request does not re-scan the history of `main` (#5673): that history is
the same for every pull request and is scanned on every push to `main`. Every
commit a pull request adds is still scanned, each patch on its own, so a secret
added and then removed is caught, and so is one written while resolving a
merge conflict. `scripts/ci/gitleaks-pr-range.sh` works out the range and never
passes on a range it cannot use: a malformed SHA, a shallow clone or a missing
head commit fails the job; a missing base commit, unrelated histories or an
empty range scans the head's whole history instead.

`Scheduled secret sweep` (#2852, `.github/workflows/gitleaks-scheduled.yml`) is
the **sweep**: weekly and on demand, over **every** branch's history, because a
secret on an unmerged branch of a public repository is public whether or not
anyone ever merges it. It is not a required check and cannot become one by
accident — it has no `pull_request` or `push` trigger, so it reports no status
on a pull request for branch protection to require. A finding there is a task,
not a merge freeze. That is deliberate: `--all` in the gate would let one leak
on somebody's abandoned branch redden a required check on every open pull
request, unfixable by the author (#2686).

Neither one is allowed its own scanner. The version is pinned once in
`scripts/ci/gitleaks-image.sh`, the invocation once in
`scripts/ci/gitleaks-scan.sh`, and both workflows call it; the rule set and
allowlists are the same `.gitleaks.toml` and `.gitleaksignore`. That script also
separates a scan that came back clean from a scanner that never ran, which
gitleaks itself does not — `docs/MAINTENANCE.md` states the rule and why.

The sweep's findings appear as a rule/file/line/commit table in the run summary
and as a redacted JSON artifact kept for fourteen days. `docs/MAINTENANCE.md` →
"The repository-wide secret sweep" is where to look when one turns up.

CodeQL runs as **advisory** analysis through GitHub code scanning default setup
(`actions`, `javascript`, `javascript-typescript`, `typescript`). Its findings
are investigated but never block a merge, and it does not report on pull requests
from forks.

### Reproducing the secret scan locally

Through the same scripts CI calls, so a local run and a CI run cannot disagree
about the version, the flags or the exit-code contract — which is the whole
reason the invocation has one home. Run all three scopes: they report
overlapping but different sets, because a rule that needs surrounding context
sees less in a diff hunk than in a whole file. A pull request's CI run does
scopes 2 and 3; a push does 1 and 3.

```bash
# 1. The history of main, as every push scans it. The script adds
#    `--diff-merges=first-parent` itself and refuses a caller option that would
#    change merge handling: git log emits no patch for a merge commit, and
#    about a third of this repository's commits are merges, so without it the
#    scan silently skips them, including any secret written while resolving a
#    conflict.
GITLEAKS_SCAN_LABEL="the history of main" \
GITLEAKS_LOG_OPTS="origin/main" \
  bash scripts/ci/gitleaks-scan.sh git

# 2. Your own branch's commits, exactly as the pull-request step scans them:
#    the same script, with origin/main's tip as the base. On `main` itself the
#    range is empty, so the script falls back to the whole history of HEAD
#    and says so; run it from a branch to scan just your commits.
PR_BASE_SHA="$(git rev-parse origin/main)" \
PR_HEAD_SHA="$(git rev-parse HEAD)" \
  bash scripts/ci/gitleaks-pr-range.sh

# 3. The working tree as it stands.
GITLEAKS_SCAN_LABEL="the checked-out tree" \
  bash scripts/ci/gitleaks-scan.sh dir
```

The same job's commit-identity step runs on your branch with the command in
[`CONTRIBUTING.md`](CONTRIBUTING.md#commit-under-your-github-noreply-address).
Unlike the range scan it never falls back to a whole history: an unusable range
fails, and a branch with nothing beyond `origin/main` passes and says so. A
commit under another address is a warning there, not a failure.

Note the scope is `origin/main`, not `--all`. `--all` walks every
`refs/remotes/origin/*` branch that `fetch-depth: 0` materialised, which makes
the required check hostage to a leak on somebody else's unrelated branch and
gives a different answer here than in CI. The `--all` sweep is the scheduled
job's job, and `docs/MAINTENANCE.md` carries its command.

**Reading a failed run.** When the scan finds something, the job log lists each
finding with its `RuleID`, `File`, `Line`, `Commit` (history scans only) and
`Fingerprint`; `Secret` and `Match` read `REDACTED`, because the script always
passes `--redact` alongside `--verbose` (#4766). That is enough to find the line
without Docker: open the file at that line in that commit. The `::error::` line
that follows says which scope reported it. A different message ("did NOT
complete", "walked ZERO commits", "logged a git error" or "Cannot scan this
pull request's own commits") means the scanner or the range failed, not that
you leaked something; fix the range or the checkout, do not hunt for a secret.
A warning that the job is "Scanning the head's whole history" means the range
was unusable and the fallback ran; its findings are real.
`scripts/ci/gitleaks-selftest.sh` asserts the file name, rule
id and commit appear in that log and the planted value does not.

Set `GITLEAKS_REPORT_PATH` to a path **outside this repository** for a JSON
report carrying the rule, file, line, commit and fingerprint of each finding.
The script always passes `--redact`, so the matched value comes back as the
literal string `REDACTED` — but the surrounding detail still says where a
credential is, so treat the file as sensitive and do not write it into a tree
you might commit.

To prove the scanner can still fail before trusting a green — which this
repository has needed three separate times — run the failure injection CI runs:

```bash
bash scripts/ci/gitleaks-selftest.sh
```

Never test against a live production deployment without written approval from
the deployment owner. Use local or staging environments with test Stripe keys,
Xero demo credentials, and synthetic data.
