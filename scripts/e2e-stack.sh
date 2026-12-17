#!/usr/bin/env bash
# Orchestrates the staging Docker Compose stack for the Playwright E2E suite.
#
#   scripts/e2e-stack.sh prepare   # up postgres, reset schema, migrate, seed, up app
#   scripts/e2e-stack.sh run       # run the Playwright suite against the stack
#   scripts/e2e-stack.sh test      # prepare + run
#   scripts/e2e-stack.sh down      # stop the stack and remove its volumes
#   scripts/e2e-stack.sh snapshot <file>   # CI: migrate + seed once, dump to <file>
#
# With E2E_DB_SNAPSHOT=<file>, `prepare` restores that dump (and its fixture
# date) instead of migrating and seeding: CI seeds once per run and every shard
# restores the same database in seconds (#4397; the demo seed alone took five
# minutes per job). Unset, `prepare` is unchanged.
#
# Configuration comes from an env file (default .env.staging; override with
# E2E_ENV_FILE). Copy .env.staging.example and keep placeholder provider keys —
# the suite never needs live providers. Real Stripe *test-mode* keys are only
# required for the payment specs, which otherwise skip.
#
# Safety: this only ever talks to the isolated tacbookings-staging compose
# project. It never touches the production compose project or port 5432.
set -euo pipefail

cd "$(dirname "$0")/.."

ENV_FILE="${E2E_ENV_FILE:-.env.staging}"
COMPOSE_PROJECT="${E2E_COMPOSE_PROJECT:-tacbookings-staging}"
if [[ ! "$COMPOSE_PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  echo "Invalid E2E_COMPOSE_PROJECT: expected a Docker Compose project name." >&2
  exit 1
fi
FIXTURE_DATE_FILE=".artifacts/e2e-fixture-date-${COMPOSE_PROJECT}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE — copy .env.staging.example and adjust (see docs/E2E_PLAYWRIGHT.md)." >&2
  exit 1
fi

# Parse the compose-style env file (KEY=VALUE, no shell quoting).
# shellcheck source=scripts/lib/compose-env-file.sh
. scripts/lib/compose-env-file.sh
read_compose_env_file "$ENV_FILE"

if [[ "${STRIPE_SECRET_KEY:-}" == sk_live* || "${NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY:-}" == pk_live* ]]; then
  echo "Refusing to run: live Stripe keys found in $ENV_FILE. E2E is test-mode only." >&2
  exit 1
fi

STAGING_POSTGRES_PORT="${STAGING_POSTGRES_PORT:-5433}"
STAGING_HTTP_PORT="${STAGING_HTTP_PORT:-3001}"
MAILPIT_HTTP_PORT="${MAILPIT_HTTP_PORT:-8025}"
export E2E_BASE_URL="${E2E_BASE_URL:-http://localhost:${STAGING_HTTP_PORT}}"
# Host-side view of the mailpit HTTP API, so the Playwright email-code
# two-factor spec can read back the captured code (e2e/helpers/mailpit.ts).
export E2E_MAILPIT_URL="${E2E_MAILPIT_URL:-http://localhost:${MAILPIT_HTTP_PORT}}"
# Host-side view of the compose-internal database, for migrate + seeds.
HOST_DATABASE_URL="postgresql://tac:${DB_PASSWORD}@localhost:${STAGING_POSTGRES_PORT}/tacbookings"
# Same view, exported for the Playwright process (#2420). The pre-setup project
# has to put the stack into a state no admin API can reach: `saveClubTheme()`
# deliberately never clears `ClubTheme.completedAt`, so setup can be completed
# through the app but never un-completed. The `pre-setup` project uses it and
# restores the row afterwards; the two-factor fixtures and the seeded
# membership-application resets (e2e/helpers/membership-application-reset.ts)
# use it for state no admin route can reach. Everything else drives the app over HTTP.
export E2E_DATABASE_URL="$HOST_DATABASE_URL"

# Heap ceiling for `next build` when `prepare` builds the app image (#5164).
# Compose maps NODE_BUILD_OPTIONS onto the Dockerfile's build-only NODE_OPTIONS
# arg. Value and reason: the `Build` step of `Production build` in
# .github/workflows/ci.yml; `require-test-shards.test.mjs` keeps this default
# equal to it. A non-empty value in the env file or the shell wins.
export NODE_BUILD_OPTIONS="${NODE_BUILD_OPTIONS:---max-old-space-size=8192}"

compose() {
  # scripts/load-stack.sh sets E2E_LOAD_STUB=1 so this stack also knows its
  # Stripe stub (#4940). Each branch names its whole file list on one line:
  # env-delivery-census.test.ts reads the combinations from these lines.
  if [[ "${E2E_LOAD_STUB:-}" == "1" ]]; then
    docker compose --env-file "$ENV_FILE" -p "$COMPOSE_PROJECT" \
      -f docker-compose.yml -f docker-compose.staging.yml -f load/compose.stripe-stub.yml "$@"
  else
    docker compose --env-file "$ENV_FILE" -p "$COMPOSE_PROJECT" \
      -f docker-compose.yml -f docker-compose.staging.yml "$@"
  fi
}

# Postgres up, the schema empty, and this host's Prisma client generated.
reset_database() {
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    local images
    images=$(compose config --images postgres mailpit) || images="(unavailable)"
    printf 'E2E service images: %s\n' "${images//$'\n'/ }"
  fi
  echo "==> Starting staging postgres (host port ${STAGING_POSTGRES_PORT})"
  compose up -d --wait postgres

  echo "==> Resetting database schema"
  compose exec -T postgres psql -U tac -d tacbookings -v ON_ERROR_STOP=1 \
    -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"

  echo "==> Generating Prisma client"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec prisma generate
}

# The single-lodge database every journey starts from.
seed_database() {
  echo "==> Applying migrations"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec prisma migrate deploy

  echo "==> Seeding demo data"
  ALLOW_DEMO_SEED=1 DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx --conditions=react-server prisma/demo-seed.ts

  echo "==> Seeding base data"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx --conditions=react-server prisma/seed.ts

  echo "==> Relativizing booking seasons so seeded fixtures never expire (#2117)"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx e2e/setup/relativize-seasons.ts

  echo "==> Enabling the modules the E2E journeys need"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx e2e/setup/enable-e2e-modules.ts
}

prepare() {
  if [[ -n "${E2E_DB_SNAPSHOT:-}" ]]; then
    restore_snapshot "$E2E_DB_SNAPSHOT"
  else
    capture_fixture_date
    reset_database
    seed_database
  fi

  # Never part of `seed_database`, so never inside a CI snapshot: the dump is
  # a public-repo artifact, and the store's key derives from the env file's
  # committed AUTH_SECRET (#4397). Seeded here, on each stack, from the job's
  # own secrets.
  echo "==> Seeding Stripe test-mode credentials into the encrypted store (#2082; no-op unless test keys are set)"
  DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx --conditions=react-server e2e/setup/seed-stripe-credentials.ts

  # Multi-lodge project only (E2E_MULTI_LODGE=1): provision a second active
  # lodge. Multi-lodge is core (ADR-005), so there is no module to enable.
  # Skipped by default, so the default single-lodge suite is seeded
  # byte-identically.
  if [[ "${E2E_MULTI_LODGE:-}" == "1" ]]; then
    echo "==> Provisioning second lodge (E2E_MULTI_LODGE=1)"
    DATABASE_URL="$HOST_DATABASE_URL" pnpm exec tsx --conditions=react-server e2e/setup/seed-second-lodge.ts
  fi

  echo "==> Starting app (http://localhost:${STAGING_HTTP_PORT})"
  if [[ "${E2E_SKIP_APP_BUILD:-}" == "1" ]]; then
    compose up -d --wait app
  else
    compose up -d --build --wait app
  fi
  echo "==> Stack ready"
}

# `prepare` and `run` are separate CI steps/processes. Capture one club day
# before any seed and persist it for Playwright, so club midnight cannot move
# a Monday-aligned fixture to a different week between them (#3702).
capture_fixture_date() {
  unset E2E_FIXTURE_TODAY_NZ
  E2E_FIXTURE_TODAY_NZ="$(pnpm exec tsx scripts/e2e-fixture-today.ts)"
  export E2E_FIXTURE_TODAY_NZ
  mkdir -p .artifacts
  printf '%s\n' "$E2E_FIXTURE_TODAY_NZ" > "$FIXTURE_DATE_FILE"
}

snapshot() {
  local out="$1"
  capture_fixture_date
  reset_database
  seed_database
  echo "==> Dumping the seeded database to $out"
  mkdir -p "$(dirname "$out")"
  compose exec -T postgres pg_dump -U tac -d tacbookings --format=custom --no-owner > "$out"
  cp "$FIXTURE_DATE_FILE" "$out.fixture-date"
}

restore_snapshot() {
  local dump="$1"
  if [[ ! -s "$dump" || ! -s "$dump.fixture-date" ]]; then
    echo "E2E_DB_SNAPSHOT=$dump: the dump or its fixture date is missing." >&2
    exit 1
  fi
  # The snapshot's day, never today's: its seeded fixtures are aligned to it,
  # and the seeds still to run here (the second lodge) must align to it too.
  mkdir -p .artifacts
  cp "$dump.fixture-date" "$FIXTURE_DATE_FILE"
  IFS= read -r E2E_FIXTURE_TODAY_NZ < "$FIXTURE_DATE_FILE"
  export E2E_FIXTURE_TODAY_NZ
  reset_database
  echo "==> Restoring the seeded database from $dump"
  compose exec -T postgres pg_restore -U tac -d tacbookings --no-owner --exit-on-error < "$dump"
}

run() {
  if [[ ! -f "$FIXTURE_DATE_FILE" ]]; then
    echo "Missing $FIXTURE_DATE_FILE - run prepare before run." >&2
    exit 1
  fi
  IFS= read -r E2E_FIXTURE_TODAY_NZ < "$FIXTURE_DATE_FILE"
  export E2E_FIXTURE_TODAY_NZ
  # A normal run starts from fresh browser/TOTP state. A small number of
  # ordered, same-stack evidence runs intentionally need the second command to
  # reuse the TOTP secrets created by the first command while preserving the
  # database between them. Make that exceptional behaviour explicit at the
  # call site instead of silently carrying auth state between ordinary runs.
  if [[ "${E2E_PRESERVE_AUTH_STATE:-0}" != "1" ]]; then
    rm -rf e2e/.auth
  fi
  pnpm exec playwright test "$@"
}

case "${1:-}" in
  prepare)
    prepare
    ;;
  run)
    shift
    run "$@"
    ;;
  snapshot)
    if [[ -z "${2:-}" ]]; then
      echo "Usage: scripts/e2e-stack.sh snapshot <file>" >&2
      exit 1
    fi
    snapshot "$2"
    ;;
  test)
    shift
    prepare
    run "$@"
    ;;
  down)
    compose down -v
    rm -f "$FIXTURE_DATE_FILE"
    ;;
  *)
    echo "Usage: $0 {prepare|run|test|down|snapshot <file>} [playwright args]" >&2
    exit 1
    ;;
esac
