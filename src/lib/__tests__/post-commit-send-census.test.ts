/**
 * EVERY NOTICE SENT AFTER A COMMIT IS OWED, OR HAS A RECORDED REASON (#5433,
 * `INV-INT-004`).
 *
 * A job that commits a change and then sends the email about it loses that
 * email for good if it stops between the two: a re-run finds the change made
 * and has nothing left to do. The owed-notice mechanism (`src/lib/owed-notice/`)
 * closes that gap: the change records the notice in its own transaction and a
 * later run sends what the first attempt never did. This census finds every
 * send that follows a commit in the scoped files (the reader and its exact
 * rules are in `support/post-commit-send-scan.ts`) and requires each one to be
 * either
 *
 * - routed through the mechanism: a deliverer call (`deliverOwedNotice`, or a
 *   kind's wrapper such as `deliverBumpNotices`) is not a send, so a converted
 *   site drops out of the scan; or
 * - listed in `POST_COMMIT_SEND_REASONS` with its call count, the commit each
 *   call is about (`after`: one name for every call, or one per call in source
 *   order, each of which must still come before its call) and a reason: the
 *   later pull request of #5433 that converts it, why it needs no marker, the
 *   recovery it already has, or "to trace under #5433" for an imported helper
 *   that commits and sends inside itself which the plan never traced.
 *
 * A new site fails until it is converted or listed; a listed site that is gone
 * (or converted) fails until its entry is removed; a changed call count, or a
 * named commit that no longer comes before the send, fails until the entry is
 * re-read.
 *
 * Blind spots, stated as `INV-SSOT-004` asks:
 * - Only the scoped files are read (`POST_COMMIT_SEND_SCOPE`): the paths #5433's
 *   plan traced, the confirm-payment route among them (the plan's ST path from
 *   the browser, converted with the webhook in PR 3). A transaction-then-send
 *   elsewhere is not found; among what is left out is every route an officer
 *   starts by clicking a button. The three card doors converted outside the
 *   scope (the create-payment-intent and payment-link recoveries and the
 *   charge-saved-method route, #5433's card recovery doors) are pinned by the
 *   per-door test below, not scanned: their other sends after a commit were
 *   never traced by the plan, so the scope was not widened to them.
 * - A sender is found by NAME (`send`, `alert` or `notify` and a capital
 *   letter), as a unit of the same module that contains one, or as an imported
 *   helper `SENDS_THROUGH` names. Any other imported helper that sends under
 *   another name (`triggerWaitlistProcessing`'s pass, say) is not a send here.
 * - A commit is found by its opener (`TRANSACTION_OPENERS`, shared with the
 *   lock(1) census, plus `runSavedCardClaimRelease`), a unit of the same module
 *   that contains one, or a named import whose own module's unit does, ONE
 *   import level deep: a default or namespace import, a re-export, or a helper
 *   that commits only through a further import is not followed.
 * - An imported helper outside the scope that commits and sends inside itself
 *   is a site by derivation; one whose commit is single statements (no
 *   transaction) only when `COMMITS_THEN_SENDS` names it. Such a site's `after`
 *   is `OWN_COMMIT`: its commit is inside the helper, so the per-call check
 *   cannot pin it to anything else. What pins it is the derivation itself: the
 *   site, and so its entry, goes the moment the helper stops committing or
 *   sending, and its entry then fails as stale.
 * - Order is source order within a unit, not control flow: a send on a branch
 *   that returned before the commit, or in another `switch` case, is counted
 *   (and listed here as a false positive), and a loop that sends then commits
 *   on its next pass is not.
 *
 * `pnpm run test:related` cannot select this file (it imports none of the
 * scanned modules); run it by name with `pnpm run test:named`.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { relativeSource, sourceFiles } from "@/lib/__tests__/support/booking-guest-night-writer-scan";
import {
  COMMITS_THEN_SENDS,
  OWN_COMMIT,
  COMMITTING_CALLS,
  importedRoles,
  moduleUnitRoles,
  POST_COMMIT_SEND_SCOPE,
  scanPostCommitSends,
  SENDS_THROUGH,
  type PostCommitSite,
} from "@/lib/__tests__/support/post-commit-send-scan";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * One listed site: how many calls, the commit each call is about (one name for
 * every call, or one per call in source order), and why it is not converted here.
 */
type Entry = { calls: number; after: readonly string[]; reason: string };

const RECURRING_REMINDER =
  "Recurring officer reminder, left uncovered by decision (#5433, settled by the lane; PR 4 converted the rest of the job and left these): the booking stays PENDING with its hold extended, so the next due reminder goes out anyway.";
const SAVED_CARD_RETRY =
  "Not a notice a committed change owes: a refused or failed saved-card charge leaves the booking PENDING (or its claim handed back), so a later run reaches it again and alerts on the refusal cadence (`shouldAlertOnSavedCardChargeRefusal`). #5433's plan traced this as not this shape.";
const MARK_PAID_ALERTS =
  "to trace under #5433: the card settle's officer alerts after it commits (payment failure, a capture kept with no recorded settler, a capacity-race refund shortfall, a refund failure; payment-reconciliation.ts). Its duplicate-capture alert is already recovered: an owed marker in the settle transaction, drained by the payments job (duplicate-capture-guard.ts, #5433 plan).";
const GROUP_KEPT =
  "Not a notice a committed change owes (ALP-1126): the transaction kept the group and wrote nothing; the once-ever claim (#3663) keeps, holds or gives back by the send's result, and a later run finds the group again while its joiners are still unpaid.";
/**
 * ALP-1447: `replayStillWanted` commits only when it retires a copy that is no
 * longer wanted, and the loop then goes on to the next row. So no send follows
 * that commit for the same email: the row sent, or alerted about, is another one.
 */
const RETIRED_NOT_SENT =
  "Not a notice a committed change owes (ALP-1447): the commit retires an email that will not be sent, and the job moves to the next row. The email sent here has its own EmailLog row, which is its record.";
const HOSTING_COVER =
  "to trace under #5433: the hosting-coverage drain's loss-of-cover email to an owner after a re-evaluation commits (adult-member-hosting-coverage-drain.ts). Its docblock says a failure leaves the queue row unprocessed for the general cron; whether a stop after the commit and before the email is covered is what to trace.";
const LATE_CAPTURE_HOLD =
  "to trace under #5433: the treasurer's held-late-capture alert after the hold's task commits (late-capture-refund-hold.ts). A still-open task re-announces on the next notice for the same capture (#3635), on no schedule.";
const CARD_REFUND_ALERTS =
  "to trace under #5433: the officers' card refund alerts after the refund rows commit (failed-later card refunds, refund cap overflow; payment-transactions.ts).";
const CARD_DOOR_CONFIRMATION =
  "#5433 PR 3, PR 4 and the card recovery doors: queueInvoiceAndDeliverPaidConfirmation, the one sequence after the commit that owes a paid confirmation (the card doors' settle, the zero-balance claim). The owed confirmation goes through deliverPaidBookingConfirmation; only its fallback, a fresh PAID that was owed a marker the booking could not key (unreachable with today's ids, #5433 PR 4), is sent unkeyed.";
const STRIPE_SWITCH =
  "False positive: another `switch` case of the one event dispatch; the earlier case's commit never runs before this handler, which the census reads as its own unit.";

/** Every post-commit send the scan finds that does not go through the owed-notice mechanism. */
const POST_COMMIT_SEND_REASONS: Readonly<Record<string, Entry>> = {
  // cron-confirm-pending.ts
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#sendAdminBookingRequestHoldExpiredEmail": {
    calls: 1,
    after: ["resolveHoldWindowUnderLock"],
    reason: `${RECURRING_REMINDER} (CP-3)`,
  },
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#sendAdminSplitSettlementUnpaidAlert": {
    calls: 2,
    after: ["resolveHoldWindowUnderLock"],
    reason: `${RECURRING_REMINDER} (B3, B4)`,
  },
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#queueInvoiceAndDeliverPaidConfirmation": {
    // The zero-balance confirmation (after its claim), then the saved-card charge's (after its settle).
    calls: 2,
    after: ["resolveHoldWindowUnderLock", "markBookingPaymentSucceeded"],
    reason: CARD_DOOR_CONFIRMATION,
  },
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#sendAdminPaymentFailureAlert": {
    calls: 3,
    after: ["resolveHoldWindowUnderLock", "runSavedCardClaimRelease", "runSavedCardClaimRelease"],
    reason: SAVED_CARD_RETRY,
  },

  // stripe-webhook-service.ts
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#queueInvoiceAndDeliverPaidConfirmation": {
    calls: 1,
    after: ["markBookingPaymentSucceeded"],
    reason: CARD_DOOR_CONFIRMATION,
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#alertPaymentAmountMismatch": {
    calls: 2,
    after: ["handleCancelledBookingPaymentSucceeded"],
    reason:
      "False positive: the commits before it (a cancelled booking's capture, the group-settlement and superseded-intent branches) are on branches that return first; a mismatch commits nothing and refuses to apply the payment.",
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#handleAdditionalModificationPaymentSucceeded": {
    calls: 1,
    after: ["applyGroupSettlementSucceeded"],
    reason:
      "False positive: the commits before it are on the group-settlement and superseded-intent branches, which return first; the handler's own sends are listed under its own unit.",
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#refundSupersededGroupSettlementIntent": {
    calls: 1,
    after: ["applyGroupSettlementSucceeded"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 7 (group settlement): refunding a superseded group settlement intent after the settlement applied, whose alert is listed under its own unit.",
  },
  "src/lib/stripe-webhook-service.ts#refundSupersededGroupSettlementIntent#alertSupersededGroupSettlementIntent": {
    calls: 3,
    after: ["reserveSupersededGroupRefund", "reserveSupersededGroupRefund", "markGroupSettlementIntentRefunded"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 7 (group settlement): the officers' alert after a superseded group settlement intent is marked refunded. The first call (#4518), that the journal refused the refund, follows a refusal that rolled back; a stop before it is redelivered, refused again and told then. The second, that the refund failed, follows an apply that settled nothing and committed nothing (ALP-1126) and at most the refund's own reservation, and rethrows so Stripe redelivers.",
  },
  "src/lib/stripe-webhook-service.ts#refundSupersededGroupSettlementIntent#finishGroupPaymentNotOwedBack": {
    calls: 2,
    after: ["applyGroupSettlementSucceeded", "reserveSupersededGroupRefund"],
    reason:
      "ALP-1126 and #4518, to be traced with #5433 PR 7 (group settlement): the same alerts as handlePaymentIntentSucceeded's below, when the payment turns out not to be owed back just before the refund: the apply is asked again, or the journal's reserve step finds the group paid by it and posts nothing.",
  },
  "src/lib/stripe-webhook-service.ts#refundSupersededGroupSettlementIntent#alertPaidGroupSettlementRefundedOnce": {
    calls: 1,
    after: ["markGroupSettlementIntentRefunded"],
    reason:
      "ALP-1126, to be traced with #5433 PR 7 (group settlement): the officers' alert that a group was marked paid with a payment as it was refunded. Stored for the sweep before it is sent, and a stop before that store is recovered by the redelivery (finishGroupPaymentNotOwedBack, below).",
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#finishGroupPaymentNotOwedBack": {
    calls: 1,
    after: ["applyGroupSettlementSucceeded"],
    reason:
      "ALP-1126 and ALP-1113, to be traced with #5433 PR 7 (group settlement): two officers' alerts. That the group is paid with a payment since refunded is not a notice a committed change owes: this is the recovery itself, for a delivery that stopped between its refund and its alert, and a failure rethrows, so Stripe redelivers. That the payment was already refunded in Stripe is sent only by the delivery that marked it, so a stop between the mark and the alert loses it, as for the superseded-intent alert above.",
  },
  "src/lib/stripe-webhook-service.ts#handleAdditionalModificationPaymentSucceeded#alertPaymentAmountMismatch": {
    calls: 1,
    after: ["releaseXeroSupplementaryInvoiceForCapturedPaymentIntent"],
    reason:
      "False positive: the commits before it are the cancelled-booking and already-captured branches, which return first; a mismatch commits nothing and refuses to apply the payment.",
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentFailed#sendAdminPaymentFailureAlert": {
    calls: 1,
    after: ["markPaymentIntentTransactionFailed"],
    reason:
      "To convert under #5433, tracked on its body (traced in its third pull request): a stop before the event's lease completes replays the handler (a redelivery or a lease takeover), and the handler alerts on every run, not only on the transition to FAILED, so that window is recovered. Left open: the alert is not awaited, so a stop after the handler returns and before the provider call loses it.",
  },
  "src/lib/stripe-webhook-service.ts#handleChargeRefunded#notifyXeroSyncError": {
    calls: 1,
    after: ["syncRefundsFromStripeCharge"],
    reason:
      "To convert under #5433, tracked on its body (traced in its third pull request): sent only when queueing the refund's credit note fails after the refund sync committed (deduped to one an hour by notifyXeroSyncError), and not awaited. A replay after a stop finds no refund newly recorded, so it neither queues the credit note nor alerts; the credit note's own recovery is the larger question and is outside the email paths.",
  },
  "src/lib/stripe-webhook-service.ts#handleChargeRefunded#sendDashboardRefundMatchedAlerts": {
    calls: 1,
    after: ["settleListedDashboardRefunds"],
    reason:
      "Already recovered: the match's own transaction stores the alert as owed (oweDashboardRefundMatchedAlerts, #5535, INV-INT-042), and it stays owed until an officer has it, or the match no longer stands. A stop after the commit, or a send that fails, leaves it to the payments cron's sweep.",
  },
  "src/lib/stripe-webhook-service.ts#handleChargeRefunded#alertLateWholeCardRefunds": {
    calls: 1,
    after: ["syncRefundsFromStripeCharge"],
    reason:
      "Already recovered (ALP-1203, INV-INT-042): the replayable warning stores an owed alert before sending, and the payments sweep retries a failed send. A stop before it is stored leaves the webhook lease unfinished; redelivery rechecks the paid pieces even with no new refund delta. If neither storage nor sending succeeds, throwIfUnstored also releases the lease for redelivery.",
  },
  "src/lib/stripe-webhook-service.ts#processStripeWebhookEvent#handlePaymentIntentFailed": {
    calls: 1,
    after: ["handlePaymentIntentSucceeded"],
    reason: STRIPE_SWITCH,
  },
  "src/lib/stripe-webhook-service.ts#processStripeWebhookEvent#handleSetupIntentFailed": {
    calls: 1,
    after: ["handlePaymentIntentSucceeded"],
    reason: STRIPE_SWITCH,
  },
  "src/lib/stripe-webhook-service.ts#processStripeWebhookEvent#handleChargeRefunded": {
    calls: 1,
    after: ["handlePaymentIntentSucceeded"],
    reason: STRIPE_SWITCH,
  },

  // xero-inbound/
  "src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice#sendBookingConfirmedEmail": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 5 (XP): the bank-transfer booking confirmation, which a replayed event never sends again.",
  },
  "src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice#sendBookingCancelledEmail": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 5 (XA): the member's cancellation-with-credit email for a booking already cancelled. The lodge-full cancel's (XC) is owed since ALP-1376.",
  },
  "src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice#sendAdminPaymentFailureAlert": {
    calls: 6,
    after: ["$transaction"],
    reason: "#5433 PR 5 (XC, XA, and the arms it traces): the officers' alerts on the Xero paid-invoice arms.",
  },
  "src/lib/xero-inbound/invoice-paid-effects.ts#syncGroupSettlementForPaidInvoice#alertGroupSettlementInvoice": {
    calls: 1,
    after: ["applyGroupSettlementSucceededFromInvoice"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 7 (group settlement): the officers' group settlement invoice alert after a paid invoice settles the group.",
  },
  "src/lib/xero-inbound/invoice.ts#runIncrementalInvoiceReconciliation#alertUnrecountedInvoices": {
    calls: 1,
    after: ["reconcileXeroInvoice"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 5 (Xero inbound): the alert about invoices the incremental reconciliation could not recount, after reconciling the others.",
  },
  "src/lib/xero-inbound/credit-note-repairs.ts#repairAccountCreditAllocationBusinessState#tellOfRefusedAllocationChange": {
    calls: 1,
    after: ["$transaction"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 5 (Xero inbound). The refused allocation change (#3792) is not posted, and is told straight after its own booking's commit, before the note's next booking can fail. A stop between that commit and the send loses the alert and its audit row: a later sync finds nothing changed (ALP-1294, INV-PAY-194; the lane's accepted limit, 31 Dec 2026).",
  },
  "src/lib/xero-inbound/credit-note-repairs.ts#repairRefundedPaymentBusinessState#sendLastDecisionFloorAlerts": {
    calls: 1,
    after: ["repairRefundedPaymentsDeciding"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 5 (Xero inbound). #5714 (INV-ADDPAY-021): the floor alerts of a whole recount (its retry, and the #5466 D2 spill passes, the sixth review's anchor spills included), each payment's last decision's, sent once after its claims commit, each payment reported first (onRecount) so the sync alerts it once. A lost one waits for that payment's next recount, which decides and alerts again.",
  },
  "src/lib/xero-inbound/retire-unlisted-credit-note-allocations.ts#writeCurrentCreditNoteAllocations#holdOrSendFloorAlerts": {
    calls: 1,
    after: ["writeNoteAllocations"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 5 (Xero inbound): the bank-transfer floor alerts after the reading's allocation write commits (#4449, #5685).",
  },
  "src/lib/xero-inbound/retire-unlisted-credit-note-allocations.ts#retireUnlistedCreditNoteAllocations#holdOrSendFloorAlerts": {
    calls: 1,
    after: ["writeNoteAllocations"],
    reason:
      "Outside the paths #5433's plan traced; to be traced with #5433 PR 5 (Xero inbound): the bank-transfer floor alerts after the allocation removal commits (#4449, #5685).",
  },
  "src/lib/xero-inbound/settle-from-cash-notice.ts#raiseCashSettlementAlert#sendAdminBankTransferSettlementFigureAlert": {
    calls: 1,
    after: ["recheckUncountedNoteExcess"],
    reason:
      "Already recovered: the alert has a marker of its own (#3979, #5561, INV-PAY-125, INV-PAY-180). The commit it follows is the sender's recheck, which either closes that marker, and then nothing is sent, or writes nothing. For both callers (the settle's delivery and the inbound cron's sweep) the marker committed earlier, with the change it is about, and is stamped sent only after the send; a stop in between leaves it unsent, and the sweep (retryCashSettlementAlerts) sends it on a later run.",
  },
  "src/lib/xero-inbound/event-processing.ts#processStoredXeroInboundEvents#completeXeroSyncOperation": {
    calls: 1,
    after: [OWN_COMMIT],
    reason:
      "Not a notice a committed change owes here: completeXeroSyncOperation alerts only for a row that ends PARTIAL, and this row, the read of an inbound event, ends SUCCEEDED and never sends a write. Where a row does end PARTIAL on a write Xero never answered (ALP-1198, INV-INT-058), the alert is stored as owed for the payments cron's sweep (sendReplayableAdminAlertOnceEver, INV-INT-042).",
  },

  // internet-banking-payment-cron.ts
  "src/lib/internet-banking-payment-cron.ts#releaseExpiredInternetBankingHolds#sendBookingCancelledEmail": {
    calls: 1,
    after: ["releaseOneHold"],
    reason: "#5433 PR 6 (IB): the member's cancellation email when an Internet Banking hold expires.",
  },
  "src/lib/internet-banking-payment-cron.ts#releaseExpiredInternetBankingHolds#alertExpiredHold": {
    calls: 2,
    after: ["releaseOneHold"],
    reason:
      "#5433 PR 6 (IB) moves the released-unreadable alert into the release transaction. The other call (a part payment recorded before the lock) follows a release that skipped: nothing committed, and the hold stays a candidate the next run decides again.",
  },
  "src/lib/internet-banking-payment-cron.ts#releaseExpiredInternetBankingHolds#alertStartedStayHoldOnce": {
    calls: 1,
    after: ["releaseOneHold"],
    reason:
      "Not a notice a committed change owes: the release skipped a started stay and committed nothing; the once-ever claim keeps, holds or gives back by the send's result (#3663), and the hold is selected again on a later run.",
  },

  // cron-group-settlement-reaper.ts, group-settlement-release.ts, group-settlement.ts, group-late-joiner.ts
  "src/lib/cron-group-settlement-reaper.ts#reapAndResume#finishReap": {
    calls: 1,
    after: ["releaseSettlementChildren"],
    reason: "#5433 PR 7 (RP-1): the organiser's and joiners' emails after a stale settlement is reaped.",
  },
  "src/lib/cron-group-settlement-reaper.ts#releaseClaimsWithNoSettlement#finishReap": {
    calls: 1,
    after: ["releaseClaimWithNoSettlement"],
    reason: "#5433 PR 7 (RP-1), ALP-1126: the same emails after beds claimed with no settlement recorded are released.",
  },
  "src/lib/cron-group-settlement-reaper.ts#reapAndResume#releaseClaimsWithNoSettlement": {
    calls: 1,
    after: ["releaseSettlementChildren"],
    reason:
      "Wrapper: the sends are releaseClaimsWithNoSettlement's own (listed under it, ALP-1126); the commit before it is the settlement phase's, whose emails are listed under finishReap.",
  },
  "src/lib/cron-group-settlement-reaper.ts#reapAndResume#keepAfterCheckIn": { calls: 1, after: ["releaseSettlementChildren"], reason: GROUP_KEPT },
  "src/lib/cron-group-settlement-reaper.ts#releaseClaimsWithNoSettlement#keepAfterCheckIn": { calls: 1, after: ["releaseClaimWithNoSettlement"], reason: GROUP_KEPT },
  "src/lib/cron-group-settlement-reaper.ts#expireReapedChildren#keepAfterCheckIn": { calls: 1, after: ["cancelReapedChildren"], reason: GROUP_KEPT },
  "src/lib/cron-group-settlement-reaper.ts#finishReap#sendGroupSettlementExpiredEmail": {
    calls: 1,
    after: ["settleHostingCoverageAfterCommit"],
    reason:
      "#5433 PR 7 (RP-1): the organiser's email. Its real commit is the release in the caller (listed); inside finishReap the census sees the hosting pass before it.",
  },
  "src/lib/cron-group-settlement-reaper.ts#finishReap#sendGroupJoinReleasedEmail": {
    calls: 1,
    after: ["settleHostingCoverageAfterCommit"],
    reason:
      "#5433 PR 7 (RP-1): the joiners' emails. Their real commit is the release in the caller (listed); inside finishReap the census sees the hosting pass before them.",
  },
  "src/lib/cron-group-settlement-reaper.ts#reapAndResume#expireReapedChildren": {
    calls: 1,
    after: ["releaseSettlementChildren"],
    reason: "#5433 PR 7 (RP-2): the joiners' cancellation emails, sent from finishExpiry inside expireReapedChildren.",
  },
  "src/lib/cron-group-settlement-reaper.ts#expireReapedChildren#finishExpiry": {
    calls: 1,
    after: ["cancelReapedChildren"],
    reason: "#5433 PR 7 (RP-2): the joiners' cancellation emails after the expiry commits.",
  },
  "src/lib/cron-group-settlement-reaper.ts#reapStaleGroupSettlements#reapAndResume": {
    calls: 1,
    after: ["resendUnsentGroupOrganiserHandBackAlerts"],
    reason:
      "Wrapper: the sends are reapAndResume's own (RP-1, RP-2, listed under it); the commit before it is the hand-back alert resend, which already has its own recovery (swept by task, #5433 plan).",
  },
  "src/lib/group-settlement.ts#settleConfirmedChildrenAndNotify#sendGroupSettlementReceiptEmail": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 7 (B1): the organiser's receipt after a group settlement is paid.",
  },
  "src/lib/group-settlement.ts#settleConfirmedChildrenAndNotify#sendGroupJoinSettledEmail": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 7 (B1): the joiners' settled emails after a group settlement is paid.",
  },
  "src/lib/group-settlement.ts#settleConfirmedChildrenAndNotify#notifyJoinersReleasedToMemberPays": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 7 (B1): the joiner's pay-for-your-own-place email, recovered like the others (owner decision D3).",
  },
  "src/lib/group-settlement.ts#settleConfirmedChildrenAndNotify#alertStartedStayJoinersOnce": {
    calls: 1,
    after: ["$transaction"],
    reason:
      "Already recovered: the treasurer's mid-stay alert is a once-ever claim that the group reaper re-drives from the payer-switch events (alertStartedStayPayerSwitches, #3672).",
  },
  "src/lib/group-settlement.ts#createGroupSettlementIntent#reconcileCapturedSettlementIntent": {
    calls: 1,
    after: ["createGroupSettlementInvoice"],
    reason:
      "#5433 PR 7 (B1): reconcileCapturedSettlementIntent calls applyGroupSettlementSucceeded, which commits the settlement and sends from settleConfirmedChildrenAndNotify (listed). This is the card path's call, on an intent that has already succeeded; no commit of its own comes before it. It is counted after the Internet Banking branch's reconcile and invoice transaction, which return first.",
  },
  "src/lib/group-settlement.ts#applyGroupSettlementSucceeded#settleConfirmedChildrenAndNotify": {
    calls: 1,
    after: ["markGroupSettlementIntentRefunded"],
    reason:
      "False positive (ALP-1113): the commit before it marks a capture Stripe shows refunded in full, on a branch that returns first and sends nothing. The settle's own sends are listed under settleConfirmedChildrenAndNotify.",
  },
  "src/lib/group-late-joiner.ts#releaseJoinersLeftBehindPaidSettlements#notifyJoinersReleasedToMemberPays": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 7 (B2): the joiners left behind a paid settlement, told to pay for their own place (owner decision D3).",
  },
  "src/lib/group-late-joiner.ts#releaseJoinersLeftBehindPaidSettlements#alertStartedStayPayerSwitches": {
    calls: 1,
    after: ["$transaction"],
    reason:
      "Already recovered: this is the re-drive itself, a once-ever claim per group read from the payer-switch events on every reaper run (#3672).",
  },

  // cron-age-up.ts, cron-policy-exception-hold-reaper.ts, cron-member-guest-consent-expiry.ts
  "src/lib/cron-age-up.ts#checkAgeUpMembers#sendAgeUpInvitationEmail": {
    calls: 1,
    after: ["$transaction"],
    reason: "#5433 PR 8 (B5): the age-up invitation, replaced with a fresh one when lost (owner decision D4).",
  },
  "src/lib/cron-policy-exception-hold-reaper.ts#reapExpiredPolicyExceptionHolds#notifyMemberOfExpiry": {
    calls: 1,
    after: ["resolvePolicyExceptionRequestTerminal"],
    reason: "#5433 PR 8 (B6): the member's notice after a policy-exception hold expires; a re-run never reaches it (version compare-and-set).",
  },
  "src/lib/cron-member-guest-consent-expiry.ts#runMemberGuestConsentExpiryCron#finaliseMemberGuestConsentTransition": {
    calls: 1,
    after: ["expireMemberGuestConsent"],
    reason: "#5433 PR 8 (B7): the consent outcome email the finalisation sends after the expiry commits.",
  },
  // Imported helpers outside the scope that commit and send inside themselves (#5433 review, finding 4).
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#markBookingPaymentSucceeded": {
    calls: 1,
    after: [OWN_COMMIT],
    reason: MARK_PAID_ALERTS,
  },
  "src/lib/stripe-webhook-service.ts#handlePaymentIntentSucceeded#markBookingPaymentSucceeded": {
    calls: 1,
    after: [OWN_COMMIT],
    reason: MARK_PAID_ALERTS,
  },
  "src/app/api/bookings/[id]/confirm-payment/route.ts#POST#queueInvoiceAndDeliverPaidConfirmation": {
    calls: 1,
    after: ["markBookingPaymentSucceeded"],
    reason: CARD_DOOR_CONFIRMATION,
  },
  "src/app/api/bookings/[id]/confirm-payment/route.ts#POST#markBookingPaymentSucceeded": {
    calls: 1,
    after: [OWN_COMMIT],
    reason: MARK_PAID_ALERTS,
  },
  "src/lib/cron-confirm-pending.ts#confirmPendingBookings#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/cron-group-settlement-reaper.ts#finishReap#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/group-settlement-release.ts#releaseFailedSettleClaim#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/group-settlement.ts#createGroupSettlementIntent#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/group-settlement.ts#createGroupSettlementInvoice#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/group-settlement.ts#settleConfirmedChildrenAndNotify#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/internet-banking-payment-cron.ts#releaseExpiredInternetBankingHolds#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/waitlist.ts#confirmWaitlistOffer#alertAdminsOfWaitlistAcceptToReview": {
    calls: 1,
    after: ["$transaction"],
    reason:
      "Already recovered (ALP-1269): the committed booking waits in the Approvals queue and its count until an officer decides it, as a direct booking that needs review does. The email is a nudge, best effort like that booking's own (`alertAdminsOfNewBooking`).",
  },
  "src/lib/waitlist.ts#confirmWaitlistOffer#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice#settleHostingCoverageAfterCommit": { calls: 1, after: [OWN_COMMIT], reason: HOSTING_COVER },
  "src/lib/cron-email-retry.ts#retryFailedEmails#sendMail": { calls: 1, after: ["replayStillWanted"], reason: RETIRED_NOT_SENT },
  "src/lib/cron-email-retry.ts#retryFailedEmails#recordReplayFailure": { calls: 1, after: ["replayStillWanted"], reason: RETIRED_NOT_SENT },
  "src/lib/cron-group-settlement-reaper.ts#reapStaleGroupSettlements#resendUnsentGroupOrganiserHandBackAlerts": {
    calls: 1,
    after: [OWN_COMMIT],
    reason:
      "Already recovered: this is the sweep of unsent hand-back alerts itself; the alert record lives on the hand-back task and is swept by task (group-organiser-hand-back.ts; #5433 plan, the group hand-back alert, covered).",
  },
  "src/lib/cron-group-settlement-reaper.ts#resumeInterruptedOrganiserCancels#settleGroupBookingOnOrganiserCancel": {
    calls: 1,
    after: [OWN_COMMIT],
    reason:
      "to trace under #5433: the joiners' cancellation emails after an organiser's cancel settles the group (group-cancel.ts), resumed here by the reaper; its hand-back alert is already swept by task.",
  },
  "src/lib/stripe-webhook-service.ts#handleAdditionalModificationPaymentSucceeded#releaseXeroSupplementaryInvoiceForCapturedPaymentIntent": {
    calls: 2,
    after: [OWN_COMMIT],
    reason:
      "to trace under #5433: the officers' alerts after a captured payment releases its Xero supplementary invoice (invoice not issued on capture, Xero sync error, taken-back invoices paid again; xero-supplementary-invoice-late-capture.ts).",
  },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingPaymentSucceeded#holdLateCaptureForTreasurerIfRequired": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingPaymentSucceeded#holdLateCaptureReservationRefused": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingPaymentSucceeded#holdLateCaptureDisputeRefused": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingPaymentSucceeded#holdLateCaptureOwedToAnotherRefund": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingPaymentSucceeded#holdLateCaptureRefusedByStripe": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingAdditionalPaymentSucceeded#holdLateCaptureForTreasurerIfRequired": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingAdditionalPaymentSucceeded#holdLateCaptureReservationRefused": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingAdditionalPaymentSucceeded#holdLateCaptureDisputeRefused": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingAdditionalPaymentSucceeded#holdLateCaptureOwedToAnotherRefund": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleCancelledBookingAdditionalPaymentSucceeded#holdLateCaptureRefusedByStripe": { calls: 1, after: [OWN_COMMIT], reason: LATE_CAPTURE_HOLD },
  "src/lib/stripe-webhook-service.ts#handleChargeRefunded#syncRefundsFromStripeCharge": {
    calls: 1,
    after: [OWN_COMMIT],
    reason: CARD_REFUND_ALERTS,
  },
  "src/lib/stripe-webhook-service.ts#processStripeWebhookEvent#recordStripeDispute": {
    calls: 1,
    after: [OWN_COMMIT],
    reason:
      "Already recovered: each dispute alert is a once-ever claim whose sent stamp is kept on the StripeDispute row, so a webhook that stops before answering is redelivered by Stripe and the redelivery sends what the row shows unsent (stripe-dispute.ts docblock, INV-INT-032).",
  },
};

/** A repository file's code, or null when there is none. */
function readRepoFile(rel: string): string | null {
  return existsSync(rel) ? readFileSync(rel, "utf8") : null;
}

/** Every site in the scoped files of the tree. */
function scanTree(): Map<string, PostCommitSite> {
  const sites = new Map<string, PostCommitSite>();
  for (const file of sourceFiles()) {
    const rel = relativeSource(file);
    if (!POST_COMMIT_SEND_SCOPE.some((pattern) => pattern.test(rel))) continue;
    const code = readFileSync(file, "utf8");
    const imported = importedRoles(rel, code, readRepoFile);
    // A cheap first pass: a module whose code names no committing call, local
    // or imported, has no site. Comments are stripped first, so a comment
    // naming one costs a parse and nothing more (the syntax tree decides).
    const stripped = stripComments(code);
    const committingNames = [
      ...COMMITTING_CALLS,
      ...Object.keys(COMMITS_THEN_SENDS),
      ...[...imported].filter(([, role]) => role.commits).map(([name]) => name),
    ];
    if (!committingNames.some((name) => stripped.includes(name))) continue;
    for (const [key, site] of scanPostCommitSends(rel, code, imported)) sites.set(key, site);
  }
  return sites;
}

/**
 * Each call comes after the commit its entry names for it: one name for every
 * call, or one per call in source order (so two calls of one sender after
 * different commits are each pinned to their own).
 */
function callsFollowTheirCommits(site: PostCommitSite, entry: Entry): boolean {
  if (entry.after.length !== 1 && entry.after.length !== site.calls) return false;
  return site.afterEach.every((names, i) => names.has(entry.after.length === 1 ? entry.after[0]! : entry.after[i]!));
}

/** What the census compares: sites with no entry, entries with no site, moved counts, and named commits no longer before the send. */
function compare(sites: ReadonlyMap<string, PostCommitSite>, reasons: Readonly<Record<string, Entry>>) {
  return {
    missing: [...sites.keys()].filter((key) => !Object.hasOwn(reasons, key)).sort(),
    stale: Object.keys(reasons).filter((key) => !sites.has(key)).sort(),
    miscounted: Object.entries(reasons)
      .filter(([key, entry]) => sites.has(key) && sites.get(key)!.calls !== entry.calls)
      .map(([key, entry]) => `${key}: listed ${entry.calls}, found ${sites.get(key)!.calls}`),
    commitMoved: Object.entries(reasons)
      .filter(([key]) => sites.has(key))
      .filter(([key, entry]) => !callsFollowTheirCommits(sites.get(key)!, entry))
      .map(([key, entry]) => `${key}: listed after ${entry.after.join(", ")}, found ${sites.get(key)!.afterEach.map((names, i) => `call ${i + 1} after ${[...names].join(", ")}`).join("; ")}`),
  };
}

describe("#5433: every notice sent after a commit is owed, or has a recorded reason (INV-INT-004)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const sites = scanTree();
  const result = compare(sites, POST_COMMIT_SEND_REASONS);

  it("finds no unlisted post-commit send in the scoped files", () => {
    expect(
      result.missing,
      "A send after a commit: record the notice as owed in the transaction and deliver it through the owed-notice mechanism (src/lib/owed-notice/), or add an entry to POST_COMMIT_SEND_REASONS with the commit it follows and the reason it needs no marker",
    ).toEqual([]);
  });

  it("has no stale entry", () => {
    expect(result.stale, "This site is gone or now goes through the owed-notice mechanism: remove its entry").toEqual([]);
  });

  it("pins each listed site's call count", () => {
    expect(result.miscounted, "A listed site gained or lost a send call: re-read it, then update its entry").toEqual([]);
  });

  it("still finds each listed site after the commit its entry names", () => {
    expect(result.commitMoved, "The commit an entry is about no longer comes before the send: re-read the site, then update its entry").toEqual([]);
  });

  it("gives every entry a reason that names a later pull request of #5433, where its body tracks it, a recovery, or why it is not owed", () => {
    for (const [key, entry] of Object.entries(POST_COMMIT_SEND_REASONS)) {
      expect(entry.reason, key).toMatch(/#5433 PR \d|#5433, a path the plan missed|to trace under #5433|To convert under #5433, tracked on its body|Already recovered|Not a notice a committed change owes|False positive|Wrapper|Recurring officer reminder/);
    }
  });

  it("names only helpers whose own module writes and sends (COMMITS_THEN_SENDS) or sends (SENDS_THROUGH)", () => {
    for (const [name, { module }] of Object.entries(COMMITS_THEN_SENDS)) {
      // It sends by this reader's rules, and its module writes: a helper may
      // commit by single-statement writes with no transaction (the card clear).
      const code = readRepoFile(module) ?? "";
      expect(moduleUnitRoles(module, code).get(name)?.sends, `${name} in ${module} sends`).toBe(true);
      expect(stripComments(code), `${module} writes`).toMatch(/\.(?:updateMany|update|create|createMany|upsert|deleteMany|delete)\(|\$transaction/);
    }
    for (const [name, { module }] of Object.entries(SENDS_THROUGH)) {
      expect(moduleUnitRoles(module, readRepoFile(module) ?? "").get(name)?.sends, `${name} in ${module}`).toBe(true);
    }
  });

  // #5433 PR 3 (ST, CP-2) and the card recovery doors: the converted card
  // confirmation. A send put back after the settle is a site with no entry in the
  // scoped files (the test above); this pins the other half for every card door,
  // scoped or not: each asks the settle for the marker, hands THAT settle's result
  // (the variable its one settle call assigns) to the one after-commit sequence,
  // once, after the settle, and sends no confirmation of its own after the settle
  // (fix round 1, item 2: a door outside the scan could otherwise add an unkeyed
  // `sendBookingConfirmedEmail` and send the member two).
  const CARD_DOORS = [
    "src/lib/stripe-webhook-service.ts",
    "src/app/api/bookings/[id]/confirm-payment/route.ts",
    "src/lib/cron-confirm-pending.ts",
    "src/app/api/payments/create-payment-intent/route.ts",
    "src/lib/payment-link-intent.ts",
    "src/app/api/payments/charge-saved-method/route.ts",
  ];
  /** The zero-balance claim's hand-over: the marker it wrote, or null, for a fresh PAID it always owed. */
  const ZERO_BALANCE_HAND_OVER = 'queueInvoiceAndDeliverPaidConfirmation({ outcome: "paid", paidConfirmation: resolution.paidConfirmation }';
  /** The one door file that also hands the sequence a zero-balance claim's marker. */
  const ZERO_BALANCE_DOOR = "src/lib/cron-confirm-pending.ts";
  /**
   * The rule the per-door test applies, on a file's code with comments
   * stripped: the reasons it breaks, or none. It reads text from the settle
   * onwards, so it does not see a send moved into a helper defined above the
   * settle and called after it, or one behind an imported wrapper of another
   * name; the scan above covers the files in its scope for that.
   */
  function cardDoorBreaks(code: string, zeroBalanceDoor = false): string[] {
    const breaks: string[] = [];
    const settles = [...code.matchAll(/(?:const |let )?(\w+) = await markBookingPaymentSucceeded\(/g)];
    if (settles.length !== 1) return [`expected one settle assigned to a variable, found ${settles.length}`];
    if (code.match(/markBookingPaymentSucceeded\(/g)!.length !== 1) breaks.push("more than one settle call");
    const settled = settles[0]![1]!;
    const settleAt = settles[0]!.index!;
    if (code.match(/owesPaidConfirmation: true/g)?.length !== 1) breaks.push("not exactly one owesPaidConfirmation: true");
    const count = (needle: string) => code.split(needle).length - 1;
    const handOver = `queueInvoiceAndDeliverPaidConfirmation(${settled},`;
    if (count(handOver) !== 1) breaks.push(`not exactly one ${handOver}`);
    if (code.indexOf(handOver) < settleAt) breaks.push("the sequence runs before the settle");
    // Every other call of the sequence is the zero-balance claim's, in the confirm-pending job only.
    if (count("queueInvoiceAndDeliverPaidConfirmation(") !== count(handOver) + (zeroBalanceDoor ? count(ZERO_BALANCE_HAND_OVER) : 0)) {
      breaks.push("the sequence is handed something other than the settle's result");
    }
    const after = code.slice(settleAt);
    for (const send of ["sendBookingConfirmedEmail(", "sendPaidBookingConfirm", "deliverPaidBookingConfirmation(", "sendUnrecordedPaidBookingConfirmation("]) {
      if (after.includes(send)) breaks.push(`${send} after the settle`);
    }
    return breaks;
  }

  it.each(CARD_DOORS)("%s owes the paid confirmation in the settle and delivers it through its owed notice", (rel) => {
    expect(cardDoorBreaks(stripComments(readRepoFile(rel) ?? ""), rel === ZERO_BALANCE_DOOR)).toEqual([]);
  });

  // Fix round 1, item 1: the zero-balance confirmation goes through the same
  // sequence with the marker its claim wrote, and the job has no copy of it.
  it("the confirm-pending job's zero-balance confirmation goes through the same sequence", () => {
    const code = stripComments(readRepoFile("src/lib/cron-confirm-pending.ts") ?? "");
    expect(code.split(ZERO_BALANCE_HAND_OVER).length - 1).toBe(1);
    expect(code).not.toMatch(/deliverPaidBookingConfirmation\(|sendUnrecordedPaidBookingConfirmation\(/);
  });

  it("the per-door rule catches a second confirmation after the settle, a different result handed over, and a missing flag", () => {
    const door = `const reconciliation = await markBookingPaymentSucceeded({ owesPaidConfirmation: true });\nawait queueInvoiceAndDeliverPaidConfirmation(reconciliation, {});`;
    expect(cardDoorBreaks(door)).toEqual([]);
    expect(cardDoorBreaks(`${door}\nsendBookingConfirmedEmail(x);`)).toContain("sendBookingConfirmedEmail( after the settle");
    expect(cardDoorBreaks(`sendBookingConfirmedEmail(x);\n${door}`)).toEqual([]);
    expect(cardDoorBreaks(door.replace("(reconciliation,", "(other,"))).toContain("not exactly one queueInvoiceAndDeliverPaidConfirmation(reconciliation,");
    expect(cardDoorBreaks(door.replace("owesPaidConfirmation: true", "x: 1"))).toContain("not exactly one owesPaidConfirmation: true");
    expect(cardDoorBreaks(`${door}\nawait queueInvoiceAndDeliverPaidConfirmation({ outcome: "paid" }, {});`)).toContain("the sequence is handed something other than the settle's result");
    // The zero-balance hand-over is allowed in the confirm-pending job and nowhere else.
    const withZeroBalance = `${door}\nawait ${ZERO_BALANCE_HAND_OVER}, {});`;
    expect(cardDoorBreaks(withZeroBalance, true)).toEqual([]);
    expect(cardDoorBreaks(withZeroBalance)).toContain("the sequence is handed something other than the settle's result");
    const [settleLine, handOverLine] = door.split("\n") as [string, string];
    expect(cardDoorBreaks(`${handOverLine}\n${settleLine}`)).toContain("the sequence runs before the settle");
    expect(cardDoorBreaks(`${door}\nawait markBookingPaymentSucceeded({});`)).toContain("more than one settle call");
  });

  // The mutation probes, kept: each edit the census must catch, applied to a copy.
  it("fails on a new site, a cron that commits through an imported helper, a deleted entry and a stale entry", () => {
    const fixture = scanPostCommitSends(
      "src/lib/cron-fixture.ts",
      `export async function run() { await prisma.$transaction(async (tx) => {}); await sendFixtureEmail(); }`,
    );
    expect(compare(new Map([...sites, ...fixture]), POST_COMMIT_SEND_REASONS).missing).toContain(
      "src/lib/cron-fixture.ts#run#sendFixtureEmail",
    );

    const helperModule = `export async function closeTheHold() { return prisma.$transaction(async () => {}); }`;
    const cron = `import { closeTheHold } from "@/lib/hold-fixture";\nexport async function reap() { await closeTheHold(); await notifyTheMember(); }`;
    const imported = importedRoles("src/lib/cron-imported-fixture.ts", cron, (rel) => (rel === "src/lib/hold-fixture.ts" ? helperModule : null));
    expect(compare(new Map([...sites, ...scanPostCommitSends("src/lib/cron-imported-fixture.ts", cron, imported)]), POST_COMMIT_SEND_REASONS).missing).toContain(
      "src/lib/cron-imported-fixture.ts#reap#notifyTheMember",
    );

    const [firstKey] = Object.keys(POST_COMMIT_SEND_REASONS);
    const withoutFirst = Object.fromEntries(Object.entries(POST_COMMIT_SEND_REASONS).filter(([key]) => key !== firstKey));
    expect(compare(sites, withoutFirst).missing).toContain(firstKey);

    const withStale = { ...POST_COMMIT_SEND_REASONS, "src/lib/cron-fixture.ts#run#sendGone": { calls: 1, after: ["$transaction"], reason: "#5433 PR 9" } };
    expect(compare(sites, withStale).stale).toContain("src/lib/cron-fixture.ts#run#sendGone");
  });
});

describe("the post-commit send reader", () => {
  const scan = (code: string, imported = new Map<string, { commits: boolean; sends: boolean; inScope?: boolean }>()) =>
    [...scanPostCommitSends("src/lib/cron-x.ts", code, imported)].map(
      ([key, site]) => `${key.split("#").slice(1).join("#")}x${site.calls} after ${site.afterEach.map((names) => [...names].join(",")).join(" | ")}`,
    );

  it("counts a send after a commit, and not one before it or inside its callback", () => {
    expect(
      scan(`
        async function run() {
          await sendBefore();
          await prisma.$transaction(async (tx) => { await sendInside(); });
          await sendAfter();
          await alertAfter();
          await notifyAfter();
          await sendAfter();
        }`),
    ).toEqual(["run#sendAfterx2 after $transaction | $transaction", "run#alertAfterx1 after $transaction", "run#notifyAfterx1 after $transaction"]);
  });

  it("follows a module helper that opens a transaction, and a module helper that sends", () => {
    expect(
      scan(`
        async function commit() { return withOptionalTransaction(null, async () => {}); }
        const finish = async () => { await sendDone(); };
        export async function run() { await commit(); await finish(); }`),
    ).toEqual(["run#finishx1 after commit"]);
  });

  it("reads an imported helper's commit from its own module, one level deep, and ignores a type-only import", () => {
    const helper = `export async function settle() { return prisma.$transaction(async () => {}); }\nexport async function plain() { return 1; }`;
    const code = `import { settle, plain } from "./settle-fixture";\nimport type { settle as typeOnly } from "./other";\nexport async function run() { await plain(); await sendNotYet(); await settle(); await sendNow(); }`;
    const roles = importedRoles("src/lib/cron-x.ts", code, (rel) => (rel === "src/lib/settle-fixture.ts" ? helper : null));
    expect([...roles.keys()]).toEqual(["settle"]);
    expect(scan(code, roles)).toEqual(["run#sendNowx1 after settle"]);
  });

  it("counts a listed commit-then-send helper as a site of its own, and an imported helper SENDS_THROUGH names as a send", () => {
    // `COMMITS_THEN_SENDS` is empty since #5433 PR 4, so the rule is read through a fixture list.
    const code = `
        export async function run() {
          await commitThenTellFixture({});
          await prisma.$transaction(async () => {});
          await finaliseMemberGuestConsentTransition({});
        }`;
    const listed = { commitThenTellFixture: { module: "src/lib/fixture.ts", reason: "fixture" } };
    expect(
      [...scanPostCommitSends("src/lib/cron-x.ts", code, new Map(), listed)].map(
        ([key, site]) => `${key.split("#").slice(1).join("#")}x${site.calls} after ${site.afterEach.map((names) => [...names].join(",")).join(" | ")}`,
      ),
    ).toEqual([
      `run#commitThenTellFixturex1 after ${OWN_COMMIT}`,
      "run#finaliseMemberGuestConsentTransitionx1 after $transaction",
    ]);
    expect(scan(code)).toEqual(["run#finaliseMemberGuestConsentTransitionx1 after $transaction"]);
  });

  it("counts an imported helper outside the scope that commits and sends as a site of its own, and one inside the scope not", () => {
    const helper = `export async function settleAndTell() { await prisma.$transaction(async () => {}); await sendTold(); }`;
    const code = `import { settleAndTell } from "./outside-fixture";\nimport { listedElsewhere } from "./waitlist";\nexport async function run() { await settleAndTell(); await listedElsewhere(); }`;
    const read = (rel: string) => (rel === "src/lib/outside-fixture.ts" ? helper : rel === "src/lib/waitlist.ts" ? helper.replace("settleAndTell", "listedElsewhere") : null);
    const roles = importedRoles("src/lib/cron-x.ts", code, read);
    expect(roles.get("settleAndTell")).toEqual({ commits: true, sends: true, inScope: false });
    expect(roles.get("listedElsewhere")).toEqual({ commits: true, sends: true, inScope: true });
    expect(scan(code, roles)).toEqual([`run#settleAndTellx1 after ${OWN_COMMIT}`]);
  });

  it("pins each call to its own commit: two calls of one sender after different commits", () => {
    const code = `
      async function run() {
        await prisma.$transaction(async () => {});
        await sendIt();
        await runSavedCardClaimRelease(x);
        await sendIt();
      }`;
    const site = scanPostCommitSends("src/lib/cron-x.ts", code).get("src/lib/cron-x.ts#run#sendIt")!;
    const pinned = (after: string[]) => callsFollowTheirCommits(site, { calls: 2, after, reason: "" });
    expect(pinned(["$transaction", "runSavedCardClaimRelease"])).toBe(true);
    // The second call follows the release; the first does not.
    expect(pinned(["runSavedCardClaimRelease", "$transaction"])).toBe(false);
    expect(pinned(["runSavedCardClaimRelease"])).toBe(false);
    expect(pinned(["$transaction"])).toBe(true);
    expect(pinned(["$transaction", "$transaction", "$transaction"])).toBe(false);
  });

  it("does not count a deliverer call, a non-sender name, or a sender with a lower-case letter after its prefix", () => {
    expect(
      scan(`
        async function run() {
          await prisma.$transaction(async () => {});
          await deliverOwedNotice(deliverer, marker, subject);
          await deliverBumpNotices(booking, owed);
          await triggerWaitlistProcessing();
          await sendsomething();
          await value.toString();
          await value.constructor();
        }`),
    ).toEqual([]);
  });

  it("reads a class method and the saved-card claim release as committing", () => {
    expect(
      scan(`
        class Job { async go() { await runSavedCardClaimRelease(x); await sendLater(); } }`),
    ).toEqual(["Job.go#sendLaterx1 after runSavedCardClaimRelease"]);
  });
});
