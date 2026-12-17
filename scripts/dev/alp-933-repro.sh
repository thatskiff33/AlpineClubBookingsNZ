#!/usr/bin/env bash
# Sekreton ALP-933 reproduction probe: does a failed theme read let a pre-setup
# site draw its real menu, footer and banners on an address the setup gate does
# not claim (`/API/x.png`)?
#
# THROWAWAY AND LOCAL ONLY. It starts its own disposable PostgreSQL cluster
# (scripts/ci/disposable-postgres.sh), seeds it, and renames the `ClubTheme`
# table away to make the theme read fail. Never point it at a shared, staging
# or live database: it ignores any DATABASE_URL you set and always uses the
# disposable cluster. An EXIT trap renames the table back before the server and
# the cluster are stopped.
#
# Needs: the PostgreSQL server tools (initdb, pg_ctl, createdb, psql), curl,
# node and pnpm with this checkout's dependencies installed, and a free local
# port 3100. Environment it reads:
#   ALP933_SERVER  `dev` (default) runs `next dev`; `start` runs `next start`
#                  and needs a production build (`pnpm run build`) made first.
#   OUT            output directory (default: a new mktemp directory). It gets
#                  repro.log (one line per probe), the server, migrate and seed
#                  logs, and every response under bodies/.
# Everything else comes from `.env.example`, with test-only secrets set below.
# `next dev` rewrites AGENTS.md; `git checkout AGENTS.md` afterwards.
#
# Phases: (a) baseline; (c) table away, wait 16 s, probe twice; (d) table back,
# probe every 2 s for 20 s; (e) restart the server with the table away, probe,
# put it back, probe. Each probe requests `/API/x.png` plainly and with
# `RSC: 1` (following its redirect), and counts the holding-screen text, the
# menu titles, `FooterShell` and a banner marker in the body. Phase (f)
# (Sekreton ALP-936) restarts the server with the table away and, on a cold
# process, sends GET, POST form-urlencoded, POST multipart, POST JSON, POST
# text/plain, POST with `Next-Action: x` and PUT form-urlencoded to
# `/API/x.png`, `/dashboard/nope`, `/admin/typo`, `/pay` and `/login/nope`,
# logging status, bytes, cache-control and the same counts for each. Run it before and after the proxy change.
set -euo pipefail
cd "$(dirname "$0")/../.."

SERVER_MODE=${ALP933_SERVER:-dev}
case "$SERVER_MODE" in dev|start) ;; *) echo "ALP933_SERVER must be dev or start" >&2; exit 2 ;; esac
OUT=${OUT:-$(mktemp -d "${TMPDIR:-/tmp}/alp933-repro.XXXXXX")}
mkdir -p "$OUT/bodies"
LOG=$OUT/repro.log
: > "$LOG"
PORT=3100
BASE_URL="http://127.0.0.1:$PORT"

# Environment: the documented example values, then local test-only secrets.
while IFS= read -r line; do
  [[ $line =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
  value=${BASH_REMATCH[2]}
  value=$(printf '%s' "$value" | sed -E 's/[[:space:]]+#.*$//; s/^["'\'']//; s/["'\'']$//')
  export "${BASH_REMATCH[1]}=$value"
done < .env.example
export AUTH_SECRET=alp933-local-repro-secret-0123456789abcdef
export NEXTAUTH_SECRET=$AUTH_SECRET NEXTAUTH_URL=$BASE_URL AUTH_TRUST_HOST=true
export CRON_SECRET=alp933-cron STRIPE_SECRET_KEY=sk_test_fake NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_fake
unset SEED_THEME_COMPLETE

# shellcheck source=scripts/ci/disposable-postgres.sh
source scripts/ci/disposable-postgres.sh
start_disposable_postgres alp933pg
"${pg_runner[@]}" createdb -h 127.0.0.1 -p "$pg_port" -U postgres tac
export DATABASE_URL="postgresql://postgres@127.0.0.1:$pg_port/tac"
PSQL=(psql -h 127.0.0.1 -p "$pg_port" -U postgres -d tac -qtAX)

server_pid=""
stop_server() {
  if [ -n "$server_pid" ]; then
    kill -- -"$server_pid" 2>/dev/null || kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    server_pid=""
    sleep 2
  fi
}
restore_table() {
  if [ "$("${PSQL[@]}" -c "select to_regclass('\"ClubTheme_off\"') is not null")" = t ]; then
    "${PSQL[@]}" -c 'ALTER TABLE "ClubTheme_off" RENAME TO "ClubTheme"'
  fi
}
# Restore the table first, then stop the server, then the cluster.
trap 'restore_table || true; stop_server; stop_disposable_postgres' EXIT
table_off() { "${PSQL[@]}" -c 'ALTER TABLE "ClubTheme" RENAME TO "ClubTheme_off"'; }

NODE_ENV=development pnpm run db:migrate >"$OUT/migrate.log" 2>&1

# The seed prints its completion line but leaves a handle open, so wait for
# the line and stop it.
run_seed() { # $1 script, $2 log, $3 completion text
  NODE_ENV=development setsid pnpm run "$1" >"$2" 2>&1 &
  local pid=$!
  for _ in $(seq 1 600); do
    if grep -q "$3" "$2"; then
      kill -- -"$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || { wait "$pid"; return $?; }
    sleep 1
  done
  echo "$1 timed out" >&2
  return 1
}
run_seed db:seed "$OUT/seed.log" "Seeding complete!"

echo "completedAt: [$("${PSQL[@]}" -c 'select "completedAt" from "ClubTheme"')]" | tee -a "$LOG"
"${PSQL[@]}" -c "insert into \"SiteBanner\"(id,message,priority,\"startDate\",\"endDate\",\"updatedAt\") values ('alp933','ALP933-BANNER-MARKER','NOTIFY',current_date - 30,current_date + 30,now())"
mapfile -t MENU < <("${PSQL[@]}" -c "select trim(\"menuTitle\") from \"PageContent\" where published and coalesce(trim(\"menuTitle\"),'')<>'' order by 1")
echo "menu titles: ${MENU[*]}" | tee -a "$LOG"

start_server() {
  if [ "$SERVER_MODE" = dev ]; then
    NODE_ENV=development NODE_OPTIONS=--max-old-space-size=2048 \
      setsid pnpm exec next dev -p "$PORT" >>"$OUT/server.log" 2>&1 &
  else
    NODE_ENV=production setsid pnpm exec next start -p "$PORT" >>"$OUT/server.log" 2>&1 &
  fi
  server_pid=$!
  for _ in $(seq 1 600); do
    curl -s -m 600 -o /dev/null "$BASE_URL/API/x.png" && return 0
    sleep 1
  done
  echo "server did not start" >&2
  exit 1
}

count() { grep -oF -- "$1" "$2" | wc -l || true; }
probe() { # $1 = phase label
  local label=$1 mode body hdr status ctype menu_hits t c
  for mode in plain rsc; do
    body=$OUT/bodies/$label-$mode.html
    hdr=$OUT/bodies/$label-$mode.headers
    local extra=()
    [ "$mode" = rsc ] && extra=(-H 'RSC: 1')
    # -L follows the RSC request's 307 to `?_rsc`; -w reports the final hop.
    read -r status ctype < <(curl -sL "${extra[@]}" -D "$hdr" -o "$body" \
      -w '%{http_code} %{content_type}\n' "$BASE_URL/API/x.png")
    menu_hits=0
    for t in "${MENU[@]}"; do
      c=$(count "$t" "$body")
      menu_hits=$((menu_hits + c))
    done
    printf '%s %-12s %-5s status=%s type=%s holding=%s menu=%s footer=%s banner=%s\n' \
      "$(date -u +%FT%T.%3NZ)" "$label" "$mode" "$status" "${ctype:-none}" \
      "$(count 'Site setup in progress' "$body")" "$menu_hits" \
      "$(count 'FooterShell' "$body")" "$(count 'ALP933-BANNER-MARKER' "$body")" | tee -a "$LOG"
  done
}

# Sekreton ALP-936: one request per method and body shape, logged with its
# status, size, cache-control and chrome counts.
method_probe() { # $1 phase label, $2 shape, $3 path
  local label=$1 shape=$2 path=$3 tag body hdr status size cc menu_hits t c
  local args=()
  case "$shape" in
    get) args=(-X GET) ;;
    post-form) args=(-X POST -H 'Content-Type: application/x-www-form-urlencoded' --data-raw 'a=1') ;;
    post-multipart) args=(-X POST -F 'a=1') ;;
    post-json) args=(-X POST -H 'Content-Type: application/json' --data-raw '{"a":1}') ;;
    post-text) args=(-X POST -H 'Content-Type: text/plain' --data-raw 'a=1') ;;
    post-next-action) args=(-X POST -H 'Next-Action: x' -H 'Content-Type: text/plain' --data-raw '[]') ;;
    put-form) args=(-X PUT -H 'Content-Type: application/x-www-form-urlencoded' --data-raw 'a=1') ;;
    *) echo "unknown shape $shape" >&2; return 1 ;;
  esac
  tag=$(printf '%s' "$path" | tr -c 'A-Za-z0-9' '_')
  body=$OUT/bodies/$label-$shape-$tag.html
  hdr=$OUT/bodies/$label-$shape-$tag.headers
  : > "$body"  # curl writes no file for an empty body
  read -r status size < <(curl -s "${args[@]}" -D "$hdr" -o "$body" \
    -w '%{http_code} %{size_download}\n' "$BASE_URL$path")
  cc=$({ grep -i '^cache-control:' "$hdr" || true; } | tail -n 1 | cut -d: -f2- | tr -d '\r' | sed 's/^ *//')
  menu_hits=0
  for t in "${MENU[@]}"; do
    c=$(count "$t" "$body")
    menu_hits=$((menu_hits + c))
  done
  printf '%s %-12s %-16s %-16s status=%s bytes=%s cache-control=%s holding=%s menu=%s footer=%s banner=%s\n' \
    "$(date -u +%FT%T.%3NZ)" "$label" "$shape" "$path" "$status" "$size" "${cc:-none}" \
    "$(count 'Site setup in progress' "$body")" "$menu_hits" \
    "$(count 'FooterShell' "$body")" "$(count 'ALP933-BANNER-MARKER' "$body")" | tee -a "$LOG"
}

start_server
probe a-baseline
table_off; echo "renamed off $(date -u +%T)" | tee -a "$LOG"
sleep 16
probe c-off-1
probe c-off-2
restore_table; echo "renamed back $(date -u +%T)" | tee -a "$LOG"
for i in $(seq 1 10); do probe "d-back-$i"; sleep 2; done
stop_server
table_off; echo "e: renamed off, restarting $(date -u +%T)" | tee -a "$LOG"
start_server
probe e-cold-off
restore_table; echo "renamed back $(date -u +%T)" | tee -a "$LOG"
probe e-cold-back
stop_server
# (f) Sekreton ALP-936: a cold process with the table away. start_server's
# readiness GET is the only earlier request, so no good theme is cached.
table_off; echo "f: renamed off, restarting $(date -u +%T)" | tee -a "$LOG"
start_server
for path in /API/x.png /dashboard/nope /admin/typo /pay /login/nope; do
  for shape in get post-form post-multipart post-json post-text post-next-action put-form; do
    method_probe f-cold-off "$shape" "$path"
  done
done
restore_table; echo "renamed back $(date -u +%T)" | tee -a "$LOG"
echo "log: $LOG"
