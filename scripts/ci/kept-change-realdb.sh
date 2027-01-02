#!/usr/bin/env bash
# Runs the listed suites this change touches on disposable, loopback-only
# PostgreSQL clusters; it fails if any of those was skipped. Each suite is named
# beside what it proves.
#
# Only a listed suite that changed, or imports a changed file directly, runs
# (`directly-related-tests.mjs`, as in `sekreton-related-tests.sh`); the output
# says how many are left to PR CI, whose `realdb-all` shards run every one. The
# whole list passed Sekreton's 30-minute job limit: 98 suites took 36.6 minutes
# in a sandbox on 31 Dec 2026 with none failing (ALP-1272). Of the 30 changes
# merged before that, the most any touched was 61, and most touched under 20.
#
# `--all` runs the whole list. Run from the checkout root.
set -euo pipefail

run_all=false
case "${1:-}" in
  "") ;;
  --all) run_all=true ;;
  *) echo "Unexpected argument: $1 (usage: kept-change-realdb.sh [--all])" >&2; exit 2 ;;
esac

# The cluster start lives in one sourced helper (INV-SSOT); it sets pg_dir,
# pg_port and pg_runner and stops the cluster on exit. The suite safety guard
# requires loopback, port 55442+ (the helper's range), and this DB marker.
# shellcheck source=scripts/ci/disposable-postgres.sh
source "$(dirname "${BASH_SOURCE[0]}")/disposable-postgres.sh"
export RUN_CONCURRENCY_RACE_TESTS=1
export TMPDIR=/tmp/scratch
export NODE_OPTIONS=--max-old-space-size=1800
mkdir -p "$TMPDIR"
reports=$(mktemp -d "$TMPDIR/kept-change-reports.XXXXXX")
files=(
  # #5310: a writer adopting a refund note already recorded, raced against an inbound void.
  src/lib/__tests__/xero-refund-repair-lost-claim-void.realdb.test.ts
  # Sekreton ALP-923: the #2901 Stripe refund-note link repair raced against an inbound void of the note it repoints at.
  src/lib/__tests__/xero-refund-note-link-repair-void-race.realdb.test.ts
  # #6010: a card refund's voided note held for an officer, the spare marking, and a void landing while another note runs.
  src/lib/__tests__/card-refund-void-hold.realdb.test.ts
  src/lib/__tests__/card-refund-void-queued-note.realdb.test.ts
  # #6010: the officer's answer about it, once only and for that refund alone.
  src/lib/__tests__/card-refund-void-answer.realdb.test.ts
  # ALP-1102: a failed refund's reversal resolved by hand, its invoice made or not, and what the officer is then asked.
  src/lib/__tests__/card-refund-void-hand-resolved-reversal.realdb.test.ts
  # ALP-1160: that reversal's invoice voided in Xero and made again, its new number recorded, and what each refund is then credited.
  src/lib/__tests__/card-refund-void-replaced-reversal.realdb.test.ts
  src/lib/__tests__/resolved-voided-refund-note-coverage.realdb.test.ts
  # #4069: cash-cover evidence and snapshot coherence over the real writers.
  src/lib/__tests__/booking-cash-evidence.realdb.test.ts
  # #4069 stage 2: the booking page's and the pay link's narrative over those writers.
  src/lib/__tests__/booking-narrative-cash-cover.realdb.test.ts
  src/lib/__tests__/kept-change-capture-record.realdb.test.ts
  src/lib/__tests__/superseded-ask-invoice-carry.realdb.test.ts
  src/lib/__tests__/additional-capture-receipt.realdb.test.ts
  src/lib/__tests__/additional-capture-receipt-legs.realdb.test.ts
  src/lib/__tests__/primary-invoice-edit-race.realdb.test.ts
  src/lib/__tests__/xero-card-payment-recovery.realdb.test.ts
  # ALP-1294: a booking cancelled before it had its invoice, what is then raised, and a link save that loses its lock.
  src/lib/__tests__/cancelled-booking-invoice.realdb.test.ts
  # ALP-1430: a credit note the app made from one or two credits, synced from Xero, and the give-back and cancel after it.
  src/lib/__tests__/xero-minted-credit-note-sync.realdb.test.ts
  # #5950: an unpaid booking cancelled with its invoice cleared in Xero is no money to the nightly check; any sign of money still is.
  src/lib/__tests__/cancelled-unpaid-clearing-note-census.realdb.test.ts
  src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts
  # #5288: an unlinked Internet Banking booking's edit increase is asked for.
  src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts
  # #5529: an edit that adds a guest asks for it the same way.
  src/lib/__tests__/ib-unlinked-guest-add-ask.realdb.test.ts
  src/lib/__tests__/price-preserving-edit-preview-save.realdb.test.ts
  src/lib/__tests__/edit-quoted-figures.realdb.test.ts
  # #4930: exercise reconciliation, cancellation and group settlement after
  # moving their shared imports; a skipped suite is rejected below.
  src/lib/__tests__/capacity-race-refund-shortfall-task.realdb.test.ts
  src/lib/__tests__/booking-ledger-cancellation.realdb.test.ts
  src/lib/__tests__/booking-ledger-group-settlement.realdb.test.ts
  # #5255: the once-ever alert sweep's give-back against the alert's email row.
  src/lib/__tests__/admin-alert-once-sweep.realdb.test.ts
  # #4910: the nightly booking money check names drift and writes only its alert claims.
  src/lib/__tests__/cron-booking-money-census.realdb.test.ts
  # #5297: an alert raised while the database refuses every call, spooled to
  # disk and sent once by the sweep when it answers.
  src/lib/__tests__/admin-alert-db-outage.realdb.test.ts
  # #5391: two account mapping saves, and a save beside the import's key holder.
  src/lib/__tests__/xero-account-mapping-save-race.realdb.test.ts
  # #5298: an email a crash left QUEUED, recovered once or flagged, and the
  # requeue proof that runs the same retry job.
  src/lib/email/__tests__/stranded-queued-email.realdb.test.ts
  src/lib/__tests__/email-failure-requeue.realdb.test.ts
  # #5568: a complaint alert the retry job replays, retired once its block was lifted.
  src/lib/email/__tests__/complaint-alert-replay.realdb.test.ts
  # #5239: the Group Trip cover-freshness trigger and its evaluation races.
  src/lib/__tests__/kiosk-group-trip-freshness.realdb.test.ts
  # #5204: overpayment-backed credit spent, returned and raced over the Xero fake.
  src/lib/__tests__/xero-cash-credit-allocation.realdb.test.ts
  src/lib/__tests__/xero-cash-credit-spend-race.realdb.test.ts
  # #5204: two approvals converting one overpayment, capped under its document key.
  src/lib/__tests__/xero-cash-credit-conversion-race.realdb.test.ts
  # ALP-1212: a member merge committing while the holders of one overpayment's credit are read.
  src/lib/__tests__/xero-cash-credit-holder-merge-race.realdb.test.ts
  src/lib/__tests__/xero-cash-credit-own-money-grant.realdb.test.ts
  # #5682: the queue's deduct advice cleared by a deduction or by an approved mark, and their races.
  src/lib/__tests__/xero-cash-credit-duplicate-warnings.realdb.test.ts
  # #5527: a member's own money recorded as one Xero receipt, replayed and raced against conversion.
  src/lib/__tests__/xero-own-money-receipt.realdb.test.ts
  # #5419: an officer's Retry of a released joining fee invoice row sends the queued amount.
  src/lib/__tests__/xero-stuck-queued-request.realdb.test.ts
  # #5290: an edit's hand-back on a card payment Stripe has no record of, marked paid back.
  src/lib/__tests__/modification-refund-prepersist.realdb.test.ts
  # #5290 review: a dispute-held edit hand-back still posts no bank refund line.
  src/lib/__tests__/dispute-loss-hand-backs.realdb.test.ts
  # #5008: the deposit settle through the manual arm of the settlement body.
  src/lib/__tests__/deposit-settle.realdb.test.ts
  # #5517: a bounce read from the club's mailbox, through the real job, rule,
  # settings and credential store, with the IMAP connection faked.
  src/lib/email/__tests__/bounce-mailbox.realdb.test.ts
  # #5470: an officer's notify choice on a confirm-pending-guests charge, both
  # orders of the route and the webhook, through the real route and webhook.
  src/lib/__tests__/confirm-pending-guests-notify-choice.realdb.test.ts
  # #5233: retiring a refund-note link Xero cannot find, against its void twin.
  src/lib/__tests__/xero-refund-note-not-found.realdb.test.ts
  src/lib/__tests__/xero-refund-note-undo-retirement.realdb.test.ts
  # #5268: the developer's repair of a dead card refund no button can settle.
  src/lib/__tests__/card-refund-dead-row-repair.realdb.test.ts
  # #5466: a credit note direct on one payment and allocated to another's invoice counts once.
  src/lib/__tests__/xero-shared-note-counted-once.realdb.test.ts
  # #5685: a cancellation of the booking it was raised for, queued behind the note's sync and ahead of it.
  src/lib/__tests__/xero-shared-note-cancel.realdb.test.ts
  # ALP-1352: what the two bookings sharing it give back, through the real preview and cancellation, by card and by bank.
  src/lib/__tests__/shared-note-cancellation.realdb.test.ts
  # #5562: an edit's note voided in Xero hands the card payment on its invoice to the recount.
  src/lib/__tests__/voided-modification-note-card-recount.realdb.test.ts
  # #3911: the same void on a bank transfer with no proof of capture, raced under lock(1).
  src/lib/__tests__/voided-note-unproven-unrefund.realdb.test.ts
  # #5346: a lost release after a "processing" answer, still recoverable, and its officer wording.
  src/lib/__tests__/saved-card-claim-recovery.realdb.test.ts
  # #5628: a deleted or merged membership type's Xero item codes go with it.
  src/lib/__tests__/membership-type-xero-item-codes.realdb.test.ts
  # #5707: clearing a hut-fee item code deletes it, with its audit row in one transaction.
  src/lib/__tests__/xero-hut-fee-item-code-clear.realdb.test.ts
  # #5355: the four-way Dismiss of a bank or cash hand-back: each answer, reopen, netting and races.
  src/lib/__tests__/hand-back-dismiss-reasons.realdb.test.ts
  # ALP-907: a dismissed cancellation hand-back reopens only for the cash an appeal has not since promised.
  src/lib/__tests__/cancel-hand-back-reopen-cap.realdb.test.ts
  # ALP-921: an approved appeal's card refund counted by the cash cap from the claim, before Stripe answers.
  src/lib/__tests__/appeal-card-refund-in-flight-cap.realdb.test.ts
  # ALP-1006: a cancellation's or an edit's card refund, closed after an equal appeal's row, stays the door's.
  src/lib/__tests__/door-card-refund-attribution.realdb.test.ts
  # ALP-1012: the edit review's, duplicate capture's, late capture's and capacity race's card refunds stay the door's.
  src/lib/__tests__/door-card-refund-attribution-more.realdb.test.ts
  # ALP-1052: the change payment's and the Xero repair's late-capture refunds read what other open card refunds owe.
  src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts
  # ALP-1054: a late-capture refund in flight holds its charge back from another door's card plan.
  src/lib/__tests__/late-capture-in-flight-hold-back.realdb.test.ts
  # #5355: the hand-back suites whose dismissal now needs a reason.
  src/lib/__tests__/member-money-hand-backs.realdb.test.ts
  # #4518 (M6b): two joiners refunded at once from one group payment, one share raced, and a payment that settled nothing.
  src/lib/__tests__/member-money-group-refunds.realdb.test.ts
  # #5553: two refund notes recording one debt at once; the loser retries and records ALREADY_COVERED.
  src/lib/__tests__/refund-note-manifest-race.realdb.test.ts
  # #5478: a group child's primary invoice under live combined cover records ALREADY_COVERED, covered after release.
  src/lib/__tests__/primary-invoice-manifest-combined-cover.realdb.test.ts
  # #5721: a booking invoice replayed after a refused allocation links the card payment its first run sent, once.
  src/lib/__tests__/xero-cooldown-giveback-queued-request.realdb.test.ts
  # ALP-1125: a booking change is billed once however its settlement, an officer's retry and a slow send overlap.
  src/lib/__tests__/xero-supplementary-invoice-races.realdb.test.ts
  # #5721: the replay's create-only link write keeps a link already recorded, and racing writers leave one row.
  src/lib/__tests__/xero-object-link-create-only.realdb.test.ts
  # #5343: a late capture's per-refund notes on a bank transfer, held to its capped receipt.
  src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts
  # #5535: a dashboard refund's answer, its Undo and a later failure in the member-money journal.
  src/lib/__tests__/card-refund-dashboard-answer-journal.realdb.test.ts
  # ALP-1129: a debt the payment's other refunds already cover is held, and one nothing has paid is still sent.
  src/lib/__tests__/card-refund-debts-covered.realdb.test.ts
  # #5535: a re-send after a dashboard refund fails is held on the app's own refund made under an earlier key.
  src/lib/__tests__/card-refund-earlier-key.realdb.test.ts
  # ALP-1203: an officer's answer about a hand-made refund closes, releases or part sends the card refunds held on it, once.
  src/lib/__tests__/card-refund-part-repaid.realdb.test.ts
  src/lib/__tests__/card-refund-late-whole-webhook.realdb.test.ts
  # ALP-1286: a hand-made refund a bank payment's close had counted on fails: what the close left to it is owed again, once.
  src/lib/__tests__/card-refund-failed-after-bank-close.realdb.test.ts
  # ALP-1203: equal halves keep distinct retry keys after an immediate refusal or a later failure with a lost reply.
  src/lib/__tests__/card-refund-equal-halves-retry.realdb.test.ts
  # #5473: the journal's GST on supplementary invoices and edit credit notes, over the Xero fake.
  src/test/providers/xero-slice-document-journal-tax.realdb.test.ts
  src/lib/__tests__/xero-tax-override-safeguard.realdb.test.ts
  # #4517 (M5a): the member-credit engine's lot caps, member key and linked restores.
  src/lib/__tests__/member-money-credit.realdb.test.ts
  # #4517 (M5b): the app's credit writers post through the engine, or leave the row and name why.
  src/lib/__tests__/member-money-credit-writers.realdb.test.ts
  # #3879: a restore through the cancellation door stays a restore whatever its date, and so does a pre-marker row in the census.
  src/lib/__tests__/member-money-credit-restore.realdb.test.ts
  # #5069: the Stripe balance evidence sweep stores once under a race; the clearing report reads one snapshot and writes nothing.
  src/lib/__tests__/stripe-balance-evidence-sync.realdb.test.ts
  src/lib/__tests__/stripe-clearing-report.realdb.test.ts
  # #4520: Stripe fees and payouts posted once from that evidence, and the report balanced after them.
  src/lib/__tests__/stripe-provider-postings.realdb.test.ts
  # #4997: the interim Stripe fee and payout poster, from that evidence to the Xero fake: once, re-dated fees, held payouts.
  src/lib/__tests__/xero-stripe-provider-postings.realdb.test.ts
  # ALP-1131: a bank transfer after a cancel that settled an earlier one: owed once, or the officers told once, raced both ways.
  src/lib/__tests__/late-cash-paid-before-cancel.realdb.test.ts
  # ALP-1136: a transfer that never arrived leaves the books, and the real one after it is owed once; raced against its close and its reopen.
  src/lib/__tests__/late-cash-never-arrived.realdb.test.ts
  # ALP-1245: a late transfer beside a refund only its Xero note records: each owes its own money once, or the officers are told, raced both ways.
  src/lib/__tests__/later-cash-note-only-refund.realdb.test.ts
  # ALP-1230: a refund only its note records beside an edit's, and an unclear one held as a request: every edit door, the two answers, and the cancel raced against the sync, a hand-back's close and the answer.
  src/lib/__tests__/bank-refund-beside-its-note.realdb.test.ts
  # ALP-1253: a family join against a removal, and a billing confirm against the Xero-link flush, each forced in both orders. ALP-1263: a season row a Xero check adds under that confirm. ALP-1303: a relative invoiced, or the family marked, under it.
  src/lib/__tests__/family-membership-removal-races.realdb.test.ts
  src/lib/__tests__/subscription-flush-confirm-races.realdb.test.ts
  # ALP-1394: a joining fee's Xero payments, its void and a later invoice in the money journal, and what an older release left.
  src/lib/__tests__/joining-fee-ledger.realdb.test.ts
  # ALP-1255: an approved, unpaid request booking keeps its beds and deadline through an edit, a review release and "Confirm pending guests now".
  src/lib/__tests__/request-booking-edit-keeps-beds.realdb.test.ts
  # ALP-1276: an edit that needs an officer keeps the booking parked with its beds, no new payment starts meanwhile, and a card payment already taken is recorded; raced both ways.
  src/lib/__tests__/parked-review-edit.realdb.test.ts
  # ALP-1350: the unpaid-group clean-up leaves a joiner whose review waits for an officer until their check-in day is over; raced against a review opening.
  src/lib/__tests__/group-clean-up-open-review.realdb.test.ts
  # ALP-1281: a review approval's payment link is the booking's one live link, and its token is stored nowhere.
  src/lib/__tests__/review-approved-payment-link.realdb.test.ts
  # ALP-1265: a notice opened or acknowledged twice at once, and each against the other, one held just before its write.
  src/lib/__tests__/notice-receipt-races.realdb.test.ts
  # ALP-1299: a settings row, or the default finance categories, added by two requests at once, one held just before its insert.
  src/lib/__tests__/find-or-add-setting-races.realdb.test.ts
  # ALP-1299: a member merge against a notice the kept member opens, and a school approval against that merge.
  src/lib/__tests__/member-merge-late-key-races.realdb.test.ts
  # ALP-1269: a waiting member offered, accepting or confirmed by hand after a night has passed, and two accepts at once.
  src/lib/__tests__/waitlist-nights-left.realdb.test.ts
  # ALP-1327: a waiting member whose stay a lodge would refuse is passed over, and a rule that changes before either accept.
  src/lib/__tests__/waitlist-stay-refusal.realdb.test.ts
  # ALP-1447: a waiting member emailed once for each lodge and rule that stops an offer: repeated and raced searches, refused accepts, a stop before the send, and a retry that is no longer true.
  src/lib/__tests__/waitlist-refusal-notices.realdb.test.ts
  # ALP-1288: a booking that holds its beds pays by every door though others were overbooked onto its nights, and an officer's release raced against each payment.
  src/lib/__tests__/held-booking-pays-when-overbooked.realdb.test.ts
  # ALP-1374: a request approved on the beds it holds though others were overbooked: the same, a smaller and a larger party.
  src/lib/__tests__/held-request-approval.realdb.test.ts
  # ALP-1363: an invited member's answer, or none, when a waitlist offer moves the party to another lodge.
  src/lib/__tests__/waitlist-cross-lodge-consent.realdb.test.ts
  # ALP-1161: an organisation's paid bank transfer cancelled by an officer or a rejection: handed back by hand once, as the preview said; its card payment goes back to the card.
  src/lib/__tests__/organisation-paid-cancel-hand-back.realdb.test.ts
  # ALP-1385: a draft, a hold or a saved-card charge stops for a child's night with no adult, an invited adult's yes clears it, and each raced.
  src/lib/__tests__/children-need-an-adult-confirm.realdb.test.ts
  # ALP-1405: a member and someone with no login join a group with a child's night and no adult: beds held, nothing paid before an officer approves, an old payment link stopped, and each raced.
  src/lib/__tests__/children-need-an-adult-joins.realdb.test.ts
  # ALP-1295: an invoice Xero refused and an officer made by hand is linked by Resolve, so its payment is matched and the hold's expiry cancels nothing.
  src/lib/__tests__/xero-resolve-refused-invoice.realdb.test.ts
  # ALP-1436: an officer approves a public or school request with a child's night and no adult: a question that keeps nothing, the reason kept with the booking, and each raced.
  src/lib/__tests__/children-need-an-adult-requests.realdb.test.ts
  # ALP-1431: a hold or an approved booking with nothing to pay, booked or cancelled, and the writers that meet on it.
  src/lib/__tests__/free-hold-settle.realdb.test.ts
  # ALP-1442: an unpaid booking an edit leaves free, through every edit door: booked with its beds and its charge, refused, or cancelled; and the last bed raced for.
  src/lib/__tests__/unpaid-free-stay.realdb.test.ts
  # ALP-1376: a paid booking the full lodge cancelled emails its owner once and tells officers once, by every door, with the figures that went back.
  src/lib/__tests__/lodge-full-cancellation-notices.realdb.test.ts
  # #4521 (ALP-1421): old subscription bills and joining fees copied in by the trial run equal the same history lived through the doors, and nothing is saved.
  src/lib/__tests__/member-money-back-post-subscriptions.realdb.test.ts
)

listed=${#files[@]}
if ! $run_all; then
  # Through variables, not process substitutions, so a failed diff or listing
  # stops the job instead of reading as a change that touches nothing.
  bash "$(dirname "${BASH_SOURCE[0]}")/sekreton-prepare-base.sh"
  changed_list=$(git -c core.quotePath=false diff --name-only --diff-filter=d origin/main...HEAD)
  touched_list=""
  if [ -n "$changed_list" ]; then
    mapfile -t changed <<< "$changed_list"
    touched_list=$(printf '%s\n' "${files[@]}" | node "$(dirname "${BASH_SOURCE[0]}")/directly-related-tests.mjs" "${changed[@]}")
  fi
  if [ -z "$touched_list" ]; then
    echo "SKIPPED kept-change-realdb: none of the $listed listed suites changed or imports a changed file directly. PR CI runs them all."
    exit 0
  fi
  mapfile -t files <<< "$touched_list"
  echo "Running the ${#files[@]} of $listed listed suites that changed or import a changed file directly; PR CI runs them all."
fi

# Regenerate the client from this tree's schema: a workspace generated before a
# merge added an enum value rejects it client-side (PrismaClientValidationError).
DATABASE_URL=postgresql://localhost/unused pnpm run db:generate

# One suite needs one half: Vitest fails a shard that is dealt no file.
shards=2
if [ "${#files[@]}" -eq 1 ]; then shards=1; fi

# Each background shell owns its cluster and EXIT trap. Separate servers also
# isolate tests that count waiting locks across the whole server.
run_shard() {
  local index=$1
  start_disposable_postgres "kept-change-realdb-$index"
  "${pg_runner[@]}" createdb -h 127.0.0.1 -p "$pg_port" -U postgres concurrency_race_1881
  export DATABASE_URL="postgresql://postgres@127.0.0.1:$pg_port/concurrency_race_1881"
  export CONCURRENCY_RACE_DATABASE_URL="$DATABASE_URL"
  pnpm run db:migrate
  pnpm exec vitest run --shard="$index/$shards" --maxWorkers=1 --no-cache --reporter=json --outputFile="$reports/$index.json" "${files[@]}"
}

# The gate may signal only this shell, so it takes both halves with it. Each
# half's running command goes first, then the half, whose EXIT trap stops its
# server.
halves=()
stop_halves() {
  local half
  for half in "${halves[@]}"; do
    pkill -TERM -P "$half" 2>/dev/null || true
    kill -TERM "$half" 2>/dev/null || true
  done
  wait
}
trap stop_halves EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for ((index = 1; index <= shards; index++)); do run_shard "$index" & halves+=("$!"); done
status=0
for half in "${halves[@]}"; do wait "$half" || status=1; done
halves=()
if (( status )); then exit 1; fi

# Check the reports against the list that was to run, not just what Vitest collected.
node --input-type=module - "$reports" "$shards" "${files[@]}" <<'JS'
import { readFileSync } from "node:fs";
import { unexercisedRealdbFiles } from "./scripts/ci/check-realdb-ran.mjs";
const [, , reports, shards, ...files] = process.argv;
const testResults = Array.from({ length: Number(shards) }, (_, i) => i + 1).flatMap(index => JSON.parse(readFileSync(`${reports}/${index}.json`, "utf8")).testResults);
const problems = unexercisedRealdbFiles({ testResults }, files);
if (problems.length) throw new Error(problems.join("\n"));
console.log(`All ${files.length} selected kept-change and adjacent PostgreSQL suites ran with no skips.`);
JS
