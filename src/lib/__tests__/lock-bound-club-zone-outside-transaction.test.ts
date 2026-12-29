import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { blankLiterals } from "./support/strip-comments";
import { balancedBrackets } from "./support/balanced-brackets";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * The club's day reaches a lock-bound writer as a VALUE, never as a read taken
 * under its locks (#3123; `INV-LOCK-004`).
 *
 * ## What this protects, and why a runtime test cannot
 *
 * `INV-LOCK-004`: *"Two more cannot take one — the subscription-lockout mode
 * and the club timezone — and are resolved before the transaction opens and
 * passed in as a value instead."* Eight sites in the bed-allocation lifecycle,
 * the hosting-coverage fan-out, the lodge deactivation guard and the shared
 * guest-removal path used to answer "what day is it" from the container's
 * environment zone inside a transaction holding `pg_advisory_xact_lock(1)` and
 * the per-lodge capacity key. Each now takes a required `today`.
 *
 * A ninth joined them: the bed board's date-range parse, whose default window
 * starts at the club's day and whose product is consumed inside exactly those
 * locked transactions by `bed-allocation-approval.ts` and
 * `bed-allocation-auto-allocate.ts`. The parse itself is synchronous and never
 * ran inside a transaction — but the lazy fix for it was to make it `async` and
 * read the zone in place, which would have put a `ClubTimeSettings` query on the
 * approve path a few lines before the global key is taken, and left the next
 * caller free to invoke it from inside the span. It is covered here rather than
 * only by the census so that shape stays foreclosed.
 *
 * That fix has TWO failure modes and only one of them changes a date. Reading
 * the persisted zone in the wrong PLACE still produces the right day — and a
 * `clubTimeSettings.findUnique` on a second pooled connection, held for the
 * length of that query behind whatever the transaction locked. Member merge
 * makes the cost concrete: it runs on a 120s budget holding every affected
 * lodge key, against counterparts on Prisma's default 5s budget that are
 * REJECTED with `P2028` rather than queued.
 *
 * No runtime suite can cover the population, because most of these sixteen
 * caller files need a whole booking, member and Xero fixture to drive one line.
 * A source scan covers all of them at once, which is exactly the argument
 * `payment-link-expiry-club-zone.test.ts` makes for the four payment-link
 * writers — this is that guard, for a much larger set, and A1's
 * needs-decision item resolved in favour of having one.
 *
 * ## The money chains joined this file rather than getting their own (#3123)
 *
 * `daysUntilDate` (the cancellation refund tier) and `validatePromoCodeRules`
 * (a promotion's validity window) are both SYNCHRONOUS, PURE and
 * TRANSACTION-BOUND, which is the same shape as everything above and the same
 * reason the fix is a required parameter rather than an `await`. Between them
 * they are reached from ten and ten call sites across a dozen money modules,
 * four of the promo ones from inside a transaction that additionally holds a
 * `FOR UPDATE` lock on the promo row. Splitting them into a second, identical
 * source contract would have been two scanners to keep working instead of one.
 *
 * ## Four properties, because each of them is separately losable
 *
 * 1. **No club-zone reader inside a `$transaction` callback.** The lock rule.
 * 2. **Every caller file still reads the club's zone somewhere.** Without this,
 *    deleting the read entirely — or replacing the threaded value with
 *    `new Date()` — passes rule 1 perfectly.
 * 3. **No legacy environment-zone helper anywhere in the set.** `INV-CONFIG-002`:
 *    the day must come from the persisted setting, and `getTodayDateOnly()` /
 *    the environment zone are how it came from the container instead. ESLint's
 *    `NO_ENVIRONMENT_ZONE_IMPORT` arm covers the import; this covers the call.
 * 4. **Both of the populations above are DERIVED from the tree, not
 *    remembered.** Which spellings open a transaction, and which files call the
 *    caller-transaction wrapper, were both hand-maintained lists — so a new
 *    member of either was simply not covered and nothing said so. Twice now, a
 *    real `INV-LOCK-004` violation reached a green suite through exactly that
 *    gap. A scan finds them and the hand-written lists have to agree with it.
 *
 * The scanner is a bracket matcher, not a parser, for the reason
 * `payment-link-expiry-club-zone.test.ts` gives: a hand-rolled TypeScript
 * parser in a guard is a larger liability than the property it protects. The
 * vacuity case at the end is what catches a scanner that has stopped matching.
 */

const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Every file that resolves the club's day for one of the eight lock-bound
 * entry points. Grouped by the reader each one is entitled to, because that
 * choice is itself a measured decision (`docs/CLUB_TIME_KERNEL.md` -> "Where
 * the zone comes from") and a file in the wrong group breaks at import rather
 * than in a date.
 */
const RESOLVERS = {
  /**
   * Clean on all three reach axes (no CLI root, no `instrumentation.node.ts`
   * edge, no client bundle), or already carrying `import "server-only"` so the
   * server binding adds no hazard that is not already there.
   */
  serverBinding: [
    "src/app/api/admin/lodges/[id]/route.ts",
    "src/app/api/admin/deletion-requests/[id]/route.ts",
    "src/app/api/admin/members/bulk-update/route.ts",
    "src/app/api/bookings/[id]/guests/[guestId]/route.ts",
    // The three bed-board doors. Each resolves ONE club day before it calls the
    // date-range parse, whose window the locked writer then acts on (#3123).
    "src/app/api/admin/bed-allocation/route.ts",
    "src/app/api/admin/bed-allocation/approve/route.ts",
    "src/app/api/admin/bed-allocation/auto-allocate/route.ts",
    "src/lib/bed-allocation-beds.ts",
    "src/lib/bed-allocation-rooms.ts",
    "src/lib/member-merge.ts",
    "src/lib/member-partner-link.ts",
    "src/lib/manual-subscription-payment.ts",
    "src/lib/member-lifecycle-actions.ts",
    "src/lib/membership-cancellation-admin.ts",
    // The MONEY chains (#3123). Each of these resolves ONE club day before it
    // opens its transaction and threads it into every decision inside: the
    // cancellation refund tier (`daysUntilDate`), the late-notice change fee,
    // the reduction refund's settlement tier, and the promotion's validity
    // window. Two of the five open no transaction at all and are covered by the
    // "still reads" and "right reader" rules only.
    "src/app/api/bookings/[id]/cancel-preview/route.ts",
    "src/app/api/bookings/[id]/modify-quote/route.ts",
    "src/app/api/bookings/[id]/guests/route.ts",
    "src/app/api/promo-codes/validate/route.ts",
    "src/lib/booking-date-modification-service.ts",
    // The PERSON-NIGHT guard's doors (#3123 review). `findBookingMemberNight-
    // Conflicts` used to read the club's zone for itself, from inside nine
    // booking-write transactions holding `pg_advisory_xact_lock(1)`, the
    // per-lodge capacity key and a per-member night lock per linked guest. Each
    // of these files now resolves the day before its transaction opens and
    // threads it in; the two `modify` doors additionally supply it to the
    // transaction-AWARE services, which cannot resolve one for themselves.
    "src/app/api/bookings/route.ts",
    "src/app/api/bookings/quote/route.ts",
    "src/app/api/bookings/[id]/modify/route.ts",
    // #3232: `modify-dates` joined its `/modify` sibling here when the linked move
    // reached it. Accepting the offer moves TWO bookings in one transaction through
    // the transaction-AWARE batch service, so this route now has to resolve the
    // club's day before that transaction opens for exactly the reason the door
    // above does.
    "src/app/api/bookings/[id]/modify-dates/route.ts",
    "src/app/api/admin/booking-requests/[id]/link-conflicts/route.ts",
    "src/app/api/admin/booking-exception-requests/[id]/route.ts",
    // The AI-diagnostics booking pack. Its person-night scan and its edit-policy
    // gate both run inside `withBoundedReadOnlyTransaction`, so the day is
    // resolved by the entry point above it and threaded through.
    "src/lib/diagnostics/tools/packs/booking-evidence.ts",
  ],
  /**
   * Reachable from a CLI entry point or from `src/instrumentation.node.ts`,
   * where `@/lib/club-time/server`'s `import "server-only"` is a bare throw AT
   * IMPORT — before the job prints anything. These take the runtime reader.
   * `admin-member-detail-service.ts` is here because the file already uses it
   * and one reader per module beats two.
   */
  runtimeReader: [
    "src/lib/admin-member-detail-service.ts",
    "src/lib/member-guest-consent-service.ts",
    "src/lib/seasonal-membership-assignments.ts",
    "src/lib/xero-membership-sync.ts",
    // The MONEY chains again, on the reader their reach entitles them to
    // (#3123). `booking-cancel.ts` and `booking-create.ts` are reachable from a
    // CLI root or from `instrumentation.node.ts`; `group-cancel.ts` through
    // `payment-recovery.ts` and `waitlist.ts` through `cron-waitlist.ts`.
    // `promo.ts` is BOTH — it resolves the zone once for the member's assigned
    // promotion list and takes the day as a value on the validator path four
    // locked callers reach.
    "src/lib/booking-cancel.ts",
    "src/lib/booking-create.ts",
    "src/lib/group-cancel.ts",
    "src/lib/promo.ts",
    "src/lib/waitlist.ts",
    // The MEMBER-GUEST consent deadline (#3123, group F). This module opens no
    // transaction of its own, and that is the point: `loadMemberGuestAddPolicy`
    // is the read every one of the eight add paths already had to perform BEFORE
    // opening theirs — an ordering rule `member-guest-add-call-sites.test.ts`
    // enforces — so hanging the club's zone off the policy value puts the
    // `clubTimeSettings` query outside the global booking lock and every
    // per-lodge capacity key by construction. It takes the runtime reader
    // because `booking-request.ts` and `booking-request-quotes.ts` import it and
    // `src/instrumentation.node.ts` reaches both through the cron chain.
    "src/lib/member-guest-add-policy.ts",
    // The PERSON-NIGHT guard's doors that a cron or a CLI also reaches (#3123
    // review). The booking-request family is walked from
    // `src/instrumentation.node.ts` through the cron chain;
    // `waitlist-cross-lodge.ts` through `cron-waitlist.ts`; `group-booking.ts`
    // sits on the shared `src/lib` graph a CLI entry point reaches. Each
    // resolves the club day before its transaction opens.
    "src/lib/booking-request.ts",
    "src/lib/booking-request-quotes.ts",
    "src/lib/school-booking-request.ts",
    "src/lib/group-booking.ts",
    "src/lib/waitlist-cross-lodge.ts",
  ],
} as const;

/**
 * The modules whose lock-bound functions ONLY ever run on a caller's
 * transaction client. They take `today` and resolve NOTHING, which is what
 * makes the threading real rather than decorative: a reader added back into one
 * of these is under a lock by construction, whatever the caller did, because
 * there is no "before the transaction" reachable from in here.
 *
 * `bed-allocation-date-range.ts` is the last entry and reaches the same
 * conclusion from the other direction (#3123). It never receives a transaction
 * client at all — it is SYNCHRONOUS, so it cannot await a database read without
 * first becoming `async` and dragging its four callers with it, and its product
 * is what the locked approve and auto-allocate writers act on. "Resolve nothing"
 * is therefore the same rule here, and banning the readers keeps the `async`
 * shortcut shut.
 */
const PURE_CALLEES = [
  // M4b: the superseded-success callee takes a context; only the named root entry points resolve it.
  "src/lib/payment-recovery.ts",
  "src/lib/bed-allocation-lifecycle.ts",
  // #4927 moved the partner-share sweep out of `bed-allocation-lifecycle.ts`
  // unchanged; its three new homes stay pure so the move disarms nothing.
  "src/lib/partner-share-sweep.ts",
  "src/lib/partner-share-sweep-locks.ts",
  "src/lib/partner-share-unbacked-sweep.ts",
  "src/lib/adult-member-hosting-review.ts",
  "src/lib/booking-guest-removal-service.ts",
  "src/lib/lodge-deactivation-guard.ts",
  "src/lib/bed-allocation-date-range.ts",
  // The money callees (#3123). All three run on a caller's transaction client
  // with `pg_advisory_xact_lock(1)` and the per-lodge capacity key already held,
  // and all three take the club's day as a required parameter:
  // `calculateModificationSettlementOptions` (the reduction refund's tier),
  // `applyPromoCodeChanges` + `calculateModificationChangeFee`, and
  // `resolvePromotionsInTransaction` — which additionally holds `FOR UPDATE`
  // locks on the promo rows themselves by the time it needs the day. #3827's
  // orchestrator and the guest-acceptance re-price run under the same locks.
  "src/lib/booking-modify-settlement.ts",
  "src/lib/booking-modify-plan.ts",
  "src/lib/booking-create-promo.ts",
  "src/lib/booking-promotions.ts",
  "src/lib/booking-guest-acceptance-reprice.ts",
  // The person-night callees (#3123 review). `buildApprovalGuestCreates` runs on
  // the caller's `tx` in all three approval pipelines;
  // `booking-batch-modification-service.ts` is here for a subtler reason and is
  // the whole point of the caller-transaction rule below — it is transaction
  // AWARE, so even a read at the very top of `modifyBookingBatch` is inside a
  // transaction whenever the policy-exception approval supplies one. "Resolve
  // nothing" is the only rule that holds on every path in.
  "src/lib/booking-request-shared.ts",
  "src/lib/booking-batch-modification-service.ts",
  // #3232's linked move. It opens `prisma.$transaction` itself and drives the
  // transaction-aware batch service twice inside it, so a club-day read anywhere
  // in this file would be a `clubTimeSettings` query on a second pooled connection
  // while the global money key and the lodge capacity key are both held. It takes
  // the day its callers already resolved outside their own transactions.
  "src/lib/booking-linked-date-move-service.ts",
  // #3640's payment-ledger writers. They run inside the caller's transaction
  // whenever they are handed one (`withStoreTransaction`) - the cancel claim's,
  // with `lock(1)` held - so they resolve no club day at all.
  "src/lib/payment-transactions.ts",
  // #4217: the saved-card attempt's settle, a ledger-row writer that takes the
  // Payment row first - in the caller's locked release transaction, or a short
  // one of its own (`withStoreTransaction`). It resolves no club day.
  "src/lib/saved-card-charge-settle.ts",
  // #4162: the unwind of a voided bank-transfer refund note's allocation, run on
  // the nightly follow-up's transaction under `lock(1)` and the Payment row
  // (`withStoreTransaction`). It resolves no club day.
  "src/lib/refund-allocation-unwind.ts",
  // #4872: the booking-modification credit writes the credit, its ledger lines and
  // the Payment allocation in one `withStoreTransaction` - the caller's when it holds
  // one, under `lock(1)` - so it resolves no club day.
  "src/lib/member-credit.ts",
] as const;

/**
 * The two bed-inventory modules are BOTH — their `…WithLocksHeld` writers take
 * `today`, and the public wrapper in the same file is the caller that opens the
 * transaction and resolves it. So they are exempt from "resolve nothing" and
 * covered instead by the transaction-span rule, which is the stronger check:
 * it fails on a read in the wrong PLACE rather than on a read at all.
 */
const DUAL_ROLE_CALLEES = [
  "src/lib/bed-allocation-beds.ts",
  "src/lib/bed-allocation-rooms.ts",
] as const;

/**
 * Callees that resolve NOTHING, exactly like `PURE_CALLEES`, but which are
 * deliberately kept OUT of the legacy-spelling rule at the bottom of this file
 * (#3123).
 *
 * The reason is the one `club-time-escape-hatch-census.test.ts` learned the hard
 * way and wrote down: this repository documents each defect it removes AT the
 * site where it removed it, so the strings a plain-text scan greps for are
 * densest in exactly the files that no longer commit the defect. Both of these
 * carry a docblock naming `normalizeDateOnlyForTimeZone` and `APP_TIME_ZONE` in
 * order to explain what was wrong and why the parameter is required — and the
 * spelling rule here is a `source.includes`, with no comment stripping. Adding
 * them to `CALLEES` would fail this suite on its own postmortems.
 *
 * What actually governs the CALLS in these two files is the census ceiling,
 * which strips comments and which both of them are now at zero on. What this
 * group adds is the rule the census cannot express: that neither file ever
 * resolves the club's zone for itself.
 */
const VALUE_ONLY_CALLEES = [
  "src/lib/subscription-liability-settings-write.ts",
  "src/lib/member-subscription-defaults.ts",
  "src/lib/policies/cancellation.ts",
  "src/lib/policies/booking-route-decisions.ts",
  // The person-night guard itself, and the policy-exception approval executor
  // that drives both transaction-aware services (#3123 review). Both are here
  // rather than in `PURE_CALLEES` for the reason this group exists: each carries
  // a docblock naming `APP_TIME_ZONE` in order to explain the defect it stopped
  // committing, and the spelling rule below is a comment-blind `source.includes`.
  // What matters for them is that neither resolves the club's zone for itself —
  // which is exactly what this group asserts.
  "src/lib/booking-member-night-conflicts.ts",
  "src/lib/booking-exception-approval.ts",
  // The member-guest consent expiry clamp (#3123, group F), and it is here
  // rather than in `PURE_CALLEES` for exactly the reason above: its docblock
  // names `normalizeDateOnlyForTimeZone` in order to explain the projection it
  // stopped doing, and the spelling rule is a comment-blind `source.includes`.
  // `planMemberGuestConsentWrites` calls it from inside booking transactions
  // holding the global lock and the lodge capacity key, so what matters here is
  // that it resolves nothing for itself — which this group is what asserts.
  "src/lib/member-guest-consent.ts",
] as const;

const CALLEES = [...PURE_CALLEES, ...DUAL_ROLE_CALLEES];

const ALL_RESOLVERS = [...RESOLVERS.serverBinding, ...RESOLVERS.runtimeReader];

/** Any call that ends in a `clubTimeSettings` query. */
const CLUB_ZONE_READERS = [
  "readClubTimeZoneOutsideRequest(",
  "resolveClubTimeZoneOutsideRequest(",
  "clubTodayDateOnlyInstant(",
  "clubTimeZone(",
  "clubTime(",
  "getClubTimeZone(",
] as const;

/**
 * ONE FRAME DEEPER (#3232). Helpers that are not themselves club-zone readers, so
 * the list above cannot see them, and that reach one — or a live provider — the
 * moment they are called.
 *
 * WHY THE LIST ABOVE WAS NOT ENOUGH, measured on this very pull request. It bans
 * `readClubTimeZoneOutsideRequest(` and its siblings inside a transaction-aware
 * service, and `booking-batch-modification-service.ts` was correctly in that
 * population and correctly contained none of them. Its preamble called three
 * helpers that each did, indirectly:
 * `assertProposedDateEditClearsXeroLockDate` (the club zone, the module flags,
 * the Xero connection and, on a cold cache, `getXeroLockDates` — a real HTTPS
 * round trip with a possible OAuth refresh), `loadMemberGuestAddPolicy` (the club
 * zone, and its own header says it must be called before the caller's
 * transaction) and `resolveSubscriptionLockoutMode` (which `INV-LOCK-004` names
 * explicitly, and which can refresh the financial year from Xero). Every one of
 * them ran INSIDE the caller's transaction under `pg_advisory_xact_lock(1)` and
 * the per-lodge capacity key, because the preamble sits above
 * `withOptionalTransaction` and that reads as "before the transaction" while
 * being false for a caller that supplies one. The census stopped exactly one
 * frame short of it.
 *
 * A NAMED LIST RATHER THAN A CALL-GRAPH WALK, for the reason this file already
 * gives about parsers: a transitive resolver in a guard is a larger liability
 * than the property it protects. The list is short because the set is short —
 * these are the club's settings singletons and its one provider read.
 */
const LOCK_BOUND_INDIRECT_RESOLVERS = [
  "loadMemberGuestAddPolicy(",
  "resolveSubscriptionLockoutMode(",
  "resolveXeroLockDateFacts(",
  // #3232 fix round: a MODULE-CLIENT booking read, and therefore the same hazard
  // as the settings reads beside it — a second pooled connection taken while the
  // global money key and the per-lodge capacity key are both held. It was missing
  // from this list, so the one thing stopping it being called from inside a
  // transaction was that nobody had.
  "readXeroLockGuardDateEditBooking(",
  "getXeroLockDates(",
  "assertCheckInClearsXeroLockDate(",
  "assertProposedCheckInClearsXeroLockDate(",
  "assertProposedDateEditClearsXeroLockDate(",
  // #4627 (Ledger M3b): the journal's posting context reads the club zone (unless
  // handed one), the club format and the tax setting through the module client.
  "resolveBookingMoneyPostingContext(",
  "resolveBookingDoorClock(",
  // #5604: the club's financial year-end. Each resolves the override and, with
  // none set, may read the Xero organisation, so the month is resolved before
  // the transaction and handed in as a value, the same as the zone.
  "clubFinancialYearEndMonth(",
  "refreshFinancialYearConfig(",
  "clubCurrentSeason(",
  "clubCurrentSeasonUnderOverride(",
  "clubCurrentSeasonYear(",
  "clubSeasonOfStoredDate(",
  "financialYearEndMonthWithoutProvider(",
] as const;

/**
 * The ONE function in each pure callee that is allowed to call them, because it
 * is the function a caller runs BEFORE opening its transaction.
 *
 * `prepareBookingBatchModification` exists for exactly this: it is what
 * `modifyBookingBatch` calls when it owns its transaction, and what a caller that
 * supplies one must call itself and hand in as `preTransaction` — which that
 * service now REFUSES a caller transaction without. Confining the calls to one
 * named function is what makes this rule checkable at all; the alternative was a
 * scan that could not tell a preamble read from an in-transaction one, which is
 * the gap that let this through.
 */
const PRE_TRANSACTION_RESOLVER_HOMES: Readonly<
  Record<string, readonly string[]>
> = {
  "src/lib/payment-recovery.ts": ["handoffSucceededSupersededIntentToRefund", "processRefundSupersededPaymentOperation"],
  // #4516 (M4c): the card refund writers' journal context, read before their transaction and only on the root client.
  "src/lib/payment-transactions.ts": ["resolveCardRefundJournalBeforeTransaction"],
  "src/lib/booking-batch-modification-service.ts": [
    "prepareBookingBatchModification",
    // The STANDALONE path's own pre-transaction resolver (#3232 fix round). It is
    // reached only where the caller supplied no transaction — the `else` branch of
    // `if (preTransaction)` — so its one light booking read really does happen
    // before anything is opened. A caller that supplies a transaction never enters
    // it; that path decides from the facts it was handed, reading nothing.
    "resolveOrdinaryXeroLockDateGuard",
  ],
  // The approval's own pre-transaction resolver, called by the route BEFORE
  // `approveAndExecutePolicyExceptionRequest` opens its transaction and handed in
  // on the context — the same arrangement, predating #3232, and its own comment
  // says so at the call.
  "src/lib/booking-exception-approval.ts": ["resolveNewBookingExecutionParams"],
  // #4517 (M5c): an adjustment review opens its own transaction; its journal context is read here, before it.
  "src/lib/member-credit.ts": ["resolveAdjustmentReviewJournal"],
};

/**
 * The legacy environment-zone spellings this issue retires. The config constant
 * itself was on this list until #3567 deleted its module, which no production
 * file can now import.
 */
const ENVIRONMENT_ZONE_SPELLINGS = [
  "getTodayDateOnly(",
  "normalizeDateOnlyForTimeZone(",
  "todayDateOnlyForTimeZone(",
] as const;

function read(file: string): string {
  return readFileSync(path.join(REPO_ROOT, file), "utf8");
}

/**
 * Every tracked production source file under `src/`, read once.
 *
 * Same walk shape as `club-time-escape-hatch-census.test.ts`, and here for the
 * reason Finding 3 of the #3123 delta review gave: the two populations this file
 * polices — which wrappers open a transaction, and which files call the
 * caller-transaction one — were both REMEMBERED, so a new member of either was
 * simply not covered and nothing said so. They are derived from the tree below,
 * and the hand-written lists above are then a second instrument that can only
 * agree with the scan by both being right.
 */
function walkProductionSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") {
        walkProductionSources(full, out);
      }
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(path.relative(REPO_ROOT, full).replaceAll("\\", "/"));
    }
  }
  return out;
}

const PRODUCTION_SOURCES: ReadonlyMap<string, string> = new Map(
  walkProductionSources(path.join(REPO_ROOT, "src")).map((file) => [
    file,
    read(file),
  ]),
);

/**
 * Every call that OPENS a transaction whose callback body then runs inside it.
 *
 * `$transaction(` is the obvious one. `withOptionalTransaction(` is the one the
 * #3123 review caught this guard missing, and it is worth stating why the miss
 * mattered: `src/lib/db-transaction.ts` runs its callback inside the caller's
 * `tx` when one is supplied and opens `prisma.$transaction` otherwise, so its
 * callback body is inside a transaction on BOTH paths while containing the
 * literal `$transaction(` on NEITHER. A detector keyed on one spelling reported
 * green over exactly the wrapper it existed to police.
 *
 * `withBoundedReadOnlyTransaction(` is the one the DELTA review caught this
 * guard still missing, and it matters for the same reason twice over. It opens a
 * real `prisma.$transaction` at `RepeatableRead` under a statement timeout
 * (`src/lib/diagnostics/tools/read-only-transaction.ts`), so its callback body is
 * inside a transaction while containing the literal `$transaction(` nowhere — and
 * it is the exact wrapper `booking-evidence.ts` had been hiding behind before the
 * fix. With it absent, moving that file's `clubTodayDateOnlyInstant()` back inside
 * the callback — the precise pre-fix `INV-LOCK-004` violation — produced ZERO
 * offenders: rule 2 keys only on `withOptionalTransaction`, rules 3 and 6 do not
 * cover resolvers, and rule 4 still saw a read somewhere in the file. Adding it
 * makes the mutation fail loudly and names the site.
 *
 * WHY THE OPENER SET IS THE WHOLE POPULATION AND NOT A SAMPLE. Both members were
 * found only after each had already let a real defect through, so the set is
 * derived rather than remembered: a scan of every tracked non-test source file
 * for a function-like declaration whose body contains `$transaction(` and whose
 * parameters include a function-typed one returns exactly these two. Re-run that
 * scan whenever a transaction helper is added — a wrapper this list has not heard
 * of is a span this file cannot see into.
 *
 * `withStoreTransaction(` is the third (#3640, `db-transaction.ts`): the
 * payment-ledger writers commit a card refund's rows, its mirror
 * compare-and-set and the payment aggregate together, inside the caller's
 * transaction or one of their own. The scan below named its predecessor the day
 * it was written, which is the point of deriving the set.
 */
const TRANSACTION_OPENERS = [
  "$transaction(",
  // #5433 PR 4: the split guest link's re-issue runs its caller's `recordOwed`
  // in its lodge-lock transaction (the owed link's recovery records the new
  // link's marker there).
  "prepareSplitGuestPaymentLinkReissue(",
  "withOptionalTransaction(",
  "withBoundedReadOnlyTransaction(",
  "withStoreTransaction(",
  // #3462: Mark failed runs its caller's audit callback inside its transaction.
  "markStaleRunningXeroOperationFailed(",
  // #3454: the credential store's composition point, and the Xero verify-reset
  // that composes a credential write with the token destruction it causes.
  "withCredentialTransaction(",
  "withXeroVerifyReset(",
  // #3954 round 4: the door's re-issue mint and the recovery runner's claim
  // hold each write their caller's rows inside their fenced transaction.
  "writeAskUnderDoorRecovery(",
  "holdAdditionalIntentRecoveryClaim(",
  // #4442: the inline minters' queue writes their caller's rows inside the
  // transaction that re-reads the carried balance under the global key.
  "withAdditionalAskQueueTransaction(",
  // #4125, #4145: a card refund row's close runs its caller's close callback in
  // the transaction that also writes the REFUNDED event - the generic helper,
  // the capacity race's and the member cancel runner's.
  "closeRefundRowRecordingEvent(",
  "closeCapacityRaceRefundRecordingEvent(",
  "closeCancellationRefundAfterReplay(",
  // #4285 review 7: one read-only snapshot, run around its caller's reads.
  "withReadOnlySnapshot(",
  // #4279, #5289 B: a completion that adopts a refund note or records a note's
  // own allocation runs its claim, pointer, links and decision inside the
  // transaction that took the Payment rows first.
  "completeUnderPaymentRows(",
  // #5005 (child B): the manual reversal runs its caller's `beforeReverse`
  // under its locks (a paid-booking import's batch reversal claims its row).
  "reverseManualBookingPayment(",
  // #4993, #5346: a saved-card claim release runs its caller's work under
  // global then lodge locks. Its inline return-type braces hid it from the
  // wrapper scan until #5346 named the type.
  "runSavedCardClaimRelease(",
  // ALP-1257: a gap invoice's queue decision runs with the close of the
  // treasurer's task in one transaction, so a lost close rolls the row back.
  "queueForShortfallTask(",
  // #5553: a refund document's manifest is planned by its caller's callback in
  // the short transaction that writes it, and once more if it lost a race.
  "recordInOwnTransaction(",
  // #3911: a voided note's un-refund with no proof of capture runs the
  // recount's re-read of the note's rows under lock(1) then the Payment row.
  "decideUnprovenUnrefund(",
  // ALP-1206: the credit-deduction correction's fence, line and completion
  // writes, each under the credit key of the member who holds it now.
  "underCorrectionOwner(",
] as const;

/**
 * The body of every transaction-opening call's argument list in a source file,
 * with the line the call starts on.
 *
 * Comments and string literals are skipped so an opener inside either cannot
 * open a phantom span, and a bracket inside either cannot close a real one.
 * Same shape as `payment-link-expiry-club-zone.test.ts`'s scanner, and
 * deliberately not a parser.
 */
function transactionCallbackSpans(
  source: string,
): Array<{ line: number; body: string }> {
  const masked = blankLiterals(source);
  const spans: Array<{ line: number; body: string }> = [];
  for (const needle of TRANSACTION_OPENERS) {
    spans.push(...spansForOpener(masked, needle));
  }
  return spans;
}

/**
 * One opener's spans, over text that has ALREADY been blanked.
 *
 * The walk is a plain bracket count because it is handed blanked text: the
 * comment and quote branches this function used to carry are the shared
 * blanker's job since #3180, and it does that job better. None of the three
 * private copies — this file's, `payment-link-expiry-club-zone.test.ts`'s and
 * `xero-object-url-write-guard.test.ts`'s — recognised a REGEX LITERAL, so
 * `.replace(/\//g, "_")` read as a line comment and took the rest of its line
 * with it. Every one of the three scans `src/`, where that shape is live.
 *
 * The reported body is the BLANKED text rather than the original, and that is
 * the behaviour change worth knowing about: a reader NAMED IN A DOCBLOCK inside
 * a transaction callback used to be an offender. This repository documents each
 * defect at the site where it removed it, so that was always the direction a
 * false positive here would come from.
 */
function spansForOpener(
  masked: string,
  NEEDLE: string,
): Array<{ line: number; body: string }> {
  const spans: Array<{ line: number; body: string }> = [];

  for (
    let at = masked.indexOf(NEEDLE);
    at !== -1;
    at = masked.indexOf(NEEDLE, at + 1)
  ) {
    const open = at + NEEDLE.length - 1;
    const { end } = balancedBrackets(masked, open, masked);
    spans.push({
      line: masked.slice(0, at).split("\n").length,
      body: masked.slice(open + 1, end),
    });
  }

  return spans;
}

/**
 * The callback-opening wrappers whose ENCLOSING FUNCTION is inside a transaction
 * whenever a caller supplies one: `withOptionalTransaction`, whose whole reason
 * for existing is that the caller may already have opened the transaction
 * (#2525), and its sibling `withStoreTransaction` (#3640), which joins the
 * transaction its `store` already is.
 */
const CALLER_TRANSACTION_WRAPPERS = [
  "withOptionalTransaction(",
  "withStoreTransaction(",
] as const;

/** Column-0 declarations, which is where this codebase's exported services live. */
const TOP_LEVEL_DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\b/gm;

/**
 * The WHOLE BODY of every top-level declaration that hands a caller-supplied
 * transaction to a wrapper — because on that path the transaction is already
 * open when control enters the function, so "above the wrapper call" is not
 * "outside the transaction".
 *
 * This is the rule the #3123 review's Finding 2 needed and the span scanner
 * above could never express. `modifyBookingBatch` read the club's zone at its
 * own line 375, thirteen lines ABOVE `withOptionalTransaction(callerTx, …)`,
 * and every lexical check agreed that was outside the transaction. It was not:
 * `approveAndExecutePolicyExceptionRequest` calls that service with ITS
 * transaction, holding `pg_advisory_xact_lock(1)` and the per-lodge capacity
 * key, so the read took a second pooled connection under both. There is no
 * position inside such a function that is outside the transaction on every path
 * in, which is why the only rule that holds is "resolve nothing here at all"
 * and the day arrives as a required parameter.
 *
 * The boundary heuristic is column-0 declarations rather than a parser, for the
 * reason the file gives above. Getting it wrong can only make a span LARGER —
 * a missed boundary merges two declarations — so it fails towards refusing a
 * read, never towards permitting one.
 */
function callerTransactionSpans(
  source: string,
): Array<{ line: number; body: string }> {
  const masked = blankLiterals(source);
  const starts = [...masked.matchAll(TOP_LEVEL_DECLARATION)].map(
    (match) => match.index ?? 0,
  );
  const seen = new Set<number>();
  const spans: Array<{ line: number; body: string }> = [];

  for (const wrapper of CALLER_TRANSACTION_WRAPPERS) {
    for (
      let at = masked.indexOf(wrapper);
      at !== -1;
      at = masked.indexOf(wrapper, at + 1)
    ) {
      let start = 0;
      for (const candidate of starts) {
        if (candidate <= at) start = candidate;
        else break;
      }
      if (seen.has(start)) continue;
      seen.add(start);
      const end = starts.find((candidate) => candidate > start) ?? masked.length;
      spans.push({
        // The BLANKED text, at the same offsets. That is the whole promise
        // of the shared blanker (#3180): `masked.length` is `source.length`,
        // so every index still names the character it named.
        line: masked.slice(0, start).split("\n").length,
        body: masked.slice(start, end),
      });
    }
  }

  return spans;
}

/**
 * A function-like declaration head, in either spelling this codebase uses:
 * `function name(` and `const name = (`, with or without `export`, `async` and a
 * type parameter list. Deliberately not a parser, for the reason this file gives
 * above — and it only has to be good enough to FIND a wrapper, because a wrapper
 * it finds and cannot classify fails the census loudly rather than quietly.
 */
const FUNCTION_DECLARATION =
  /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(|(?:^|\n)\s*(?:export\s+)?const\s+(\w+)\s*(?::[^=\n]*)?=\s*(?:async\s+)?(?:<[^>]*>)?\s*\(/g;

/**
 * The index of the bracket closing the one at `from`. `source` is masked text
 * and is its own structure. Throws when the bracket is unbalanced or `from` is
 * not an opening bracket, so a scan this file cannot read fails loudly.
 */
function closingBracket(
  source: string,
  from: number,
): number {
  return balancedBrackets(source, from, source).end;
}

/**
 * The span of one named top-level function's body, by the same bracket matching
 * the rest of this file uses (#3232). `null` when the name is not declared here,
 * which is itself reported by the vacuity check.
 */
function functionSpan(
  source: string,
  name: string,
): { start: number; end: number } | null {
  for (const opener of [
    `function ${name}(`,
    `const ${name} = (`,
    `const ${name} = async (`,
  ]) {
    const at = source.indexOf(opener);
    if (at === -1) continue;
    // Past the PARAMETER LIST first: a signature like `(options: { … })` puts an
    // object brace before the body's, and matching that one instead reports a
    // span that ends before the function does — which is how the first draft of
    // this helper judged its own allowed home to be out of bounds.
    const parenClose = closingBracket(source, at + opener.length - 1);
    const brace = source.indexOf("{", parenClose);
    if (brace === -1) continue;
    return { start: brace, end: closingBracket(source, brace) };
  }
  return null;
}

/**
 * The name of every function in this source that OPENS a transaction behind its
 * own name: it takes a callback parameter and its body calls `$transaction(`.
 *
 * This is the instrument that stops `TRANSACTION_OPENERS` being a memory.
 * `withOptionalTransaction` and `withBoundedReadOnlyTransaction` were each found
 * only AFTER it had let a real `INV-LOCK-004` violation through a green suite —
 * the first in the #3123 review, the second in the delta review of that fix — so
 * waiting for the third to announce itself the same way is not a plan.
 *
 * Brackets are matched on the comment-and-string-masked source so a brace in a
 * docblock or a template literal cannot move a boundary.
 */
function transactionWrapperNames(source: string): string[] {
  const masked = blankLiterals(source);
  if (!masked.includes("$transaction(")) return [];
  const names: string[] = [];

  for (const match of masked.matchAll(FUNCTION_DECLARATION)) {
    const name = match[1] ?? match[2];
    const paramsOpen = (match.index ?? 0) + match[0].length - 1;
    const paramsEnd = closingBracket(masked, paramsOpen);

    // A callback parameter — the thing that makes this a wrapper rather than a
    // function that merely happens to use a transaction internally.
    if (!masked.slice(paramsOpen + 1, paramsEnd).includes("=>")) continue;

    const bodyOpen = masked.indexOf("{", paramsEnd);
    if (bodyOpen === -1) continue;
    const bodyEnd = closingBracket(masked, bodyOpen);
    const body = masked.slice(bodyOpen, bodyEnd);
    if (body.includes("$transaction(")) names.push(name);
  }

  return names;
}

/** `withOptionalTransaction` -> `withOptionalTransaction`. */
const CALLER_TRANSACTION_WRAPPER_NAMES = CALLER_TRANSACTION_WRAPPERS.map(
  (wrapper) => wrapper.slice(0, -1),
);

/**
 * Every production file that CALLS a caller-transaction wrapper — the population
 * rule 2 has to run over, derived rather than remembered.
 *
 * The file that DEFINES the wrapper is not a caller of it. It is excluded by its
 * declaration rather than by path, so moving `db-transaction.ts` does not
 * silently turn its own definition into an offender.
 */
function callerTransactionWrapperCallers(): string[] {
  const callers: string[] = [];

  for (const [file, source] of PRODUCTION_SOURCES) {
    const masked = blankLiterals(source);
    if (!CALLER_TRANSACTION_WRAPPERS.some((call) => masked.includes(call))) {
      continue;
    }
    const defines = CALLER_TRANSACTION_WRAPPER_NAMES.some((name) =>
      new RegExp(`function\\s+${name}\\b`).test(masked),
    );
    if (!defines) callers.push(file);
  }

  return callers;
}

/**
 * The files rule 2 runs over: the hand-classified set, UNION every caller the
 * scan above found. The union is what makes a new call site covered from the
 * moment it is written; the assertion in "the guard's populations are derived
 * from the tree" is what makes somebody classify it into the right list, so the
 * grouping rules 3 to 6 depend on stay true.
 */
const CALLER_TRANSACTION_POPULATION = [
  ...new Set([
    ...ALL_RESOLVERS,
    ...PURE_CALLEES,
    ...DUAL_ROLE_CALLEES,
    ...VALUE_ONLY_CALLEES,
    ...callerTransactionWrapperCallers(),
  ]),
];

describe("the club's day is resolved outside the locks and threaded in (#3123)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  it("reads the club's zone outside every transaction, in every resolver", () => {
    const offenders: string[] = [];

    for (const file of ALL_RESOLVERS) {
      const source = read(file);
      for (const span of transactionCallbackSpans(source)) {
        for (const reader of CLUB_ZONE_READERS) {
          if (span.body.includes(reader)) {
            offenders.push(`${file}:${span.line} (${reader})`);
          }
        }
      }
    }

    expect(
      offenders,
      "A club-zone read inside a `$transaction` callback holds a " +
        "`clubTimeSettings` query under whatever that transaction locked — " +
        "`pg_advisory_xact_lock(1)`, every affected lodge capacity key, and on " +
        "the merge path a `Member … FOR UPDATE` held for up to 120 seconds. " +
        "Resolve the club's day BEFORE the transaction and pass it in as the " +
        "required `today`: `INV-LOCK-004`, and " +
        "`docs/CONCURRENCY_AND_LOCKING.md` -> \"Which client reads the club's " +
        'timezone".',
    ).toEqual([]);
  });

  it("a transaction-AWARE service resolves nothing anywhere in its body", () => {
    // Finding 2 of the #3123 review, and the hole that let it through. See
    // `callerTransactionSpans` for the full reasoning.
    const offenders: string[] = [];

    for (const file of CALLER_TRANSACTION_POPULATION) {
      const source = read(file);
      for (const span of callerTransactionSpans(source)) {
        for (const reader of CLUB_ZONE_READERS) {
          if (span.body.includes(reader)) {
            offenders.push(`${file}:${span.line} (${reader})`);
          }
        }
      }
    }

    expect(
      offenders,
      "This function hands a CALLER-SUPPLIED transaction to " +
        "`withOptionalTransaction`, so on that path the transaction is already " +
        "open when control enters it — a club-zone read ANYWHERE in the body, " +
        "including above the wrapper call, runs a `clubTimeSettings` query on " +
        "the module client and takes a SECOND pooled connection under " +
        "`pg_advisory_xact_lock(1)` and the per-lodge capacity key the caller " +
        "already holds. With the pool at N and N such writers in flight they " +
        "all reach `pool_timeout`, and the zone reader is fail-soft, so the " +
        "symptom is the WRONG club day rather than an error. There is no " +
        'position in such a function that is outside the transaction on every ' +
        "path: take the day as a required parameter instead (`INV-LOCK-004`).",
    ).toEqual([]);
  });

  it("the guard's populations are derived from the tree, not remembered", () => {
    // Finding 3 of the #3123 DELTA review. Both lists this file scans with were
    // hand-maintained, and nothing compared either against the tree — so a new
    // transaction wrapper, or a new caller of the caller-transaction one, was
    // simply not covered and the suite stayed green about it. Two instruments
    // that can only agree by both being right.
    const unlistedWrappers: string[] = [];
    let wrappersFound = 0;

    for (const [file, source] of PRODUCTION_SOURCES) {
      for (const name of transactionWrapperNames(source)) {
        wrappersFound += 1;
        if (!(TRANSACTION_OPENERS as readonly string[]).includes(`${name}(`)) {
          unlistedWrappers.push(`${file} (${name})`);
        }
      }
    }

    expect(
      unlistedWrappers,
      "This function opens a `$transaction` behind its own name and takes a " +
        "callback, so its callback body is inside a transaction while " +
        "containing the literal `$transaction(` nowhere — and " +
        "`TRANSACTION_OPENERS` has not heard of it, which means the " +
        "outside-the-transaction rule cannot see into a single one of its " +
        "spans. Add it there. This is how `withOptionalTransaction` and " +
        "`withBoundedReadOnlyTransaction` each hid a real `INV-LOCK-004` " +
        "violation behind a green suite, and the point of this check is that " +
        "the third one is caught the day it is written instead.",
    ).toEqual([]);

    // Vacuity: a scanner that stopped matching would report no unlisted
    // wrappers just as loudly as a clean tree.
    expect(wrappersFound).toBeGreaterThanOrEqual(2);

    const unclassifiedCallers = callerTransactionWrapperCallers().filter(
      (file) =>
        !(
          [
            ...ALL_RESOLVERS,
            ...PURE_CALLEES,
            ...DUAL_ROLE_CALLEES,
            ...VALUE_ONLY_CALLEES,
          ] as readonly string[]
        ).includes(file),
    );

    expect(
      unclassifiedCallers,
      `This file calls ${CALLER_TRANSACTION_WRAPPER_NAMES.join(", ")} and is ` +
        "named in none of the lists at the top of this suite. The rule above " +
        "already covers it — the population is the union — but the lists are " +
        "what the OTHER rules run over, and which list a file belongs in is a " +
        "real decision: a resolver reads the club's zone and is checked for " +
        "the right reader, a callee resolves nothing at all. Put it in one " +
        "(`INV-LOCK-004`).",
    ).toEqual([]);
  });

  it("the callees resolve nothing at all — they only take the day they are given", () => {
    const offenders: string[] = [];

    for (const file of [...PURE_CALLEES, ...VALUE_ONLY_CALLEES]) {
      const source = read(file);
      for (const reader of CLUB_ZONE_READERS) {
        if (source.includes(reader)) offenders.push(`${file} (${reader})`);
      }
    }

    expect(
      offenders,
      "These modules run on the CALLER's transaction client with its locks " +
        "already held, so any zone read added to one of them is under a lock " +
        "by construction — there is no 'before the transaction' available from " +
        "in here. The day arrives as a required `today` parameter instead " +
        "(#3123, `INV-LOCK-004`).",
    ).toEqual([]);
  });

  it("the callees do not call anything that resolves for them, either (#3232)", () => {
    // The direct rule above and this one are separately losable, and this is the
    // one that was lost: a file with no zone reader in it whose preamble called
    // three helpers that each had one. See `LOCK_BOUND_INDIRECT_RESOLVERS`.
    const offenders: string[] = [];

    for (const file of [...PURE_CALLEES, ...VALUE_ONLY_CALLEES]) {
      const source = blankLiterals(read(file));
      const homes = (PRE_TRANSACTION_RESOLVER_HOMES[file] ?? []).map((name) =>
        functionSpan(source, name),
      );
      for (const resolver of LOCK_BOUND_INDIRECT_RESOLVERS) {
        let at = source.indexOf(resolver);
        while (at !== -1) {
          const allowed = homes.some(
            (span) => span !== null && at > span.start && at < span.end,
          );
          if (!allowed) {
            offenders.push(
              `${file}:${source.slice(0, at).split("\n").length} (${resolver})`,
            );
          }
          at = source.indexOf(resolver, at + 1);
        }
      }
    }

    expect(
      offenders,
      "These modules run on a CALLER's transaction client with its locks already " +
        "held, so a helper called from one of them that reads the club's " +
        "settings, its module flags or the Xero organisation does that work " +
        "INSIDE the transaction — a second pooled connection under " +
        "`pg_advisory_xact_lock(1)` and the per-lodge capacity key, and in the " +
        "Xero case an outbound HTTPS request the club's whole money path then " +
        "serialises behind. Banning the readers themselves was not enough: this " +
        "is the frame the #3232 review found the census stopping one short of. " +
        "Put the call in the module's named pre-transaction function " +
        "(`PRE_TRANSACTION_RESOLVER_HOMES`) and have the caller hand the answers " +
        "in as values (`INV-LOCK-004`).",
    ).toEqual([]);

    // NOT VACUOUS, and this half is what says so. A rule keyed on spellings that
    // appear nowhere passes for the wrong reason forever, and a `functionSpan`
    // that stopped matching would fail this rather than the one above (a null
    // span makes every call an offender, so the matcher fails closed). The
    // batch service's pre-transaction function really does own all three of the
    // reads that used to sit in a preamble the caller's transaction had already
    // opened.
    const prepared = blankLiterals(
      read("src/lib/booking-batch-modification-service.ts"),
    );
    const home = functionSpan(prepared, "prepareBookingBatchModification");
    expect(home, "the allowed home must be findable, or the rule is inverted")
      .not.toBeNull();
    const body = prepared.slice(home?.start ?? 0, home?.end ?? 0);
    for (const resolver of [
      "loadMemberGuestAddPolicy(",
      "resolveSubscriptionLockoutMode(",
      "resolveXeroLockDateFacts(",
      // #5604: the year-end month joins the preamble's settings reads.
      "clubFinancialYearEndMonth(",
    ]) {
      expect(body, resolver).toContain(resolver);
    }
  });

  it("every resolver still reads the club's zone — a deleted read passes the rule above", () => {
    const silent = ALL_RESOLVERS.filter((file) => {
      const source = read(file);
      return !CLUB_ZONE_READERS.some((reader) => source.includes(reader));
    });

    expect(
      silent,
      "A file that threads `new Date()`, a fixture constant or nothing at all " +
        "into `today` satisfies the outside-the-transaction rule perfectly and " +
        "is still wrong: `INV-CONFIG-002` says the day comes from the club's " +
        "PERSISTED timezone. Each of these files must call one of " +
        `${CLUB_ZONE_READERS.join(", ")}.`,
    ).toEqual([]);
  });

  it("each resolver takes the reader its reach entitles it to", () => {
    const wrongReader: string[] = [];

    for (const file of RESOLVERS.runtimeReader) {
      // Matched as an IMPORT (`from "…"`), not as bare text (#3123). Several of
      // these files explain in a docblock why they cannot import
      // `@/lib/club-time/server` — `promo.ts` says so in as many words — and a
      // substring match failed those files on their own reasoning. The same
      // trap the census records under "a census that counts its own
      // postmortems".
      if (/from\s+["']@\/lib\/club-time\/server["']/.test(read(file))) {
        wrongReader.push(`${file} imports the server-only binding`);
      }
    }

    expect(
      wrongReader,
      "`@/lib/club-time/server` carries `import \"server-only\"`, a bare throw " +
        "outside the `react-server` condition. These files are reachable from a " +
        "CLI entry point or from `src/instrumentation.node.ts`, so importing it " +
        "kills the script or the cron tick at import, before it runs. Compose " +
        "`dateOnlyInstantOf(clubToday(await readClubTimeZoneOutsideRequest()))` " +
        'instead — `docs/CLUB_TIME_KERNEL.md` -> "Where the zone comes from".',
    ).toEqual([]);
  });

  it("no legacy environment-zone helper survives in the pure callees", () => {
    /*
      Scoped to the callees, deliberately, and with no allowlist. The RESOLVER
      files are ordinary modules with their own unrelated temporal surfaces —
      `seasonal-membership-assignments.ts` still carries a `getTodayDateOnly()`
      in its change-preview path, which is a different #3123 site on a different
      lane — and policing them from here would mean an exemption list that rots.
      What governs those is the census ceiling in
      `club-time-escape-hatch-census.test.ts`, which may only ever fall.
    */
    const offenders: string[] = [];

    for (const file of CALLEES) {
      const source = read(file);
      for (const spelling of ENVIRONMENT_ZONE_SPELLINGS) {
        if (source.includes(spelling)) offenders.push(`${file} (${spelling})`);
      }
    }

    expect(
      offenders,
      "`getTodayDateOnly()` and friends defaulted their zone to the environment's, " +
        "the container's, which is the defect #3123 exists to remove " +
        "(`INV-CONFIG-002`). These seven modules are at zero and may not " +
        "regrow; the census ceiling in " +
        "`club-time-escape-hatch-census.test.ts` counts what is left elsewhere.",
    ).toEqual([]);
  });

  it("NOT VACUOUS: the scanner found real transactions and real readers", () => {
    // Without this, a renamed `$transaction`, a moved file or a scanner that
    // silently stopped matching would leave every assertion above passing over
    // nothing at all.
    const spans = ALL_RESOLVERS.flatMap((file) =>
      transactionCallbackSpans(read(file)),
    );
    expect(spans.length).toBeGreaterThanOrEqual(15);
    for (const span of spans) expect(span.body.length).toBeGreaterThan(0);

    // The caller-transaction scanner is separately losable: it keys on a
    // DIFFERENT needle and on a different boundary heuristic, so a renamed
    // wrapper or a reformat that moves a declaration off column 0 would leave
    // its rule passing over nothing. Files in the tree hand a caller
    // transaction to `withOptionalTransaction` — `booking-create.ts` and
    // `booking-batch-modification-service.ts` — or to `withStoreTransaction`
    // (`payment-transactions.ts`, #3640), and the derived population is what
    // finds them, with the lists above agreeing that each is classified.
    const callerSpans = CALLER_TRANSACTION_POPULATION.flatMap((file) =>
      callerTransactionSpans(read(file)),
    );
    expect(callerSpans.length).toBeGreaterThanOrEqual(3);
    for (const span of callerSpans) {
      expect(
        CALLER_TRANSACTION_WRAPPERS.some((wrapper) => span.body.includes(wrapper)),
      ).toBe(true);
      expect(span.body.length).toBeGreaterThan(200);
    }

    // The widened opener set really recognises the wrapper, not just
    // `$transaction(`. Proved on a synthetic source, because both real
    // files that use it are also covered by the stronger whole-function
    // rule above, so this half could never be seen failing on its own.
    const wrapped = transactionCallbackSpans(
      [
        "async function writer(callerTx) {",
        "  return withOptionalTransaction(callerTx, async (tx) => {",
        "    return clubTimeZone();",
        "  });",
        "}",
      ].join("\n"),
    );
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0].body).toContain("clubTimeZone()");

    // And the same for the read-only wrapper, which is the one the DELTA review
    // proved invisible: with it absent from the opener set, restoring
    // `booking-evidence.ts`'s pre-fix shape produced ZERO offenders.
    const bounded = transactionCallbackSpans(
      [
        "async function evidence(bookingId) {",
        "  return withBoundedReadOnlyTransaction(async (tx) =>",
        "    read(bookingId, tx, await clubTodayDateOnlyInstant()),",
        "  );",
        "}",
      ].join("\n"),
    );
    expect(bounded).toHaveLength(1);
    expect(bounded[0].body).toContain("clubTodayDateOnlyInstant()");

    // And the shared blanker it is built on (#3180) really blanks a comment
    // while preserving every offset — the property that lets a docblock naming
    // a reader sit in a transaction-aware function without tripping the rule,
    // and that stops a brace inside a string from moving a boundary. It is
    // asserted here rather than in a suite of its own because this is one of
    // the files that would go quietly green if it stopped holding.
    const sample = 'const a = 1; // clubTime(\nconst b = "clubTime(";\n';
    const masked = blankLiterals(sample);
    expect(masked).toHaveLength(sample.length);
    expect(masked).not.toContain("clubTime(");
    expect(masked.split("\n")).toHaveLength(3);
    // Delimiters survive and only contents go, so an argument that was a
    // string still reads as one rather than as a hole.
    expect(masked).toContain('const b = "         ";');

    // A REGEX LITERAL is why converging on the shared form was worth doing
    // rather than merely tidy. The private copy this file carried had no regex
    // branch, so the two adjacent slashes in a `.replace(/\//g, …)` read as a
    // line comment and the REST OF THE LINE went with them — here, the
    // transaction on the next line is what the guard has to be able to see
    // into. That is the #3155 defect, and `src/` writes that shape.
    // Both on ONE line, deliberately: a regex-blind scanner reads the two
    // adjacent slashes as a line comment and blanks everything after them,
    // so the transaction disappears and this case fails. Split across two
    // lines it would pass either way, and prove nothing.
    const withRegex =
      "const slug = raw.replace(/\\//g, \"_\"); " +
      "await prisma.$transaction(async (tx) => clubTimeZone());";
    const regexSpans = transactionCallbackSpans(withRegex);
    expect(regexSpans).toHaveLength(1);
    expect(regexSpans[0].body).toContain("clubTimeZone()");

    // A `${…}` interpolation is CODE and survives, because a reader called
    // inside one is called inside the callback exactly like any other.
    const interpolated = blankLiterals(
      "const m = `day ${clubTimeZone()} end`;",
    );
    expect(interpolated).toContain("clubTimeZone()");
    expect(interpolated).not.toContain("day");
  });
});

