import { readFileSync } from "node:fs";
import path from "path";
import { describe, expect, it } from "vitest";

import { lockCensusSources, maskedSource } from "./support/advisory-lock-source";
import {
  collectAdvisoryLockSites,
  countCodeOccurrences,
  indexSitesByKey,
  symbolOfKey,
} from "./support/advisory-lock-scan";
import { blankLiterals, blankLiteralsWithSpans, stripComments } from "./support/strip-comments";
import { expressionAt } from "./support/balanced-brackets";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// #182 guard (process follow-up to upstream PR #1911 review finding H1): a
// capacity ADMISSION path must use the per-lodge lock, while global-cohort
// booking lifecycle and settlement/money transitions use the canonical global
// pg_advisory_xact_lock(1). A writer that does both takes global first, then
// per-lodge (#1881). This scan makes a disjoint-key regression a CI failure
// instead of an upstream review comment.
//
// The rule itself is written ONCE, as INV-LOCK-001 (which tier a writer takes),
// INV-LOCK-002 (acquisition order, and the single mint of the per-lodge key) and
// INV-LOCK-003 (every Tier-2 site is registered here) in
// docs/invariants/operations.md. This file does not restate it; it enforces it,
// and each registry entry below carries only what is specific to ONE site.
//
// 1. The canonical global lock(1) is kept in a reviewed PER-SITE registry
//    (#2722). A new call site must classify the writer using
//    docs/CONCURRENCY_AND_LOCKING.md: use lock(1) for booking-status/settlement
//    money, the per-lodge helper for capacity, and both in that order when the
//    writer composes them. Add the site with its own reason and PR lock-impact
//    evidence; a bare count told a builder nothing ("expected 3, got 4") and
//    coupled approval to which file happened to hold the call.
//
// 2. The per-lodge key is minted ONLY by acquireLodgeCapacityLock:
//    hashtextextended must not appear outside src/lib/lodge-capacity-lock.ts,
//    so an
//    ad-hoc reconstruction can never drift from the canonical key.
//
// Domain-keyed advisory locks (hashtext of a namespaced string) are
// unrestricted — they are deliberately distinct keyspaces.

const SRC_DIR = path.join(process.cwd(), "src");


/**
 * SITE IDENTITY, and why it survives a file split (the property #2688 needs).
 *
 * A site is identified by the SYMBOL that contains it plus an ordinal, never by
 * its file or its line:
 *
 *     respondToBookingRequestQuote#3
 *
 * A structural split moves a function to another module with its name and its
 * body intact, so that identity — and the reason attached to it — moves with the
 * code and needs no edit. A line number would not survive an inserted comment;
 * a per-file count does not survive the split at all, which is the whole reason
 * #2722 exists and why it lands before the bed-allocation split.
 *
 * Two shapes need more than the bare symbol, and both are handled by deriving a
 * key the scanner computes rather than by anything the registry asserts:
 *
 * - **App Router handlers** are named by the framework, so `POST` is not an
 *   identity at all — ten route files export one. Their key is the METHOD plus
 *   the route path, `POST /api/admin/bookings/[id]/exclusive-hold#1`. That is not
 *   a file-layout accident: the path IS the URL, so a handler cannot move file
 *   without changing behaviour, and re-registering it is then correct.
 * - **A colliding library symbol.** Two modules each keep a private
 *   `acquireGlobalBookingLock`, so `acquireGlobalBookingLock#1` names two sites.
 *   Those entries use the file-qualified form
 *   `src/lib/booking-exception-execution.ts::acquireGlobalBookingLock#1`, and the
 *   guard REFUSES an ambiguous entry rather than silently binding a reason to
 *   whichever site it found first. The cost is honest and visible: exactly those
 *   entries are the ones a split has to update.
 *
 * The ordinal counts every advisory site in the symbol, not only the Tier-2 ones,
 * so a registered site that changes tier keeps its key and is reported as a tier
 * change instead of dissolving into an unrelated stale/unregistered pair.
 */
interface RegisteredGlobalLockSite {
  /** `symbol#n`, `METHOD /route#n`, or `path::symbol#n` where those collide. */
  readonly site: string;
  /** Declared tier. Compared against the tier the scanner reads at the site. */
  readonly tier: "GLOBAL";
  /** Why THIS site needs the global key: the counterpart or race it excludes. */
  readonly reason: string;
  /** The rule this registration is made under. */
  readonly invariant: (typeof TWO_TIER_LOCK_INVARIANTS)[number];
}

/** The ids that state the two-tier protocol. See docs/invariants/operations.md. */
const TWO_TIER_LOCK_INVARIANTS = ["INV-LOCK-001", "INV-LOCK-002", "INV-LOCK-003"] as const;

/**
 * Every deliberate Tier-2 (`pg_advisory_xact_lock(1)`) site in non-test `src/`,
 * with the reason that site — not that file — holds the stronger key.
 *
 * `INV-LOCK-001` is cited by a site that takes the global key ALONE;
 * `INV-LOCK-002` by one that composes it with a narrower tier, because for those
 * the order is half of what makes the site correct.
 */
const GLOBAL_LOCK_SITE_REGISTRY: readonly RegisteredGlobalLockSite[] = [
  // #4519 (Ledger M7): the writers that take subscription revenue back out of the journal. Each reads what the charge's
  // components still carry and writes on that read, so the store refuses it without this key.
  {
    site: "confirmSubscriptionBillingPreview#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#4519: only when the batch bills a voided charge again. Its journal entry is taken out in this transaction, so a close, a cancellation credit or an age-up credit of that charge cannot read the same live components. Taken before the season key, which every billing run and refresh then takes; a batch with nothing voided never holds it.",
  },
  {
    site: "closeAlreadyPaidSubscriptionCharge#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#4519: the close reverses the charge in the journal exactly and lets go of the cash applied to it, excluding a cancellation credit or an age-up credit letting off part of the same charge. Taken first, then the charge row by its guarded claim. No provider call inside.",
  },
  {
    site: "settleVoidedChargeIn#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "ALP-1396: takes a voided charge out of the journal because another invoice covers everyone on it, or puts it back once that cover goes, excluding a re-bill, a cancellation credit or an age-up credit of the same charge. A short transaction after the Xero reads: this key, then the charge row, then every local fact again. Not taken for the officer's task, which moves no money. The member-money trial run (#4521) runs this same body inside its season transaction, which already holds this key and the charge row, and rolls it back.",
  },
  {
    site: "postSeasonHistory#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#4521 (M9 part 4a): the trial run posts one family's season of old subscription bills through the live doors and always rolls back. It takes back revenue where a voided bill was replaced or is covered, as a re-billing confirm and the cover check do, so it takes this key first, then the season's key (`lockSubscriptionBillingSeason`), then each bill's row in id order: the billing confirm's own order. No new key, no new order, no provider call: Xero was read before, on the live site, into a file. For a restored copy only.",
  },
  {
    site: "reviewMembershipCancellationParticipant#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#4519: only when the leaver has an unpaid subscription billed in the app only, which the approval itself lets off. Two of one family approved at once are judged in turn, so exactly the last one leaving finds nobody else covered. Taken before the family group and member rows.",
  },
  {
    site: "postCancellationCreditNoteWaiver#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#4519: a cancellation credit note Xero has allocated comes off its charge in the journal, excluding a close, a re-bill or an age-up credit of that charge. A short transaction after the provider calls: this key, then the charge row.",
  },
  {
    site: "settleAgeUpCreditOnInvoice#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#4519: the part of an age-up credit its season invoice took comes off that charge in the journal, excluding a close, a re-bill or a cancellation credit of it. Taken before the member's credit-ledger key, which guards the lot written for the rest. The note was raised before this transaction.",
  },
  {
    site: "declineHeldRefund#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "ALP-1230: an officer closes a held bank transfer refund as a second refund, so its credit note's cents are counted on the payment with the claim. Global, the booking row, then the Payment row, in the approval's own order. Excludes the cancels and edits that add to the request or size a refund, the approval and a hand-back's close; the note and the refund cap are read under them, and an answer to an amount since raised is refused. No provider call; the email goes after the commit.",
  },
  {
    site: "restoreLinksWithoutFollowUp#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#5678: excludes the nightly bank refund follow-up, officers' answers and a second undo. Re-read retired links and tasks after sorted Payment rows, then claim the links before restoring cover, and decide each bank payment's refunded total before the commit, so a cancel or an appeal waiting on this key reads it.",
  },
  {
    site: "anonymiseFormerMember#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "Retention tests open booking money before erasing identity, excluding capture/cancel/refund; global then member lifecycle and credit, then the Xero Member row fence. Preserves all money and booking references.",
  },
  {
    site: "syncOrganiserExtraInvoiceCash#1", tier: "GLOBAL",
    reason: "#4299: record supplementary organiser bank-transfer cash against the child's payment and materialise its original combined-invoice share once. Serialises with edits/cancels; takes Payment row after global and re-reads the money. No provider calls in the transaction.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "reserveOrganiserExtraRacedCash#1", tier: "GLOBAL",
    reason: "#4299: cash that arrived while extra waivers were queued reserves every plan's policy-tiered organiser hand-back and refund note atomically. Each plan's reservation is a delta over the rows re-read under this key, so two waivers of one invoice (or of one plan) never reserve the same raced cash; the scope and occurrence keys back it. M6b (#4518): the hand-back's journal debt (R05) posts beside its task, under this key and then the child's booking and Payment rows. Provider calls run outside.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "reserveSupersededGroupRefund#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#4518 (Ledger M6b): the webhook refunds a group card payment that settled nothing. Under the key every settle takes, it re-reads that the payment still settles no group, then posts its cash, the debt to give it back and that refund's reservation, so a settle and a reservation of one payment are never both decided from before the other. Then the organiser's booking row and Payment row, as every refund door. Stripe is read before it and asked after its commit; no new key.",
  },
  {
    site: "tryAcquireGlobalLock#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#5535: the failed-later card refund writer, under the Payment row, asks whether a booking change is part way through before it calls a debt still paid (`moneySizedSince`). An edit sizes its money under this key before it holds the Payment row, or without ever taking it, so that row alone would hide the edit. Asked after a row lock on two conditions. It NEVER WAITS: a miss holds the refund for an officer. And everything waited for after a hit (`PaymentRecoveryOperation` rows, and the `CardRefundDashboardAnswer` rows of the delivery's next refund; the voided notes' links are NOWAIT) comes after `lock(1)` in the order, so nobody holding one of those rows waits for this key. A hit keeps the next edit out until this commits, and it then reads the refund as failed.",
  },
  {
    site: "reverseOneRow#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#5005 child B: reversing an imported free stay claims its import row under the keys a manual-payment reversal takes (global, then the lodge capacity key), so a concurrent edit, cancel or second reversal of the booking is excluded while it re-checks \"untouched\". A paid stay reverses through reverseManualBookingPayment's own site; the cancel that follows is cancelBooking's.",
  },
  {
    site: "repairBookingRefundFamilies#1", tier: "GLOBAL", invariant: "INV-LOCK-001",
    reason: "#5438: the owner-run repair closes a refund debt withdrawn whole after a merge on the survivor, debiting every later debt in the family that still owes and crediting the original. It joins the withdrawal doors' cohort (the late-capture keep, a hand-back's dismissal; an appeal's release_claim before ALP-921 retired it) in their order, global, the booking row, then the Payment row, and re-reads the family under them, so a door's own close and the repair's never both post. One booking per transaction; journal-only, no provider call.",
  },
  {
    site: "writeOneBooking#1", tier: "GLOBAL", invariant: "INV-LOCK-002",
    reason: "#5005: an imported booking is created PAID by the manual settlement body in one transaction, so it joins the settle/cancel cohort, then takes the lodge capacity key and the person-night keys and re-runs every import check under them. One booking per transaction; nothing leaves the app.",
  },
  {
    // The one spelling of the carrying-ask queue's order, taken by the inline
    // mint, the re-issue's completion and the recovery runner's claim hold.
    site: "lockAdditionalAskQueue#1",
    tier: "GLOBAL",
    reason: "#4442: a new additional ask re-reads the live ask's balance it carries before its row and its supersede's cancel rows commit; global before the Payment row and any recovery-row claim, so a capture of that ask is either seen and refused or owned by the cancel row.",
    invariant: "INV-LOCK-002",
  },
  // ── App Router handlers ───────────────────────────────────────────────────
  {
    site: "POST /api/admin/bookings/[id]/confirm-pending-guests#1",
    tier: "GLOBAL",
    reason:
      "Zero-dollar admin confirm flips PENDING to a capacity-holding status, so it joins the cancel/settlement cohort before claiming the lodge tier; without it the flip could resurrect a booking a concurrent cancel had just terminated.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/admin/bookings/[id]/confirm-pending-guests#2",
    tier: "GLOBAL",
    reason:
      "Claim-first PENDING -> CONFIRMED before the Stripe charge (#1418). The claim must exclude the cron's bump and the settlement paths, which serialise on this key, so a successful charge can no longer race a cancel into markBookingPaymentSucceeded's not-payable throw.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "moveHoldToPaymentOwed#1",
    tier: "GLOBAL",
    reason:
      "ALP-1385: the officer's confirm-pending-guests branch with money owing and no card judges the children's rule on the party before PENDING -> PAYMENT_PENDING, so it excludes an edit, a consent answer, the hold job and a cancel of the same booking; then the lodge key, because it reconciles that booking's beds.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "openJoinerReviewAtLink#1",
    tier: "GLOBAL",
    reason:
      "ALP-1405: a group joiner's payment link judges the children's rule on a PENDING booking and may open its review in place of a payment, so it excludes the hold job, an edit, an officer's review and a cancel of the same booking; then the lodge key, in the hold job's order.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/admin/bookings/[id]/exclusive-hold#1",
    tier: "GLOBAL",
    reason:
      "An exclusive whole-lodge hold blocks every bed on its nights, so it excludes cancel and settlement before taking the lodge key; the hold must not be written across a lifecycle transition of the same booking.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "convergeCreditNoteSpentOutsideApp#1",
    tier: "GLOBAL",
    reason:
      "Releasing a booking's applied credit changes what it owes, so the converge (#4219) joins the cancel/capture/refund cohort on the global key before the member's credit-ledger key: a concurrent cancel's restore or a capture must not read the applied credit between the release row and the slice change. Global first, then the member key, as the checklist orders them.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "closeCreditReleaseAsksPaidInXero#1",
    tier: "GLOBAL",
    reason:
      "Closing a released-credit card request because Xero shows its invoice paid (#4253) retires the unpaid request row and writes the bank-cash row that stands in for it, so it joins the cancel/capture/refund cohort on the global key, then the Payment row lock: a concurrent cancel, capture or reduction must not read the request as unpaid after it is fenced, or as paid before the cash row exists. The Stripe cancel runs before the transaction and a succeeded or processing intent is left alone.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "recordReleasePaidInXeroCash#1",
    tier: "GLOBAL",
    reason:
      "Recording the bank-cash row for a released credit that Xero already shows paid (#4253) changes what the booking's ledger says is owed, so it joins the cancel/capture/refund cohort on the global key, then the Payment row lock, and re-computes the unasked amount under both before writing: a concurrent capture or cancel must not read the ledger between the cash row and the request closing.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "POST /api/admin/hut-leaders#1",
    tier: "GLOBAL",
    reason:
      "#2698 ACCEPT path only: a custodian bed hold the officer has explicitly accepted narrows an existing whole-lodge hold's represented bed set (INV-CAP-038), so the amendment must exclude that hold's RELEASE — booking cancel's RELEASE_WHOLE_LODGE_HOLD_UPDATE, which serialises on this key and never on the lodge key — before taking acquireLodgeCapacityLock. Taken only when `amendOverlappingHolds` is in the request AND the write actually involves a bed — a bedless assignment can narrow no hold, so it never joins this cohort — decided before any lock so the order cannot invert; the detect-and-refuse path writes nothing and stays on the lodge key alone.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "applyHutLeaderAssignmentEditUnderLocks#1",
    tier: "GLOBAL",
    reason:
      "#2698 ACCEPT path only, the edit counterpart of the create above: setting or moving a custodian bed hold onto nights an existing whole-lodge hold covers narrows that hold, so the accepted amendment excludes the hold-release cohort before taking the lodge key. Same request-decided gate, same order — `amendAccepted` is settled by PUT /api/admin/hut-leaders/[id] from the request AND from whether the edit leaves a bed held, before this function opens a transaction, so the order cannot invert. An edit that ends bedless narrows nothing and never takes this key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/admin/bookings/[id]/force-confirm#1",
    tier: "GLOBAL",
    reason:
      "Admin force-confirm is a lifecycle transition into a capacity-holding status, so an overbooking override cannot resurrect a booking a concurrent cancel terminated.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/admin/bookings/[id]/return-to-waitlist#1",
    tier: "GLOBAL",
    reason:
      "#2649 admin repair of a stranded zero-dollar waitlist confirm: PAYMENT_PENDING -> WAITLISTED leaves a bed-allocatable status and prunes real BedAllocation rows, so it excludes cancel and settlement before taking the immutable booking-lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "loadPendingReviewUnderEligibilityLocks#1",
    tier: "GLOBAL",
    reason:
      "#2586: approving a flagged live booking can make it roster-eligible while rejecting one must stay ineligible until cancellation. Both decisions share this global -> immutable-lodge prefix before the authoritative re-read and guarded claim; provider work stays outside.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/bookings/[id]/confirm-draft#1",
    tier: "GLOBAL",
    reason:
      "Confirming a draft moves money and claims capacity in one transaction, so the global tier excludes cancel and settlement while the lodge tier serialises the bed claim.",
    invariant: "INV-LOCK-002",
  },
  // #5959 removed the guest-add route, so its one global site is gone; guests
  // are added by `modifyBookingBatch`, registered below.
  {
    site: "POST /api/bookings/[id]/waitlist-confirm#1",
    tier: "GLOBAL",
    reason:
      "The zero-dollar flip to a capacity-holding status ran wholly unserialised before — no lock, no re-check, a bare id-only update — so it now excludes cancel and settlement here and re-checks capacity under the lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/bookings/[id]/waitlist-confirm#2",
    tier: "GLOBAL",
    reason:
      "#2597 phase-two compensation releases an already-committed offer claim back to WAITLISTED; the release must exclude the same cohort the claim did, or a free booking is stranded with neither a payment path nor an offer.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "PUT /api/lodge/guests/[date]/depart#1",
    tier: "GLOBAL",
    reason:
      "#2586: departure cleanup shares the consent writer's global -> lodge -> roster -> BookingGuest order, so it cannot deadlock by locking the guest tuple before consent decline/expiry reaches the same roster partition.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/payments/charge-saved-method#1",
    tier: "GLOBAL",
    reason:
      "#3267: the saved-card charge claim (PENDING -> CONFIRMED) joins the cancel/settlement cohort before taking the lodge tier, exactly as the cron's resolveHoldWindowUnderLock and the admin confirm-pending-guests charge branch do — and now also writes the charge ATTEMPT row under both, which is the double-charge guard the shared Stripe key used to stand in for (INV-PAY-055). Until #3267 this route charged with no claim at all.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "POST /api/payments/create-payment-intent#1",
    tier: "GLOBAL",
    reason:
      "#2265: the pay transaction is a three-tier writer — booking status, capacity claim and account credit — composing global, then the per-lodge key, then the member credit ledger, matching markBookingPaymentSucceeded. Before this it held no global key at all, so its status writes did not exclude a concurrent cancel.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "attachMintedCardIntent#1",
    tier: "GLOBAL",
    reason:
      "#3638: both card mint doors (create-payment-intent and the /pay/<token> link) attach a freshly minted intent here, re-reading the payment's source and the booking's status under the key the Internet Banking switch holds, so a switch that committed during the mint is refused, and a mint that attached first leaves the switch a different intent from the one it cancelled (INV-PAY-102). Global key alone: no capacity or credit is touched.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "POST /api/payments/switch-to-internet-banking#1",
    tier: "GLOBAL",
    reason:
      "Switching to Internet Banking with holdBedSlots flips the booking to CONFIRMED — a net-new capacity claim and a money side effect — and re-reads under the locks, because the pre-transaction snapshot was read with no lock at all. #4019: re-read the payment source before any switch write; an already-IB payment returns its persisted holds (none once released) without a second PRIMARY or credit spend, even when the booking status did not change, and re-queues the idempotent invoice only after the commit, holding no lock.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "PUT /api/admin/refund-requests/[id]#1",
    tier: "GLOBAL",
    reason:
      "#3827 (INV-PAY-117, INV-PAY-118): a refund appeal's approval caps at the refundable cash NET of the refunds still promised back by bank transfer (an edit's, or an earlier approved appeal's). A hand-back's completion moves the payment's refunded total and closes its task in one commit under this key, and a reopen re-promises one under it, so the cap reads the payment and the open-task sum under the same key, claims the request, plans the card refund and raises the bank-transfer task for the rest in the same transaction - a second approval queues behind it and sees that task. #3956 (INV-PAY-123): on a booking the group organiser paid for by card it instead reads the combined payment's child-refund headroom and reserves the refund debt after the claim, in the same transaction, as every #3653 debt writer does under this key. #4124: the cap also nets the payment's open card refund debts, so after this key it takes the Payment row (lockPaymentForRefundedTotal, INV-LOCK-002's lock(1) -> Payment row order) BEFORE the hand-back, credit, card-debt and payment reads - a cancellation hand-back's completion, every refunded-total writer and the failed-later card refund debt hold that row without this key; no holder of the row takes this key after it. ALP-921 (INV-PAY-130): the card refund's recovery row is written in this same transaction, after the claim, so every capped reader under this key counts the refund before Stripe answers; a row that cannot be written rolls the claim back, so there is no release transaction. The Stripe refund and Xero note run after the commit.",
    invariant: "INV-LOCK-001",
  },

  // ── Bed allocation: inventory, placement and reconciliation ───────────────
  {
    site: "updateBedAllocationRoom#1",
    tier: "GLOBAL",
    reason:
      "#2366: a room edit can deactivate or rename rows that a cancellation's allocation prune is removing at the same moment, so inventory writers join the lifecycle cohort before the room's own lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "updateBedAllocationBed#1",
    tier: "GLOBAL",
    reason:
      "A bed edit changes what an allocation points at; joining the lifecycle cohort keeps a retype or deactivate from landing between a cancellation's read and its prune.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "deleteBedAllocationBed#1",
    tier: "GLOBAL",
    reason:
      "Deleting a bed destroys rows the lifecycle reconciler may be rebuilding, so global comes before the bed's immutable lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "deleteBedAllocationRoom#1",
    tier: "GLOBAL",
    reason:
      "Deleting a room destroys every bed under it and the allocations on them, the same rows cancellation prunes, so it takes the lifecycle cohort before the room's lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "runAutoBedAllocation#1",
    tier: "GLOBAL",
    reason:
      "#2593 explicit auto-allocation rebuilds its plan under the locks and writes only that plan, so the global tier keeps a cancellation prune out of the window between the authoritative read and createMany while the lodge tier keeps inventory and placement writers out.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "manuallyAllocateBed#1",
    tier: "GLOBAL",
    reason:
      "Manual placement writes a bed-night cancellation can prune, so it takes global before the bed's immutable lodge key and then delegates to the narrow lock-held implementation.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "moveBedAllocationsSameDate#1",
    tier: "GLOBAL",
    reason:
      "Only the destination bed's immutable lodge key is read before the transaction; every source row, date and bed state is re-read under both tiers, because cancellation owns the global key and prunes the same rows while custodian holds own the lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "manuallyAllocateBedForNights#1",
    tier: "GLOBAL",
    reason:
      "One transaction per night, each taking global then the lodge key, so a multi-night placement cannot interleave with a lifecycle prune on any single night.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "assignBedRange#1",
    tier: "GLOBAL",
    reason:
      "#2286: a range assignment writes all or nothing across its nights and takes global then the lodge key before the custodian scan, so a hold cannot race the scan and the write.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "deleteBedAllocation#1",
    tier: "GLOBAL",
    reason:
      "Removing one allocation row races the lifecycle prune for the same row, so global comes before the allocation's own lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "approveBedAllocations#1",
    tier: "GLOBAL",
    reason:
      "#2594 approval promotes the selected rows and takes the sorted lodge union after the global tier, because a cancellation of any covered booking prunes the very rows being approved.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "reconcileBedAllocationsForBooking#1",
    tier: "GLOBAL",
    reason:
      "#2593: the public reconciler owns the global -> immutable-booking-lodge prefix for callers holding neither tier; every composed caller uses a lock-held seam instead, so the key is minted once for this family.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "acquireFuturePartnerSharedAllocationLocks#1",
    tier: "GLOBAL",
    reason:
      "The partner-shared cleanup prefix takes the global cohort before its sorted lodge set, so a shared-double sweep can never invert the house order against a concurrent cancellation.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "applyBedAllocationMove#1",
    tier: "GLOBAL",
    reason:
      "#2595: a reviewed night/person move serialises with cancellation and every allocation counterpart before taking the sorted lodge union, the member lifecycle/link families and the deterministic allocation row locks.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "applyBedAllocationRemoval#1",
    tier: "GLOBAL",
    reason:
      "#2594: destructive removal applies a reviewed digest, so the global tier excludes cancellation's prune of the same rows before the sorted immutable lodge keys and the allocation row locks.",
    invariant: "INV-LOCK-002",
  },

  // ── Booking lifecycle and modification ────────────────────────────────────
  {
    site: "runLinkedDateMove#1",
    tier: "GLOBAL",
    reason:
      "#3232's linked move composes TWO batch modifications into one transaction, so it takes the same global key for the same reason a single one does — money and capacity — and takes it here, once, before either call. Both re-enter it as a no-op, which is what fixes the global -> lodge order however the calls are later reordered. One lodge key covers both bookings because the same-owner dependent envelope pins lodgeId to the changed booking's lodge, so no key is ADDED. The roster-date family is the one place where composing two writes does take keys outside a single sorted order — lockRosterDates sorts within a call, and this transaction makes two calls — and it is safe for the reason that helper's docblock states: every multi-key roster writer in the tree holds this global key first, so two such acquisitions can never interleave.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "modifyBookingBatch#1",
    tier: "GLOBAL",
    reason:
      "A batch modification moves money and re-claims capacity. With the per-lodge key alone a concurrent cancel could interleave and both paths compute a refund against the same captured payment, or the modify's status commit could clobber a just-cancelled booking.. #4019: its new whole-lodge zero-cash PAID transition posts the final stored charge through the shared confirmation poster under these same keys (INV-PAY-047), after guest/night writes",
    invariant: "INV-LOCK-002",
  },
  {
    site: "cancelLinkedProvisionalChildBookings#1",
    tier: "GLOBAL",
    reason:
      "#1881 residual: the linked provisional-child PENDING -> CANCELLED claim must exclude confirm-pending before deciding whether cancellation won, and it takes the child's own lodge key after that.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "withdrawAdditionalPaymentAsk#1",
    tier: "GLOBAL",
    reason:
      "#3528 (INV-ADDPAY-040): retiring an additional-payment request is a settlement-money transition that must exclude the counterparts that settle or supersede the same ask - the capture webhook, the #3340 supersede mint, the manual mark-paid settle and the cancel path's own intent failing - and the fenced updateMany on the exact retired values is the claim. The Stripe cancel runs BEFORE the transaction, so the key is never held across a provider call.",
    invariant: "INV-LOCK-001",
  },
  // #4927: the four cancellation claims below were `performBookingCancellation#1`
  // to `#4`. The split gave each claim its own function in the same file, so
  // each is now that function's first site. Same four transactions in the same
  // source order, each with the reason it already carried; nothing was merged,
  // dropped or re-tiered.
  {
    site: "cancelUnpaidBooking#1",
    tier: "GLOBAL",
    reason:
      "Cancel of an accepted-quote booking shares this key with the accept path, so exactly one wins: the loser observes a non-cancellable status at the under-lock re-read or a zero-count claim and runs no side effect.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "cancelPendingBooking#1",
    tier: "GLOBAL",
    reason:
      "#1547: the PENDING branch claims CANCELLED under the key capture and settlement also take, so a cancel can never interleave a capture of the same booking after the SetupIntent teardown.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "cancelUncapturedPaidBooking#1",
    tier: "GLOBAL",
    reason:
      "This branch restores applied credit inside the claim, and restoreCreditFromBooking has no internal replay guard — the global key plus the atomic status flip is what makes the restore exactly-once against a concurrent capture or inbound Xero reconcile.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "claimPaidCancellation#1",
    tier: "GLOBAL",
    reason:
      "#1164/D7: the paid-tier cancellation claim sits in the same cohort as capture and the inbound Xero reconcile, and its status flip is this branch's exactly-once guarantee for the guardless credit restore.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "createDraftBooking#1",
    tier: "GLOBAL",
    reason:
      "#2593: creation reconciles allocation state in the same transaction as its status write, so it is a lifecycle writer rather than a capacity-only admission and joins the cohort before the resolved lodge key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "createConfirmedBooking#1",
    tier: "GLOBAL",
    reason:
      "A self-contained confirmed create mints the global key itself; a caller that already holds both tiers passes its transaction in and this site is skipped, so the key is never taken twice or out of order.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "modifyBookingDates#1",
    tier: "GLOBAL",
    reason:
      "A date change refunds or charges and claims capacity for the new range, so it takes the global tier first for mutual exclusion with cancel, settlement and hold-release.. #4019: its new whole-lodge zero-cash PAID transition posts the final stored charge through the shared confirmation poster under these same keys (INV-PAY-047), after guest/night writes",
    invariant: "INV-LOCK-002",
  },
  {
    site: "adminShiftBookingDates#1",
    tier: "GLOBAL",
    reason:
      "The admin date move claims the new range and can reprice; even a frozen-cent shift takes the global key so its date and status commit cannot clobber a booking a concurrent cancel just terminated.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "hardDeleteDraftBooking#1",
    tier: "GLOBAL",
    reason:
      "Hard delete destroys a draft and its dependents outright, so it joins the lifecycle cohort rather than running against a booking another lifecycle writer is mid-transition on. It takes no capacity tier: a DRAFT owns no allocation rows.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "softDeleteCancelledBookingInTransaction#1",
    tier: "GLOBAL",
    reason:
      "#2593: soft delete reconciles allocations in the same transaction. Global then lodge before the booking row also orders it against member merge's attribution moves.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "src/lib/booking-exception-execution.ts::acquireGlobalBookingLock#1",
    tier: "GLOBAL",
    reason:
      "#2525: one helper mints the key for BOTH the atomic approve-and-execute and the terminal release (reject/cancel/supersede) of a policy-exception request. Each mutates a provisional capacity reservation and, for a modification approval, composes the canonical money/status transition, so global comes before the frozen lodge key, then (#4853, an existing booking) the booking row before the claim, and the tx-aware service takes the member keys after that.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "approveAndExecuteLockedPeriodChangeRequest#1",
    tier: "GLOBAL",
    reason:
      "#3750: approving a LOCKED_PERIOD change request on a finished stay claims the request and runs the canonical batch modification on the same transaction — a money and booking-status transition that must exclude a concurrent cancel, capture or refund of the same booking, composed with a capacity re-check. Global first, then the booking's immutable lodge key, then (#4845) the booking row before the claim; the tx-aware service re-enters all three and takes the member keys after.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "correctWorkParty#1",
    tier: "GLOBAL",
    reason:
      "Fork triyder/AlpineClubBookingsNZ#119: an officer adds an existing booking to a work party (fork triyder/AlpineClubBookingsNZ#130: or removes it from one; both directions are this one writer, `addBookingToWorkParty` and `removeBookingFromWorkParty` its two entry points) — the canonical batch modification on the same transaction, which moves settlement money (account credit, a refund, or an amount owed) and must exclude a concurrent cancel, capture or refund of the same booking, composed with a capacity re-check on a booking that does not yet hold its beds. Global first, then the booking's immutable lodge key, then (#4845) the booking row before the officer's re-authorisation; the tx-aware service re-enters all three and takes the member keys after. No claim row: two concurrent applies serialise here and the second re-reads a booking that already carries (or no longer carries) the work party and is refused.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "src/lib/booking-exception-request-service.ts::acquireGlobalBookingLock#1",
    tier: "GLOBAL",
    reason:
      "#2525: a HELD modification request holds a provisional capacity reservation, so creating one and releasing it on member cancel or supersede are capacity changes. One helper mints the key for both, matching the approve/terminal paths so the reservation write and delete serialise with every occupancy read.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "removeBookingGuestInTransaction#1",
    tier: "GLOBAL",
    reason:
      "A single-guest removal computes a reduction refund and re-checks capacity, so it excludes cancel, settlement and hold-release before taking the booking's lodge key; the caller opens the transaction, so this is its first lock.. #4019: its new whole-lodge zero-cash PAID transition posts the final stored charge through the shared confirmation poster under these same keys (INV-PAY-047), after guest/night writes",
    invariant: "INV-LOCK-002",
  },
  {
    site: "lockDeadCardRefundRow#1",
    tier: "GLOBAL",
    reason:
      "#4368 review D (INV-SSOT): the ONE lock(1) of every settlement of a dead card refund row, in card-refund-dead-row-lock.ts - 'Paid another way' (closeCardRefundPaidAnotherWay) and the two no-money settlements, each with its own refusals. 'PAID ANOTHER WAY': #3372 (owner, 7 Oct 2026: 'Count + add close action'): closing a dead card refund as paid another way moves the payment's refundedAmountCents and closes a refund debt in one commit, and every edit, acceptance, paid cancel and refund appeal reads those two separately to size a refund net of what is promised back - under lock(1) the close cannot commit between the two reads. First lock of its transaction, then the operation re-read, then the Payment row (lockPaymentForRefundedTotal, #3924 round 4) BEFORE the payment is read - every refunded-total writer without lock(1) - every Stripe refund recorder, and a cancellation hand-back's completion - takes the Payment row first, so the owed figure cannot move between the read and the allocation, and under it the owed figure is checked against the one the treasurer saw (expectedOwedCents, a 409 when it moved, #3924 round 7) - then, for a late capture's refund only (#3924 round 6), the approval task's row before it reads the capture's Xero receipt; under that row the close also puts a receipt row that failed before reaching Xero from FAILED back to PENDING (status-guarded; a lost claim is re-read, and an officer's resolve or withdrawal of that row is a 409, round 8); one that may already have reached Xero is left FAILED for an officer (round 9). The task row's note-step holders, each in a transaction of its own: the receipt's worker in two - the receipt's link, then the waiting close's note (round 7, C9) - and the same note step run by a change's invoice sent for the capture (round 8, including its retry from its own row, round 9), by the repair tool's QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE action (round 8), and by the nightly credit reconciliation (round 9); none of them holds another lock. Its other holders: the dismissal, reopen and approval claims (the resolution's status-fenced claim, whose dismissal queues the kept receipt under the row it holds; a late capture's approval task, and since #5997 its #2700 hand-back, take lock(1) first there, resolveManualRefundTask#1), and the kept-capture enqueue the repair tool's QUEUE_KEPT_LATE_CAPTURE_INVOICE runs in a transaction of its own; none of them takes lock(1) or the Payment row after the task row. Then the status-guarded claim, the cash every other open card refund on the payment still owes (#5535, readCardPlanHeldBack: a plain read under both locks, which the close then leaves alone), the allocation (re-taking the row it holds), and the close's hand-back task and ledger line; the Xero note, or the late capture's receipt, is an outbox row kicked after the commit, so no provider call runs under it. 'NOTHING LEFT OWED' AND 'TRY THE CARD AGAIN': #4368 (owner decision 25 Oct 2026, INV-PAY-149): the one lock(1) of the two no-money settlements of a dead card refund on Stuck States - 'Nothing left owed' (closeCardRefundNothingLeftOwed: the row to SUCCEEDED, naming the later Stripe refund that covers it, and since #5535 (INV-PAY-147) marking the slice with it in the same claim; the resend preflight reads the payment's rows and writes its own mark under the same Payment row, without lock(1), so whichever commits second sees the first) and 'Try the card again' (tryDeadCardRefundAgain: the row re-armed with rearmedPaymentRecoveryOperationData for the runner, whose INV-PAY-145 Stripe check runs before any send). Each changes whether a refund debt is open, owed or in flight, which every edit, acceptance, paid cancel and refund appeal reads separately to size a refund net of what is promised back, and each must exclude 'Paid another way' (closeCardRefundPaidAnotherWay#1) on the same row (#4492): all three claim it with the same status-guarded updateMany - dead (deadCardRefundOperationWhere) and on the plan read (onPlanWhere) - under the same keys, so whichever commits second matches nothing and writes nothing. First lock of its transaction, then the row re-read, then the Payment row (lockPaymentForRefundedTotal) BEFORE the payment is read - every refunded-total writer without lock(1), the failed-later writer among them, takes that row first - so the owed figure, the recorded refunds and the payment's other card refund rows cannot move between the read and the claim. Then the claim and the audit row; no money, no journal, no Xero row and no provider call. #4851: the same lock and claim also settle a dead refund out of the group organiser's card - closeGroupCardRefundPaidAnotherWay (accept either-group) and tryOrganiserChildCardRefundAgain (accept organiser-child). #5268 (INV-PAY-169): the developer's repair of a row no button can settle (repairDeadCardRefund, card-refund-dead-row-repair.ts, accept charge-backed) takes the same lock and claim to lower a superseded refund (and a stored plan's one unsent slice) to what its charge still holds (the claim also on the amount it read) or to close a row that owes nothing; no money and no Xero row, and Stripe and the Xero dry run are read before the transaction. Its one journal write lowers the row's live refund debt by what the row stops owing, decided under these keys before the claim and posted after it (planDeadCardRefundDebtLowering: the Payment row it already holds, the debtor read plainly, no booking row). No new advisory key. Stripe is read before the transaction.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "answerDashboardRefund#1",
    tier: "GLOBAL",
    reason:
      "#5535 (INV-PAY-176), ALP-1203 (INV-PAY-190): an officer records what a Stripe dashboard refund was for, and in the same transaction the card refunds held on it are settled: re-queued whole, closed, cut so the rest is queued, or left held. That changes what a dead row still owes, which Paid another way, Nothing left owed and Try the card again (lockDeadCardRefundRow#1) read and claim under lock(1). First lock of its transaction, then the Payment row (lockPaymentForRefundedTotal), and only then the answer, the row answered from, the owed figure and the payment's rows, refunds and answers (readDebtsTakenTogether), closed rows' marks too: a refund another row is marked with is refused (409, INV-PAY-147), as is a row being sent, before anything is written. Then each row is written by status-, attempts- and plan-guarded updateMany: one write, or two for a row whose rest is sent, the cut (writeAnsweredPlan) and then the re-arm on the cut plan (rearmDeadCardRefundRow, which reads the time the rest is due under these locks); a new hold's words are guarded on the words read. One lost claim rolls the whole answer back. After the claims the member-money journal's entries for the answers post through the one cash writer under the Payment row already held (postCardRefundCash, no booking row and no other lock); its context is resolved before the transaction. No Xero row. Stripe's list is read before the transaction, and the runner that sends what was queued starts after the commit, so no provider call runs under it. No new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "undoDashboardRefundAnswer#1",
    tier: "GLOBAL",
    reason:
      "#5535 (INV-PAY-176): undoing an officer's or the automatic dashboard-refund answer clears the slice mark, or marks the open row with the other refund that looks to have paid the same debt before an earlier Undo moved it there (matchedDebtAlsoPaidBy), and can restore the re-send hold through markPaymentRecoveryOperationFailed. It changes what a dead row owes, so it takes the same order as answerDashboardRefund#1 and lockDeadCardRefundRow#1: lock(1) first, then the Payment row, then guarded updateMany claims, then the journal's answer reversed once with its funding through the same cash writer. ALP-1203 (INV-PAY-190): Stripe's refunds on the payment are listed before the transaction, never under it. Under the locks the Undo is refused where the rest was sent or may have been (restNotUndoable), where a row whose rest was cut was written since that list was read (its updatedAt), or a row is being sent; then every slice the answer cut on an open row is folded back whole, the other answers' slice positions on that row follow, and each row the app would still send by itself is held again on the refund, found by the audit entry that put it back (releasedByAnswerAbout) and guarded on the status and attempts read (markPaymentRecoveryOperationFailed), so a runner that claims one first makes the Undo lose, even once its try has ended. On a CLOSED row (owner decision, 24 Dec 2026) the row stays closed: under the same two locks the payment, its recovery rows, answers and open late-capture reservations are re-read and decide whether it can be undone (closedMatchUndo), the closed row's slice loses its mark by compare-and-set on status, attempts and plan (writeAnsweredPlan), and the debt is raised on a new dead row under a unique key made from the undone answer (createStillOwedCardRefundRow), already marked with the other refund where one had paid it and counted on another debt, all in this one transaction. After commit, with no lock held, the charge's refunds are read from Stripe once and given to the automatic match's own transaction, which takes the Payment row alone (askWhichOtherRefundPaid). The exhaustion and matched emails are sent after commit. No new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "lockAndClassify#1",
    tier: "GLOBAL",
    reason:
      "#4162 (owner decisions 17 and 18 Oct 2026, INV-ADDPAY-042): the one lock(1) of every writer of a voided bank-transfer refund note - the nightly follow-up's undo or spare marker (followUpVoidedBankRefundNote), a person's pick of the refund an unmatched note recorded (pickRefundForUnmatchedVoid, the same undo), and a person's answer where nothing can be picked (markUnmatchedBankRefundVoidAnswered). The undo takes the refund back out of the payment's transactions (unwindLocalRefundAllocation), reverses its BANK_REFUND line, recomputes the refunded total (reconcilePaymentAggregates) and raises one open follow-up hand-back in one commit - the settlement money and open hand-backs every edit, acceptance, paid cancel and refund appeal reads separately to size a refund, so under lock(1) it cannot commit between those reads. First lock of its transaction, then the Payment row (lockPaymentForRefundedTotal) BEFORE anything about the payment is read - every refunded-total writer without lock(1) takes that row first - then the note re-classified under both. The claim is the follow-up's unique occurrence key (createMany skipDuplicates), inserted before any money moves; a lost claim moves nothing. A marker takes the link row last and NOWAIT, after the Payment row: the inbound link write and #4161's heal take the link first, so a busy link defers instead of waiting with the Payment row held. The nightly run takes it only for a spare or an undo, classified unlocked first. No provider call, no email, no booking event; refused while report-only for a person.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "markSpareCardRefundVoidsOnPayment#1",
    tier: "GLOBAL",
    reason:
      "#6010 (owner decision 24 Dec 2026, INV-ADDPAY-069): the nightly marking of a card payment's voided refund notes that its other notes already cover, so they never hold back a later refund. It moves no money, but whether a note is spare is read from the refunded detail, the 'Paid another way' closes and every note on the payment, which global-cohort writers change. First lock of its transaction, then the Payment row (lockPaymentForRefundedTotal), then the gap and hold read again under both, then each spare link row last and NOWAIT (writeBankRefundVoidMarker). The same transaction settles the 'none needed' answers that no longer fit (settleOutlivedNoneNeeded), on a payment with no spare too: each becomes a spare or is taken back so the officer is asked again, its link row last and NOWAIT as well (lockVoidedNoteLinks). A busy link rolls back and the next night tries again. Taken only for a payment an unlocked read found a spare or such an answer on. No provider call, no email, no new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "answerVoidedCardRefundNote#1",
    tier: "GLOBAL",
    reason:
      "#6010 (owner decision 24 Dec 2026, INV-ADDPAY-069): an officer's one answer about a card payment's voided or retired refund note: make a new note, I've already made one, or none is needed. It moves no money, but the refund it answers is sized from the refunded detail, the 'Paid another way' closes and every note on the payment, which global-cohort writers change, and a hand-made note is recorded once on any payment under this key (recordHistoricalCardRefundNote#1, claimResolveRecordingRefundNote#1). First lock of its transaction, then the Payment row (lockPaymentForRefundedTotal), then the gap and hold read again under both, then ALL the payment's voided link rows in id order, last and NOWAIT (lockVoidedNoteLinks), since it also freezes and trims the other notes' shares: a busy link rolls back. The marker is the once-only claim, written before the note row is queued through the enqueue's store or the hand-made link is written, so a second press or a second officer re-reads it and gets a 409. The Xero check (verifyHandMadeRefundNote) runs before the transaction and its re-read after the commit. No provider call, no new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "recordHistoricalCardRefundNote#1",
    tier: "GLOBAL",
    reason:
      "#5269 (INV-ADDPAY-047): the booking repair records a credit note the treasurer already raised in Xero for a card refund made before the app raised one itself. It writes the same fact claimResolveRecordingRefundNote#1 and the #4162 answer write - a succeeded refund-note create row and the payment's REFUND_CREDIT_NOTE link (writeHandMadeRefundNoteLink) - so a note is recorded once, on any payment. Under lock(1) whichever commits second sees the first and refuses. First lock of its transaction, then the Payment row (lockPaymentForRefundedTotal) before the gap is re-read, then the note's create rows and links, then the link row last through the link funnel, then one audit row (`xero`) naming the member who recorded it (`--actor`). A note larger than the gap still to record, a note already recorded, or this payment's own retired link throws and the transaction rolls back, so nothing is written. A gap that has closed, an action key whose figures changed, or a refund note that can still be sent or retried, found on the re-read, returns before any write. The Xero check (verifyHandMadeRefundNote) runs before the transaction and the re-read (reconcileHandMadeNoteAfterRecording) after the commit, so no provider call is held under it. A Xero lock date cannot block the recording: nothing is created in Xero. No new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "claimResolveRecordingRefundNote#1",
    tier: "GLOBAL",
    reason:
      "#4421 (owner decision 26 Oct 2026, INV-INT-028: one note, one refund): 'Resolve by hand' on a FAILED payment refund-note create that names no note of its own records the Xero credit note the officer made, with the resolve - on the row and as the payment's tracked REFUND_CREDIT_NOTE link (writeHandMadeRefundNoteLink, the #4162 answer's own writer). Its counterpart is the #4162 hand-made answer (recordHandMadeRefundNoteLink, inside resolveManualRefundTask#1, which holds lock(1) for its whole transaction): both check that no create row or link here records the note and then record it, on ANY payment, so no per-payment row covers the race and a note-id key would be a new advisory key. Under lock(1) whichever commits second sees the first and refuses with a 409, so a note is recorded once; a second resolve offering the same note queues here too. The #4162 follow-up's order: lock(1) FIRST, then the Payment row (lockPaymentForRefundedTotal) BEFORE the payment's records are read, then the row re-read, a retry of it that ran since the route read it refused (review, concurrency F1), a run that already raised its note or a queued live copy refused (review round 2), the note's create rows and links read one after the other, the status-guarded claim (FAILED, unresolved, no note) and the link row last, through the link funnel - the inbound link write and the heal take only the link row, so no cycle. A lost claim writes nothing; a refusal rolls back the claim. The Xero check (verifyHandMadeRefundNote) runs before the transaction opens and the re-read after the commit, so no provider call is held under it.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "lockMemberCreditNoteRecord#1",
    tier: "GLOBAL",
    reason:
      "ALP-1198 (INV-INT-028, INV-INT-058): 'Resolve by hand' on a FAILED create whose credit note backs a member's credit (an officer's grant, an edit's or a cancellation's account credit, an applied credit's remainder note) records that note with the mark: on the row, on its link and as the credit's stamp, so the credit does not wait for ever. The same helper locks the withdrawal, when the route's post-commit check finds a retry running beside the mark (findRetryOverlappingMark). Its counterparts are claimResolveRecordingRefundNote#1 and the #4162 answer (recordHandMadeRefundNoteLink), which check that no create row or link records the note on ANY payment before they record it, and the credit allocator, which reads and mints under the owner's member-credit key: under both keys whichever commits second sees the first and refuses, and one note is recorded once. lock(1) FIRST, then the owner's member-credit key (lockMemberCreditLedger), then the Payment row where the record has one (lockPaymentForRefundedTotal), then the row re-read, a retry running or since the read and a queued live copy refused, the note's create rows, links and stamps read one after the other, the status-guarded claim (FAILED, no note) and the credit's stamp and link last. A lost claim or a refusal rolls back having written nothing. The Xero check (verifyHandMadeRefundNote) runs before the transaction opens, so no provider call is held under it. No new advisory key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "nameInvoiceOnRow#1",
    tier: "GLOBAL",
    reason:
      "ALP-1198 (INV-INT-058): 'Resolve by hand' on a booking invoice Xero never answered for writes the invoice an officer named on the unanswered row, for that row's own Retry to link. Its counterpart is recording the booking as paid by hand (settleBookingPaymentInTransaction), which holds the same key: this writer refuses a booking paid another way, and assertNoXeroInvoiceEvidence refuses the mark while an invoice is named and not linked, so whichever commits second sees the first. An officer naming the same invoice for a booking change's extra invoice is another (markSupplementaryInvoiceAttempt#1), and a failed card refund's reversal a third (claimResolveSayingReversal#1): under the one key the later sees the earlier's record and refuses. lock(1) FIRST, then the Payment row (lockPaymentForRefundedTotal), then the row, any retry running or since the read, the payment's invoice and any other record of that invoice re-read, and the guarded claim (id, status, updatedAt, not resolved) last. The Xero check runs before the transaction opens. No new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "markSupplementaryInvoiceAttempt#1",
    tier: "GLOBAL",
    reason:
      "ALP-1198 (INV-INT-058, INV-PAY-183): 'Resolve by hand' on a booking change's extra invoice Xero never answered for, only where the officer names the invoice they found; every other mark of an extra invoice takes the changes' keys alone, as before. Its counterparts are the other answers that name an invoice, a booking's (nameInvoiceOnRow#1) and a failed card refund's reversal (claimResolveSayingReversal#1): each checks that nothing here records the invoice already (handMadeInvoiceUsedElsewhere), and holding different keys neither saw the other's uncommitted record, so one invoice was recorded for a booking and for a change. Under the one key the later sees the earlier and refuses. lock(1) FIRST, then the changes' supplementary-anchor keys, sorted, which stay the last advisory lock wherever they compose, then the clicked row by its guarded claim and its link. No holder of an anchor key or of the clicked row then waits for lock(1), so no cycle. The Xero check runs before the transaction opens. No new advisory key.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "savePrimaryInvoiceLink#1",
    tier: "GLOBAL",
    reason:
      "ALP-1198 (INV-INT-058), ALP-1294 (INV-PAY-194): the save of a booking invoice's link, on every create. Its counterparts are the cancel of an unpaid booking (booking-cancel) and the Internet Banking hold's expiry, which read the payment's invoice under this key and decide from it whether a clearing note is owed. A create can still be running when its booking is cancelled, and an officer's invoice can be old, so a cancel can hold a read of 'no invoice' while the link is saved: neither would then clear it nor tell the treasurer. Under the one key the cancel either commits first, and the save reads the booking CANCELLED and records it (bookingCancelledAtLink), or waits and finds the link. lock(1) FIRST, then the Payment row by the guarded link write, then the booking and the operation row. No provider call inside. No new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "claimResolveSayingReversal#1",
    tier: "GLOBAL",
    reason:
      "ALP-1102 (INV-INT-054, INV-PAY-151): 'Resolve by hand' on a failed card refund's reversal invoice records whether the invoice was made in Xero. Its number links the invoice as the worker does, which takes the failed refund's credit note off the payment's cover and can ask an officer about a voided note again; 'none was made' leaves the cover as it is. Its counterparts under this key size cover from the same records: an officer's answer about a voided note (answerVoidedCardRefundNote#1), a 'Paid another way' close (lockDeadCardRefundRow#1) and the nightly run's marking of a spare note. A refund-note enqueue does not take this key: it relies on this claim linking the invoice and asking about the voided notes in one commit, and on reading the cover before the hold. Nor does the reversal's own worker (recordCreatedReversalInvoice): it records under the Payment row, and never over a row resolved by hand. lock(1) FIRST, then the Payment row (lockPaymentForRefundedTotal), then the operation row re-read (updatedAt moved: a Retry ran on it, or another officer answered), a retry running or since the read, the close's reversal link and every record the invoice could already be under, then the status-guarded claim, then the link rows: the reversal's own through the link funnel, the payment's voided notes last and NOWAIT (lockVoidedNoteLinks), so a busy link rolls back the whole answer. The invoice is unique across ANY payment, so no per-payment row covers it. The Xero check (verifyHandMadeReversalInvoice) runs before the transaction and the re-read after the commit. No provider call, no new advisory key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "withdrawResolveRecordingRefundNote#1",
    tier: "GLOBAL",
    reason:
      "#4421 (INV-INT-028): the withdrawal of a 'Resolve by hand' that recorded a note, when the route's post-commit check finds a retry of the row running beside the mark (findRetryOverlappingMark). It clears the mark and the note on the row and retires the link the claim wrote, so it un-records the same fact claimResolveRecordingRefundNote#1 records and the #4162 answer reads; it takes the claim's own order - lock(1) FIRST, then the Payment row (lockPaymentForRefundedTotal), the row's guarded updateMany (this mark, this note) and the link row last - so it never interleaves with an answer or another resolve reading those records. No provider call.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "resolveManualRefundTask#1",
    tier: "GLOBAL",
    reason:
      "#3582: an EDIT_FINANCIAL_REVIEW closure posts booking-ledger lines, and whether the booking is confirmed on the ledger must be asked under the key the settle asks it under, or a closure and a first settle could both see 'not yet' and both post. Taken for that task kind, a group organiser's hand-back, a non-cancellation hand-back, a late-capture approval and a journal hand-back (#4516 M4d), as the transaction's first lock — before the booking row (edit review, late-capture approval and journal hand-back), the claim, the payment-row allocation and the re-price's promotion key — so it orders global before anything narrower as every edit door does; the Stripe refund and the Xero leg run after the commit, so it is never held across a provider round trip. Order: global → member-credit (#3791, account-credit route only) → the per-anchor xero-supplementary-invoice key LAST (#3947, owner decision 22 Oct 2026: an invoice-route review charge queues its edit's supplementary invoice in this transaction through enqueueEditReviewChargeInvoiceInTransaction, so the next share, behind it on this key, sees it; only the outbox row is written, the kick runs after the commit, and no holder of that key takes another). #4042: also taken for a group organiser's hand-back, which each later joiner's claim grows under this key while it is OPEN, so a growth and a completion never interleave. #5355 (INV-PAY-175): the four-way Dismiss of a journal hand-back is this transaction too - 'member declined' (a close-out) and 'raised in error' (the debt withdrawn) take this key, the booking row, then the Payment row, then the status-guarded claim, and post only after a won claim; 'paid another way' is the completion itself. A settlement-money transition that must exclude Mark paid, so global (INV-LOCK-001). #3949 (INV-PAY-137): an edit's or appeal's hand-back on a joiner the organiser paid for by Internet Banking then takes the child's Payment row (lockPaymentForRefundedTotal) before its cap read and holds it to the mirror write - global, then the row. #5355: its transaction, which finishingUnfinishedReopen runs, and runs once more after finishUnfinishedReopen#1 when it finds an OPEN task still carrying a dismissalOutcome (assertNoUnfinishedReopen, before its claim, under the locks above). ALP-1004 (INV-PAY-117): an edit review refunded by hand takes its Payment row (lockPaymentForRefundedTotal) after the booking row and the owner's credit key and before its cap read, which nets the card refunds the payment still owes - the failed-later card refund debt is written under that row alone - then the claim; the allocation re-takes the row it holds. #5997 (INV-PAY-150): a late capture's #2700 hand-back (no approval intent; a legacy NULL-kind row by its frozen sentence, isLateCaptureHandBackTask) takes this key too, as its transaction's first lock, then its Payment row (assertLateCaptureHandBackStillOwed, before the claim) and no booking row, so its allocation reads the cash open card refund rows owe (readHandBackAllocationHeldBack); every counterpart on the late-capture path takes lock(1) first (the #2700 raise, the treasurer hold, the record writer, the free-cash read) or the Payment row alone (the charge.refunded sync), so no new edge. ALP-1117 (INV-PAY-108): a part-payment review's dismissal takes this key too, as its transaction's first lock, then the review row by the status-guarded claim and the officer's Member KEY SHARE; no booking, credit-ledger or Payment row. Its counterpart is the inbound settle, which notes a late transfer's cash on that review under the same key, so a dismissal either commits first and is reopened with the cash noted, or waits, re-reads and is refused with a 409. The read-only preview takes none. ALP-1136 (INV-PAY-188): 'The money never arrived' on a late bank transfer's hand-back is that four-way dismissal under the same key and order (this key, booking row, Payment row, claim). After a won claim and the withdrawal it sets the task's receipt to 0 (a PaymentTransaction update), recounts the payment (reconcilePaymentAggregates) and the journal under the Payment row it holds, and stores the reading of the invoice as one XeroInboundEvent insert (queueNeverArrivedReread), which takes no lock; the event is run after the commit, never under the key. Mark paid on a late transfer's task first reads the payment's other tasks (refuseIfOlderServerSettledSameMoney) under this key and before its claim, and writes nothing when it refuses. No new key, order or row lock.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "lockBookingsForBackPost#1",
    tier: "GLOBAL",
    reason:
      "#3583: the operator back-post posts a historical booking's ledger lines on a live database, and asks the same questions the live posters ask under this key — is the booking confirmed on the ledger, which line is live — so a settle, cancel, edit or closure on the same booking either commits before it reads or waits until it commits; without it both could see 'not yet confirmed' and both post. First lock of each booking's transaction, then a 5s lock_timeout bounding every later wait while it is held, the lodge key, the owner read under it (member merge re-points it holding the lodge key), the member credit-ledger keys and the payment and booking rows; no provider is called. #4521: the trial run, which always rolls back, takes it for a paid group's joiners and its organiser's booking together, each kind of lock sorted, and reads which joiners are paid for only once it is held.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "respondToBookingRequestQuote#1",
    tier: "GLOBAL",
    reason:
      "A member's quote cancel must not overwrite an admin decline that already finalised the request and released its hold. The key orders it against the hold-release and cancel writers, the claim is status-guarded, and taking it before the quote row lock matches decline's order so the two cannot deadlock.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "respondToBookingRequestQuote#2",
    tier: "GLOBAL",
    reason:
      "#3415, superseding #2936's deliberately unfenced message writer: the requester's MODIFY/QUERY branch. A stale message could otherwise re-status an accepted, corrected, declined or cancelled request, re-stamp a quote a correction already SUPERSEDED, or move an accepted request somewhere the stale-hold cron would release its hold. Under this key it re-reads the request and quote, requires the loaded version, QUOTE_SENT, no accepted pointer and a SENT quote, then claims the request on that same version and status before superseding only the still-SENT quote; a lost race returns 409 before either write. Taken alone: it creates no booking and claims no bed.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "respondToBookingRequestQuote#3",
    tier: "GLOBAL",
    reason:
      "#3415, closing #2936: requester acceptance. It replaces the old accept re-arm, a bare update guarded only on the request not being DECLINED/CANCELLED, which let an accept write a retired quote's price and snapshot onto a corrected (VERIFIED) envelope. Under this key it re-reads the SENT quote, the request (QUOTE_SENT, no accepted or converted pointer) and its request-owned AWAITING_REVIEW hold, then claims ACCEPTED on the request (version-fenced) and on the quote in one transaction; either lost claim rolls both back. The key orders it against correction, requester cancel, generic hold-release and the stale-hold cron; officer decline takes no advisory lock and is excluded instead by its status-guarded claim on the same request row — if decline commits first, acceptance's QUOTE_SENT claim updates nothing; if acceptance commits first, decline still claims the now-ACCEPTED request, which an officer may retire. Taken alone: acceptance retains the hold and creates no booking, payment or conversion — officer approval (`approveBookingRequest#1`) converts in its own two-tier transaction — and a matching accepted retry returns read-only before this transaction.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "approveBookingRequest#1",
    tier: "GLOBAL",
    reason:
      "Accepting a request converts a held booking. Hold-release and cancel serialise on this key alone, so with only the per-lodge key a release could cancel the held booking out from under a converting accept. Global first, then the hold's immutable lodge key, then (#4857) the held booking's row before the claim and the guest swap.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "holdBookingRequestSlots#1",
    tier: "GLOBAL",
    reason:
      "#3413: reusing an unnamed-adult hold re-reads its request, booking and exact reservation nights under global then lodge locks, excluding cancellation, correction and accepted naming while validating the quoted beds.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "holdBookingRequestSlots#2",
    tier: "GLOBAL",
    reason:
      "#3413: a SCHOOL quote with unnamed adults creates capacity reservations linked to its AWAITING_REVIEW hold. It takes global before lodge so generic booking cancel, quote cancel, correction and accepted identity resolution cannot release or rewrite that hold across creation. Other holds retain the lodge-only path.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "resolveAcceptedSchoolPendingAdults#1",
    tier: "GLOBAL",
    reason:
      "#3413: naming an accepted adult swaps an anonymous reservation for named guest nights without changing occupied beds. Global then immutable held-booking lodge excludes correction, decline, quote cancel, generic hold release and school approval before the under-lock version/status claim.",
    invariant: "INV-LOCK-002",
  },

  // ── Cron claims and releases ──────────────────────────────────────────────
  {
    site: "completeBookings#1",
    tier: "GLOBAL",
    reason:
      "#2593: the completion claim can prune allocation rows, so each candidate transaction joins the cohort, re-reads, status-guards the claim and only then calls the lock-held reconciler. Candidate reads stay outside.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "runSavedCardClaimRelease#1",
    tier: "GLOBAL",
    reason: "#4993: normal compensation and stale-claim recovery both return CONFIRMED bookings to PENDING and reconcile beds. Global then lodge excludes the webhook's capture/PAID promotion and cancellation; a locked re-read and guarded marker release prevent clobbering either winner.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "resolveHoldWindowUnderLock#1",
    tier: "GLOBAL",
    reason:
      "The hold-window resolution claims a PENDING booking for charge or releases it, so it must exclude cancel and settlement before taking the booking's lodge key; only the lock key is read before the lock.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "releaseClaimWithNoSettlement#1",
    tier: "GLOBAL",
    reason:
      "ALP-1126: giving back beds claimed with no settlement recorded races the settle that would record one; both take this key, so either the settlement is seen and the beds are kept, or they are reverted under the sorted child-lodge keys and that settle's re-total refuses.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "releaseFailedSettleClaim#1",
    tier: "GLOBAL",
    reason:
      "ALP-1126: a card or bank-transfer settle that could not start a payment gives back the beds it claimed. It re-reads the group and settlement under the cohort key, so it never takes a bed from a group another writer has cancelled, paid or put on a new payment, or one whose outstanding payment is for the joiners now confirmed, then takes the sorted child-lodge keys.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "releaseSettlementChildren#1",
    tier: "GLOBAL",
    reason:
      "Reverting settlement children races the settle path for the same settlement; both take this key, so the reaper either loses cleanly to a payment that already captured or wins and reverts under the sorted child-lodge keys.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "decideUnprovenUnrefund#1",
    tier: "GLOBAL",
    reason:
      "#3911: a voided edit credit note's un-refund of a bank-transfer payment with no proof of capture (a group joiner the organiser paid for, or no payment records) reads the organiser's combined settlement to decide the joiner's status, so it must exclude the group settle, the reaper's release, cancel and capture, which all take this key; it takes this key first and then the Payment row, the order every lock(1) holder that writes a Payment takes them.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "cancelReapedChildren#1",
    tier: "GLOBAL",
    reason:
      "The second, terminal reap window cancels the reverted children once, on the same settlement key, so a late settle cannot promote a child the reaper is cancelling.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "releaseExpiredQuoteHolds#1",
    tier: "GLOBAL",
    reason:
      "Releasing an expired quote's held booking is a lifecycle transition that prunes allocation rows; the accept path takes the same key, so exactly one of release and accept wins and the loser bails at the under-lock re-read.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "releaseStaleModificationHolds#1",
    tier: "GLOBAL",
    reason:
      "The same fence for a stale modification hold: the release must exclude the accept and cancel writers on this key, and it re-reads under the lock so it only acts while the request still points at that exact hold.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "processWaitlistCronOnce#1",
    tier: "GLOBAL",
    reason:
      "Cancelling a past waitlist entry is a lifecycle transition that can prune allocation state, so each candidate transaction joins the cohort before the entry's own lodge key.",
    invariant: "INV-LOCK-002",
  },

  // ── Settlement, refunds and money side effects ────────────────────────────
  {
    site: "holdLateCaptureForTreasurerIfRequired#1",
    tier: "GLOBAL",
    reason:
      "#3639 (owner decision 26 Sep 2026): raising the treasurer-approval ManualRefundTask for a late capture is a find-then-create keyed on the payment INTENT, and it must also see the confirm route's #2700 OPEN question for the same capture — which that raise creates under this same key. Two webhook deliveries, or a delivery and a confirm, would otherwise put two tasks on one capture and a treasurer could refund it twice. Same cohort as raiseDeletedBookingModificationRefundTask; takes nothing else and makes no provider call inside.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "lateCaptureSliceFitsFreeCash#1",
    tier: "GLOBAL",
    reason:
      "ALP-1051 (`INV-PAY-178`): the webhooks' automatic late-capture refund (and since ALP-1052 each slice of the Xero repair's, which holds no lock when it asks) reads what its own charge has free of other open card refund rows (`readCardPlanHeldBack`, which asserts lock(1)) under lock(1) then the booking's Payment row - the order and reading of the treasurer's approval plan (`planLateCaptureApprovalRefund`) - so a row another door committed on that charge is seen. The send has no recovery row: since ALP-1054 every door's hold-back counts its reservation until the refund is recorded, under the Payment row the reservation step also takes; the asking sender's own reservations are left out. A door that plans onto the charge between this read's commit and that reservation (database work only, but for the Xero repair, which checks every slice before sending any, a later slice's window spans the earlier slices' Stripe calls), or during an unreserved send: whichever reserves second is refused and held for a person (the door's row, left owed under INV-PAY-145, or the late capture, for a treasurer). Nothing is paid twice. Read-only; takes nothing else and makes no provider call inside: the send follows outside, as every late-capture refund's does.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "raiseDeletedBookingModificationRefundTask#1",
    tier: "GLOBAL",
    reason:
      "#2700: raising the OPEN ManualRefundTask is a find-then-create idempotent on the payment INTENT, not atomic on its own — two simultaneous confirms of one capture would raise two tasks and two operators would refund one payment twice. This is the cohort booking-cancel.ts is already in when IT creates a ManualRefundTask, so it reuses lock(1) rather than minting a keyspace, and takes nothing else.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "recordAutomaticCancelledBookingRefundTask#1",
    tier: "GLOBAL",
    reason:
      "#2760: the webhook's writer became close-or-create, so two Stripe deliveries of one capture — or a delivery racing the raise above — would each find no row and each write one, putting a single refund on the finance card twice. Same key and same cohort as the raise; every Stripe call belongs to the caller and has already returned.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "raiseEditFinancialReviewTask#1",
    tier: "GLOBAL",
    reason:
      "#3030 (epic #2797): raising the OPEN EDIT_FINANCIAL_REVIEW task is a find-then-create on the occurrence key, which is not atomic on its own — two replays of one unpriceable booking edit would each find no row and each write one, and two operators would then hand the same adjustment back twice. Same key and same cohort as the two raisers above, and nothing else: it joins no capacity or member-credit tier. Taken INSIDE the caller's transaction and re-entrant, so #3032's booking-edit path (which already holds lock(1) before the per-lodge key) pays nothing for it. INV-LOCK-002's global-before-per-lodge order is a PRECONDITION ON THE CALLER here rather than a property this site provides: re-taking the first tier is free only for a transaction already at or above it, so a caller holding ONLY a per-lodge capacity key deadlocks against any of the ~40 global-then-lodge writers (Postgres kills one with 40P01). The three services #3032 will wrap all take global first. The unique index on occurrenceKey is belt-and-braces behind this key rather than the primary fence, because a unique violation aborts the surrounding transaction and so cannot be recovered from in place.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "settleGroupBookingOnOrganiserCancel#1",
    tier: "GLOBAL",
    reason:
      "The durable cancellation fence: settle, reaper and cancel all serialise here, so once CANCELLED commits a later settlement apply must refuse to promote children. No provider call happens while the transaction is open.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "settleGroupBookingOnOrganiserCancel#2",
    tier: "GLOBAL",
    reason:
      "#1881: the FAILED claim on an open settlement used to be a bare update gated on a stale in-memory read, taking no lock at all. It now takes the key and status-guards the write, so a settle that captured the organiser's money is never clobbered back to FAILED.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "settleGroupBookingOnOrganiserCancel#3",
    tier: "GLOBAL",
    reason: "#4299: freeze organiser bank-transfer child refunds and their extra-invoice waiver/refund debts atomically with the group plan. Inbound cash imports and edit writers take this key; all provider calls run after commit.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "settleGroupBookingOnOrganiserCancel#4",
    tier: "GLOBAL",
    reason:
      "Each child's cancel and its refund credit-note enqueue commit under the settlement cohort's key. Take the child's lodge key before claiming the row, in the same order as an officer's hold. #4042: on an Internet Banking settlement the same claim books the joiner's share on the organiser's hand-back task (create, grow while OPEN, or a supplementary task once closed), which this key makes single.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "planOrganiserCancelChildRefunds#1",
    tier: "GLOBAL",
    reason:
      "#3653: an organiser cancel freezes one refund debt per paid child and the settlement's plan in one transaction. The headroom it reads - refunds recorded on the combined intent plus child-refund debts still owed - is written by edit doors (which already hold this key) and by the refund recorder below, so the read and the inserts must be one decision on the settlement cohort's key. M6b (#4518): each child's journal debt (R05) posts beside its row, under this key and then the child's booking and Payment rows. Provider calls run after commit.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "processOrganiserChildRefundOperation#1",
    tier: "GLOBAL",
    reason:
      "#3653: recording an organiser child's Stripe refund against the combined payment - the refund row, the child's mirror, its Xero note, the settlement status and the debt's close - commits as one unit on the settlement cohort's key, so a concurrent edit or cancel reading the combined headroom sees the debt either owed or recorded, never neither or both. Then the Payment row (`lockPaymentForRefundedTotal`), the order every refunded-total writer takes. The Stripe call has already returned.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "assertGroupCardPaymentCoversDebts#1",
    tier: "GLOBAL",
    reason:
      "ALP-1424: the cap before an organiser child's refund is sent out of the group card payment its debt names, which a later payment may have replaced on the settlement. Refunds made, debts still owed and bank closes on that payment are written under this key by the recorders, the debt's writers and the close, so the three are read as one. It writes nothing, takes no row lock, and commits before the reservation and the Stripe call.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "recordOrganiserChildRefundStatus#1",
    tier: "GLOBAL",
    reason:
      "#3653 fix round: taking a failed organiser child refund back out - its refund row, the child's mirror, the settlement status and reopening its debt - is the inverse of the recorder above and commits as one unit on the same key, so a concurrent edit or cancel reading the combined headroom sees the refund either recorded or owed again, never neither. Then the Payment row, the order every refunded-total writer takes, and a re-read under both. ALP-889: reached from the payments cron's read-back and the refund-failed webhook; the refund row's status-guarded refresh is the claim, so of the two only one takes a failure back out. M6b (#4518): the journal's reversal (R13) posts in the same transaction. The site now has three further branches: it inserts a first-seen refused row (a refusal the webhook saw before the refund's own row), raises a twice-failed debt dead through `markPaymentRecoveryOperationFailed`, and reads the debt's \"Paid another way\" close record before moving the debt; each runs only after the re-read under both locks. Stripe was read before the transaction opened.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "startCardPaymentForClaim#1",
    tier: "GLOBAL",
    reason:
      "Attaching a freshly minted PaymentIntent must not cross a reap, a failure mark or an organiser cancel of the same group; all of them serialise on this key and the attach re-reads the group status under it.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "createGroupSettlementInvoice#1",
    tier: "GLOBAL",
    reason:
      "Minting the settlement invoice is fenced against the same cohort, so an invoice is never queued for a group another writer has already cancelled.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "commitChildrenToConfirmed#1",
    tier: "GLOBAL",
    reason:
      "Promoting children to CONFIRMED is the settlement's capacity claim: the global tier orders it against reap, fail and refund, and the per-child lodge keys serialise the claim itself.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "settleConfirmedChildrenAndNotify#1",
    tier: "GLOBAL",
    reason:
      "Settlement takes the same key as the reaper, the failed/refunded marks and the organiser-cancel claim, so it can never interleave a reap of the same settlement — the pre-#1881 default-lodge key did not exclude the reaper. Bed reconciliation then takes the complete sorted child-lodge union.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "markGroupSettlementIntentRefunded#1",
    tier: "GLOBAL",
    reason:
      "The refunded mark is a terminal money transition on the settlement, taken on the cohort key so it cannot interleave with a settle or a reap; the intent id is kept so the next attempt mints a fresh key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "markGroupSettlementIntentFailed#1",
    tier: "GLOBAL",
    reason:
      "The failure mark records a non-success outcome only. The key adds atomicity against a concurrent settle rather than a new veto, and the guarded updateMany fuses the still-non-terminal check with the write.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "releaseOneHold#1",
    tier: "GLOBAL",
    reason:
      "Releasing an expired Internet Banking hold returns beds and clears the invoice with a credit note in one transaction, so it joins the money/status cohort before the lodge and member-credit tiers.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "settleBookingPaymentInTransaction#1",
    tier: "GLOBAL",
    reason:
      "#2262: the ONE settlement body, shared byte-for-byte by the Stripe capture and the admin's manual cash settlement (and, #5008, its deposit settle, which raises the balance request under the same keys). Without the global key the capture stopped excluding cancel, hold-release and settlement, and the PAID write could resurrect a just-cancelled booking.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "reverseManualBookingPayment#1",
    tier: "GLOBAL",
    reason:
      "Reversing a manual mark-paid moves money and restores PAYMENT_PENDING, which RELEASES capacity, so it takes the same global-before-per-lodge pair as the settlement it undoes.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "syncInternetBankingPaymentsForPaidInvoice#1",
    tier: "GLOBAL",
    reason:
      "Inbound Xero PAID mints local payment state per matched payment, and cancellation and capture take the same key, so a paid-invoice effect cannot land on a booking another writer has just terminated. It is a two-lock composition: the same closure then takes acquireLodgeCapacityLock on the booking's immutable lodge, because flipping an unheld PAYMENT_PENDING booking to PAID is a net-new capacity claim and the global key no longer excludes per-lodge creators. Each payment is fenced in its own short transaction; the provider work has already returned. ALP-1117: `oweLaterCashAfterCancel` runs in the same closure, under the same keys and the Payment row, so two deliveries of a later transfer on a cancelled booking take turns and only one owes it back. ALP-1136 (INV-PAY-188): in that closure the settle also reads the payment's tasks with the Xero payment ids and receipt each recorded, and, for one that was closed as never arrived, its dismissal and reopen audit entries (readNeverArrivedHistories); every close and reopen of such a task holds this key, so the newest entry is the last act. ALP-1218: where the payment has a refund request's task it reads what each put-back recorded a request took (readRequestTookCents), and a put-back for less reads the payment's tasks and those entries for itself (loweredMetadata) under this same key and the Payment row, so no cent of a request is recorded twice. ALP-1245 (INV-PAY-192): it reads what only the payment's Xero refund notes say was given back, and those of other payments on the invoice (readNoteOnlyRefunds, cashOfOtherBookings): refund-note links and create rows, completed and open tasks, card refunds and edit notes. An undo of a retirement, a hand-back's close and an answer recorded by hand hold this key, and a void or a new note's record takes the Payment row, so each is seen whole or not at all; for another payment on the invoice a void is one link write, seen or not. Live readings, repeated completions and the nightly link cleanup take neither, so a link that is off without a void is a doubt. It may write a notice marker beside the task. It writes the invoice's listed payment ids and its receipt's id on the task it raises. Reads and writes only; no new key, order or row lock.",
    invariant: "INV-LOCK-002",
  },

  // ── Capacity-adjacent writers with their own counterparts ─────────────────
  {
    site: "writeRequestedRoom#1",
    tier: "GLOBAL",
    reason:
      "#2594: requested-room editing shares the global cohort with allocation approval and reviewed removal, whose final-approved consequence it must not cross, and locks and re-reads the booking row before its guarded write.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "lockRosterEligibilityMutation#1",
    tier: "GLOBAL",
    reason:
      "#2586: eligibility-validating roster generation, save and confirmation join the booking-writer order before the roster-date key. That closes the initially-empty-partition race without making every booking writer enumerate all possible roster dates.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "respondToMemberGuestConsent#1",
    tier: "GLOBAL",
    reason:
      "#2307: a consent decline reprices the booking, can elect account credit to the owner, AND releases a bed, so it belongs in both cohorts and takes global first; the booking is then re-read under the locks because a deletion can commit between the two.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "expireMemberGuestConsent#1",
    tier: "GLOBAL",
    reason:
      "#2307: a lapse has the same three effects as a decline, and kiosk departure reaches the same guest rows under global -> lodge, so expiry follows the identical order rather than inventing one.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "approveSchoolBookingRequest#1",
    tier: "GLOBAL",
    reason:
      "#2593: both fresh creation and held reuse reconcile bed allocations in this transaction, so the global tier fences cancellation and pruning while the concrete lodge tier serialises the capacity claim.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "correctBookingRequest#1",
    tier: "GLOBAL",
    reason:
      "#2936: the key is what makes the school-record preview re-read inside this transaction a FENCE rather than a snapshot. The correction stores a school name the officer acknowledged as either an existing record or a new one, and `resolveOrCreateSchoolOrganisation` — whose unique-name claim is the approval transaction's hold of this very key — is the only writer of those records. Excluding approval is therefore what lets the re-read promise that no record appeared between the preview and the claim, so the acknowledgement pins an identity instead of describing a stale one. It is NOT what fences the conversion's own write: both approvals claim on `version: request.version` (#1923), so the correction's version bump already loses to a conversion in flight and wins ahead of one. The counterparts that were NOT closed by a version fence, and are reconciled per-writer rather than by this key, are the FOUR quote writers in `booking-request-quotes.ts`, none of which took a lock and all of which fenced only on 'not declined, not cancelled' — a set that a correction's VERIFIED is in: `createBookingRequestQuote` now claims on the request version, `sendBookingRequestQuote` now claims the quote row while it is still DRAFT/SENT, and the accept re-arm in `respondToBookingRequestQuote` took this key itself; #3415 replaced that re-arm with an atomic SENT/QUOTE_SENT -> ACCEPTED claim under this key that retains the hold and never converts (see `respondToBookingRequestQuote#3`). The fourth, that function's MODIFY/QUERY branch, was deliberately left unfenced by #2936; #3415 superseded that too, and it now takes this key and claims the loaded-version QUOTE_SENT request and the SENT quote (see `respondToBookingRequestQuote#2`). An ACCEPTED request is not correctable. This site takes NO per-lodge key: it creates no booking and claims no bed, and the stale hold it releases is cancelled afterwards, outside this transaction, by the shared cancel path that takes both tiers itself.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "approveMemberWholeLodgeRequest#1",
    tier: "GLOBAL",
    reason:
      "Whole-lodge conversion composes a booking lifecycle transition with allocation pruning, so it joins the global cohort before the booking's lodge capacity key; the held reconcile reuses that prefix.. #4019: its new whole-lodge zero-cash PAID transition posts the final stored charge through the shared confirmation poster under these same keys (INV-PAY-047), after guest/night writes",
    invariant: "INV-LOCK-002",
  },

  // ── Waitlist ──────────────────────────────────────────────────────────────
  {
    site: "returnCrossLodgeOffer#1",
    tier: "GLOBAL",
    reason:
      "A refused cross-lodge offer goes back to WAITLISTED without being consumed, after the minimum-stay refusal and (#2543) the paid-up-adult one. That lifecycle transition must exclude cancel and expiry before taking both lodge keys in sorted order, so the member keeps their place instead of the offer being burnt by a racing writer.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "confirmCrossLodgeWaitlistOffer#1",
    tier: "GLOBAL",
    reason:
      "Phase-one validation re-reads the offer under the locks before the cross-lodge claim, so an expiry or a cancel cannot move it between the read and the claim. It also writes the nights left when one has passed (INV-CAP-044), so it then takes both lodge keys in sorted order.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "confirmCrossLodgeWaitlistOffer#2",
    tier: "GLOBAL",
    reason:
      "Capacity-exceeded compensation reverts the claim across two lodges, so it takes the global tier once and then both lodge keys in sorted order — a cross-lodge path may never reverse the topology.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "confirmCrossLodgeWaitlistOffer#3",
    tier: "GLOBAL",
    reason:
      "A price mismatch against the quote cancels the fresh booking and refreshes the stored offer; that cancel is a lifecycle transition on the offered lodge and joins the cohort before it.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "confirmCrossLodgeWaitlistOffer#4",
    tier: "GLOBAL",
    reason:
      "Phase three cancels the waitlist entry and links the two bookings, a lifecycle write on the entry's own lodge that must not cross a concurrent expiry.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "processWaitlistForDates#1",
    tier: "GLOBAL",
    reason:
      "The offer sweep takes the global tier then sorted active, freed, default and candidate lodge keys before booking rows. A closed home still needs its key when an open alternate can be offered. Lock selection and the under-lock read use waitlistCandidateWhere. The daily pass's claim (INV-CAP-045) is a row write after both tiers, so it commits with the offer. No provider call runs under them.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "revertSameLodgeOfferToWaitlisted#1",
    tier: "GLOBAL",
    reason:
      "Reverting an offer must not undo an expiry or cancel that already moved the booking on, so it joins the cohort and its restore is status-guarded on WAITLIST_OFFERED.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "confirmWaitlistOffer#1",
    tier: "GLOBAL",
    reason:
      "Confirming an offer claims beds and moves the booking into a payment path, so it excludes cancel and settlement before the lodge key it re-checks capacity under.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "restartWaitlistOfferWindow#1",
    tier: "GLOBAL",
    reason:
      "#5433 owner decision D2: the owed offer notice's sweep restarts an offer's window just before it sends the offer email the first attempt never sent. It moves only waitlistOfferExpiresAt, or puts an offer at a lodge switched off since back on the waitlist (ALP-1221), and must exclude every writer of the offer's lifecycle - expireStaleOffers' revert, the confirm, the revert after a refused confirm, the past-date cancel, the offer pass and the admin force-confirm and return to the waitlist - all of which take this key, so it joins them, then takes, in sorted order, the booking's own lodge key as the expiry and the confirm do and the offered lodge's key, which switching that lodge off holds. It re-reads under them and claims with an updateMany guarded on WAITLIST_OFFERED, the offer's waitlistOfferedAt and its original deadline (the window it was offered with), so each offer restarts at most once; a lost claim sends nothing. No provider call, no new key; the one settings read is the put-back's bed reconciliation asking, through this transaction, whether bed allocation is on.",
    invariant: "INV-LOCK-002",
  },
  {
    site: "expireStaleOffers#1",
    tier: "GLOBAL",
    reason:
      "Expiry reverts stale offers to WAITLISTED and reconciles their bed allocations, so it takes the global tier before each offer's own lodge key and a concurrent confirm cannot be expired mid-claim. The re-offers run after commit, each in its own processWaitlistForDates transaction (#5410).",
    invariant: "INV-LOCK-002",
  },

  // ── Xero group-settlement invoicing ───────────────────────────────────────
  {
    site: "createXeroInvoiceForGroupSettlement#1",
    tier: "GLOBAL",
    reason:
      "The initial fence stops a queued operation from starting provider work after organiser cancellation has already committed; cancellation owns the same key. The provider call itself stays outside the transaction.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "runGroupInvoiceEmailFence#1",
    tier: "GLOBAL",
    reason:
      "The email gate re-reads the settlement under the same fence, so an invoice for a group cancelled in the meantime, or one the settlement no longer points at (#3642), is never emailed. #4919: the fence transaction was split out of finishGroupSettlementInvoiceEmail unchanged; it is still that function's only lock(1) site.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "releaseUninvoiceableGroupSettlement#1",
    tier: "GLOBAL",
    reason:
      "#3642: a bound settlement whose joiners' stored prices cannot make its invoice is FAILED to release the binding; the guarded update must serialise with the settle, card-attach, reaper and create-worker writers of the same settlement, which all take this key.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "bindCreatedGroupSettlementInvoice#1",
    tier: "GLOBAL",
    reason:
      "The post-create fence (moved out of createXeroInvoiceForGroupSettlement by #3642): after the provider call returns it decides create-versus-cancel and create-versus-release under the key the cancellation, the reaper and the settle paths take, binding the invoice with its active link or abandoning it on arrival.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "setGroupBookingJoinStatus#1",
    tier: "GLOBAL",
    reason:
      "#3672 review: an organiser's close or reopen re-reads the group's status under the key the organiser-pays cancel fence writes CANCELLED under, and writes OPEN or CLOSED only with a not-CANCELLED guard, so a reopen racing the cancel can never overwrite the CANCELLED that the paid apply, the reaper and the payer switch rely on.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "releaseJoinersLeftBehindPaidSettlements#1",
    tier: "GLOBAL",
    reason:
      "#3672: the reaper's self-heal moves a paid group's left-behind organiser-settled joiners to member-pays; it re-reads the group and settlement under the key the paid apply, the group cancel and the booking create (which re-decides a joiner's payer) take, so a cancel or a refund racing it wins.",
    invariant: "INV-LOCK-001",
  },

  // ── Putting a dismissed money task back on the queue ──────────────────
  {
    site: "reopenInTransaction#1",
    tier: "GLOBAL",
    reason:
      "DISMISSED -> OPEN puts a settled money question back in the global settlement cohort, so it serialises with cancel, capture and refund. (It once also re-armed the pending-review fence; #4343 stopped edit reviews being reopened and #4344 wave C2 retired the fence.) It makes no provider call, so the bounded exception that keeps resolveManualRefundTask lock-free does not apply. #4124: an approved appeal's task is measured by the appeal's ceiling, which nets the payment's open card refund debts, so for that task it takes the Payment row (lockPaymentForRefundedTotal) after this key and before the ceiling's reads, as the approval does. #4343: an EDIT_FINANCIAL_REVIEW is refused before the claim. #5197: the core both reopenManualRefundTask (an officer) and reopenHandBackAfterLateWin (a lost Stripe dispute later won; every lock wait bounded by lock_timeout) run. A dispute-loss hand-back takes its booking row (lockBookingRowForOwnerRead) right after the task read, re-reads the task, then its Payment row: exactly its Dismiss and Reduce order (this key, booking row, Payment row), so the restored R05, which reads its debtor under the booking row, adds no Payment -> booking edge. #5480: every journal hand-back takes the booking row there, as any one's R05 may be restored; an appeal's Payment row follows it. #5355: so does a hand-back the member declined (CLUB_KEEPS), whose close-out the claim's caller reverses before the restore, in its keep's order. ALP-907: a cancellation's own hand-back on a captured payment is capped at the appeal's ceiling less a superseded capture's hold-back, read under that same Payment row, which every cancellation's own hand-back already takes. Past the ceiling a cancellation's own goes back for the ceiling, its reduced amountCents and raisedAmountCents written by the claim itself (at a ceiling of 0, or on a late win, it is refused before the claim), and lowerReopenedHandBackObligation then re-takes that same Payment row (lockMemberMoneyPayment) after the restore, adding no key or edge. ALP-1004 (INV-PAY-117): an edit's hand-back is capped by editHandBackCashCeiling, which nets the card refunds the payment still owes, so it takes its Payment row after this key (re-taking it where the journal rule already took it) and reads the payment afresh under it. ALP-1034: so does a dismissed bank refund void follow-up, capped by the same figure; no journal hand-back, it takes no booking row, so that Payment row is its only row lock. The late win's (dispute, task) marker is written with the claim. No provider call; no new key. ALP-1136 (INV-PAY-188): a late bank transfer's hand-back closed as money that never arrived takes that Payment row already; under it, and before the cash ceiling is read and the claim, the reopen reads the payment's other such tasks and its audit entries (refuseIfNewerLateCashTask) and puts the receipt's cents and reason back (putNeverArrivedReceiptBack: a PaymentTransaction update, the payment recounted, the journal corrected). The write precedes the claim in the same transaction, so a lost claim, which throws, rolls it back. The claim clears neverArrivedReceiptCents. Still no provider call under the key and no new key. ALP-1218: a cancellation's own hand-back that goes back for less then reads, after the claim, the payment's tasks and their reopen audit entries (loweredMetadata), and writes which refund requests took the rest on its own audit entry; every writer of those entries holds this key. ALP-1230 (INV-PAY-196): a live bank transfer's refunded total is decided again after the won claim and before the audit row, under this key, the booking row where one is taken, then the Payment row (setNotesAgainstReopenedHandBack), so a credit note its dismissal counted is set against it again. No new key or order.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "finishUnfinishedReopen#1",
    tier: "GLOBAL",
    reason:
      "#5355 (review MEDIUM 2): finishes a reopen an older server made during a blue-green deploy, which set a four-way dismissal's task OPEN but left its dismissalOutcome (and a kept hand-back's close-out) in place. Run by finishingUnfinishedReopen only after a closure door (resolveManualRefundTask, setAsideManualRefundTask, reduceDisputedHandBack, giveImportedRefundAsCredit) found that state under its own locks and rolled back before its claim, in a transaction of its own. Exactly reopenInTransaction's order and key: this key first, the task read, its booking row (lockBookingRowForOwnerRead), the task re-read, then the Payment row (lockPaymentForRefundedTotal) of a kept hand-back, or of a late bank transfer's whose receipt is still at 0 (ALP-1136); then a claim guarded on status OPEN and on the outcome and neverArrivedReceiptCents it read, the close-out reversed (restoreReopenedHandBackDebt) or that receipt put back, and an audit row. ALP-1136 (INV-PAY-188): where a newer task may hold the late transfer's money, the same claim instead goes OPEN -> DISMISSED with no closing officer, and the debt is withdrawn. No provider call under the key (the invoice is read again after the commit); no new key. ALP-1230 (INV-PAY-196): a live bank transfer's refunded total is decided again after the won claim and before the audit row, under this key, the booking row where one is taken, then the Payment row (setNotesAgainstReopenedHandBack), so a credit note its dismissal counted is set against it again. No new key or order.",
    invariant: "INV-LOCK-001",
  },
  // ── A Stripe dispute event reporting a dispute WON (#5197) ──
  {
    site: "applyEvent#1",
    tier: "GLOBAL",
    reason:
      "#5197: a WON event takes this key, bounded by lock_timeout (a timeout writes nothing and the webhook answers 500, so Stripe redelivers), before the StripeDispute row lock, so a move from LOST to WON is serialised with every Dismiss (resolveManualRefundTask) and Reduce (reduceDisputedHandBack) of a dispute-loss hand-back, which decide under this key on the disputes as recorded: the officer reads WON and is refused, or commits first and the late win, after this transaction commits, finds the task dismissed or reduced and reopens or names it. Nothing else in the transaction: the dispute row only, no booking, Payment or Member row. Other dispute events take no advisory key.",
    invariant: "INV-LOCK-001",
  },
  // ── Reducing a disputed card payment's hand-back by a dispute lost for part of it ──
  {
    site: "reduceDisputedHandBackOnce#1",
    tier: "GLOBAL",
    reason:
      "#4516 (owner decision, 15 Nov 2026, comment 6893252570): reducing a disputed card payment's hand-back lowers the task's amountCents, which every edit, acceptance, paid cancel and refund appeal reads beside refundedAmountCents to size a refund net of what is still promised back (refundableCashNetOfOpenHandBacks), and it must exclude that hand-back's completion and dismissal, which take this key first. The same order as that dismissal: this key, then the booking row (lockBookingRowForOwnerRead), the task re-read, then the Payment row and the booking's disputes re-read (decideJournalHandBackDismissal), then the claim guarded on status OPEN and the amount read, then the journal's part withdrawal (under the Payment row) and the audit row. A lost claim writes nothing. No provider call; no new key. #5355: the body of the exported door, which finishingUnfinishedReopen runs, and runs once more after finishUnfinishedReopen#1 when it finds an OPEN task still carrying a dismissalOutcome (assertNoUnfinishedReopen, before its claim, under the locks above).",
    invariant: "INV-LOCK-002",
  },
  // ── Giving a cancelled imported booking's refund as account credit ──
  {
    site: "giveImportedRefundAsCreditOnce#1",
    tier: "GLOBAL",
    reason:
      "#5005 child D (owner decision O1, 11 Nov 2026): the officer's second way to settle a cancelled imported booking's hand-back. It must exclude that task's Mark paid back and dismissal (resolveManualRefundTask takes this key first for a journal hand-back), and it moves refundedAmountCents, which every edit, appeal and paid cancel reads beside the open hand-backs to size a refund. The completion's order: this key, the booking row (lockBookingRowForOwnerRead), the task re-read, a late transfer's other tasks for one an older server put back and settled (refuseIfOlderServerSettledSameMoney, ALP-1136: plain reads, before the claim), the member credit ledger, the Payment row, then the claim guarded on status OPEN and the amount shown, the allocation, the cancellation credit, the journal withdrawal and the Xero note's outbox row. A lost claim writes nothing. No provider call; no new key. #5355: the body of the exported door, which finishingUnfinishedReopen runs, and runs once more after finishUnfinishedReopen#1 when it finds an OPEN task still carrying a dismissalOutcome (assertNoUnfinishedReopen, before its claim, under the locks above).",
    invariant: "INV-LOCK-002",
  },
  {
    site: "editReviewHeadlineRebase#1",
    tier: "GLOBAL",
    reason:
      "#4343 (D5): the one-off headline re-base rewrites the booking's four money columns, which the cancellation cap and the bank-amount check read, so it takes the global settlement key first, re-reads the booking, and compare-and-sets through the closure's re-base. No provider call, no lodge key, no second advisory key. A miss rolls that booking back.",
    invariant: "INV-LOCK-001",
  },
  {
    site: "updateGroupHandBackAlertRecord#1",
    tier: "GLOBAL",
    reason:
      "#4042: the one writer of a group organiser hand-back's alert record outside the claim that grows the task - the lease a run claims before it sends, its release after a send that reached nobody, and the record of a send. Every group-cancel claim rewrites the same reviewContext under this key when it grows the task, and two runs (the cancel and the reaper's sweep, or two replicas) can each try to send; taking the key and re-reading makes the lease single and stops any write dropping another's fields. Held only for a read and an update; the email is sent after the claim's transaction commits, never inside it.",
    invariant: "INV-LOCK-001",
  },
];

const SCOPED_ADVISORY_LOCK_INVENTORY: Record<string, number> = {
  // #1936: the join-request review and group-create approve transactions take
  // member-lifecycle:{memberId} for the pre-existing member being linked, so
  // FamilyGroupMember writes serialize with the application-approval mapping
  // transaction's in-any-family-group collision guard (a FamilyGroupMember
  // insert does not bump Member.updatedAt, so the preview token alone cannot
  // catch the race). Single-lock holders; composition and counterpart analysis
  // in docs/CONCURRENCY_AND_LOCKING.md.
  // #3291 moves existing-member parent approval onto the shared lifecycle
  // helper and then the shared partner helper. The one remaining raw site is
  // the requester's separate lifecycle transition; the shared mints below are
  // each counted once at their authority module.
  "src/lib/admin-family-group-requests-service.ts": 1,
  // #2586: every roster-date writer calls the shared helper; the key is minted
  // once here and writer participation is pinned by roster-lock-contract.test.
  "src/lib/roster-lock.ts": 1,
  // #2364/#2596: lockAdultMemberHostingPolicySet takes the single blocking global
  // adult-member-hosting-policy-set key before any read by an admin CRUD write
  // or a configuration import, and the migration's BEFORE STATEMENT trigger
  // takes the same key ahead of any tuple lock so operator DML joins the same
  // order. TWO since #2722: the drain's fail-fast `pg_try_advisory_xact_lock`
  // helper lives in this file too, and used to be exempt because the census
  // matched only the blocking spelling. That exemption was a detection hole, not
  // a decision — the same blindness would have hidden a fail-fast acquisition of
  // the GLOBAL key — so both spellings are now scanned and both are counted.
  // Config import, member merge and drain compose the key only in the documented
  // forward order; no counterpart reverses it. Counterpart analysis in
  // docs/CONCURRENCY_AND_LOCKING.md.
  "src/lib/adult-member-hosting-policy-set.ts": 2,
  // #2596: after the hosting policy-set key, the drain takes sorted
  // member-lifecycle keys for claimed owner + actor before Member rows and the
  // exact payload refresh. Merge takes those keys before relation moves. No
  // lifecycle participant takes the policy key and the drain never locks the
  // queue row, so there is no reverse policy or queue -> Member edge.
  "src/lib/adult-member-hosting-coverage-drain.ts": 1,
  // Same-owner hosting coverage (#2576 §9). `lockHostingCoverageOwner` takes
  // `pg_advisory_xact_lock(hashtext('hosting-coverage-owner'), hashtext(<Booking.memberId>))`
  // — a NEW keyspace in its own namespace, keyed on the booking OWNER.
  //
  // WHY IT EXISTS. `SAME_BOOKING_OWNER` makes one booking's compliance a function of
  // ANOTHER booking's rows. When #2576 introduced this key, confirmed creation used
  // lodge while cancellation used global, leaving the named race open. #2593 later
  // made the allocation-participating confirmed-create and cancellation paths compose
  // global → lodge. The owner key remains required because participant/member/queue
  // producers do not all share those tiers and the invariant is cross-booking and
  // per-owner. Same reasoning that gave `lockBookingMemberNights` its own family: a
  // per-member invariant cannot be serialised by a per-lodge key alone.
  //
  // COMPOSITION AND ORDER. Taken LAST among the application locks a caller composes:
  // after `pg_advisory_xact_lock(1)`, `acquireLodgeCapacityLock`, roster-date locks,
  // `lockBookingMemberNights` and member-credit locks wherever those families apply.
  // The #2586-aware modification order is therefore global → lodge → roster-date →
  // applicable member keys → coverage-owner; paths that do not use roster or member
  // keys simply omit those tiers. Several owners are acquired in SORTED order, the
  // same discipline the member-night lock uses. Postgres advisory locks are re-entrant
  // per session, so the evaluator and the settle step taking the same owner key inside
  // one transaction costs nothing. Callers resolve the lodge policy first and skip the
  // lock entirely unless the lodge has the scope enabled, so no unrelated write is
  // serialised per member. ONE site: every acquisition in the tree goes through this
  // helper. TWO since #2722, for the reason given under the hosting policy set
  // above: the fail-fast `tryLockHostingCoverageOwners` sibling is the second
  // spelling of the same key and is now counted rather than invisible.
  // Counterpart analysis and compatibility evidence in
  // docs/CONCURRENCY_AND_LOCKING.md → "Same-owner coverage takes a per-owner key".
  //
  // STILL TWO AFTER #3039 MINTED A SECOND FAMILY HERE — the per-TRIP
  // `pg_advisory_xact_lock(hashtext('hosting-coverage-group'), hashtext(<GroupBooking.id>))`,
  // in both the blocking and the fail-fast spelling. The count did not go to four
  // because the two families differ in exactly two facts, the namespace constant and
  // the decode label, so both go through ONE blocking primitive
  // (`lockCoverageKeys`) and ONE fail-fast primitive (`tryLockCoverageKeys`)
  // parameterised on those (`INV-SSOT-001`). Two statements in the file, both counted,
  // both scanned — and a family that drifted to the session-scoped
  // `pg_advisory_lock(` spelling is now impossible to introduce for one family alone.
  //
  // WHY A SECOND FAMILY AT ALL. `SAME_GROUP_TRIP` (#3038) makes one booking's
  // compliance a function of a booking on ANOTHER ACCOUNT. The owner key is
  // `Booking.memberId` — the dependent's own account — so two writers changing two
  // bookings in one trip hold two DIFFERENT owner keys and are not serialised by
  // them at all; at READ COMMITTED each can then observe a state the other has
  // already invalidated. Not the lodge key either: one lodge holds many unrelated
  // trips and a lodge-wide key would serialise all of them. The trip is the
  // contention domain, so the trip is the key (`INV-LOCK-001`).
  //
  // ORDER. It sits IMMEDIATELY ABOVE the coverage-owner key and below everything
  // else: global → lodge → roster-date → applicable member keys → participant
  // `Member` rows → coverage-GROUP → coverage-owner. Group before owner because the
  // trip's membership is what decides WHICH owners the fan-out will name, so the
  // owner set is not even known until this key is held. That makes the owner key's
  // former "always last" the second of the last two, and every statement of the old
  // form has been rewritten rather than left standing.
  //
  // COUNTERPART, AND WHY NO NEW WAIT-GRAPH EDGE APPEARS. Every acquisition tries the
  // key with `pg_try_advisory_xact_lock` before the blocking form and rolls the whole
  // outer transaction back on a conflict — the same protocol #2597 applied to
  // repeated owner-key acquisition, and necessary here rather than merely prudent:
  // one transaction can reconcile a booking in one trip and then inspect a
  // same-owner dependent that sits in ANOTHER trip, so sorting inside one call
  // cannot order keys discovered in two. Callers resolve the lodge policy first and
  // take nothing unless `SAME_GROUP_TRIP` is on and the booking is in a trip.
  // Counterpart analysis in docs/CONCURRENCY_AND_LOCKING.md → "Group Trip coverage
  // takes a per-trip key, above the owner key".
  "src/lib/adult-member-hosting-coverage-lock.ts": 2,
  // AI Diagnostics budget reserve (AID-2, #2371). Both writers take the SAME
  // per-month key `pg_advisory_xact_lock(hashtext('diagnostics-budget-reserve'),
  // hashtext(<month>))`: `reserveDiagnosticsBudget` (the guarded spend claim) and
  // `settleDiagnosticsRoundtrip` (books the actual cost), so reserve and settle
  // are mutually exclusive per month and every reserve sees a consistent
  // settled+reserved sum. It is a NEW, isolated keyspace: keyed by calendar month
  // only, taken by no other writer, and each site takes only this one key (never
  // a second lock), so it forms no lock-ordering cycle and has no interaction with
  // the global booking/money lock(1), the per-lodge capacity key, or any other
  // scoped key above — the keyspaces are disjoint. Provider calls run OUTSIDE the
  // locked transaction. Counterpart analysis and compatibility evidence in
  // docs/CONCURRENCY_AND_LOCKING.md → "Composition: diagnostics budget reserve
  // (AID-2, #2371)".
  "src/lib/ai-diagnostics-usage.ts": 2,
  "src/lib/authoritative-fees.ts": 1,
  // #2095: claimBackupRun takes the singleton backup:run-lock key for the
  // milliseconds of the reap/check/insert claim transaction only (the dump
  // itself runs outside any transaction), so cron and run-now backups
  // serialise across containers. Single-lock holder, no composition with any
  // booking/money/lifecycle key; counterpart analysis in
  // docs/CONCURRENCY_AND_LOCKING.md.
  "src/lib/backup-run.ts": 1,
  "src/lib/booking-member-night-conflicts.ts": 1,
  // #calendar-recurring: lockCalendarSeries takes calendar-series:{seriesId} for
  // the milliseconds of a whole-series regenerate/propagate/collapse/delete so
  // two concurrent editors can't interleave a delete-and-regenerate and
  // duplicate/drop occurrences. Single-lock holder; its own keyspace, composed
  // with no booking/money/capacity/lifecycle key (calendar rows only). #5148:
  // `lockWorkPartyCalendar` (calendar-work-party-entries.ts) calls the same
  // helper with a calendar-series:work-party:{workPartyEventId} key, adding no
  // raw lock site. Its holders (create's and Add to calendar's own
  // transaction, the work-party edit, the work-party delete) each take it
  // first, before any row, and hold no other advisory key
  // (docs/CONCURRENCY_AND_LOCKING.md, the calendar-series row).
  "src/lib/calendar-service.ts": 1,
  // Still ONE: the Xero account mapping save (#5391) calls
  // `acquireConfigImportLock`, first and alone in its transaction, and adds no
  // raw lock site (docs/CONCURRENCY_AND_LOCKING.md, the account mapping save).
  "src/lib/config-transfer-lock.ts": 1,
  // TWO: the blocking `acquireLodgeCapacityLock`, and `tryAcquireLodgeCapacityLock`
  // (#4876). The try form is the same per-lodge key and never waits. Member merge
  // calls it for a lodge that appeared while a participant attempt was rolled
  // back, after member-lifecycle keys are already held; a miss is the existing
  // partner-share lodge 409, not a wait, so it adds no lodge-after-member edge.
  "src/lib/lodge-capacity-lock.ts": 2,
  // TWO: the per-member credit-ledger key: `lockMemberCreditLedger`, moved here from
  // `member-credit.ts` (which re-exports it) so the member-money store can
  // assert the key without importing the credit module (#4517, M5a); and
  // `tryLockMemberCreditLedgers` (#4517, M5c), the same key, sorted and never
  // waiting. Member merge calls it first in each participant attempt, after its
  // lodge keys and before any row moves or Member row lock; a busy key rolls the
  // attempt back to its savepoint (releasing the keys) and the wrapper retries,
  // so it adds no member-after-row edge (docs/CONCURRENCY_AND_LOCKING.md).
  "src/lib/member-credit-ledger-lock.ts": 2,
  // #5204 (`INV-PAY-173`): `lockXeroCashCreditDocument` takes
  // `pg_advisory_xact_lock(hashtext('xero-cash-credit-document'), hashtext(<XeroCashCredit.id>))`
  // - a NEW keyspace in its own namespace, keyed on one Xero overpayment or
  // prepayment. It caps converting the document into member credit at Xero's
  // balance less the credit already converted from it: the member's credit
  // ledger key alone cannot, because a member merge can leave the document's
  // credit with two members, whose approvals would each fit under one balance.
  // FOUR writers take it through this one helper, each LAST, after the member
  // credit-ledger key or keys: the conversion's approval in
  // `reviewAdminAdjustmentRequest` (after the request's status checks, before
  // the PENDING -> APPROVED claim), the approval there of #5682's mark that an
  // overlap was sorted in Xero and of ALP-1205's deduction that names the
  // duplicate it is for (`INV-PAY-187`; the order of both is pinned below), and
  // #5527's stamp of the app's own receipt
  // (`xero-own-money-overpayment.ts`, after the lot owner's key; its order is
  // pinned below). No global or lodge key, and no writer takes them the other
  // way round, so no edge can reverse. Their Xero calls run before the
  // transaction. Raced in `xero-cash-credit-conversion-race.realdb.test.ts`,
  // `xero-cash-credit-duplicate-warnings.realdb.test.ts` and
  // `xero-own-money-receipt.realdb.test.ts`.
  "src/lib/xero-cash-credit-conversion.ts": 1,
  "src/lib/member-lifecycle-actions.ts": 2,
  // #2593: one canonical helper mints member-lifecycle:{memberId}; it
  // de-duplicates and sorts ids before acquisition. Deletion, bulk update,
  // member-detail, seasonal-assignment and MCP approval writers call this helper instead
  // of reconstructing the scoped key at their individual call sites.
  "src/lib/member-lifecycle-lock.ts": 1,
  // #2363: every minimum-stay policy writer takes the one global policy-set
  // key before reading/planning. The migration's BEFORE STATEMENT trigger
  // takes the exact same key for draining old-colour INSERT/UPDATE/DELETE before
  // PostgreSQL reaches tuple locks. Config import orders its existing singleton
  // first, then this key; live CRUD takes only this key.
  "src/lib/minimum-stay-policy-set.ts": 1,
  // #1937/#2596/#3291: executeMemberMerge first calls the shared hosting policy-set
  // helper, then — since #2595 — the merge-only partner-share prefix helper
  // (`acquireMemberMergePartnerSharedLodgeLocks`: every affected lodge capacity
  // key, sorted, and NO global cohort key), then takes the two
  // member-lifecycle keys through their shared helper, and finally the canonical
  // member-partner-link keys through `member-partner-lock.ts` — because merge
  // re-points partner links AND reads them to decide which future shared
  // doubles step 3b deletes. All three added tiers come from helpers that own
  // their own raw sites
  // (adult-member-hosting-policy-set.ts, partner-share-sweep-locks.ts +
  // lodge-capacity-lock.ts, member-partner-lock.ts) — merge mints no new key of
  // its own. Merge therefore has no raw scoped site of its own. This order
  // serialises policy enumeration before relation moves,
  // keeps the fixed lodge -> member order for the #2595 shared-double
  // reconciliation, matches the reviewed move's member-lifecycle ->
  // member-partner-link order so no new wait-graph edge appears, and
  // excludes every delete/archive/merge touching either member. Merge is
  // deliberately absent from GLOBAL_LOCK_SITE_REGISTRY above:
  // `member-merge-execute.test.ts` pins that it takes no `lock(1)` at all.
  // #2595: the partner-link service and reviewed move service share this one
  // canonical sorted member-partner-link lock mint.
  "src/lib/member-partner-lock.ts": 1,
  // #2148: reconcileSubscriptionBillingExceptions takes the SAME
  // membership-subscription-billing:{seasonYear} key as
  // confirmSubscriptionBillingPreview (no new key), so refresh-reconciliation
  // and confirm serialise; counterpart analysis in
  // docs/CONCURRENCY_AND_LOCKING.md, compatibility evidence in PR #2158.
  // #5190: the key is now minted once in lockSubscriptionBillingSeason, which
  // those two and the liability clear-up (clearStaleNotRequiredRows, a
  // single-lock holder) call, so the clear-up serialises with confirm.
  "src/lib/subscription-billing-season-lock.ts": 1,
  // #5190: the liability-rule key, minted once. The seasonal-assignment
  // reconcile takes it SHARED (last, after lock(1)/lodge/member); the
  // liability clear-up (run by the settings save and after a config import)
  // takes it EXCLUSIVE, always after the billing season key and the charge rows
  // it may post against (#4519), so a lock(1) holder never waits behind a
  // billing confirm.
  "src/lib/subscription-liability-rule-lock.ts": 2,
  // #1936/#3291: the two pre-existing membership-application locks
  // (application id + applicant email) remain local. Approval mapping now
  // takes its complete sorted lifecycle set through member-lifecycle-lock.ts,
  // followed by the complete partner set through member-partner-lock.ts.
  // Those shared mints are counted at their authority modules.
  "src/lib/nomination.ts": 2,
  "src/lib/xero-contacts.ts": 2,
  /*
    #3367 — the CONTACT-HOME key,
    `pg_advisory_xact_lock(hashtext('xero-contact-home:<contactId>'))`.
    INV-INT-018, minted once in `lockXeroContactHome` and taken by all four
    writers that link a Xero contact id to a local record.

    WHY IT EXISTS. Since #3366 two columns can hold one Xero contact id —
    `Member.xeroContactId` and `Organisation.xeroContactId` — each unique within
    its own table, with no constraint able to span the two. The refusal that
    keeps them exclusive is a READ of the other table, and a read cannot see an
    uncommitted concurrent link, so without a key scoped to the CONTACT rather
    than to either record two writers can both pass the check and both write.
    Exactly the reasoning that gave the member-night lock its own family: an
    invariant across two records cannot be serialised by either record's key.

    COMPOSITION AND ORDER — and the rule is NOT "taken last".

    An earlier revision of this entry said it was taken last and that nothing
    else was acquired while it was held. That was false, and it described a
    reachable DEADLOCK. `takeXeroContactFromSchoolsOwnMember` takes a `Member`
    ROW lock — it clears the holder's `xeroContactId` — while holding this key;
    the two member-side linkers took the row lock FIRST and then waited for this
    key. Wait graph: the credit-note path on a school's earlier booking against
    the new booking's invoice, which is the pair `xero-contact-home.ts` calls
    reachable on purpose. Postgres resolves it by aborting one with `40P01`.

    THE REAL RULE: the contact-home key is the OUTER lock relative to any
    `Member` row lock. Each writer takes its own entity ADVISORY key first —
    `hashtext(<memberId>)` in `findOrCreateXeroContact`'s phase 2, the
    per-organisation key below in the organisation resolve — then THIS key, and
    only then may it touch a `Member` row, whether by `SELECT … FOR UPDATE`
    (`lockMemberForXeroContactLink`, `lockMemberForManualXeroContactLink`) or by
    an `update`. Every participant therefore reaches a member row with the
    contact key already held, and the cycle cannot form.

    No provider call runs inside the holding transaction (the F7/#1355 property
    this area was restructured for).

    ONE site: every acquisition in the tree goes through the helper. Counterpart
    analysis in docs/CONCURRENCY_AND_LOCKING.md; the rule itself is
    docs/invariants/integrations.md → INV-INT-018.
  */
  "src/lib/xero-contact-home.ts": 1,
  /*
    #3367 — the per-organisation contact key,
    `pg_advisory_xact_lock(hashtext('xero-organisation-contact:<organisationId>'))`.
    A NEW keyspace, in its own namespace, keyed on the club's `Organisation`.

    It is this path's equivalent of the member key `findOrCreateXeroContact`
    takes: it serialises two resolutions of the SAME school so the phase-2
    re-read-then-write cannot interleave and produce two links. Taken FIRST, with
    the contact-home key immediately after it, so the whole family acquires in
    one direction. No counterpart reverses that order, because this is the only
    writer of `Organisation.xeroContactId`.

    #5245: still ONE site. The mint moved into `lockOrganisationXeroContact`,
    which the resolve's phase 2 and the officer's school contact details edit
    (`updateSchoolOrganisationContact`) both call. The edit takes this key alone
    — no contact-home key, no Member row — so it adds no edge to the order.
  */
  "src/lib/organisation-xero-contacts.ts": 1,
  // #3170: `enqueueXeroSupplementaryInvoiceOperation` takes
  // `pg_advisory_xact_lock(hashtext('xero-supplementary-invoice'), hashtext(<anchor>))`
  // - a NEW keyspace in its own namespace, keyed on the `BookingModification`
  // the invoice corrects.
  //
  // STILL ONE SITE AFTER #3193, and the count is the interesting part. The
  // second ask - a review share's own small invoice, raised when the change's
  // invoice had already gone out without it - reaches the SAME statement through
  // `enqueueXeroSecondSupplementaryInvoiceOperation`, which is a named wrapper
  // over this enqueue rather than a second copy of its link-check ->
  // queued-check -> write. So there is still exactly one place that decides
  // whether an ask already has an invoice going out, which is the property
  // #3170 was fixing; a second locked decision elsewhere would be the same
  // defect wearing a different anchor. The KEYSPACE widens rather than the site
  // count: the anchor is now the `BookingModification` OR the `ManualRefundTask`
  // whose share the invoice bills. Two anchors never contend, and a second ask
  // is invisible to every read scoped to the change - which is what stops the
  // change's own restate raising a $30 follow-on to the $230 combined total on
  // top of an invoice already with the member.
  //
  // WHY IT EXISTS. The owner's 30 Aug 2026 decision makes two review settlements
  // of ONE booking edit contribute to one combined total, and the Xero leg has to
  // move with it. Deciding "does this edit already have a supplementary invoice
  // going out?" was a check-then-create, and the check deduped on a
  // `correlationKey` BUILT FROM THE AMOUNT - so two concurrent settlements at
  // $200 and $30 matched nothing of each other's, queued two operations and sent
  // the member two invoices for one edit. The active `SUPPLEMENTARY_INVOICE` link
  // fences nothing before the first invoice exists, so the lock is what makes
  // "one invoice per edit" true rather than asserted.
  //
  // COUNTERPARTS AND ORDER. No holder of it takes any other key, so it is always
  // the LAST key of its transaction; since #3947 (option 2) one caller composes
  // it - the review-charge completion's invoice route, inside its lock(1)
  // transaction, last (`resolveManualRefundTask#1` above). Every other caller
  // arrives holding nothing, and no counterpart writer takes it. TWO callers, and "every caller is
  // post-commit" was not one of them: the edit-settlement callers reach it
  // post-commit through a fire-and-forget `queueXeroBookingEditSettlement`, while
  // the booking-vs-Xero repair pass (`xero-booking-repair-passes.ts`,
  // `QUEUE_SUPPLEMENTARY_INVOICE`) calls it DIRECTLY. The no-cycle conclusion
  // stands for a stronger reason than the one first written down: that pass is an
  // operator-driven admin/CLI action which opens no transaction of its own and
  // holds no advisory lock, so it too arrives holding nothing. Held for the
  // milliseconds of the link-check -> queued-check -> raise-or-create transaction;
  // the Xero round trip happens later, in the outbox worker, entirely outside it.
  // Inventory row and stated residual in docs/CONCURRENCY_AND_LOCKING.md; the
  // serialisation itself is proven against real PostgreSQL by
  // `edit-financial-review-races.realdb.test.ts`.
  //
  // #4930 (`INV-SSOT-008`): the enqueue and `lockSupplementaryInvoiceAnchor`
  // moved, verbatim, out of `xero-operation-outbox.ts` into their own module so
  // the outbox stops closing an import loop. Same statement, key, callers and
  // transaction client; only the file changed.
  "src/lib/xero-supplementary-invoice-enqueue.ts": 1,
  //
  // #3641 (`INV-PAY-104`): the ONE site is now `lockSupplementaryInvoiceAnchor`,
  // which both the enqueue and the late-capture re-queue
  // (`xero-supplementary-invoice-late-capture.ts`,
  // `requeueRetiredSupplementaryInvoiceOperation`) call, so the two cannot drift
  // onto different keys. The re-queue takes it on a reaper-retired operation's
  // anchor for covered-check -> link-check -> queued-check -> revive, so a
  // revived invoice and a fresh enqueue can never both go out (forced against
  // real PostgreSQL in `edit-financial-review-races.realdb.test.ts`). Its
  // callers (the Stripe webhook's additional-payment handler, the
  // confirm-modification-payment route, the waiting-invoice reaper) hold no
  // transaction or other advisory lock there, and no provider call runs inside.
  // #3953 (`INV-PAY-139`): the change-capture receipt's enqueue
  // (`additional-capture-receipt-enqueue.ts`) calls the same helper on the
  // change its capture pays for (else the booking), holding nothing, for
  // find-by-key -> create of one outbox row; and its worker's planning gate
  // (`passPlanningGate`) calls it on the booking, holding nothing, for
  // check-stamp -> stamp, with every Xero call after it commits. Round 6: its
  // plan store (on the change, else the booking) and its unsent-invoice switch
  // (on that invoice's anchor) each take it alone in a short transaction of
  // their own, and the supplementary enqueue reads the anchor's receipts under
  // it (`anchorCaptureHasReceipt`). Round 7: where the booking has a change
  // capture no change can be read from, that enqueue takes it on the booking
  // and then on its anchor - the one fixed order, booking -> change; no holder
  // of a change's key takes a booking's. Round 8: the late-capture re-queue's
  // revive asks the same receipt check under its anchor lock and revives
  // unpaid where it holds. Round 9: that booking-first key is taken only for
  // an invoice naming no capture, and an officer's inline Retry of a change's
  // invoice re-asks under the change's key alone, in its own short
  // transaction, before its Xero call. No new raw site, no new key.
  // #4324 (`INV-PAY-144`): the keep's decision for a kept change capture
  // (`planKeptLateCaptureXeroRecord`) takes it on the change (else the
  // booking) AFTER the approval task's row - the dismissal's claim, or the
  // repair tool's own `lockKeptLateCaptureTask` - and as its last lock; the
  // approval's settlement takes it the same way (`lockKeptCaptureAnchor`),
  // after the approval's claim and before its first outbox write; a
  // paid-another-way close takes it after lock(1), the Payment row and the
  // task row, inside its plan, so a change capture's record is read and its
  // kept-capture invoice queued under it; and the receipt's worker, where its
  // unlocked read finds the capture no longer kept, decides again in a short
  // transaction under it before any Xero call - in every case its plan store
  // reads the task again under it and closes the row there if no longer kept.
  // 4384-R2: a #3980 gap invoice's enqueue takes it on every change its
  // amount bills, sorted, never the booking's, before asking whether a kept
  // capture's own invoice bills any of them. Same site, no new key.
  // Task row -> anchor, never the reverse. No new raw site, no new key.
  // #4382: that decision re-queues a reaper-retired change invoice
  // (`STALE_WAITING_PAYMENT`) on the anchor it already holds, the same
  // guarded `CANCELLED` + code -> `PENDING` update the late-capture re-queue
  // writes, without taking the lock again. The release still takes the lock,
  // for the webhook, the confirm route and the reaper. #5220: on that same
  // held key the decision also queues the revived invoice's receipt where it
  // goes out unpaid (the receipt's enqueue re-taking it) and stamps a refusal
  // `STALE_WAITING_PAYMENT_CAPTURED` with the release's guarded claim; the
  // officer's email follows the commit. Same site, no new key, same order.
  // #3403 (`INV-PAY-140`): the superseded-invoice move
  // (`superseded-ask-invoice-carry.ts`) calls the same helper on each change
  // whose waiting invoice it re-points at the request carrying its balance,
  // and on that carrier's own key (its change, else the booking - booking
  // first, else the two changes sorted), one short transaction per change
  // holding nothing else; its return (`superseded-ask-invoice-return.ts`)
  // takes it on one change alone, inside a kept capture's release. Their
  // callers (the supersede's cancel step, the minters after their cancels, an
  // edit's Xero leg, the reaper, the release) hold nothing there. Still no new
  // raw site, no new key.
  // #4299 S1 (`INV-PAY-148`): the enqueue refuses, under this key, a change
  // whose organiser extra a waiver retired whole before it was raised, and
  // the organiser create re-asks inside the send gate below, before its Xero
  // call. Same helper, no new raw site, no new key.
  // ALP-1125 (`INV-PAY-183`): three more callers of that helper, through
  // `lockSupplementaryInvoiceAnchors`: an officer's retry claiming its row, the
  // late-capture requeue (both `xero-supplementary-invoice-retry-claim.ts`,
  // the booking's key first where the enqueue would take it, then the changes
  // sorted, then the clicked and queued rows by id) and the send gate
  // (`xero-supplementary-invoice-send-gate.ts`, the changes sorted) before
  // every supplementary create. One short transaction each, opened holding
  // nothing, no Xero call inside. No new raw site, no new key.
  // ALP-1179 (`INV-PAY-183`): a fourth, an officer's mark on a failed extra
  // invoice (`xero-supplementary-invoice-mark.ts`, for the mark non-replayable
  // and resolve routes): the changes sorted, then the clicked row, then a last
  // look for a retry. Opened holding nothing, no Xero call inside. No new raw
  // site, no new key. ALP-1198: where the officer names the invoice, `lock(1)`
  // first (`markSupplementaryInvoiceAttempt#1` in the global registry).
  // ALP-1225 (`INV-PAY-183`): a share billed on its own invoice, and an officer's
  // mark on one, take that share's change key beside the task's, sorted in the
  // one helper call; and the review charge's post-commit restate, which held
  // nothing, takes its change's key in a short transaction of its own. No Xero
  // call inside. No new raw site, no new key.
  // ALP-1257 (`INV-PAY-136`): the raise of a gap's treasurer task
  // (`raiseUnderAnchorKeys`, `xero-primary-invoice-fee-gap.ts`) takes every
  // racing edit's key, sorted, in one short transaction opened holding nothing;
  // the gap's enqueue closes that task under the keys it already holds. No Xero
  // call inside. No new raw site, no new key. A card receipt refused for want of
  // the gap's invoice looks for it once more under the same keys, the same way
  // (`refusedReceiptWaitsForNewGapInvoice`, `additional-capture-receipt-requeue.ts`).
  // ALP-1328 (`INV-PAY-191`): the same module's return after the send
  // (`returnReceiptsOnceGapInvoiceIsInXero`) takes those keys again once a
  // supplementary invoice's send has completed, in one short transaction opened
  // holding nothing, no Xero call inside. No new raw site, no new key.
};

// Every entry here is now a LOCK-ONLY statement (#2289): it selects a constant,
// runs through `$executeRaw`, and its result is never read. The data each one
// protects is read back through the Prisma model under that same lock, so no row
// lock in this repository doubles as an unchecked-cast read. The one raw
// statement whose result IS read (`rate-limit.ts`) takes no lock and goes
// through `decodeRawRows`. `raw-sql-shape-guard.test.ts` holds that line.
const ROW_LOCK_SITE_INVENTORY: Record<string, number> = {
  // #4519 (Ledger M7): the charge rows, in id order, that every journal event after R18 is written holding. After lock(1)
  // where a door takes revenue back, and before the subscription's own guarded write, as the invoice worker and the close order them.
  // ALP-1394: and the joining fee rows (`lockJoiningFeeCharges`), after them, held by whoever records or takes back a fee's payment, names its
  // invoice or takes one off; its counterparts are the member merge, straight after its charges, and each other.
  "src/lib/member-money/internal/subscription-posting.ts": 2,
  // #4519: a billing confirm's last claim, `FOR SHARE` on the members it bills, so a cancellation still committing is waited for.
  "src/lib/member-season-subscription.ts": 1,
  "src/lib/school-organisations.ts": 1,
  // The room bunk-group writer and #2594 allocation approval each use one
  // lock-only row statement. Reviewed removal locks its selected/causal rows,
  // and requested-room editing locks the booking before its authoritative
  // approval check and guarded update.
  //
  // These two were one entry of 2 against `admin-bed-allocation.ts` until #2688
  // split that file. Both moved WHOLE, inside their enclosing functions, to the
  // module that owns their concern — the count is unchanged and neither site
  // changed strength, order or counterpart. Note that this inventory is keyed by
  // FILE, unlike the Tier-2 registry above, so a structural move re-keys it even
  // when nothing about the lock moves; #2722 converted the advisory census to
  // per-site identity and deliberately left this one per-file.
  "src/lib/bed-allocation-approval.ts": 1,
  "src/lib/bed-allocation-bunk-pairing.ts": 1,
  // #4162: a voided bank-transfer refund note's marker takes its link row
  // `FOR UPDATE NOWAIT` after lock(1) and the Payment row
  // (`writeBankRefundVoidMarker`); the link-first writers (the inbound link
  // write, #4161's heal) never wait on it, and a busy link defers the note.
  // #6010's nightly marking of a spare card note goes through it, same order.
  "src/lib/bank-refund-void-follow-up.ts": 1,
  // #6010: an officer's answer about a voided card refund note, a card refund
  // seen to have failed, and the nightly run settling "none needed" answers
  // that no longer fit (`settleOutlivedNoneNeeded`, on payments with no spare
  // too) take the payment's voided link rows in id order, `FOR UPDATE NOWAIT`,
  // after the Payment row (`lockVoidedNoteLinks`).
  "src/lib/card-refund-void-settle.ts": 1,
  // #2595 reviewed moves lock every selected/destination/old-bed counterpart
  // tuple after the advisory tiers and before their authoritative re-read.
  "src/lib/bed-allocation-move.ts": 1,
  "src/lib/bed-allocation-removal.ts": 1,
  "src/lib/requested-room-write.ts": 1,
  // Promo usage caps (#2299): `lockPromoCodeRowsForUpdate` takes a
  // `SELECT 1 … FOR UPDATE` on the promo row for the modification paths,
  // which can now RELEASE a cap slot as well as take one. One raw statement
  // serves all four of them — the batch-modification path calls it directly
  // (it may lock two codes for a swap), and adding guests / changing dates /
  // removing guests reach it through `lockAndRefreshPromoCodeUsage`, which also
  // re-reads `currentRedemptions` under the lock. That wrapper has four call
  // sites, not three: the batch path also calls it on its no-swap reprice
  // branch, where the lock is already held and the refreshed counter is the
  // point. Since #3827 booking creation takes the SAME statement too: it used
  // to lock its own row by the mutable `code` in booking-create-promo.ts, and
  // now resolves ids unlocked, locks them here in sorted order and re-reads by
  // id, so a two-code create orders its rows like every other writer. (#2289:
  // the read was always typed — a raw `SELECT *` cast is what once silently
  // disabled a redemption cap and a FREE_NIGHTS discount.) Ids are sorted and locked one
  // statement at a time so a promo swap (outgoing + incoming code in one
  // transaction) can never build a lock cycle with another swap; callers hold
  // the per-lodge capacity lock first, so the order stays lodge -> promo row.
  // A CONSTANT is selected and the result discarded — a lock, never a read. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Narrow row- and table-lock protocols".
  "src/lib/promo.ts": 1,
  // Site-style save (#2322) locks the ClubTheme singleton
  // (`SELECT 1 … FOR UPDATE`) so concurrent saves serialise and never
  // both delete the same replaced LOGO blob. Order: ClubTheme row -> MediaImage.
  // Singleton-keyed; no advisory lock; disjoint from booking/money writers. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Club-theme logo writer".
  "src/lib/club-theme.ts": 1,
  // Per-account password throttle (#4609, INV-AUTH): `claimPasswordAttempt`
  // ensures the account's `LoginThrottle` row, then locks it
  // (`SELECT 1 … FOR UPDATE`) before the read-decide-count, so parallel guesses
  // queue and a burst at the end of a wait admits one. Keyed on an immutable
  // HMAC id; no advisory key, never composed with another lock, no provider
  // call, and the password compare runs after commit. A row lost between the
  // ensure and the lock (a clear or the idle sweep) is ensured and locked once
  // more. See docs/CONCURRENCY_AND_LOCKING.md -> "Login throttle claim".
  "src/lib/login-throttle.ts": 1,
  // #3029 C3: the held-party dietary rebuild locks the booking's guest rows
  // (`SELECT 1 … FOR UPDATE`, id order) before reading the values it carries,
  // so a concurrent single-row admin edit is read or refused, never lost.
  // Order: global -> lodge (held by the approval) -> BookingGuest rows. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Held-party guest rows before a dietary
  // rebuild".
  "src/lib/booking-guest-row-lock.ts": 1,
  // #3583: the booking-ledger back-post locks the booking's payment row and then
  // the booking row (`SELECT 1 … FOR NO KEY UPDATE`, both), after lock(1), the
  // lodge key and the member credit-ledger keys. Payment first, as the card-
  // refund writer takes it. See docs/CONCURRENCY_AND_LOCKING.md ->
  // "Booking-ledger back-post".
  "src/lib/booking-ledger-back-post.ts": 2,
  // #4627 (Ledger M3b): the journal adapter takes the booking row
  // (`SELECT 1 … FOR NO KEY UPDATE`) before it reads the owner it posts as the
  // receivable's debtor. The M3 doors have already UPDATEd that row in the same
  // transaction, after lock(1) and its lodge key, so this adds no edge; member
  // merge's owner move is its counterpart. #4516 (M4c review F1): the one
  // statement, `lockBookingRowForOwnerRead`, is also taken by an approved refund
  // appeal right after its lock(1), before the Payment row and the request's
  // claim (which writes no booking row), so a merge (owner move, then the
  // request's member) cannot hold the row it waits on. W1's capture-return R05
  // reads its owner without it, defensively (round 2: W1 holds the Payment row
  // there, so the booking row would add a Payment -> booking edge; since #4823 a
  // merge never waits for a Payment row). #4840: a manual settle takes it right
  // after its lodge key, before it names its officer on the Payment row (that FK
  // takes KEY SHARE on the Member row a merge locks FOR UPDATE after holding the
  // booking row). An edit review's closure (`manual-refund-task-resolution.ts`,
  // whose own raw statement this replaced) takes it right after lock(1), before
  // its full task re-read, its claim naming the officer (`completedByMemberId`)
  // and any credit write naming the owner (#4627). #4845: a locked-period
  // change-request approval takes it right after its lodge key, before its claim
  // names the officer and holds the request row merge re-points. #4857: a held booking-request approval
  // (`booking-request.ts`) takes it on the hold right after its lodge key, before its claim and the guest swap
  // whose member links take key shares. See docs/CONCURRENCY_AND_LOCKING.md -> "The M3b
  // booking doors and member merge's journal transfer", the M4c paragraph and
  // "A booking writer takes the booking row before a Member key share".
  // #4845: that one statement now lives in `booking-row-lock.ts`, outside the journal boundary, so a lock-only
  // caller names no journal module; `doors` re-exports it and `booking-posting.ts` imports it.
  // #4853: a policy-exception approval on an existing booking takes it right after its lodge key, before its claim.
  // #5197: the reopen of a dispute-loss hand-back (an officer's, or a late win's) takes it right after lock(1) and
  // the task read, before its Payment row and its restored R05: the order of that hand-back's Dismiss and Reduce.
  "src/lib/booking-row-lock.ts": 1,
  // #4691 (Ledger M4a): an application batch, a refund reservation and a release
  // take the booking's Payment row (`SELECT 1 … FOR NO KEY UPDATE`) before they
  // read caps. No advisory key. A caller that already holds the row adds nothing.
  // Charges and reversals that apply nothing do not take it, so the M3 doors
  // gain no edge. #4516 (M4b): receipt collections take it, and the CHARGE
  // successor a member merge once posted is now posted only under it, by the new
  // owner's first collection. Merge posts no successor; it re-points one Payment
  // column (`manuallyMarkedPaidByMemberId`), never waiting for the row (#4823,
  // counted under member-merge-payment-attribution.ts). #4516 (M4c): it is also taken by every refund
  // writer: R05 at the edit doors (after their booking row), an appeal (after its
  // booking row, before its claim; ALP-921 retired its `release_claim`), a late capture's approval and keep (before the task's
  // claim, review F2), the reservation step's own short transaction, the cash
  // writer and "Paid another way". See docs/CONCURRENCY_AND_LOCKING.md ->
  // "Member-money applications and refund reservations" and the M4c paragraph.
  "src/lib/member-money/internal/application-read.ts": 1,
  // #4525 (Ledger M13): the capture-receipt recorder takes the capture's PaymentTransaction
  // row (`SELECT 1 … FOR NO KEY UPDATE`, by its unique intent) in a short transaction of its
  // own holding nothing else, so two receipts of one capture plan in turn. No advisory key.
  // See docs/CONCURRENCY_AND_LOCKING.md -> "Capture-receipt manifest".
  "src/lib/member-money/internal/capture-receipt-manifest.ts": 1,
  // #4823: member merge re-points `Payment.manuallyMarkedPaidByMemberId` with one
  // sorted `SELECT 1 … ORDER BY "id" FOR NO KEY UPDATE NOWAIT` over every row
  // naming the duplicate, then the update. Merge takes no lock(1) and holds
  // booking rows from its owner move on; lock(1) writers take a booking's Payment
  // row before its booking row (a card settle, the back-post) and after it (the
  // edit doors, an edit review), so no waiting position is acyclic and merge
  // never waits: a held row refuses the merge (409). Taken
  // after merge's sorted Member FOR UPDATE, so the set cannot grow. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Member merge never waits for a Payment row".
  "src/lib/member-merge-payment-attribution.ts": 1,
  // #4850: member hard-delete locks, in id order, the booking rows naming the
  // member (`SELECT 1 … WHERE "id" IN (…) ORDER BY "id" FOR NO KEY UPDATE`)
  // BEFORE its Member-row Xero fence, so its ON DELETE SET NULL on Booking's
  // actor columns updates only rows it already holds: booking row, then Member,
  // the order merge and every booking writer take. The set is re-read under the
  // fence and a late booking refuses the delete (409). The second statement, under
  // the fence, takes the Payment rows naming the member `ORDER BY "id" FOR NO KEY
  // UPDATE NOWAIT`, as merge does (#4823): Payment-first writers (a card settle,
  // the back-post) would otherwise meet the booking rows the delete already
  // holds; a held row refuses it (409). See
  // docs/CONCURRENCY_AND_LOCKING.md -> "A booking writer takes the booking row before a Member key share".
  "src/lib/member-delete-booking-rows.ts": 2,
  // ALP-1343: the season rows a charge's invoice covers, in id order, before
  // another live invoice on one is recorded and its officer told. No advisory
  // key. Taken by the invoice worker's save (after its charge claim) and the
  // membership check's link. See docs/CONCURRENCY_AND_LOCKING.md -> "A member's
  // second live subscription invoice".
  "src/lib/subscription-other-live-invoice.ts": 1,
  // #3635 (review outbox F1/F4): the kept-late-capture enqueue and the
  // worker's send-time decision lock the #3639 approval task's row
  // (`SELECT 1 … FOR UPDATE`), the row the dismissal, reopen and approval
  // claims write. No advisory key; the dismissal's claim already holds the row.
  // #4324: the keep's decision (`planKeptLateCaptureXeroRecord`, dismissal and
  // repair) takes it first and the change's supplementary-invoice anchor after.
  // See docs/CONCURRENCY_AND_LOCKING.md -> "Kept late-capture task row".
  "src/lib/xero-kept-late-capture-invoice.ts": 1,
  // Member-photo upload (POST) and remove (DELETE) each lock the member row
  // (`SELECT 1 … FOR UPDATE`) so concurrent replace/remove
  // serialise and never orphan a MEMBER_PHOTO blob. Member-id keyed; no
  // advisory lock; disjoint from booking/money writers. See
  // docs/CONCURRENCY_AND_LOCKING.md → "Member photo writer".
  "src/app/api/members/[id]/photo/route.ts": 2,
  // Central lodge link writer (triyder/AlpineClubBookingsNZ#62, #4262 review): `saveCentralLodgeLinks`,
  // shared by the lodge's Central lodge card PUT and the setup page's link
  // step, takes the settings row (`lockServerNzSettings`, counted under
  // servernz-settings.ts) and re-checks the owned list under it, then locks
  // each `Lodge` row it saves in id order (`SELECT 1 … FOR UPDATE`, the one
  // statement counted here), re-reads the link it replaces, writes the new one
  // and its `LODGE_CENTRAL_LINK_UPDATED` audit row on the same client.
  // Settings -> Lodge is the Other lodges download's own order, so no
  // inversion. No advisory key; disjoint from booking/money writers. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Central lodge link writer".
  "src/lib/central-lodge-link.ts": 1,
  // Alpine Central Server connection/recorder (#4366, #4436): `lockServerNzSettings`
  // locks the singleton settings row (`SELECT 1 … FOR UPDATE`) so
  // `recordServerVersionIfCurrent` re-reads the connection (address and API-key
  // credential version) under it before it records the server's answer; a
  // connection change and request capture now take the same fence before
  // touching credentials (settings -> credential -> audit). No advisory key;
  // disjoint from booking/money writers. See docs/CONCURRENCY_AND_LOCKING.md ->
  // "Alpine Central Server connection and version recorder".
  // Other lodges download writes (triyder/AlpineClubBookingsNZ#64, triyder/AlpineClubBookingsNZ#69; #4262
  // review): the same one statement, reached through the same fence
  // (`withCurrentServerNzConnection` / `serverNzAnswerWriter`), takes the
  // settings row before EVERY write the download makes from an answer (hides
  // and unlinks, each merge write, the record step) and re-reads the address
  // and credential version under it, so an answer from a connection replaced
  // in flight writes nothing. Order: settings -> credential read -> OtherLodge/
  // Amenity/Lodge rows -> audit. No advisory key; disjoint from booking/money
  // writers. See docs/CONCURRENCY_AND_LOCKING.md -> "Owned-lodge list writer,
  // and every Other lodges download write".
  // #4470, two more participants of the same one statement, no new lock: the
  // key save compares the address its page showed under the connection fence
  // (settings -> credential -> audit, as before), and a push registration
  // stores its secret through the answer fence (settings -> credential read ->
  // push-secret write -> audit). The address move removes that secret in its
  // own fenced transaction. The answer recorders take a `ServerNzAnswerTx`
  // that only the answer fence mints.
  "src/lib/servernz-settings.ts": 1,
  // Message-board mirror (#4586): inside the page's answer fence (settings row
  // first, counted under servernz-settings.ts), `lockMirroredPost` locks the
  // `ClubPost` row a server post id names (`SELECT 1 … FOR UPDATE`, the one
  // statement counted here) and re-reads it, so create-or-update and a
  // tombstone are decided under the lock. Order: settings -> ClubPost ->
  // ClubPostImage, the post-before-images order the admin removal (its
  // status-guarded claim) and retention (its cascade) also follow. No advisory
  // key; disjoint from booking/money writers. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Message-board posts and their images".
  "src/lib/club-post-mirror.ts": 1,
  // Message-board retention (#4588): each batch of expired posts is locked
  // (`SELECT 1 … WHERE "id" IN (…) ORDER BY "id" FOR UPDATE`, the one statement
  // counted here) before their images are read and the posts deleted, so no
  // writer adds an image row the batch did not list. Order: ClubPost rows (id
  // order) -> ClubPostImage rows by cascade. The share stamp below also takes
  // its two posts in id order. Member merge (an `updateMany` of
  // `authorMemberId`) and member deletion (`SetNull`) update many posts in
  // scan order; a deadlock with a batch is detected and one side aborted, as
  // with the single `deleteMany` before #4588. No advisory key. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Message-board posts and their images".
  "src/lib/club-post-retention.ts": 1,
  // Message-board share stamp (#4588): under the settings row
  // (`lockServerNzSettings`, counted under servernz-settings.ts), when the
  // mirror already copied our own post back, it locks our post and that copy
  // (`SELECT 1 … WHERE "id" IN (…, …) ORDER BY "id" FOR UPDATE`, the one
  // statement counted here), deletes the copy and stamps our post. Order:
  // settings -> ClubPost rows (id order) -> ClubPostImage by cascade, the
  // mirror's and retention's order. No advisory key.
  "src/lib/club-post-sharing.ts": 1,
  // Adult-member-hosting queue participants (#2597): the shared helper mints
  // one reviewed `FOR UPDATE` protocol for member merge over master, loser and
  // every planned ancillary owner, plus the shared standing-subject barrier
  // that excludes a late BookingGuest FK `KEY SHARE` for every member-standing
  // fan-out. Ordinary seams use the separate sorted `FOR KEY SHARE NOWAIT`
  // protocol in this helper. It issues the runtime exact-participant proofs
  // consumed by queue writes.
  // FOUR since #2623 T9(d) counted every strength, not two: the two `FOR UPDATE`
  // statements above plus the two `FOR KEY SHARE` ones that were inventoried
  // nowhere — the ordinary seams' sorted NOWAIT acquisition, and the
  // booking-request hold's blocking lock over its exact linked-member snapshot.
  // SIX since #4855: merge's participant lock never waits for one Member row
  // while holding another. Each attempt is one sorted `FOR UPDATE SKIP LOCKED`
  // in a savepoint; on a partial count a row-by-row `SKIP LOCKED` probe finds
  // the first row it skipped (the fifth statement), which is waited for ALONE
  // (`FOR UPDATE`, the sixth) under a savepoint-scoped `lock_timeout` of what
  // is left of the 10s budget, then released, and the attempt retried. The bound still lands
  // on the same stable retry (#2623 T6).
  // Still SIX after #4860: the booking statements the same attempt runs live in
  // `member-merge-booking-lock.ts` (next entry), called from this wrapper.
  "src/lib/adult-member-hosting-queue-participants.ts": 6,
  // #4860: the attempt try-locks the captured loser bookings before it re-points
  // `Booking.member`. Three statements, no new advisory key: one sorted
  // `FOR NO KEY UPDATE SKIP LOCKED` over that set, a row-by-row `SKIP LOCKED`
  // probe for the first id it skipped, and a single-booking `FOR NO KEY UPDATE`
  // under its own savepoint after the attempt has been rolled back. NO KEY, the
  // `memberId` update's own strength, so a child insert's FK `KEY SHARE` on the
  // booking is not blocked (#5004). A shortfall waits for that
  // one booking while holding no rows, on the same 10s budget as the Member
  // waits. See docs/CONCURRENCY_AND_LOCKING.md → "Merge never holds one of the
  // duplicate's bookings while waiting for another (#4860)".
  "src/lib/member-merge-booking-lock.ts": 3,
  // The hosting coverage drain locks the claimed owner and FK-less actor
  // `FOR KEY SHARE` after their sorted member-lifecycle keys and before the exact
  // typed queue refresh, so merge cannot re-point an identity between the claim
  // snapshot and the work. One statement, executed once per claimed id.
  // See docs/CONCURRENCY_AND_LOCKING.md → "Adult-member-hosting queue
  // participant fencing".
  "src/lib/adult-member-hosting-coverage-drain.ts": 1,
  // Incident promotion locks the reconciliation's actor `FOR KEY SHARE` so a
  // present actor cannot be hard-deleted between the existence check and the
  // incident FK write; a zero-match degrades to anonymous officer attribution
  // rather than failing a poison item. Order: policy-set → this row.
  "src/lib/adult-member-hosting-review.ts": 1,
  // The Xero member-scoped CREATE and UPDATE reservations each take the target
  // `Member FOR KEY SHARE` in a short transaction, read the payload back through
  // Prisma under it, and commit the `RUNNING` operation before any provider call.
  // Merge and account deletion take the conflicting `FOR UPDATE` on the same row
  // and re-check the reservation, so one side always loses cleanly and Xero never
  // sits inside a long transaction.
  // See docs/CONCURRENCY_AND_LOCKING.md -> "Xero contact writers".
  "src/lib/xero-contacts.ts": 2,
  // Member-scoped Xero contact writes (#2597) share one `FOR UPDATE` protocol
  // for canonical CONTACT-link completion. Account deletion and member merge
  // take the same Member row before teardown, while CREATE/UPDATE reservations
  // use the separate `FOR KEY SHARE` protocol inventoried by their source tests.
  // See docs/CONCURRENCY_AND_LOCKING.md -> "Xero contact writers".
  "src/lib/xero-contact-create-recovery.ts": 1,
  // Releasing a started deletion approval (#2627) locks the exact
  // `DeletionRequest` row (`SELECT 1 … FOR UPDATE`) and reads the claim's
  // previous holder and note back through the Prisma model under it, because
  // the transition destroys that attribution and its audit entry — written in
  // the same transaction, awaited — is the only surviving record of it. Reading
  // the holder outside the lock would be an ABA guess. The guarded
  // `APPROVAL_IN_PROGRESS -> PENDING` `updateMany` is retained under the lock,
  // so the winner protocol every transition on this row shares is unchanged.
  // Request-id keyed on an immutable cuid; no advisory lock. Counterparts are
  // the other two transitions on the same row — an approval finalising inside
  // the anonymisation transaction (which also holds the target `Member FOR
  // UPDATE` via the Xero fence; the release takes only this row, so no cycle)
  // and an ordinary rejection. See docs/CONCURRENCY_AND_LOCKING.md ->
  // "Approve, reject and release of one `DeletionRequest`".
  "src/lib/deletion-request-decision.ts": 1,
  // ALP-1253: one family group's own row, first of the rows its holder writes.
  // `lockFamilyGroup` (`SELECT 1 … FOR NO KEY UPDATE`) for the admin edit and
  // delete and an approved removal; `ensureFamilyGroupMember` (`… FOR SHARE`)
  // for the four doors that add a member, after any member-lifecycle and
  // partner-link keys and before their membership, `Member` and invite rows.
  // `leaveEveryFamilyGroup` (`… FOR UPDATE`, in id order) for the four writers
  // that take a member out of every family, on the groups billed to them;
  // `lockFamilyGroupsOf` takes EVERY group the member is in, FOR NO KEY UPDATE,
  // before the first Member write in cancellation, bulk deactivation, account
  // deletion and (the duplicate's groups) member merge. `lockFamilyJoiner`
  // (ALP-1279) follows the insert: any other named member FOR KEY SHARE, then
  // the joiner FOR SHARE, against those removers' writes of `active`.
  // `lockNamedMember` is that FOR KEY SHARE; a dependant unlink also calls it
  // (ALP-1267), on the parent who stays, before it writes the dependant.
  // Keyed on an immutable cuid; no advisory key. Counterparts that write the
  // row itself, through `billingMembershipId`: fee configuration, which takes
  // `lockFamilyGroup` first, and merge.
  // See docs/CONCURRENCY_AND_LOCKING.md -> "Adding a member who may already be
  // in the group".
  "src/lib/family-group-membership.ts": 6,
  // ALP-1363 (`INV-GUEST-021`): a create that must ask an agreed member again
  // holds the club's module settings row FOR SHARE, after lock(1) and the lodge
  // key, so switching member guests off waits for it. Counterpart: the modules
  // route, whose update takes that row first and no advisory key.
  "src/lib/member-guest-add-policy.ts": 1,
  // ALP-1267: a dependant unlink takes the dependant's own `Member` row FOR NO KEY
  // UPDATE, after the parent who stays and before the read that decides its one
  // write, so two unlinks of one dependant take turns. Counterparts are the
  // link, an approved child request and the removers, which update that row.
  // Keyed on an immutable cuid; no advisory key. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Adding a member who may already be in
  // the group".
  "src/app/api/admin/members/[id]/dependents/[dependentId]/route.ts": 1,
  // ALP-1306: a dependant link takes the dependant's row the same way, after
  // whoever its write newly names and before the read that decides whose email
  // they get, so that one write saves both. Same counterparts, same section.
  "src/lib/member-email-inheritance-write.ts": 1,
  // #4618: `lockMemberFactorRow`, one `SELECT 1 FROM "Member" … FOR UPDATE` on the
  // member whose second factors are written. Taken first by the officer factor
  // reset (route and break-glass command), by every enrolment writer
  // (`assertEnrolmentNotSuperseded`), by `deletePasskey` and by
  // `issuePasskeySignInTicket`, then re-read. No
  // advisory key, never after another row lock in those transactions. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Second-factor member row".
  "src/lib/officer-factor-reset.ts": 1,
  // #3640 (delta review, D1): `lockPaymentForRefundedTotal` takes the Payment
  // row `FOR NO KEY UPDATE` FIRST in every writer of the transaction refund
  // mirror - the card-refund writer, `applyLocalRefundAllocation`, and the
  // cancel claim before its #1491 fold - so the order is Payment row -> refund
  // rows -> transaction row -> PaymentRecoveryOperation (#4104: a refund seen
  // failing after it counted is kept owed last) everywhere. NO KEY strength so a `PaymentRefund`
  // insert's FK check (`FOR KEY SHARE`) is not blocked. Keyed on an immutable
  // cuid; taken after `lock(1)` where the caller holds it. #4217: the same one
  // statement is also taken first by `reconcilePaymentAggregates` (before it
  // reads), by the five ledger-row writers that end in it (upsert, the raise,
  // the bank receipt, mark succeeded / failed - before their first row write),
  // and, through the helper, by the reduction's retire, the saved-card settle,
  // the Stripe settle, the Internet Banking settle, and (review F1) the
  // recovery runner's claim hold, the re-issue door, the increase's
  // fold-close and the manual-payment reversal, each before the recovery row;
  // still one site, no new key. #3949: also by a group child's Internet Banking
  // hand-back route (after its completion's lock(1), before the cap read and
  // the mirror write) and the organiser cancel's recovery replay (no lock(1),
  // before it reads whether the plan's share is written). #4516 (M4c review F2):
  // and by a late capture's approval or keep (`prepareLateCaptureDecision`) before
  // its task's claim. #4516 (M4d): that resolution holds lock(1) and the booking
  // row first, so this Payment row is after them; so does a cancellation
  // hand-back's completion (`lockCancellationHandBackBeforeClaim`) and (owner
  // decisions 15 Nov 2026) the dismissal of a card shortfall's part to check or
  // a disputed card payment's hand-back, a cancellation's or (owner decision,
  // 18 Nov 2026) a dispute-held edit's (`decideJournalHandBackDismissal`, which
  // then re-reads the booking's disputes and the payment's tasks), whose R05 withdrawal after the claim
  // re-takes it. #5355: every journal hand-back's dismissal takes it there now
  // (an appeal's bank part too), before the claim of a four-way answer ("member
  // declined": the close-out; "raised in error": the withdrawal, each re-taking
  // it); and the reopen of a kept hand-back takes it after lock(1) and the
  // booking row, before the claim and the close-out's reversal. "Not now" takes
  // no lock at all (a status-guarded updateMany). No new key. The order a "Paid another way" close takes
  // the Payment row and that task's row in; #4824: an approval's plan
  // (`planLateCaptureApprovalRefund`) takes it first, before it reads what the
  // capture holds; #4838: so does a #2700 hand-back's still-owed check
  // (`assertLateCaptureHandBackStillOwed`, no lock(1)), before its claim.
  // #4368: and by a dead card refund's "Nothing left owed" and
  // "Try the card again" (`lockDeadCardRefundRow`), after their lock(1) and
  // before the payment is read, as "Paid another way" takes it. #4851: and by
  // `closeGroupCardRefundPaidAnotherWay` and `tryOrganiserChildCardRefundAgain`,
  // the same helper, no new key. #4879: and by the edit review's card arm
  // (`chooseEditReviewSettlementRoute` through `planEditReviewCardRefund`),
  // after its lock(1), booking row and the
  // owner's member-credit key, before it reads the superseded-capture hold-back
  // and plans; its still-owed preview takes no row lock; no new key.
  // Order: lock(1) -> lodge -> member credit -> Payment -> refund, recovery and
  // transaction rows. See docs/CONCURRENCY_AND_LOCKING.md -> the #3640
  // paragraph and its #4217 sequel.
  // #4449: the helper is also taken by the inbound credit-note sync's
  // allocation write for a modification note on the one bank-transfer payment
  // of its invoice (`writeCurrentCreditNoteAllocation`, no lock(1), lodge or
  // member key), before its allocation row, so the Internet Banking settle
  // (lock(1) -> lodge -> member -> this row) and the write serialise here.
  // #4279: and by a refund-note repair's completion that adopts its note as the
  // payment's pointer (`completeUnderPaymentRows`, a retry claim's own
  // transaction, no lock(1)), FIRST, before the operation row's guarded claim,
  // the pointer and the links - the create's record order. No new key.
  // #5289 B: and by the outbound completion of a note's own allocation
  // (`NOTE_ALLOCATION_ROLE`) on the invoice's one bank-transfer payment, in the
  // same transaction, both intents' Payment rows one sorted set, before the
  // claim; its total is decided after the links under the row. No new key.
  // #5251: and by the inbound sync's write of a modification note's own status
  // (`writeCreditNoteLinks`, no lock(1)), when the write changes whether the
  // note counts: the payments its active allocations name, ids sorted, FIRST,
  // then the note's link rows; each total decided under them. No new key.
  // #5685: a fourth row joins all three of those inbound writes (#4449's
  // allocation write, its removal, #5251's status write): the payment of the
  // booking the edit's note was raised for, which counts the note wherever it is
  // allocated. One transaction does it for all three
  // (`writeUnderNotePaymentRows`): every row once, ids sorted, FIRST, then the
  // links, then each total. So a cancellation of that booking (lock(1) -> lodge
  // -> member credit -> this row) waits for the links it changes. No new key.
  "src/lib/payment-transactions.ts": 1,
  // #4161 / #4192: the nightly link cleanup's refund-note heal takes two
  // lock-only statements: the one `XeroObjectLink` row it is about to re-write
  // (`SELECT 1 … FOR UPDATE`), then its Payment row
  // (`SELECT 1 … FOR NO KEY UPDATE NOWAIT`), and re-reads both through Prisma
  // under them. Order: link, then Payment. Every writer that holds a Payment
  // row while it writes its refund-note links takes Payment first (among them
  // the refund-note create's record, the outbox enqueue's existing-note branch
  // inside a group cancel or an edit review, an explicit void (#4200), a
  // repair's Payment-first completion (#4279) and, since ALP-923, the #2901
  // link repair's apply), so the Payment lock never waits: 55P03 defers the
  // heal with no write. Keyed on immutable cuids; no advisory lock. See
  // docs/CONCURRENCY_AND_LOCKING.md -> "Refund-note link heal (#4161)".
  "src/lib/xero-hardening-canonical-links.ts": 2,
  // #4195, #4223 (`keepStoredRefundNoteVoid`): every refund-note link write,
  // either role (the payment's own notes and a refund request's), first reserves
  // an inactive identity row with createMany(skipDuplicates), then locks
  // its own `XeroObjectLink` row (`SELECT 1 … FOR UPDATE`, the heal's
  // statement) inside the link write's transaction, then re-reads it through
  // Prisma, so an inbound void that committed meanwhile is kept under a write
  // naming no status or (#4288) an older live one, including a competing first
  // insertion; two live readings are ordered by Xero's UpdatedDateUTC on the
  // row already locked, so #4288 adds no lock. Existing rows
  // are untouched by reservation; a new identity row rolls back with the write.
  // Order, on every write except an explicit refund-credit-note void: own
  // link row, then any sibling note the canonical rule retires. That void
  // takes the Payment row first, then its own link (#4200), through
  // `lockPaymentForRefundedTotal` in the link funnel — the create's order.
  // A kept void tries Payment without waiting (the xero-sync entry below).
  // Keyed on the link's immutable unique key; no advisory lock. See docs/CONCURRENCY_AND_LOCKING.md ->
  // "Refund-note link writes racing a void (#4195, #4223)".
  // #4347: a payment's ACCOUNT_CREDIT_NOTE link write joins through the same
  // statement and takes ONLY its own row: no Payment row, no sibling, no
  // pointer, in the link write's own transaction, which commits before the
  // inbound recount locks the Payment and before the allocation repair takes the
  // member key. No Payment-first writer (#4200's explicit void, #4279's
  // adopting completion) writes that row. Pinned below; no new statement.
  "src/lib/xero-refund-note-status.ts": 1,
  // #4223, #4288: after keeping a stored void, pointer maintenance tries the
  // immutable Payment row FOR NO KEY UPDATE SKIP LOCKED. A Payment-first enqueue
  // may be waiting for this link, so a writer whose void was kept (status-less
  // or an older live reading) must never wait back on it.
  // A busy Payment defers only pointer cleanup to #4161; the mirror stays
  // inactive with its metadata. Own-held Payment rows remain eligible.
  // #4200: an explicit void (the caller names VOIDED or DELETED on a
  // REFUND_CREDIT_NOTE) takes that Payment row first, through
  // `lockPaymentForRefundedTotal`, before this write locks the link. That
  // statement stays the one site in payment-transactions.ts; this file still
  // has only the SKIP LOCKED probe.
  "src/lib/xero-sync.ts": 1,
  // #4447: recording an allocation the reading still lists, and turning off
  // one it no longer lists, each lock that one XeroObjectLink row, re-read its
  // stamp, then write through the link funnel in the same transaction. A
  // still-listed invoice reserves a missing row first; a removal does not. No
  // advisory key. #4449, #5685: an edit note's write takes the Payment rows of
  // its invoices' bank transfers and of the booking it was raised for FIRST, ids
  // sorted, through
  // `lockPaymentForRefundedTotal` (still the one statement in
  // payment-transactions.ts), then these rows in one order, and decides each
  // refunded total under them with a guarded claim; no writer takes an
  // allocation row and then a Payment row. Pinned below ("keeps the credit-note
  // allocation write on ..."). See docs/CONCURRENCY_AND_LOCKING.md, "An
  // allocation Xero no longer lists (#4447)" and "The allocation write decides
  // a bank-transfer total (#4449)".
  "src/lib/xero-inbound/retire-unlisted-credit-note-allocations.ts": 1,
  // #4911 (`INV-PAY-154`): a dispute event locks its own StripeDispute row
  // (`SELECT 1 … FOR NO KEY UPDATE`), re-reads it and merges the event, so two
  // deliveries of one dispute serialise. It holds no other lock and no advisory
  // key; the refund and cancel doors only read the row. See
  // docs/CONCURRENCY_AND_LOCKING.md, "A Stripe dispute's record (#4911)".
  "src/lib/stripe-dispute.ts": 1,
  // #5289 review: the booking repair tool's backfill of a note's own
  // allocation link locks that link row alone and never switches a retired row
  // back on; it takes no Payment row, before or after. See
  // docs/CONCURRENCY_AND_LOCKING.md, "The app's own allocation of a note
  // decides it too (#5289 B)".
  "src/lib/xero-booking-repair-passes.ts": 1,
  // ALP-1160 (`INV-INT-054`): a late success of the app's own reversal run locks
  // its own operation row, one read before its guarded write takes the same row,
  // and reads the close's links under it without locking them. The officer's
  // answer (`claimResolveSayingReversal`) writes that row too, so it has
  // committed and is seen, or finds the row changed and is refused. The outcome's
  // own transaction holds nothing before it: no Payment row, no advisory key.
  // See docs/CONCURRENCY_AND_LOCKING.md, `keepIfReplacedByHand`.
  "src/lib/xero-operation-outcome-guard.ts": 1,
};

const CAPACITY_LOCK_MINT = "src/lib/lodge-capacity-lock.ts";

/**
 * Every raw row-lock strength PostgreSQL offers, not just `FOR UPDATE` (#2623
 * T9(d)).
 *
 * The inventory used to match the literal `FOR UPDATE`, so the six non-test
 * `FOR KEY SHARE` statements this repository ships — the hosting queue
 * participant fence, the booking-request linked-member hold, the coverage drain's
 * claimed-identity lock, the hosting actor lock and the two Xero contact
 * reservations — appeared in NO counted inventory at all. They were exempt from
 * the "lock raw, read typed" rule in `raw-sql-shape-guard.test.ts` for the same
 * reason until that rule was widened. Nothing escaped: all six select a constant
 * through `$executeRaw`. But a seventh written as `$queryRaw` projecting columns
 * would have passed every gate — the exact #2289 failure mode.
 *
 * The two weaker modes are listed even though nothing uses them today, because
 * the point of a census is that a NEW site has to be classified rather than
 * merely written.
 */
const ROW_LOCK_STRENGTHS = /FOR (?:UPDATE|KEY SHARE|NO KEY UPDATE|SHARE)/g;

describe("advisory lock guard (#182 / H1 regression class)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const sources = lockCensusSources(SRC_DIR);

  it("keeps every canonical global pg_advisory_xact_lock(1) site in the reviewed per-site registry", () => {
    const sites = collectAdvisoryLockSites(sources);
    const byKey = indexSitesByKey(sites);
    const problems: string[] = [];

    // A registry that lists one site twice cannot be a census of anything.
    const registrations = new Map<string, number>();
    for (const entry of GLOBAL_LOCK_SITE_REGISTRY) {
      registrations.set(entry.site, (registrations.get(entry.site) ?? 0) + 1);
      if (!TWO_TIER_LOCK_INVARIANTS.includes(entry.invariant)) {
        problems.push(
          `BAD INVARIANT: "${entry.site}" cites ${entry.invariant}, which is not one of ${TWO_TIER_LOCK_INVARIANTS.join(", ")}.`,
        );
      }
      if (entry.reason.trim().length < 40) {
        problems.push(
          `THIN REASON: "${entry.site}" has no usable reason. Name the counterpart writer or the race that makes the narrow tier insufficient.`,
        );
      }
    }
    for (const [site, count] of registrations) {
      if (count > 1) {
        problems.push(
          `DUPLICATE ENTRY: "${site}" is registered ${count} times. One site, one entry — two reasons for one call site means neither can be trusted.`,
        );
      }
    }

    // Symbols whose site population is in question: an unregistered or
    // unclassifiable site, or an entry that no longer resolves cleanly. Every one
    // of them puts EVERY entry for that symbol in doubt — see the ordinal-shift
    // note below.
    const unsettledSymbols = new Set<string>();

    // Resolve every entry to exactly one live site.
    const claimedBy = new Map<string, string[]>();
    for (const entry of GLOBAL_LOCK_SITE_REGISTRY) {
      const matches = byKey.get(entry.site) ?? [];
      if (matches.length === 0) {
        unsettledSymbols.add(symbolOfKey(entry.site));
        problems.push(
          `STALE ENTRY: "${entry.site}" matches no advisory-lock site. The call was removed or renamed — delete the entry, or re-point it at the symbol that now holds the lock. A registry entry approving nothing is worse than no entry.`,
        );
        continue;
      }
      if (matches.length > 1) {
        unsettledSymbols.add(symbolOfKey(entry.site));
        problems.push(
          `AMBIGUOUS ENTRY: "${entry.site}" matches ${matches.length} sites (${matches
            .map((match) => `${match.rel}:${match.line}`)
            .join(
              ", ",
            )}). Use the file-qualified form so one reason binds to one call: ${matches
            .map((match) => `"${match.qualifiedKey}"`)
            .join(" / ")}.`,
        );
        continue;
      }
      const site = matches[0];
      if (!site) continue;
      if (site.tier !== entry.tier) {
        unsettledSymbols.add(symbolOfKey(entry.site));
        problems.push(
          `TIER CHANGED: "${entry.site}" is registered as ${entry.tier} but ${site.rel}:${site.line} now takes a ${site.tier} key. Re-classify the writer before updating the registry — a tier change is a lock-topology change, not an edit.`,
        );
      }
      const claims = claimedBy.get(site.qualifiedKey);
      if (claims) claims.push(entry.site);
      else claimedBy.set(site.qualifiedKey, [entry.site]);
    }
    for (const [qualifiedKey, claims] of claimedBy) {
      if (claims.length > 1) {
        problems.push(
          `DUPLICATE COVERAGE: ${qualifiedKey} is claimed by ${claims.length} entries (${claims
            .map((claim) => `"${claim}"`)
            .join(", ")}).`,
        );
      }
    }

    // Closed world: every Tier-2 acquisition must be one somebody approved, and
    // an acquisition nobody can classify is held to the same standard.
    for (const site of sites) {
      if (site.tier === "SCOPED") continue;
      if (site.tier === "UNCLASSIFIED") {
        unsettledSymbols.add(symbolOfKey(site.key));
        unsettledSymbols.add(symbolOfKey(site.qualifiedKey));
        problems.push(
          `UNCLASSIFIABLE lock argument: ${site.rel}:${site.line} in ${site.symbol} takes an advisory lock whose first argument this scan cannot read. It is treated as Tier 2 until a human says otherwise — write the key as the literal 1, or as hashtext(...)/hashtextextended(...), or as one interpolation of a same-file function whose body is only a return of those calls, or classify it here explicitly. It is deliberately NOT counted as scoped.`,
        );
        continue;
      }
      if (claimedBy.has(site.qualifiedKey)) continue;
      unsettledSymbols.add(symbolOfKey(site.key));
      unsettledSymbols.add(symbolOfKey(site.qualifiedKey));
      const suggested =
        (byKey.get(site.key) ?? []).length === 1 ? site.key : site.qualifiedKey;
      problems.push(
        `UNREGISTERED Tier-2 site: ${site.rel}:${site.line} takes the global advisory key inside ${site.symbol}. Add { site: "${suggested}", tier: "GLOBAL", reason: "<which counterpart or race needs the global key>", invariant: "INV-LOCK-001" if this transaction takes the global key ALONE, or "INV-LOCK-002" if it also takes a scoped key such as acquireLodgeCapacityLock }.`,
      );
    }

    // THE ORDINAL SHIFT (#2688's hazard), in both directions. An ordinal is
    // stable only while the symbol's site population is. Insert a lock ahead of
    // existing ones and the report names the LAST call as unregistered; delete an
    // early one and it reports the TAIL as stale — and in both cases the entries
    // in between now describe calls they no longer match, silently, so doing
    // exactly what the message says re-approves them under the wrong reasons, or
    // deletes the wrong reason. Whenever a symbol's population is in question —
    // from either side, an unresolved site or an unresolved entry — every entry
    // for that symbol is named and has to be re-read.
    for (const unsettled of unsettledSymbols) {
      const affected = GLOBAL_LOCK_SITE_REGISTRY.filter(
        (entry) => symbolOfKey(entry.site) === unsettled,
      );
      if (affected.length === 0) continue;
      const population = sites.filter(
        (site) => symbolOfKey(site.key) === unsettled || symbolOfKey(site.qualifiedKey) === unsettled,
      ).length;
      problems.push(
        `ORDINAL SHIFT — RE-VERIFY EVERY ENTRY FOR "${unsettled}": it now holds ${population} advisory site(s), so the ordinals may have moved under the ${affected.length} existing entr${affected.length === 1 ? "y" : "ies"} (${affected
          .map((entry) => `"${entry.site}"`)
          .join(
            ", ",
          )}). Re-read each against the call it now names before adding or deleting one — renumbering is silent, and a reason bound to the wrong call is worse than no reason.`,
      );
    }

    expect(
      problems,
      "The canonical global pg_advisory_xact_lock(1) census failed (INV-LOCK-001, " +
        "INV-LOCK-002, INV-LOCK-003). Classify the writer using " +
        "docs/CONCURRENCY_AND_LOCKING.md: global-cohort lifecycle and settlement " +
        "money uses this canonical global key; capacity uses " +
        "acquireLodgeCapacityLock(tx, lodgeId); a writer doing both takes global " +
        "first, then per-lodge. Register the SITE with its own reason and PR " +
        "lock-impact evidence — never a bare count.",
    ).toEqual([]);
  });

  it("keeps every scoped advisory-lock family inside the reviewed inventory", () => {
    // Derived from the SAME scan as the Tier-2 census, not from an independent
    // substring count. The two disagreeing is what let a `pg_try_` acquisition of
    // the global key fall between them: the tier test read it as scoped, and the
    // substring count could not see it at all because
    // `pg_try_advisory_xact_lock(` does not contain `pg_advisory_xact_lock(`.
    const found: Record<string, number> = {};
    for (const site of collectAdvisoryLockSites(sources)) {
      if (site.tier !== "SCOPED") continue;
      found[site.rel] = (found[site.rel] ?? 0) + 1;
    }

    expect(
      found,
      "Scoped advisory-lock sites changed. Reconcile the key, counterpart " +
        "writers, and acquisition order in docs/CONCURRENCY_AND_LOCKING.md, " +
        "then update this inventory with PR compatibility evidence.",
    ).toEqual(SCOPED_ADVISORY_LOCK_INVENTORY);
  });

  it("keeps whole-cycle session advisory claims in their explicit inventory", () => {
    const found: Record<string, number> = {};
    for (const { rel, text } of sources) {
      const count = countCodeOccurrences(text, /pg_(?:try_)?advisory_lock\(/g);
      if (count > 0) found[rel] = count;
    }
    // #4432: one dedicated autocommit connection, outside every domain
    // transaction; scheduled inbound, HTTP cron and the whole-club button
    // exclude one another. Connection death recovers the claim, without a
    // lease expiry admitting another live cycle. INV-LOCK-001/002/003.
    expect(found).toEqual({ "src/lib/cron-run-claim.ts": 1 });
  });

  it("keeps every SELECT row-lock protocol inside the reviewed inventory", () => {
    const found: Record<string, number> = {};
    for (const { rel, text } of sources) {
      const count = countCodeOccurrences(text, ROW_LOCK_STRENGTHS);
      if (count > 0) found[rel] = count;
    }

    expect(
      found,
      "Row-lock sites changed. Every strength counts (#2623 T9(d)): FOR " +
        "UPDATE, FOR NO KEY UPDATE, FOR SHARE and FOR KEY SHARE. Inventory " +
        "their counterpart writers and order against advisory and row locks " +
        "in docs/CONCURRENCY_AND_LOCKING.md.",
    ).toEqual(ROW_LOCK_SITE_INVENTORY);
  });

  it("locks Payment and re-reads the pointer before adopting an existing refund note, only for the four standalone writers (#5310, ALP-917)", () => {
    const wrapper = sources.find(({ rel }) => rel === "src/lib/xero-existing-refund-note.ts");
    const body = stripComments(wrapper?.text ?? "");
    expect(body).toMatch(
      /await lockPaymentForRefundedTotal\(tx, adoption\.paymentId\);\s*const current = await tx\.payment\.findUnique\(\{ where: \{ id: adoption\.paymentId \}, select: \{ xeroRefundCreditNoteId: true \} \}\);\s*if \(!current\) return "refused";\s*const pointer = current\.xeroRefundCreditNoteId;\s*if \(pointer === adoption\.creditNoteId\) return "alreadySet";\s*if \(pointer !== null && pointer !== expectedPointer\) return "refused";\s*return \(await adoptCanonicalRefundNote\(adoption, tx\)\) \? "adopted" : "refused";/,
    );
    expect(body).toMatch(/prisma\.\$transaction\(\s*\(tx\) => adoptExistingRefundNoteUnderRow\(adoption, expectedPointer, tx\),\s*PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS,\s*\)/);
    expect(sources.filter(({ rel, text }) => rel !== wrapper?.rel && /\badoptExistingRefundNote(?:UnderRow)?\(/.test(stripComments(text))).map(({ rel }) => rel).sort()).toEqual([
      "src/lib/xero-booking-repair-passes.ts", "src/lib/xero-credit-notes.ts", "src/lib/xero-inbound/credit-note.ts", "src/lib/xero-operation-outbox.ts",
    ]);
    // The enqueue given a `store` already holds, or may hold, the Payment row in
    // that transaction: it adopts there. Its own transaction would wait on the
    // caller's row lock until the row timeout and roll back.
    const outbox = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-operation-outbox.ts")?.text ?? "");
    expect(
      outbox.match(/\badoptExistingRefundNote(?:UnderRow)?\([^;]*/g),
      "enqueueXeroRefundCreditNoteOperation adopts in the caller's transaction when given a store",
    ).toEqual([
      "adoptExistingRefundNoteUnderRow(adoption, payment.xeroRefundCreditNoteId, options.store) : adoptExistingRefundNote(adoption, payment.xeroRefundCreditNoteId))",
    ]);
    expect(outbox).toMatch(/options\?\.store \? adoptExistingRefundNoteUnderRow\(/);
  });

  // ALP-917 (INV-SSOT, INV-ADDPAY-041): every write that can set
  // `xeroRefundCreditNoteId` to a note, read from the whole value of every
  // `data`, `create` and `update` property in non-test source (an object, a
  // ternary, an array; `Payment` and `PaymentRefund` share the column name).
  // A pointer adoption goes through `adoptCanonicalRefundNote` under the
  // Payment row; a new direct write fails here until it is routed there or
  // reviewed onto this list. A release to `null` is not counted. Not seen: a
  // value built in a variable or spread in from one, and a computed key. Raw
  // SQL naming the column in an assignment is refused outright.
  // Per file: how many such writes, and why each is not an adoption.
  const REFUND_NOTE_POINTER_WRITERS: Record<string, { writes: number; why: string }> = {
    "src/lib/xero-refund-note-adoption.ts": { writes: 1, why: "the one adoption rule (`adoptCanonicalRefundNote`), under the caller's Payment row" },
    "src/lib/xero-sync.ts": { writes: 1, why: "the link normaliser's release: guarded on the cancelled note, it moves only to the newest live note or null (#4046)" },
  };

  it("keeps every non-null refund-note pointer write on the reviewed list (ALP-917)", () => {
    const found: Record<string, number> = {};
    for (const { rel, text } of sources) {
      if (!text.includes("xeroRefundCreditNoteId")) continue;
      const code = blankLiterals(text);
      for (const property of code.matchAll(/\b(?:data|create|update)\s*:/g)) {
        const start = property.index! + property[0].length;
        const { end } = expressionAt(text, start, code);
        // Over the raw text, so a quoted key counts too.
        for (const key of text.slice(start, end).matchAll(/["']?\bxeroRefundCreditNoteId\b["']?(\s*:)?/g)) {
          const valueAt = start + key.index! + key[0].length;
          // Shorthand (`{ xeroRefundCreditNoteId }`) is a write of a variable.
          if (!key[1] || expressionAt(text, valueAt, code).text.trim() !== "null") found[rel] = (found[rel] ?? 0) + 1;
        }
      }
    }
    expect(
      found,
      "A new write sets xeroRefundCreditNoteId. Adopt a refund note through adoptExistingRefundNote " +
        "(or adoptCanonicalRefundNote under the Payment row) so a void that commits first is seen " +
        "(INV-ADDPAY-041, docs/CONCURRENCY_AND_LOCKING.md 'Refund-note link writes racing a void').",
    ).toEqual(Object.fromEntries(Object.entries(REFUND_NOTE_POINTER_WRITERS).map(([rel, { writes }]) => [rel, writes])));
    // Raw SQL never names the pointer in an assignment or comparison.
    expect(sources.filter(({ text }) => /"xeroRefundCreditNoteId"\s*=/.test(stripComments(text))).map(({ rel }) => rel)).toEqual([]);
  });

  // #4279 (INV-LOCK-002, INV-LOCK-003): a completion that adopts a refund note
  // as the payment's pointer takes the Payment row before the operation row's
  // claim, adopts only after the claim wins, and writes its links after that.
  // #5289 B: so does a completion recording a note's own allocation, which
  // decides the invoice's bank-transfer payment's total after its links, under
  // that row; both intents' rows are one sorted set, taken first. Only those
  // completion shapes take a Payment row; every other keeps its transaction.
  it("keeps a Payment-first completion (refund-note adoption, a note's own allocation) on Payment rows -> guarded claim -> pointer -> links -> decision", () => {
    const text = (rel: string) => stripComments(sources.find((source) => source.rel === rel)?.text ?? "");
    const firstModule = text("src/lib/xero-payment-first-completion.ts");
    const first = firstModule.slice(firstModule.indexOf("export async function completeUnderPaymentRows<"));
    inOrder(first, [
      "adoption && (options?.store || !options?.retryClaim)",
      "allocation && options?.store",
      "bankTransferPaymentIdsOfInvoices(allocation.invoiceIds)",
      ".sort()",
      "db.$transaction(",
      "for (const paymentId of paymentIds) await lockPaymentForRefundedTotal(tx, paymentId)",
      "complete(tx)",
      "if (linksRecorded())",
      "decideBankTransferRefundedTotal(tx,",
      "}, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);",
      "sendFloorAlerts(",
    ], "Payment-first claim");
    expect(first).not.toMatch(/pg_advisory|acquireLodgeCapacityLock|lockMemberCreditLedger/);
    const sync = text("src/lib/xero-sync.ts");
    const complete = sync.slice(sync.indexOf("export async function completeXeroSyncOperation("));
    inOrder(complete, [
      "tx.xeroSyncOperation.updateMany({ where: { id: operationId, ...guard }, data })",
      "if (claimed.count === 0)",
      "adoptCanonicalRefundNote(completion.canonicalRefundNote, tx)",
      "for (const link of completion.extraLinks ?? []) {",
      "noteAllocationIntentOf(completion.extraLinks)",
      "completeUnderPaymentRows(prisma, { adoption: completion.canonicalRefundNote, allocation }, options, completeWithClient, () => linksRecorded)",
      ": await prisma.$transaction(completeWithClient)",
    ], "Payment-first completion");
    // #5289 B: a total is decided only after the links are written, on a won claim or a late success's own record.
    expect(complete.match(/upsertXeroObjectLinkWithClient\(tx, link\);?\s*\}?\s*linksRecorded = true;/g)).toHaveLength(2);
  });

  // #5289 B (INV-LOCK-002, INV-LOCK-003): a note's own allocation link
  // (`NOTE_ALLOCATION_ROLE`) is counted in a bank-transfer payment's refunded
  // total, so every writer of one takes that payment's row first and decides the
  // total under it: the inbound sync through `writeNoteAllocations`,
  // and every outbound completion through `completeXeroSyncOperation`, which
  // routes a completion carrying one to `completeUnderPaymentRows`. A new file
  // naming the role is classified here: a writer must use one of those two.
  it("keeps every writer of a note's own allocation link on a Payment-first path (#5289 B)", () => {
    const NOTE_ALLOCATION_ROLE_FILES: Record<string, string> = {
      "src/lib/xero-note-allocation-link-roles.ts": "defines the role",
      "src/lib/xero-clearing-allocations.ts": "re-exports it and reads the links (the clearing-note readers)",
      "src/lib/xero-clearing-allocation-links.ts": "pure: what such a link records, over links its callers have read (#4767, #4786)",
      "src/lib/xero-booking-repair-classify.ts": "reads the links to classify a booking; its backfill actions are written by xero-booking-repair-passes.ts",
      "src/lib/xero-inbound/linked-refunded-total.ts": "reads the links for the refunded-total decision",
      "src/lib/xero-inbound/live-note-link.ts": "reads whether a payment has such a link at all, for the recount of its rows and the audit over it (ALP-1068)",
      "src/lib/xero-inbound/bank-transfer-payment-of-invoice.ts": "reads a note's links for its removal (#5289 A)",
      "src/lib/xero-inbound/object-links.ts": "derives the inbound role; written only through writeCurrentCreditNoteAllocations",
      "src/lib/xero-payment-first-completion.ts": "reads a completion's links, by the readers' rule (isClearingAllocationLinkRoleAndAnchor), to take the Payment row first",
      "src/lib/xero-modification-credit-notes.ts": "writes through completeXeroSyncOperation's extraLinks",
      "src/lib/xero-booking-repair-passes.ts": "the repair backfill: takes no Payment row, so it reserves a missing link row, locks an existing one and never switches a retired one back on; a bare new row counts nothing",
      "src/lib/xero-operation-retry.ts": "names the role for a PARTIAL retry's allocation, completed through completeXeroSyncOperation",
    };
    const naming = sources
      .filter(({ rel, text }) => !rel.includes("__tests__") && /NOTE_ALLOCATION_ROLE|"MODIFICATION_CREDIT_NOTE_ALLOCATION"|isClearingAllocationLinkRoleAndAnchor/.test(stripComments(text)))
      .map(({ rel }) => rel)
      .sort();
    expect(naming).toEqual(Object.keys(NOTE_ALLOCATION_ROLE_FILES).sort());
    // No file writes one directly past the two funnels: the only direct row write is the inbound write's own reservation.
    for (const { rel, text } of sources) {
      if (rel.includes("__tests__")) continue;
      const body = stripComments(text);
      if (/xeroObjectLink\.(?:create|createMany|upsert|update|updateMany)\([^)]*(?:NOTE_ALLOCATION_ROLE|"MODIFICATION_CREDIT_NOTE_ALLOCATION")/s.test(body)) {
        throw new Error(`${rel} writes a note's own allocation link directly; route it through writeCurrentCreditNoteAllocations or completeXeroSyncOperation (#5289 B).`);
      }
    }
    const sync = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-sync.ts")?.text ?? "");
    expect(sync).toContain("const allocation = noteAllocationIntentOf(completion.extraLinks);");
    expect(sync).toContain("completion.canonicalRefundNote || allocation");
  });

  // #4347 (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003): an account-credit link
  // write returns from the funnel's normaliser on its own row lock, before any
  // refund-note branch that reads or locks Payment; the explicit-void Payment
  // lock stays the refund-note role's alone. The recount re-reads both roles'
  // rows only after the Payment row, and the allocation repair re-judges the
  // reading only after the member key: each a plain read under the lock it holds.
  it("keeps an account-credit link write on its own row, and its re-reads under the Payment row and member key", () => {
    const text = (rel: string) => stripComments(sources.find((source) => source.rel === rel)?.text ?? "");
    const sync = text("src/lib/xero-sync.ts");
    const normalise = sync.slice(sync.indexOf("async function normalizePaymentRefundLinkWithClient("), sync.indexOf("function isSingleActiveCanonicalLinkScope("));
    inOrder(normalise, ["if (isAccountCreditNoteLinkOf(link)) return keepStoredRefundNoteVoid(client, link);", "REFUND_NOTE_LINK_ROLES.some(", "client.payment.findUnique("], "refund link normalising");
    expect(sync).toContain("return isRefundNoteLinkOf(link) && isRefundCreditNoteLinkCancelledInXero(link.metadata);");
    const repairs = text("src/lib/xero-inbound/credit-note-repairs.ts");
    // The re-read of the note's rows is one closure (`noteStoppedCounting`), run only under a Payment row lock by both transactions that take it.
    inOrder(repairs, ["readCountedNoteRows(input.creditNoteId, [payment.id], tx)", "await lockPaymentForRefundedTotal(tx, payment.id);", "if (hasNoteRows && (await noteStoppedCounting(tx))) return \"recount\" as const;", "tx.payment.updateMany({ where: asRead, data: updates })).count !== 1) return \"lost\" as const;", "if (mayLeaveExcess) await recordUncountedNoteExcess(tx, {"], "credit note repairs");
    expect(repairs.match(/noteStoppedCounting\(tx\)/g)).toHaveLength(1);
    // #3911: the un-refund with no proof of capture takes lock(1), then the Payment row, and only then re-reads the note's rows,
    // the payment (the claim), the capture rule and the organiser's settlement, before its one guarded write.
    inOrder(text("src/lib/xero-inbound/unproven-unrefund.ts"), [
      "await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;",
      "await lockPaymentForRefundedTotal(tx, asRead.id);",
      "await input.noteStoppedCounting?.(tx)",
      "tx.payment.findFirst(",
      "unrefundedStatus(",
      "tx.groupBookingSettlement.findFirst(",
      "tx.payment.updateMany({ where: asRead, data })",
    ], "unproven un-refund");
    inOrder(repairs, ["await lockMemberCreditLedger(creditLedgerMemberId, tx);", "accountCreditNoteReadingIsCurrent(creditNoteId, readingMetadata, tx)", "assertNoAppliedCreditDeallocationFence(payment.id, tx)"], "account-credit note repairs");
  });

  // #5682 (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003): a mark that an overlap was
  // sorted in Xero takes no global or lodge key. Its approval takes the member's
  // credit-ledger key, then the document's, looks for a pending deduction before
  // it reads the backing, and only then claims; Xero is read before the
  // transaction. A withdrawal takes the member key alone, then a guarded claim.
  it("keeps a mark's approval on Xero read -> member key -> document key -> pending deduction -> backing -> claim -> audit", () => {
    const credit = stripComments(sources.find(({ rel }) => rel === "src/lib/member-credit.ts")?.text ?? "");
    inOrder(credit.slice(credit.indexOf("export async function reviewAdminAdjustmentRequest(")), [
      "await readConversionBeforeApproval(",
      "prisma.$transaction(",
      "await lockAdjustmentLedgers(tx, memberId, grantMemberId);",
      "await assertOverlapMarkApprovable(tx,",
      "tx.adminCreditAdjustmentRequest.updateMany(",
      "await recordOverlapMark(tx,",
    ], "adjustment review");
    const text = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-cash-credit-overlap-mark.ts")?.text ?? "");
    expect(text).not.toMatch(/pg_advisory|acquireLodgeCapacityLock|lockGlobal/);
    const at = (name: string) => text.indexOf(`async function ${name}(`);
    inOrder(text.slice(at("assertOverlapMarkFits"), at("assertOverlapMarkRequestable")), [
      "await duplicateDeductionWaits(tx,", "await overlapAdvice(tx, document)",
    ], "overlap mark fit");
    expect(text.slice(at("duplicateDeductionWaits"), at("overlapAdvice"))).toContain("tx.adminCreditAdjustmentRequest.findFirst(");
    expect(text.slice(at("overlapAdvice"), at("assertOverlapMarkFits"))).toContain("await documentBackingForOfficer(tx, document.id, document.reading)");
    // The key is taken first: that call is evaluated before the check it is passed to, which reads the saved row in the
    // backing and refuses one whose contact, date or total is not what Xero showed (ALP-1278, ALP-1292).
    inOrder(text.slice(at("lockedOverlapDocument"), at("duplicateDeductionWaits")), [
      "await lockXeroCashCreditDocument(tx, xeroCashCreditId);", "reading: document,",
    ], "locked overlap document");
    const conversion = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-cash-credit-conversion.ts")?.text ?? "");
    const conversionAt = (name: string) => conversion.indexOf(`async function ${name}(`);
    inOrder(conversion.slice(conversionAt("assertConversionApprovable")), ["await lockXeroCashCreditDocument(tx,", "await assertConversionFits("], "conversion approval");
    expect(conversion.slice(conversionAt("assertConversionFits"), conversionAt("documentBackingForOfficer"))).toContain("await documentBackingForOfficer(tx, input.xeroCashCreditId, input.reading,");
    expect(text.slice(at("assertOverlapMarkApprovable"), at("recordOverlapMark"))).toContain("await assertOverlapMarkFits(tx, mark, await lockedOverlapDocument(tx,");
    inOrder(text.slice(at("withdrawOverlapMark")), [
      "prisma.$transaction(", "await lockMemberCreditLedger(input.memberId, tx);", "tx.adminCreditAdjustmentRequest.updateMany(", "await recordOverlapMark(tx,",
    ], "overlap mark withdrawal");
  });

  // ALP-1205 (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003): a deduction that names
  // the duplicate it is for takes no global or lodge key either. It reads whose
  // grant it names before the transaction, takes that member's credit-ledger key
  // with its own, sorted, then the document's, and under them looks for a
  // waiting mark and a waiting deduction before it reads the backing.
  it("keeps a named deduction on grant's member -> both member keys, sorted -> document key -> waiting requests -> backing -> claim -> credit", () => {
    const read = (rel: string) => stripComments(sources.find((source) => source.rel === rel)?.text ?? "");
    const credit = read("src/lib/member-credit.ts");
    inOrder(credit.slice(credit.indexOf("export async function createAdminAdjustmentRequest(")), [
      "await namedGrantMemberId(prisma,", "prisma.$transaction(", "await lockAdjustmentLedgers(tx, memberId, grantMemberId);",
      // So is the request's own key, which makes a copy sent at the same time a replay.
      "await findAdminAdjustmentRequestByIdempotencyKey(adminId, idempotencyKey, tx)", "await assertNamedDeductionRequestable(tx,", "tx.adminCreditAdjustmentRequest.create(",
    ], "adjustment request");
    inOrder(credit.slice(credit.indexOf("export async function reviewAdminAdjustmentRequest(")), [
      "await namedGrantMemberIdOfRequest(prisma,", "prisma.$transaction(", "await lockAdjustmentLedgers(tx, memberId, grantMemberId);",
      // The request is read again under the keys: whether it still waits, and what it names.
      "await tx.adminCreditAdjustmentRequest.findUnique(", "await assertNamedDeductionApprovable(tx,", "tx.adminCreditAdjustmentRequest.updateMany(", "await reserveNotedCreditDeduction(",
    ], "adjustment review");
    const text = read("src/lib/xero-cash-credit-named-deduction.ts");
    expect(text).not.toMatch(/pg_advisory|acquireLodgeCapacityLock|lockGlobal/);
    const at = (name: string) => text.indexOf(`async function ${name}(`);
    expect(text.slice(at("lockAdjustmentLedgers"), at("assertNamedDeductionFits"))).toContain("await lockMemberCreditLedgers(");
    inOrder(text.slice(at("assertNamedDeductionFits"), at("assertNamedDeductionRequestable")), [
      "await namedGrantMemberId(tx, deduction)", "OVERLAP_MARK_WHERE, status: \"PENDING\"", "await duplicateDeductionWaits(tx,", "await overlapAdvice(tx, document)",
    ], "named deduction fit");
    expect(text.slice(at("assertNamedDeductionApprovable"))).toContain("await assertNamedDeductionFits(tx, deduction, await lockedOverlapDocument(tx,");
    const keys = read("src/lib/member-credit-ledger-lock.ts");
    expect(keys.slice(keys.indexOf("export async function lockMemberCreditLedgers("))).toContain(".sort(compareOrdinal)");
  });

  // #5527 (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003): the receipt stamp takes no
  // global or lodge key. Inside one transaction it checks its claim first, then
  // the lot owner's credit-ledger key, then the document's key (the order a
  // conversion's approval takes them), re-reads the lot, and only then stamps
  // and completes; the Xero calls and the snapshot row's write come before the
  // transaction, so no row write lock is carried into the keys.
  it("keeps the own-money receipt stamp on claim -> member key -> document key -> re-read -> guarded stamp -> completion", () => {
    const text = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-own-money-overpayment.ts")?.text ?? "");
    expect(text).not.toMatch(/pg_advisory|acquireLodgeCapacityLock|lockGlobal/);
    const stamp = text.slice(text.indexOf("async function stampReceipt("), text.indexOf("async function leaveForFinance("));
    inOrder(stamp, [
      "prisma.$transaction(",
      "ownRunningClaim(claim)",
      "await lockMemberCreditLedger(ownerAtRead, tx);",
      "await lockXeroCashCreditDocument(tx, documentRowId);",
      "tx.memberCredit.findUnique(",
      "tx.memberCredit.updateMany({ where: { id: payload.memberCreditId, xeroCashCreditId: null }",
      "completeXeroSyncOperation(claim,",
    ], "receipt stamp");
    const run = text.slice(text.indexOf("export async function createOwnMoneyOverpayment("));
    inOrder(run, ["findReceiptsInXero(reference)", "createReceiptInXero(", "receiptDocumentRow(", "stampReceipt("], "overpayment run");
    // Approval queues the receipt only after its guarded PENDING -> APPROVED claim, under the member key it took first.
    const credit = stripComments(sources.find(({ rel }) => rel === "src/lib/member-credit.ts")?.text ?? "");
    const review = credit.slice(credit.indexOf("export async function reviewAdminAdjustmentRequest("));
    inOrder(review, ["await lockAdjustmentLedgers(tx, memberId, grantMemberId);", "await confirmOwnMoneyGrant(tx,", "status: AdminCreditAdjustmentRequestStatus.PENDING,", "await enqueueOwnMoneyOverpayment(tx,"], "own-money review");
    const recovery = stripComments(sources.find(({ rel }) => rel === "src/lib/own-money-receipt-recovery.ts")?.text ?? "");
    const [take = "", finish = ""] = recovery.split("await assertNoLiveOwnMoneyReceipts(payload);");
    inOrder(take, ["prisma.$transaction(", "await lockMemberCreditLedger(", "tx.memberCredit.findUnique(", "tx.xeroSyncOperation.updateMany("], "claim take");
    inOrder(finish, ["prisma.$transaction(", "await lockMemberCreditLedger(", "tx.memberCredit.findUnique(", "tx.memberCredit.updateMany(", "ownRunningClaim(claim)", "await writeNotelessCreditDeduction(tx,", "await createAuditLog("], "claim finish");
  });

  // #4449, #5685 (INV-LOCK-002, INV-LOCK-003): an edit note's allocation write,
  // its removal and its status write are refunded-total writers with no advisory
  // key, through one transaction. It must take every Payment row, ids sorted,
  // before any link row (#4200's "Payment first"), re-read which payments the
  // write moves before and after the links change, decide each under its row,
  // claim with a guarded updateMany, and send no alert inside.
  it("keeps the credit-note allocation write on Payment row -> allocation row -> re-read -> guarded claim", () => {
    const raw = sources.find(({ rel }) => rel === "src/lib/xero-inbound/retire-unlisted-credit-note-allocations.ts")?.text;
    expect(raw).toBeDefined();
    const text = stripComments(raw ?? "");
    const between = (start: string, end: string) => {
      const from = text.indexOf(start);
      const to = text.indexOf(end, from + start.length);
      expect(from, `${start} is missing`).toBeGreaterThanOrEqual(0);
      expect(to, `${end} is missing after ${start}`).toBeGreaterThan(from);
      return text.slice(from, to);
    };

    expect(text).not.toMatch(/pg_advisory|acquireLodgeCapacityLock|lockMemberCreditLedger/);
    const write = between("export async function writeUnderNotePaymentRows(", "async function paymentsOfAllocatedInvoices(");
    inOrder(write, [
      "const named = await input.readTargets(prisma);",
      "[...new Set([...named.map((target) => target.id), ...(input.alsoHold ?? [])])].sort()",
      "prisma.$transaction(",
      "for (const paymentId of paymentIds) await lockPaymentForRefundedTotal(tx, paymentId);",
      "const before = await readHeldTargets();",
      "const written = await input.write(tx);",
      "...(await readHeldTargets()), ...before]",
      "decideBankTransferRefundedTotal(tx, target, written > 0)",
      "PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS",
    ], "edit note write");
    expect(write).toContain("if (targets.some((target) => !paymentIds.includes(target.id))) throw new PaymentNotHeldError();");
    expect(write.match(/lockPaymentForRefundedTotal\(/g), "no row is added out of order").toHaveLength(1);
    expect(write).not.toMatch(/sendBankTransferFloorAlert|[sS]endFloorAlerts|getClubFormat|notifyXeroSyncError/);
    // All three inbound paths go through it, each naming the payment of the booking the note was raised for.
    const statusWrite = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-inbound/modification-note-status-write.ts")?.text ?? "");
    const noteStatusWrite = statusWrite.slice(statusWrite.indexOf("async function paymentsCountingNote("));
    inOrder(noteStatusWrite, ["readNoteAnchorPaymentIds(creditNoteId, noteLinks, db)", "bankTransferPaymentsOfNoteAllocations(creditNoteId, db)", "writeUnderNotePaymentRows({", "alsoHold: guard ? [guard.paymentId] : []", "readTargets: (db) => paymentsCountingNote(creditNoteId, noteLinks, db)", "guard?.check(tx, link)", "upsertXeroObjectLink(link, { store: tx })"], "status write");
    expect(noteStatusWrite).not.toMatch(/lockPaymentForRefundedTotal|FOR UPDATE|pg_advisory/);
    inOrder(between("async function paymentsOfAllocatedInvoices(", "export async function sendFloorAlerts("), ["bankTransferPaymentIdsOfInvoices(invoiceIds, db)", "readNoteAnchorPaymentIds(creditNoteId, [], db)", "writeUnderNotePaymentRows({", "readTargets: (db) => paymentsOfAllocatedInvoices(creditNoteId, invoiceIds, db)", "[...changes].sort(allocationOrder)", "writeLockedAllocation(tx, link)"], "allocation write");
    // A note no edit raised decides nothing from here, so its write takes its own link row alone.
    expect(between("export async function writeCurrentCreditNoteAllocation(", "async function writeLockedAllocation(")).toContain("return prisma.$transaction((tx) => writeLockedAllocation(tx, link));");
    inOrder(between("async function writeLockedAllocation(", "async function decideBankTransferRefundedTotal("), [
      "tx.xeroObjectLink.createMany(",
      "FOR UPDATE",
      "tx.xeroObjectLink.findUnique(",
      "upsertXeroObjectLink(link, { store: tx })",
    ], "locked allocation write");
    // #4449 review: re-read under the lock, the one payment of the invoice re-counted there (#5289 C:
    // by the settle's own rule, on this transaction), the shared columns step, and a claim on the row
    // as re-read that also moves updatedAt.
    const decide = between("async function decideBankTransferRefundedTotal(", "class PaymentNotHeldError");
    inOrder(decide, [
      "tx.payment.findUnique(",
      "bankTransferPaymentIdsOfInvoices([target.invoiceId], tx)",
      "decideLinkedRefundedTotalCents(tx, [payment])",
      "decideXeroRefundedColumns(tx,",
      "tx.payment.updateMany(",
      "claimed.count !== 1",
      // #5561: the officer's marker, only for a total this transaction wrote.
      "await recordUncountedNoteExcess(tx, {",
    ], "refunded total decision");
    const excess = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-inbound/uncounted-note-excess.ts")?.text ?? "");
    expect(excess).toContain("tx.bookingEvent.create(");
    const recheckAt = excess.indexOf("export async function recheckUncountedNoteExcess(");
    expect(recheckAt).toBeGreaterThan(0);
    expect(excess.slice(0, recheckAt), "it reads and writes on the caller's transaction, takes no lock and sends nothing").not.toMatch(/\bprisma\.|pg_advisory|FOR UPDATE|acquireLodgeCapacityLock|lockMemberCreditLedger|lockPaymentForRefundedTotal\(|sendAdmin|raiseCashSettlementAlert/);
    // Its recheck at the send takes the Payment row first and alone, reads under it, and writes only the marker, by a guarded claim.
    const recheck = excess.slice(recheckAt);
    inOrder(recheck, ["prisma.$transaction(", "lockPaymentForRefundedTotal(tx, payment.id)", "readPaymentFacts(tx,", "readAboveBooking(tx,", "readStoppedNoteCapCents(tx,", "tx.bookingEvent.updateMany(", "PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS"], "refunded total recheck");
    expect(recheck).not.toMatch(/pg_advisory|FOR UPDATE|acquireLodgeCapacityLock|lockMemberCreditLedger|\.payment\.update|sendAdmin/);
    // The paid cancel's ask runs on the claim's own client, after the claim is won.
    const cancelAsk = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-inbound/uncounted-note-cancel.ts")?.text ?? "");
    expect(cancelAsk).toContain("writeUncountedNoteMarker(tx, {");
    // Its one update settles an ask not yet emailed, guarded by what it read: the sender stamps a sent alert without the row lock.
    expect(cancelAsk.match(/\.(?:update|upsert|delete|create)\w*\(/g)).toEqual([".updateMany("]);
    inOrder(cancelAsk, ["await tx.bookingEvent.updateMany({", "where: { id, snapshot: { equals: snapshot as unknown as Prisma.InputJsonValue } },", "settled.count !== 1"], "cancelled ask");
    expect(cancelAsk).not.toMatch(/\bprisma\.|pg_advisory|FOR UPDATE|acquireLodgeCapacityLock|lockMemberCreditLedger|lockPaymentForRefundedTotal|sendAdmin/);
    expect(decide).toContain("status: payment.status, refundedAmountCents: payment.refundedAmountCents, updatedAt: payment.updatedAt");
    expect(decide).not.toMatch(/tx\.payment\.update\(|sendBankTransferFloorAlert|notifyXeroSyncError/);
    // The floor alerts go out after every write's commit, outside any transaction: additions and removals.
    const held = "await holdOrSendFloorAlerts(decisions, input.heldFloorAlerts)";
    // #5685: an addition turns off what the live reading no longer lists in the same transaction, so a moved note is never half counted.
    inOrder(between("export async function writeCurrentCreditNoteAllocations(", "export type RetiredAllocations"), ["writeCurrentCreditNoteAllocation(link)", "isIncludedRefundCreditNoteStatus(reading.status) ? await unlistedAllocations({", "await writeNoteAllocations(input.creditNoteId, [", "...(moved ?? [])", held], "current allocations");
    // #5289 A, C: a removal (a cancelled reading's included) finds each link's payment by the settle's rule.
    inOrder(text.slice(text.indexOf("async function unlistedAllocations(")), ["readingMayRetireAllocations(", "bankTransferPaymentsOfNoteAllocations(input.creditNoteId)", "export async function retireUnlistedCreditNoteAllocations(", "await unlistedAllocations(input)", "await writeNoteAllocations(input.creditNoteId, unlisted)", held], "unlisted allocations");
    // #4449 verify, low 2: the sync holds the writes' and removals' alerts and sends them after its recount, outside any transaction.
    // #5233: that tail is one function, which the sync and the operator's retirement of a note Xero cannot find both call
    // after their status writes (`writeCreditNoteLinks`), seeding it with those writes' held alerts.
    const tail = stripComments(sources.find(({ rel }) => rel === "src/lib/xero-inbound/credit-note-reading-recount.ts")?.text ?? "");
    inOrder(tail, [
      "return withHeldFloorAlerts(async (held) => {",
      "writeCurrentCreditNoteAllocations(input.allocationLinks, { creditNoteId, isModificationNote, reading, unprovenPaymentIds, heldFloorAlerts: held.alerts })",
      "const removal = await retireUnlistedCreditNoteAllocations({ ...reading, creditNoteId, isModificationNote, heldFloorAlerts: held.alerts })",
      "removal.decidedPaymentIds",
      "held.recountedPaymentIds = new Set([...directPaymentIds, ...modificationRefundAmountsByPaymentId.keys()])",
      "repairRefundedPaymentBusinessState(",
      "}, input.statusFloorAlerts);",
    ], "recount tail");
    for (const rel of ["src/lib/xero-inbound/credit-note.ts", "src/lib/xero-refund-note-not-found.ts"]) {
      const caller = stripComments(sources.find((source) => source.rel === rel)?.text ?? "");
      // #3911: the status writes' unproven payments are handed to the same recount.
      inOrder(caller, ["writeCreditNoteLinks(", "recountAfterCreditNoteReading({", "  statusFloorAlerts, statusUnprovenPaymentIds,"], rel);
      expect(caller, `${rel} must not hold or remove allocations itself`).not.toMatch(/withHeldFloorAlerts|retireUnlistedCreditNoteAllocations\(/);
    }
    // The held alerts are sent in a finally, so a failed sync still sends them.
    inOrder(text.slice(text.indexOf("export async function withHeldFloorAlerts<T>(")), ["export async function withHeldFloorAlerts<T>(", "try {", "return await run(held);", "} finally {", "sendFloorAlertsNotRecounted(held.alerts, held.recountedPaymentIds)"], "held floor alerts");
  });

  it("keeps school held-reuse on global -> lodge -> re-read -> guarded claim", () => {
    const school = sources.find(
      ({ rel }) => rel === "src/lib/school-booking-request.ts",
    )?.text;
    expect(school).toBeDefined();

    const approvalStart =
      school?.indexOf("export async function approveSchoolBookingRequest") ?? -1;
    const approvalEnd =
      school?.indexOf("export type MemberWholeLodgeApprovalOverride") ?? -1;
    const approval = school?.slice(approvalStart, approvalEnd) ?? "";
    // #5398: the pre-transaction held-lodge read is the shared helper's call.
    const locator = approval.indexOf("const heldApproval = await findHeldApprovalLodge(request)");
    const transaction = approval.indexOf("conversion = await prisma.$transaction");
    const globalLock = approval.indexOf("pg_advisory_xact_lock(1)");
    const heldKey = approval.indexOf("expectedHeldLodgeId!", globalLock);
    const lodgeLock = approval.indexOf("acquireLodgeCapacityLock(tx, bookingLodgeId)");
    const requestReread = approval.indexOf(
      "const lockedRequest = await tx.bookingRequest.findUnique",
    );
    const heldReread = approval.indexOf("held = await tx.booking.findUnique");
    const heldClaim = approval.indexOf("const heldClaim = await tx.booking.updateMany");
    const firstSideEffect = approval.indexOf(
      "const guestCreates = await buildApprovalGuestCreates",
    );

    for (const marker of [
      locator,
      transaction,
      globalLock,
      heldKey,
      lodgeLock,
      requestReread,
      heldReread,
      heldClaim,
      firstSideEffect,
    ]) {
      expect(marker).toBeGreaterThanOrEqual(0);
    }
    expect(approval.match(/pg_advisory_xact_lock\(1\)/g) ?? []).toHaveLength(1);
    expect(locator).toBeLessThan(transaction);
    expect(transaction).toBeLessThan(globalLock);
    expect(globalLock).toBeLessThan(heldKey);
    expect(heldKey).toBeLessThan(lodgeLock);
    expect(globalLock).toBeLessThan(lodgeLock);
    expect(lodgeLock).toBeLessThan(requestReread);
    expect(requestReread).toBeLessThan(heldReread);
    expect(heldReread).toBeLessThan(heldClaim);
    expect(heldClaim).toBeLessThan(firstSideEffect);
    expect(approval).toContain("if (heldClaim.count === 0)");
    expect(approval).toContain("request.lodgeId !== held.lodgeId");
    expect(approval).toContain("lodgeId: conversion.lodgeId");
  });

  // #5398: both approvals' held-lodge read lives once, in booking-request-approval-shared.ts.
  // It reads only the lock key, on the root client: the census above places its
  // call before each `$transaction`, so it never runs under either lock.
  it("keeps the shared held-lodge read a single root-client lodge lookup", () => {
    const shared = sources.find(
      ({ rel }) => rel === "src/lib/booking-request-approval-shared.ts",
    )?.text ?? "";
    const start = shared.indexOf("export async function findHeldApprovalLodge(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = shared.slice(start, shared.indexOf("\n}\n", start));
    expect(body).toContain("await prisma.booking.findUnique({");
    expect(body).toContain("select: { lodgeId: true },");
    expect(body).not.toMatch(/\btx\b|\$transaction|pg_advisory/);

    // Closed world: the only callers are the two approvals whose order the
    // tests beside this one check. A third caller, perhaps inside a locked
    // transaction, fails here until its placement is reviewed.
    const callers = sources.flatMap(({ rel, text }) => {
      const code = stripComments(text);
      return [...code.matchAll(/\bfindHeldApprovalLodge\(/g)]
        .filter((match) => !code.slice(Math.max(0, (match.index ?? 0) - 30), match.index).includes("function "))
        .map((match) => {
          const before = code.slice(0, match.index);
          const owner = [...before.matchAll(/export async function (\w+)/g)].at(-1)?.[1];
          return `${rel}::${owner}`;
        });
    });
    expect(callers.sort()).toEqual([
      "src/lib/booking-request.ts::approveBookingRequest",
      "src/lib/school-booking-request.ts::approveSchoolBookingRequest",
    ]);
  });

  it("binds generic held conversion to the immutable held-booking lodge", () => {
    const generic = sources.find(
      ({ rel }) => rel === "src/lib/booking-request.ts",
    )?.text;
    expect(generic).toBeDefined();

    const approval =
      generic?.slice(
        generic.indexOf("export async function approveBookingRequest"),
      ) ?? "";
    // #5398: the pre-transaction held-lodge read is the shared helper's call.
    const locator = approval.indexOf("const heldApproval = await findHeldApprovalLodge(request)");
    const transaction = approval.indexOf("conversion = await prisma.$transaction");
    const globalLock = approval.indexOf("pg_advisory_xact_lock(1)", transaction);
    const heldKey = approval.indexOf("expectedHeldLodgeId!", globalLock);
    const lodgeLock = approval.indexOf("acquireLodgeCapacityLock(tx, requestLodgeId)");
    const requestReread = approval.indexOf(
      "const lockedRequest = await tx.bookingRequest.findUnique",
    );
    const heldReread = approval.indexOf("held = await tx.booking.findUnique");
    const guardedConversion = approval.indexOf("const converted = await tx.booking.updateMany");

    for (const marker of [
      locator,
      transaction,
      globalLock,
      heldKey,
      lodgeLock,
      requestReread,
      heldReread,
      guardedConversion,
    ]) {
      expect(marker).toBeGreaterThanOrEqual(0);
    }
    expect(locator).toBeLessThan(transaction);
    expect(globalLock).toBeLessThan(heldKey);
    expect(heldKey).toBeLessThan(lodgeLock);
    expect(lodgeLock).toBeLessThan(requestReread);
    expect(requestReread).toBeLessThan(heldReread);
    expect(heldReread).toBeLessThan(guardedConversion);
    expect(approval).toContain("request.lodgeId !== held.lodgeId");
    expect(approval).toContain("lodgeId: conversion.lodgeId");
  });

  it("mints the per-lodge capacity key only in lodge-capacity-lock.ts", () => {
    const offenders = sources
      .filter(({ rel }) => rel !== CAPACITY_LOCK_MINT)
      .filter(({ text }) => countCodeOccurrences(text, "hashtextextended") > 0)
      .map(({ rel }) => rel);

    expect(
      offenders,
      "hashtextextended found outside src/lib/lodge-capacity-lock.ts. The per-lodge " +
        "capacity key must only be constructed by acquireLodgeCapacityLock so " +
        "every participant provably shares one key — call the helper instead " +
        "of rebuilding the expression (INV-LOCK-002)."
    ).toEqual([]);
  });

  it("names the member credit-ledger key only in member-credit-ledger-lock.ts, and the journal store asserts it before reading a lot (#4517)", () => {
    const offenders = sources
      .filter(({ rel }) => rel !== "src/lib/member-credit-ledger-lock.ts")
      .filter(({ text }) => stripComments(text).includes('"member-credit-ledger"'))
      .map(({ rel }) => rel);
    expect(offenders, "the per-member credit key is derived only in its leaf; take lockMemberCreditLedger instead").toEqual([]);
    const caps = stripComments(sources.find(({ rel }) => rel === "src/lib/member-money/internal/credit-caps.ts")?.text ?? "");
    const check = caps.slice(caps.indexOf("export async function checkMemberCreditBatch("));
    inOrder(check, ["await assertMemberCreditLedgerLockHeld(db, memberId,", "await postedCreditCents(", "throw new MemberMoneyPlanError("], "credit batch check");
    const store = stripComments(sources.find(({ rel }) => rel === "src/lib/member-money/internal/store.ts")?.text ?? "");
    const write = store.slice(store.indexOf("export async function writeMemberMoneyBatch("));
    inOrder(write, ["await replay(db, draft, false);", "await checkMemberCreditBatch(db, draft);", "await db.memberMoneyEvent.createMany("], "money batch write");
  });
});

/*
  THE MASKING RULE ITSELF, PINNED (#3196).

  This census used to own the last private comment scanner in the tree, and the
  reason it kept one was real: it hunts raw SQL, which lives inside string
  literals, while the prose it must ignore lives inside string literals too.
  Blanking everything hides the evidence; blanking nothing counts a sentence
  describing `FOR UPDATE` as a lock. #3196 moved the lexing to the shared
  `blankLiteralsWithSpans` and kept only the CHOICE here — which is a policy
  about SQL, and belongs to the census rather than to a general-purpose helper.

  These cases are what make that move checkable. Each is a shape the retired
  line-local scanner got WRONG or could only get right by accident, and every
  one of them is stated as behaviour rather than as a count, so a future edit to
  `holdsRawStatement` fails here and not four inventories away.
*/
describe("the masking rule (#3196, INV-SSOT-004)", () => {
  const rowLocks = (source: string): number =>
    countCodeOccurrences(source, ROW_LOCK_STRENGTHS);

  it("counts a raw statement in a backtick template", () => {
    expect(
      rowLocks("await tx.$executeRaw`SELECT 1 FROM x FOR UPDATE`;"),
    ).toBe(1);
  });

  it("counts a raw statement in a double-quoted literal, because $executeRawUnsafe takes one", () => {
    // #2623 F7. `const SQL = "SELECT … FOR UPDATE"` reaches the database, and a
    // masker that suppressed every double-quoted literal would score it ZERO and
    // drop a real lock out of the census silently.
    expect(rowLocks('const SQL = "SELECT 1 FROM x FOR UPDATE";')).toBe(1);
  });

  it("does not count PROSE about a statement in a double-quoted literal", () => {
    // #2623 T9(d), live in `adult-member-hosting-queue-participants.ts`.
    expect(
      rowLocks('throw new Error("never issued without its FOR KEY SHARE lock");'),
    ).toBe(0);
  });

  it("does not count a TRAILING comment, which the retired scanner never dropped", () => {
    // The private scanner decided comment-ness from the START of a line, so a
    // comment after code was read as code. Both of the next two cases scored 1
    // before #3196 and are the clearest evidence the swap changed the instrument.
    expect(rowLocks("const x = 1; // takes the row FOR UPDATE first")).toBe(0);
  });

  it("does not count a block-comment body line that has no leading star", () => {
    expect(rowLocks("/*\n  the merge takes it FOR UPDATE\n*/\nconst x = 1;")).toBe(0);
  });

  it("is not blinded by a regex literal containing a quote", () => {
    // THE #3155 DEFECT, which #3180 found LIVE in a sibling census where it hid a
    // real database write five hundred lines below the regex. `xero-contacts.ts`
    // writes `.replace(/"/g, "")` AND takes two scoped advisory locks after it,
    // so this census only ever escaped that fate by being line-local — which is
    // an accident of a limitation, not a defence.
    const source = [
      'const q = input.fullName.replace(/"/g, "");',
      "await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;",
      'const sql = "SELECT 1 FROM x FOR UPDATE";',
    ].join("\n");

    expect(rowLocks(source)).toBe(1);
    const sites = collectAdvisoryLockSites([{ rel: "src/lib/probe.ts", text: source }]);
    expect(sites.map((site) => site.tier)).toEqual(["GLOBAL"]);
  });

  it("counts a raw statement in a SINGLE-quoted literal too", () => {
    // The rule is quote-agnostic because the blanker reports both quotes as
    // `kind: "string"`. Pinned because the prose above was for a while written
    // as if only the double-quoted spelling were in scope, and a reader who
    // believed that would think `$executeRawUnsafe('SELECT … FOR UPDATE')` went
    // uncounted. It does not.
    expect(rowLocks("const SQL = 'SELECT 1 FROM x FOR UPDATE';")).toBe(1);
    expect(rowLocks("throw new Error('never issued without its FOR KEY SHARE lock');")).toBe(0);
  });

  it("does not count a needle that only appears inside a regex", () => {
    // A pattern is not a statement. `blankLiteralsWithSpans` reports the regex
    // body as its own kind and `holdsRawStatement` refuses it.
    expect(rowLocks('const re = /FOR UPDATE/;')).toBe(0);
  });

  /*
    THE MODULE CONTRACT THIS CENSUS RESTS ON, asserted here rather than assumed.
    Restoring a span only leaves line numbers and columns intact because a span
    is exactly as long as the spaces standing in for it. If that ever stopped
    being true, every line number this census reports would drift and nothing
    else in the tree would notice.
  */
  it("restores spans without moving a single offset", () => {
    const source = [
      "/* a docblock naming FOR UPDATE */",
      'const message = "prose about FOR KEY SHARE";',
      "const sql = `SELECT 1 FROM x FOR UPDATE`;",
      'const re = /"/g;',
      "await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`; // trailing",
    ].join("\n");

    const { code, spans } = blankLiteralsWithSpans(source);
    expect(code).toBe(blankLiterals(source));
    expect(code.length).toBe(source.length);
    expect(maskedSource(source).length).toBe(source.length);

    // Restoring EVERY span must reproduce the file byte for byte: that is what
    // says the spans are the complete account of what was blanked.
    const pieces: string[] = [];
    let cursor = 0;
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(cursor);
      pieces.push(code.slice(cursor, span.start), source.slice(span.start, span.end));
      cursor = span.end;
    }
    pieces.push(code.slice(cursor));
    expect(pieces.join("")).toBe(source);
  });

  /*
    A SPAN NEVER ENDS PAST THE SOURCE — the other half of the contract the
    restore above rests on, and the half that used to be breakable.
    `blankTemplateLiteral` and `endOfRegexLiteral` each step TWO characters over
    an escape, so a file whose last character is a backslash left the cursor one
    PAST the end and reported a span addressing a character that does not exist.
    Slicing survived it, because both slices clamp on their own — which is
    precisely why it needs a test: it was invisible to `maskedSource` and would
    have surfaced only in a caller doing ARITHMETIC on `end`.
  */
  it("never reports a span that ends past the end of the source", () => {
    const sources = [
      "`ab\\", // an unterminated template whose last character escapes
      "const re = /a\\", // the same shape in a regex literal
      'const s = "ab\\', // the string branch, which has always clamped
      "/* an unterminated block comment",
      "// an unterminated line comment",
    ];

    for (const source of sources) {
      const { code, spans } = blankLiteralsWithSpans(source);
      expect(code.length, source).toBe(source.length);

      for (const span of spans) {
        expect(
          span.end,
          `${JSON.stringify(source)} reported a ${span.kind} span ending at ${span.end}, outside a ${source.length}-character source. A span addresses the ORIGINAL text, so a caller may do arithmetic on it and not only slice with it.`,
        ).toBeLessThanOrEqual(source.length);
        expect(span.start, JSON.stringify(source)).toBeLessThanOrEqual(span.end);
      }
    }
  });

  it("keeps a lock site on the line it is written on", () => {
    const source = [
      "// a comment",
      "/* a block\n   comment */",
      'const label = "prose";',
      "await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;",
    ].join("\n");
    const sites = collectAdvisoryLockSites([{ rel: "src/lib/probe.ts", text: source }]);
    expect(sites).toHaveLength(1);
    expect(sites[0]?.line).toBe(source.split("\n").findIndex((line) => line.includes("pg_advisory")) + 1);
  });
});

describe("member credit-ledger key on the reduction mint and the charge hook (#4517)", () => {
  const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
  const between = (text: string, start: string, end: string) => {
    const from = text.indexOf(start);
    const to = end ? text.indexOf(end, from + start.length) : -1;
    return text.slice(from, to === -1 ? undefined : to);
  };

  it("takes the key at the start of a reduction mint, after the caller's lock(1) and lodge key where that path has one", () => {
    const mint = between(source("src/lib/member-credit.ts"), "export async function createBookingModificationCredit", "async function postReductionGrant");
    expect(mint.indexOf("await lockMemberCreditLedger(memberId, db)")).toBeGreaterThan(0);
    expect(mint.indexOf("await lockMemberCreditLedger(memberId, db)")).toBeLessThan(mint.indexOf("memberCredit.create"));

    // Each edit door, scoped to its own function: lock(1), the lodge key, the roster-date and member-night keys, then the
    // owner's credit key, before applyPaymentAdjustments or any Payment write, and before the mint re-enters it.
    const at = (body: string, needle: string, label: string) => {
      const index = body.indexOf(needle);
      expect(index, `${label}: ${needle}`).not.toBe(-1);
      return index;
    };
    for (const [file, start, end, roster] of [
      ["src/lib/booking-date-modification-service.ts", "export async function modifyBookingDates(", "async function dispatchDatePostTransactionSideEffects(", "await lockRosterDateRangesAndDates("],
      ["src/lib/booking-guest-removal-service.ts", "export async function removeBookingGuestInTransaction(", "async function removeGuestChoreAssignments(", "await removeGuestChoreAssignments("],
      ["src/lib/booking-batch-modification-service.ts", "export async function modifyBookingBatch(", "async function dispatchBatchPostTransactionSideEffects(", "await lockRosterDateRangesAndDates("],
    ] as const) {
      const door = between(source(file), start, end);
      const memberKey = at(door, "await lockBookingOwnerCreditLedger(bookingOwner(booking).memberId, tx)", file);
      expect(memberKey, file).toBeGreaterThan(at(door, "SELECT pg_advisory_xact_lock(1)", file));
      expect(memberKey, file).toBeGreaterThan(at(door, "await acquireLodgeCapacityLock(", file));
      expect(memberKey, file).toBeGreaterThan(at(door, roster, file));
      // INV-LOCK-002: member-night keys before the member-credit key, where the door has the guard.
      const nights = door.indexOf("await assertNoBookingMemberNightConflicts(");
      if (nights !== -1) expect(memberKey, `${file}: credit key after the member-night keys`).toBeGreaterThan(nights);
      expect(memberKey, `${file}: member key before payment.`).toBeLessThan(at(door, "applyPaymentAdjustments(tx", file));
      for (const paymentWrite of ["tx.payment.upsert(", "tx.payment.update("]) {
        const write = door.indexOf(paymentWrite);
        if (write !== -1) expect(memberKey, `${file}: member key before ${paymentWrite}`).toBeLessThan(write);
      }
      expect(memberKey, file).toBeLessThan(at(door, "await createBookingModificationCredit(", file));
    }

    // The review completion: under lock(1) and the booking row, the owner's key before the claim's credit
    // writes and every Payment row it takes. No lodge key on this path.
    const review = source("src/lib/manual-refund-task-resolution.ts");
    const reviewKey = at(review, "await lockBookingOwnerCreditLedger(bookingOwner(task.booking).memberId, tx)", "review");
    expect(reviewKey).toBeGreaterThan(at(review, "pg_advisory_xact_lock(1)", "review"));
    expect(reviewKey).toBeGreaterThan(at(review, "await lockBookingRowForOwnerRead(", "review"));
    for (const later of ["giveBackCancelledShareCredit({", "lockPaymentForRefundedTotal(tx", "writeEditReviewAccountCredit({"]) {
      expect(reviewKey, `review: member key before ${later}`).toBeLessThan(at(review, later, "review"));
    }
    expect(review).not.toContain("acquireLodgeCapacityLock");
    const shift = source("src/lib/booking-date-modification-service.ts").slice(
      source("src/lib/booking-date-modification-service.ts").indexOf("export async function adminShiftBookingDates"),
    );
    expect(shift).not.toContain("createBookingModificationCredit(");

    const hook = source("src/lib/member-money/internal/credit-posting.ts");
    const applications = between(hook, "export async function postUnjournaledBookingCreditApplications", "export async function listUnjournaledCreditRows");
    expect(at(applications, "await lockMemberCreditLedgers(pending.map((row) => row.memberId), db)", "hook")).toBeGreaterThan(0);

    // A group settlement posts several children's R01s: every child's credit members, sorted once, before the first.
    const group = between(source("src/lib/booking-ledger-group-settlement-sync.ts"), "export async function postGroupSettlementLedgerLines(", "export async function postGroupSettlementRefundLedgerLine(");
    const groupKeys = at(group, "await lockUnjournaledCreditApplicationMembers(", "group settlement");
    expect(groupKeys).toBeLessThan(at(group, "await postBookingLedgerJournal(", "group settlement"));
    expect(groupKeys).toBeLessThan(at(group, "await postUnjournaledBookingCreditApplications(", "group settlement"));
  });
});

/** Each marker is in `body`, and they come in this order. */
const inOrder = (body: string, markers: readonly string[], label: string) => {
  const at = markers.map((marker) => body.indexOf(marker));
  markers.forEach((marker, i) => expect(at[i], `${label}: ${marker} is missing`).toBeGreaterThanOrEqual(0));
  for (let i = 1; i < at.length; i += 1) expect(at[i], `${label}: ${markers[i]} must follow ${markers[i - 1]}`).toBeGreaterThan(at[i - 1]!);
};

describe("M5c credit writers keep the member credit key before rows, payments and journal posts (#4517)", () => {
  const source = (file: string) => stripComments(readFileSync(path.join(process.cwd(), file), "utf8"));

  it("tries both merge members' credit keys first in each participant attempt, after the lodge keys, and transfers credit after the receivables", () => {
    const merge = source("src/lib/member-merge.ts");
    const attempt = merge.slice(merge.indexOf("await withMemberMergeParticipantRows(tx, async () => {"));
    inOrder(attempt, [
      "await lockPartnerShareLodgesAppearedSincePrefix(",
      "await tryLockMemberCreditLedgers([masterId, loserId], tx);",
      "await nullSelfRelationCycles(",
      "await applyMoves(",
      "await postMemberMergeTransfer(tx, journal,",
      "await postMemberCreditMergeTransfer(tx, journal,",
      "await moveMergedPaymentAttributionLast(",
    ], "member merge");
    expect(merge).not.toMatch(/\blockMemberCreditLedger\(/);
  });

  it("posts each credit writer's journal rows under its member key, before any Payment write, with the context resolved before the transaction", () => {
    const repairs = source("src/lib/xero-inbound/credit-note-repairs.ts");
    const repair = repairs.slice(repairs.indexOf("export async function repairAccountCreditAllocationBusinessState("));
    inOrder(repair, ["await resolveBookingMoneyPostingContext()", "prisma.$transaction(", "await lockMemberCreditLedger(creditLedgerMemberId, tx);",
      "await postRepairedAppliedCredit(tx, journal,", "tx.payment.update("], "credit-note repairs");
    const converge = source("src/lib/xero-applied-credit-spent-outside-app.ts");
    inOrder(converge, ["await resolveBookingMoneyPostingContext()", "prisma.$transaction(", "SELECT pg_advisory_xact_lock(1)",
      "await lockMemberCreditLedger(lockedOwnerId, tx);", "await postMemberCreditGiveBack(tx, journal,", "await postMemberCreditOutsideSpend(tx, journal,", "tx.payment.update("], "outside-app converge");
    const mirror = source("src/lib/xero-credit-note-mirror.ts");
    inOrder(mirror, ["await resolveBookingMoneyPostingContext({ db })", "db.$transaction(", "await lockMemberCreditLedger(memberId, tx);",
      "await postMemberCreditOutsideSpend(tx, journal,", "await postMemberCreditOutsideSpendUndo(tx, journal,"], "credit-note mirror");
    const cancel = source("src/lib/admin-credit-deduction-cancel.ts");
    inOrder(cancel, ["assertXeroCreditNoteCorrectionUntouched(", "await resolveBookingMoneyPostingContext()", "prisma.$transaction(",
      "await lockMemberCreditLedger(input.memberId, tx);", "if (held?.memberId !== input.memberId) throw", "tx.xeroSyncOperation.updateMany(",
      "tx.adminCreditDeductionCorrection.updateMany(", "postMemberCreditWriteDownReversal(tx, journal,"], "deduction cancel");
    const credit = source("src/lib/member-credit.ts");
    const review = credit.slice(credit.indexOf("export async function reviewAdminAdjustmentRequest("));
    inOrder(review, ["await resolveAdjustmentReviewJournal(decision)", "prisma.$transaction(", "await lockAdjustmentLedgers(tx, memberId, grantMemberId);",
      "await postApprovedAdjustment(tx, journal,"], "adjustment review");
    // The own-money withdrawal's grant reversal: context before the transaction, under the member key, after the row it reverses for.
    const recoverySource = source("src/lib/own-money-receipt-recovery.ts");
    const recovery = recoverySource.slice(recoverySource.indexOf("await assertNoLiveOwnMoneyReceipts(payload);"));
    inOrder(recovery, ["await resolveBookingMoneyPostingContext()", "prisma.$transaction(", "await lockMemberCreditLedger(owner.memberId, tx);",
      "await writeNotelessCreditDeduction(tx,", "await postMemberCreditGrantReversal(tx, journal,", "await createAuditLog("], "own-money withdrawal");
  });
});

describe("the credit-deduction correction worker locks the credit's current holder (ALP-1206)", () => {
  it("opens every transaction through the one helper that takes the key and reads the holder again", () => {
    const worker = stripComments(readFileSync(path.join(process.cwd(), "src/lib/xero-admin-credit-deduction-correction.ts"), "utf8"));
    // A transaction opened beside the helper would lock whoever held the credit before the Xero calls.
    expect(worker.match(/\$transaction\(/g)).toHaveLength(1);
    expect(worker.match(/\blockMemberCreditLedger\(/g)).toHaveLength(1);
    const helper = worker.slice(worker.indexOf("async function underCorrectionOwner<T>("), worker.indexOf("export async function completeAdminCreditDeductionCorrection("));
    inOrder(helper, ["prisma.$transaction(", "await lockMemberCreditLedger(owner.memberId, tx);", "await tx.adminCreditDeductionCorrection.findUnique(",
      "if (current.memberId !== owner.memberId) return", "await work(tx)"], "deduction correction worker");
  });
});

describe("a same-file key builder stays a scoped key", () => {
  const tiers = (source: string) =>
    collectAdvisoryLockSites([{ rel: "src/lib/probe.ts", text: source }]).map((site) => site.tier);

  it("reads an interpolated hashtextextended builder as scoped", () => {
    expect(tiers([
      "function lodgeCapacityKey(lodgeId: string) {",
      "  return Prisma.sql`hashtextextended(${lodgeId}, 0)`;",
      "}",
      "export async function acquireLodgeCapacityLock(tx, lodgeId: string) {",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lodgeCapacityKey(lodgeId)})`;",
      "}",
    ].join("\n"))).toEqual(["SCOPED"]);
  });

  it("reads a bound pair of hashtext fragments as scoped", () => {
    expect(tiers([
      "function memberCreditLedgerKey(memberId: string): { pair: readonly [Prisma.Sql, Prisma.Sql] } {",
      "  return {",
      "    pair: [",
      "      Prisma.sql`hashtext(${namespace})`,",
      "      Prisma.sql`hashtext(${memberId})`,",
      "    ],",
      "  };",
      "}",
      "export async function lockMemberCreditLedger(memberId: string, tx) {",
      "  const key = memberCreditLedgerKey(memberId);",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key.pair[0]}, ${key.pair[1]})`;",
      "}",
    ].join("\n"))).toEqual(["SCOPED"]);
  });

  it("leaves an unknown interpolation unclassified", () => {
    expect(tiers([
      "export async function lock(tx, id: string) {",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${mystery(id)})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });

  it("does not count a builder that returns key 1 as scoped", () => {
    expect(tiers([
      "function key(id: string) {",
      "  return Prisma.sql`1`;",
      "}",
      "export async function lock(tx, id: string) {",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key(id)})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });

  it.each([
    [
      "a raw fragment beside the hash",
      [
        "function key(id: string) {",
        "  const hidden = Prisma.raw('1');",
        "  return Prisma.sql`hashtextextended(${id}, 0)`;",
        "}",
      ],
    ],
    [
      "a join of hash fragments",
      [
        "function key(id: string) {",
        "  return Prisma.join([Prisma.sql`hashtextextended(${id}, 0)`]);",
        "}",
      ],
    ],
    [
      "a ternary of two hash fragments",
      [
        "function key(id: string, other: string) {",
        "  return flag ? Prisma.sql`hashtextextended(${id}, 0)` : Prisma.sql`hashtextextended(${other}, 0)`;",
        "}",
      ],
    ],
    [
      "a second return of another hash fragment",
      [
        "function key(id: string, other: string) {",
        "  if (flag) return Prisma.sql`hashtextextended(${id}, 0)`;",
        "  return Prisma.sql`hashtextextended(${other}, 0)`;",
        "}",
      ],
    ],
    [
      "a hash fragment it does not return",
      [
        "function key(id: string) {",
        "  void Prisma.sql`hashtextextended(${id}, 0)`;",
        "  return 1;",
        "}",
      ],
    ],
    [
      "SQL after the hash call",
      [
        "function key(id: string) {",
        "  return Prisma.sql`hashtextextended(${id}, 0) * 0 + 1`;",
        "}",
      ],
    ],
    [
      "a return of another function",
      [
        "function one() {",
        "  return Prisma.sql`1`;",
        "}",
        "function key(id: string) {",
        "  void Prisma.sql`hashtextextended(${id}, 0)`;",
        "  return one();",
        "}",
      ],
    ],
  ])("does not count a builder with %s as scoped", (_shape, builder) => {
    // Reading only the hash fragments would call the lock scoped and hide
    // whatever else the function emits, including key 1.
    expect(tiers([
      ...builder,
      "export async function lock(tx, id: string) {",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key(id)})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });

  it("follows one typed binding of a hash builder", () => {
    expect(tiers([
      "function lodgeCapacityKey(lodgeId: string) {",
      "  return Prisma.sql`hashtextextended(${lodgeId}, 0)`;",
      "}",
      "export async function lock(tx, lodgeId: string) {",
      "  const key: Prisma.Sql = lodgeCapacityKey(lodgeId);",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;",
      "}",
    ].join("\n"))).toEqual(["SCOPED"]);
  });

  it("does not follow a typed binding that is assigned again", () => {
    expect(tiers([
      "function lodgeCapacityKey(lodgeId: string) {",
      "  return Prisma.sql`hashtextextended(${lodgeId}, 0)`;",
      "}",
      "export async function lock(tx, lodgeId: string) {",
      "  let key: Prisma.Sql = lodgeCapacityKey(lodgeId);",
      "  key = Prisma.sql`1`;",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });

  it("does not follow a binding whose property is replaced", () => {
    expect(tiers([
      "function memberCreditLedgerKey(memberId: string): { pair: readonly [Prisma.Sql, Prisma.Sql] } {",
      "  return {",
      "    pair: [",
      "      Prisma.sql`hashtext(${namespace})`,",
      "      Prisma.sql`hashtext(${memberId})`,",
      "    ],",
      "  };",
      "}",
      "export async function lock(tx, memberId: string) {",
      "  const key = memberCreditLedgerKey(memberId);",
      "  key.pair = [Prisma.sql`1`, Prisma.sql`1`];",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key.pair[0]}, ${key.pair[1]})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });

  it("does not follow a binding that is not a plain call", () => {
    expect(tiers([
      "function lodgeCapacityKey(lodgeId: string) {",
      "  return Prisma.sql`hashtextextended(${lodgeId}, 0)`;",
      "}",
      "export async function lock(tx, lodgeId: string, other) {",
      "  const key = flag ? lodgeCapacityKey(lodgeId) : other;",
      "  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;",
      "}",
    ].join("\n"))).toEqual(["UNCLASSIFIED"]);
  });
});
