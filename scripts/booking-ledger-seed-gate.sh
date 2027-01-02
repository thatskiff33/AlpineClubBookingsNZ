#!/usr/bin/env bash
# The booking ledger's cut-over gate, run in CI over a seeded history (#3583 PR 2;
# design docs/design/booking-ledger.md §6, §7). The same commands, in the same
# order, as the owner's runbook (docs/MAINTENANCE.md, "Back-post the booking
# ledger and open the cut-over gate"), against a throwaway database:
#
#   seed (real writers, lines stripped; #3854's group-settled children among
#   them) -> census (must be SHUT, not crash) -> the member-money trial run
#   (#4521: every booking of money and 6 paid groups ready, the one member whose
#   account credit paid part of a booking ready with it to the cent, the group
#   refunded in one old combined refund left out, every table as it was) ->
#   back-post dry run -> --apply
#   (must post every seeded booking, none CANNOT POST; #3854's group children
#   among them) -> --apply again
#   (must post nothing) -> the member-money trial run again (the same list) ->
#   acknowledgement draft (must be exactly the class instances the history is
#   built to show; never KNOWN_DEFECT_HISTORY) -> census --acknowledged
#   --fail-on-gap (must be OPEN). The database is dropped on exit.
#
# Usage: scripts/booking-ledger-seed-gate.sh <database-url>
#   The URL must pass the race-database guard (loopback, port 55442+, never 5432,
#   a name containing concurrency_race_1881); the database must not exist yet.
set -euo pipefail

url="${1:?usage: $0 <database-url>}"

# The race-database guard (src/lib/__tests__/support/race-db-url.ts), BEFORE
# anything is created, migrated or dropped.
if [[ ! "$url" =~ ^postgresql://[^@/]+@(127\.0\.0\.1|localhost):([1-9][0-9]*)/([A-Za-z0-9_]+)$ ]]; then
  echo "Refusing that URL: a loopback postgresql://user:pass@127.0.0.1:<port>/<name> URL is required." >&2
  exit 1
fi
port=$((10#${BASH_REMATCH[2]}))
database="${BASH_REMATCH[3]}"
if (( port == 5432 || port < 55442 )); then
  echo "Refusing port ${port}: use a throwaway PostgreSQL on 55442+ (never 5432)." >&2
  exit 1
fi
if [[ "$database" != *concurrency_race_1881* ]]; then
  echo "Refusing database ${database}: its name must contain concurrency_race_1881." >&2
  exit 1
fi
admin_url="${url%/*}/postgres"
work="$(mktemp -d)"

# The class instances the seeded history is built to show, and nothing else,
# each to the cent: the completed hand-back on the cash cancellation names its
# refunded column (design §6).
expected_acknowledgements='[{"bookingId":"seed-3583-cash-cancel-handback","class":"REFUND_MIRROR_HAND_BACK","cents":10000}]'

created=0
cleanup() {
  rm -rf "$work"
  if (( created == 1 )); then
    psql "$admin_url" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"${database}\" WITH (FORCE)" || true
  fi
}
trap cleanup EXIT

# One line a table: its row count and the md5 of every row. What the trial run must leave as it found.
table_hashes() {
  psql "$url" -v ON_ERROR_STOP=1 -qAt <<'SQL'
SELECT format($q$SELECT %L, count(*), md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), '')) FROM public.%I t$q$, tablename, tablename)
FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
\gexec
SQL
}

# The member-money trial run (#4521, Ledger M9). It always rolls back, and it ends 2 here because one seeded
# group is left out: its one old combined refund has no record for each joiner. $1 names its list.
member_money_trial() {
  local before after status
  before="$(table_hashes)"
  if (( $(wc -l <<< "$before") < 200 )); then
    echo "The table checksum read too few tables to prove anything." >&2
    exit 1
  fi
  set +e
  # It runs only where the installation is declared a copy and the database is named, as this throwaway one is.
  APP_ENVIRONMENT_ROLE=non-production pnpm run --silent member-money:back-post --json --copy-database "${url##*@}" > "$work/$1.txt" 2>&1
  status=$?
  set -e
  if (( status != 2 )); then
    cat "$work/$1.txt"
    echo "The member-money trial run ended ${status}, not 2 for the one seeded group that is left out." >&2
    exit 1
  fi
  after="$(table_hashes)"
  if [[ "$before" != "$after" ]]; then
    diff <(echo "$before") <(echo "$after") >&2 || true
    echo "The member-money trial run left something behind." >&2
    exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const { outcomes, membership } = JSON.parse(text.slice(text.indexOf("\n{\n") + 1));
    // Part 4 (old subscription bills and joining fees) runs in the same command. The seed builds none, so nothing of theirs may be left out.
    const membershipOut = membership.outcomes.filter((outcome) => !["SEASON_READY", "SEASON_ALREADY_POSTED", "FEE_READY"].includes(outcome.kind));
    if (membershipOut.length > 0) {
      console.error(`The trial run left out subscription bills or joining fees the seed does not build: ${JSON.stringify(membershipOut)}`);
      process.exit(1);
    }
    const of = (kind) => outcomes.filter((outcome) => outcome.kind === kind);
    const groupsOut = of("GROUP_LEFT_OUT").map((outcome) => outcome.reason).join(",");
    const found = { ready: of("READY").length, groupsReady: of("GROUP_READY").length, groupsOut, leftOut: of("LEFT_OUT").length,
      credit: of("CREDIT_READY").map(({ ledgerCents, appCents, money }) => [money.givenCents, money.spentCents, ledgerCents, appCents].join("/")).join(","), creditOut: of("CREDIT_LEFT_OUT").length + of("CREDIT_NOT_TRIED").length,
      already: of("ALREADY_POSTED").length + of("GROUP_ALREADY_POSTED").length + of("CREDIT_ALREADY_POSTED").length, notASaleWithMoney: of("NOT_A_SALE").filter((outcome) => outcome.receivedCents || outcome.givenBackCents || outcome.awaitingCents).length };
    if (found.ready !== 9 || found.groupsReady !== 6 || found.groupsOut !== "GROUP_REFUND_NOT_RECORDED" || found.credit !== "5000/5000/0/0" || found.leftOut + found.creditOut + found.already + found.notASaleWithMoney !== 0) {
      console.error(`The trial run is not the history the seed builds (9 bookings and 6 groups ready, $50.00 of one member\u0027s credit given and spent, 1 group left out): ${JSON.stringify(found)}`);
      for (const outcome of [...of("LEFT_OUT"), ...of("GROUP_LEFT_OUT"), ...of("CREDIT_LEFT_OUT"), ...of("CREDIT_NOT_TRIED")]) console.error(`  ${outcome.bookingId ?? outcome.settlementId ?? outcome.memberId} ${outcome.reason ?? "CREDIT_LEFT_OUT"}: ${outcome.detail ?? JSON.stringify(outcome.rows)}`);
      process.exit(1);
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(outcomes));
    console.log(`Trial run: ${found.ready} bookings and ${found.groupsReady} paid groups ready, 1 member with account credit ready, 1 group left out, every table as it was.`);
  ' "$work/$1.txt" "$work/$1.json"
}

echo "==> Creating and migrating ${database}"
psql "$admin_url" -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${database}\""
created=1
DATABASE_URL="$url" pnpm exec prisma migrate deploy

echo "==> Seeding the history through the real writers"
SEED_BOOKING_LEDGER_HISTORY=1 CONCURRENCY_RACE_DATABASE_URL="$url" \
  pnpm exec vitest run src/lib/__tests__/booking-ledger-history-seed.realdb.test.ts

export DATABASE_URL="$url"

echo "==> Census before the back-post: the gate must be shut (exit 2), never crash"
set +e
pnpm run --silent booking-ledger:census --fail-on-gap > "$work/census-before.txt" 2>&1
status=$?
set -e
if (( status != 2 )); then
  cat "$work/census-before.txt"
  if (( status == 0 )); then
    echo "The census passed a history with no lines: it is not measuring anything." >&2
  else
    echo "The census failed (exit ${status}) instead of reporting a shut gate." >&2
  fi
  exit 1
fi

echo "==> Member-money trial run, before any line is back-posted"
member_money_trial trial-before

echo "==> Back-post, dry run"
pnpm run --silent booking-ledger:back-post | tee "$work/dry-run.txt"

echo "==> Back-post, --apply"
pnpm run --silent booking-ledger:back-post --apply --confirm-database "$database" | tee "$work/apply.txt"
if ! grep -q "   cannot post: 0$" "$work/apply.txt"; then
  echo "The back-post could not post a seeded booking (a #3854 group-settled child among them): its history is one the live posters made." >&2
  exit 1
fi

echo "==> Back-post, --apply again: must post nothing"
pnpm run --silent booking-ledger:back-post --apply --confirm-database "$database" | tee "$work/apply-again.txt"
if ! grep -q "posted: 0 (0 line(s))" "$work/apply-again.txt"; then
  echo "A second --apply posted lines: the back-post is not idempotent." >&2
  exit 1
fi

echo "==> Member-money trial run, over the lines just back-posted: the same list"
member_money_trial trial-after
if ! cmp -s "$work/trial-before.json" "$work/trial-after.json"; then
  echo "The trial run says something else once the old ledger's lines are there." >&2
  exit 1
fi

echo "==> Acknowledgement draft: exactly the expected class instances"
pnpm run --silent booking-ledger:census --write-acknowledgement-draft "$work/acknowledged.json" > /dev/null
node -e '
  const [draftPath, expectedJson] = process.argv.slice(1);
  const draft = JSON.parse(require("node:fs").readFileSync(draftPath, "utf8"));
  const key = (entry) => `${entry.bookingId}|${entry.class}|${entry.cents}`;
  const found = draft.map(key).sort();
  const expected = JSON.parse(expectedJson).map(key).sort();
  if (JSON.stringify(found) !== JSON.stringify(expected)) {
    console.error(`The draft is not the history the seed builds.\n  expected ${JSON.stringify(expected)}\n  found    ${JSON.stringify(found)}`);
    process.exit(1);
  }
  console.log(`Acknowledging ${draft.length} expected class instance(s).`);
' "$work/acknowledged.json" "$expected_acknowledgements"

echo "==> Census after the back-post: the gate must be open"
pnpm run --silent booking-ledger:census --acknowledged "$work/acknowledged.json" --fail-on-gap
