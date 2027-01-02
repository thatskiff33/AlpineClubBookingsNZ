/**
 * M1 (#4513) shipped the member-money journal inert, and M3a (#4626) added the
 * posting command, whose store is the boundary's single writer. M3b (#4627) is
 * the first step where production paths post: the three legacy booking-ledger
 * chokepoints (confirmation, modification with review close, cancellation), the
 * group settle's child confirmations and member merge's D4 transfer, each
 * through the boundary's `./doors` entry, never the command itself. This census
 * reads every non-test source file under `src/` and `scripts/`, and the seeds
 * and other top-level files in `prisma/`, and fails on a journal reference
 * outside the boundary and the files listed below. The migration is SQL,
 * outside the scan. A later child that adds a writer or reader edits these
 * lists in the same PR, so each switch is a reviewed decision, not a side effect.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MEMBER_MONEY_RELATIONS } from "@/lib/member-money-tables";
import { delegateUsesBeyondReads, productionSourceFiles } from "./support/prisma-delegate-read-scan";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = process.cwd();

/** Files allowed to name the journal, and why. Nothing here writes a row. */
const ALLOWED: Record<string, string> = {
  "src/lib/member-money-tables.ts": "the relation list provisioning and the verifier share",
  "src/lib/database-roles.ts": "least-privilege provisioning (INSERT/SELECT grants, no rows)",
  "src/lib/member-merge-snapshot-columns.ts": "member-merge classification strings",
  "src/lib/privacy-retention-classification.ts": "privacy schedule classification strings; no journal access",
  "src/lib/subject-access-export-coverage.ts": "#4915: the access export's coverage map keys; no journal access",
  "scripts/verify-member-money-journal.ts": "operator verifier in a READ ONLY transaction",
  "src/lib/booking-ledger-capture-kinds.ts": "#4516: the one capture-kind map names each kind's receipt cash account and origin; no row read or written",
};

/**
 * M2 (#4514, D1 on #4482): deletion guards that READ what posted rows retain,
 * through the boundary's index. Each is held to the same "posts nothing" check
 * as the boundary itself, and an `importOnly` reader may name the journal in
 * nothing but its import from `@/lib/member-money` — no delegate, table, enum or
 * SQL function — so a general module cannot grow a journal access unreviewed.
 */
const READERS: Record<string, { reason: string; importOnly: boolean }> = {
  "src/lib/xero-inbound/refunds-on-record.ts": {
    reason: "the list an officer compares with the bank says which hand-backs were recorded as paid in cash (ALP-1230, read-only)",
    importOnly: true,
  },
  "scripts/member-money-refund-reservations.ts": {
    reason: "the owner's dry-run-first refund census; its reconcile, release and repair each post from their own module",
    importOnly: false,
  },
  "src/lib/booking-financial-history.ts": {
    reason: "draft hard delete skips a booking a journal leg names (read-only)",
    importOnly: false,
  },
  "src/lib/member-lifecycle-actions.ts": {
    reason: "member hard delete refuses a journal debtor (read-only count)",
    importOnly: true,
  },
  // M3b (#4627): comparison report v1, through `readBookingJournalCharges` in the census snapshot.
  "src/lib/booking-ledger-projection-census-store.ts": {
    reason: "the census reads the journal's charges for each page (read-only)",
    importOnly: false,
  },
  "src/lib/booking-ledger-projection-census-row.ts": {
    reason: "the census row carries the journal's charges (a type import)",
    importOnly: false,
  },
  // #4516 (M4c): the one test for a refused card refund reservation, through the boundary's index.
  "src/lib/recovery-unretryable-cause.ts": {
    reason: "the recovery runner stops a card refund row whose reservation was refused (a pure error test)",
    importOnly: true,
  },
  // ALP-1424: whether an earlier card payment settled the joiner's group, and what it took, from its own receipt.
  "src/lib/organiser-child-refund-source.ts": {
    reason: "a joiner's refund proves the group card payment it comes out of (`groupCardReceiptCents`, `supersededGroupCaptureStands`, read-only)",
    importOnly: false,
  },
  // ALP-1051: a redelivery whose slice key already holds an open reservation finishes its first send unchecked.
  "src/lib/late-capture-free-cash.ts": {
    reason: "a late capture's free-cash read skips a replay whose Stripe key holds an open reservation (`isRefundReservationOpen`, read-only)",
    importOnly: true,
  },
  // ALP-1054: every door's card plan holds back what a refund with no recovery row has reserved and not yet recorded.
  "src/lib/card-plan-held-back.ts": {
    reason: "the card plan's hold-back counts open refund reservations no open card refund row covers (`readOpenRefundReservationsOnCharges`, read-only)",
    importOnly: true,
  },
  "src/lib/late-capture-own-charge-refund.ts": {
    reason: "a webhook's late-capture refund holds the capture when its reservation was refused (a pure error test)",
    importOnly: true,
  },
  "scripts/member-money-subscription-census.ts": {
    reason: "the owner-run subscription census command (#4519, M7; `readSubscriptionCensus` in a READ ONLY snapshot)",
    importOnly: false,
  },
  "scripts/booking-ledger-census.ts": {
    reason: "the census command asks whether the club's journal is inactive, and prints the two member-credit reports (read-only)",
    importOnly: false,
  },
  // #4910: the nightly check runs the same census, so it asks the same question of the club's format.
  "src/lib/cron-booking-money-census.ts": {
    reason: "the nightly money check asks whether the club's journal is inactive (a pure decision on its format)",
    importOnly: true,
  },
  "src/lib/booking-ledger-projection-census-journal.ts": {
    reason: "the pure JOURNAL comparison of the journal's charges with the bridged lines, and report v3 over its refund debts (#5185)",
    importOnly: false,
  },
  // #5185 (M4d): the hand-back classes join the census's integrity kinds, defined once with the refund census.
  "src/lib/booking-ledger-projection-census.ts": {
    reason: "the census's integrity kinds include the hand-back classes the refund census defines (a constant import)",
    importOnly: true,
  },
  // #4915: the subject access export copies the subject's own journal lines and obligations into their file.
  "src/lib/subject-access-export-sections.ts": {
    reason: "the subject's own journal lines for their privacy access file (read-only)",
    importOnly: false,
  },
  "src/lib/subject-access-export-additional.ts": {
    reason: "the face value of the subject's own obligations for their privacy access file (read-only)",
    importOnly: false,
  },
  // #4525 (ALP-753): the round-trip proof's support reads a document's recorded manifest back beside what Xero holds.
  "src/test/providers/manifest-round-trip.ts": {
    reason: "test support: a document's export manifest and coverage, read back for the provider round trip (read-only)",
    importOnly: false,
  },
  // #5208: the GST safeguard compares the journal's planned line tax with Xero's reply.
  "src/lib/xero-tax-override-safeguard.ts": {
    reason: "the line tax overrides a primary invoice, supplementary invoice or edit credit note sent, compared with Xero's reply, and the flagged document's role (type imports)",
    importOnly: false,
  },
  // #5473: the three document roles the safeguard names, as the finance card words them.
  "src/lib/xero-tax-override-document.ts": {
    reason: "the export document roles that carry the journal's GST, named on the finance card (a type import of the role enum)",
    importOnly: false,
  },
  // #5473: the slice documents' one send-time planner carries the overrides mode its plan was made under.
  "src/lib/xero-line-tax-send.ts": {
    reason: "the line tax overrides mode a supplementary invoice or edit credit note was planned and sent under (a type import)",
    importOnly: false,
  },
  // #5069 (M8 PR 1b): Stripe balance transactions matched to the journal by event key, and the clearing report.
  "src/lib/stripe-balance-classification.ts": {
    reason: "classifies a Stripe balance transaction by the R06/R12/R16/R17 event key its ids name (the key builders; no read or write)",
    importOnly: false,
  },
  "src/lib/stripe-clearing-report.ts": {
    reason: "the read-only clearing report reads every Stripe clearing leg, and whether any input-GST leg is posted, through the boundary in its READ ONLY snapshot",
    importOnly: true,
  },
  // #5291: the app's own "Tax invoice" prints the GST the journal recorded for the booking, never one worked out again.
  "src/app/(authenticated)/bookings/[id]/_lib/booking-invoice-download.ts": {
    reason: "the GST recorded on a booking's posted charge legs, for its tax invoice (`readBookingInvoiceGst`, read-only)",
    importOnly: false,
  },
  // #4997: the Xero fee poster claims the input GST the fee's R16 posted, so Xero and the journal agree.
  "src/lib/xero-stripe-provider-postings.ts": {
    reason: "the Stripe fee and payout poster reads a fee's R16 input-GST cents through the boundary (one read, no journal write)",
    importOnly: true,
  },
  // #4520: a past GST period cannot be unmarked while a Stripe fee in it was posted as input GST.
  "src/lib/club-tax-settings-write.ts": {
    reason: "the tax-schedule writer counts input-GST legs on stripe-fee events dated in a past range, through the boundary (one read, no journal write)",
    importOnly: true,
  },
  // #4520: the switch refuses a payout start before the journal's first capture. It reads that event and posts nothing.
  // #4519 (M7): cash a subscription charge received that pays nothing, for the finance screen and the retention check.
  "src/app/api/admin/subscription-billing/route.ts": {
    reason: "the Subscriptions screen shows the cash held on each charge (`readSubscriptionHeldCents`, read-only)",
    importOnly: true,
  },
  "src/lib/privacy-retention-selection.ts": {
    reason: "a former member whose subscription cash is still held is not anonymised (`readSubscriptionHeldCents`, read-only)",
    importOnly: true,
  },
  "src/lib/member-money-back-post.ts": {
    reason: "#4521 (M9): the trial run's loop: the journal's context, and which groups an organiser paid for (read-only)",
    importOnly: false,
  },
  // ALP-1394: a joining fee's row, and what an earlier release charged without one.
  "src/lib/joining-fee-invoice.ts": {
    reason: "a fee with no row gets its amount and day from its R19 (`readPostedJoiningFees`, read-only); it locks the row and resolves the context through the doors, and payments post through subscription-xero-receipts.ts",
    importOnly: false,
  },
  "src/lib/member-merge-joining-fee.ts": {
    reason: "a merge counts both members' charged fees, by R19 where there is no row (read-only), and locks their rows through the doors",
    importOnly: false,
  },
  "src/lib/member-money-back-post-dates.ts": {
    reason: "#4521 (M9 part 2a): which of a booking's old ledger lines the journal already holds, through the boundary (read-only)",
    importOnly: false,
  },
  // #4521 (M9 part 2a): the trial run's wording; its import of the back-post report's types is what the scan sees.
  "src/lib/member-money-back-post-report.ts": {
    reason: "the trial run's pure report: outcomes, totals and wording (no read, no write)",
    importOnly: false,
  },
  // #4521 (M9 part 4a): old joining fees in the trial run, and the list's wording.
  "src/lib/member-money-back-post-joining-fees.ts": {
    reason: "the trial run's old joining fee: which fees the journal lacks, its deferred checks, the census of one subject and what it comes to, through the boundary; R19 and R07 post through joining-fee-charge.ts and joining-fee-invoice.ts",
    importOnly: false,
  },
  "src/lib/member-money-back-post-subscriptions-report.ts": {
    reason: "the pure list of old subscription bills and joining fees: it names the subscription census's note kinds (a type import; no read, no write)",
    importOnly: false,
  },
  // #4521 (M9 part 3): a member's account credit. Its rows are posted by `-credit-rows.ts` below.
  "src/lib/member-money-back-post-credit.ts": {
    reason: "the trial run's members: their lots, what the journal holds of their credit, and the balance census under their keys (read-only; no write)",
    importOnly: false,
  },
  "src/lib/member-money-back-post-credit-report.ts": {
    reason: "the trial run's pure account credit report: reasons, totals and wording (a type import; no read, no write)",
    importOnly: false,
  },
  "src/lib/stripe-provider-posting-settings.ts": {
    reason: "the posting switch reads the journal's earliest capture so a payout start cannot precede it (read-only)",
    importOnly: false,
  },
};
/**
 * M3b (#4627): THE POSTING CALLERS, exactly. Each posts through
 * `postBookingLedgerJournal`, `postMemberMergeTransfer` or (#4628)
 * `postPendingBookingJournal` from `./doors`, in the
 * transaction of the business change it records. It may only read a journal
 * delegate, and may run no raw SQL that writes a journal table (some of these
 * files run other raw SQL, such as member merge's member delete).
 */
const DOORS: Record<string, string> = {
  "src/lib/payment-reconciliation.ts": "R06 and R08 beside settle and reversal",
  "src/lib/payment-transactions.ts": "R06 additional capture with explicit collect or hold; #5290 the receipt of card money Stripe has no record of, collected",
  "src/lib/payment-recovery.ts": "R06 superseded captures held",
  "src/lib/saved-card-charge-settle.ts": "R06 newly captured attempts held",
  "src/lib/stripe-webhook-service.ts": "R06 cancelled-primary capture held",
  "src/lib/xero-inbound/count-second-refund.ts": "R05 for what a second refund leaves owed of a dismissed hand-back (ALP-1230)",
  "src/lib/xero-inbound/invoice-paid-effects.ts": "R07 bank receipts and second-instrument holds",
  "src/lib/xero-inbound/later-cash-hand-back.ts": "R05 for a further bank transfer on a cancelled booking's invoice, a member's or an organisation's (ALP-1117)",
  "src/lib/xero-inbound/organisation-hand-back.ts": "R05 for an organisation's late bank cash, whichever settle finds it (ALP-1111)",
  "src/lib/credit-release-ask-close.ts": "R07 Xero-paid release receipts",
  "src/lib/internet-banking-part-payment-at-cancel.ts": "R07 recognised part bank cash",
  "scripts/member-money-receipt-catch-up.ts": "R26 dry-run-first catch-up receipts unapplied",
  // #4516 (M4c): card refunds. R05 at the doors, the senders' reservations, R12/R13 in the cash writer, R14.
  "src/lib/booking-cancel.ts": "R05 for a paid card cancellation's frozen plan, and for its bank hand-back",
  "src/lib/edit-refund-hand-back.ts": "R05 for an edit's bank hand-back and an appeal's bank part",
  "src/lib/cancel-card-refund-shortfall.ts": "R05 for a card refund's bank or cheque shortfall",
  "src/app/api/admin/refund-requests/[id]/route.ts": "R05 (with its concession) for an approved appeal, rolled back with its claim when its card refund row cannot be written (ALP-921)",
  "src/lib/manual-refund-task-resolution.ts": "R05 for an edit review's card refund",
  // #4516 (M4d): moved out of the resolution for its size budget; the same steps, called from the same transaction.
  "src/lib/manual-refund-task-hand-back-journal.ts": "R14 for a hand-back paid by hand (and a by-hand review's R05), a group organiser's once per joiner; an allowed dismissal (a part to check, a disputed hand-back once lost) withdraws its R05, and a reduction withdraws part of it; a dispute-loss hand-back's reopen restores it (#5197)",
  "src/lib/late-cash-never-arrived.ts": "R07 for a late bank transfer's receipt set to 0 because its money never arrived, and put back by the reopen (ALP-1136)",
  "src/lib/late-capture-refund-approval.ts": "R05 for a treasurer-approved late capture's return",
  // #4518 (M6b): a group joiner's refund out of its organiser's combined card payment.
  "src/lib/organiser-child-refund-obligation.ts": "R05 for a joiner's cancellation, edit or appeal refunded to the organiser's card, called by the one writer of its row",
  "src/lib/organiser-child-refund-executor.ts": "R12 and R13 for a joiner's refund made on the organiser's card, or failed since",
  "src/lib/card-refund-group-paid-another-way.ts": "R14 for a joiner's dead card refund the club paid by bank",
  "src/lib/superseded-group-refund-journal.ts": "R06, R05 and the reservation of a group card payment that settled nothing, then its refund's R12 and R13",
  "src/lib/group-cancel.ts": "R05 for each joiner's share of the hand-back the club owes the group's organiser",
  "src/lib/organiser-extra-raced-cash.ts": "R05 for cash the organiser paid on a joiner's later invoice after its waiver was planned",
  "src/lib/card-refund-paid-another-way-rest.ts": "R14 for a paid-another-way close, its reservations closed, a kept rest's close-out",
  // #5268 review: a dead card refund row's debt lowered with the row by the developer's repair, after its claim.
  "src/lib/card-refund-dead-row-repair.ts": "the developer's repair: a dead card refund row's debt lowered (part withdrawal) by what the row stops owing",
  "src/lib/card-refund-reservation-operator.ts": "the owner's audited OPERATOR release of a reservation nothing can answer",
  "src/lib/refund-reservation-reconcile.ts": "the owner's exact reconciliation of reservations and dashboard answers, one payment per transaction",
  // #5438: the owner-run repair closing each refund family withdrawn whole after a member merge, one booking per transaction.
  "src/lib/refund-family-repair.ts": "the owner's audited close (posted as OFFICER) of a refund family a whole withdrawal left unbalanced after a merge",
  // #4516 review L1: a superseded intent's first request, answered to its open reservation by the one cash writer.
  "src/lib/superseded-first-request-answer.ts": "the one cash writer answering a superseded row's first request to its open reservation",
  // #5535 (INV-PAY-176): the automatic answer, and the step an officer's answer and Undo take in their own transaction.
  "src/lib/card-refund-dashboard-answer-store.ts": "the one cash writer following a dashboard refund's answer, or its Undo, in the transaction that records it",

  "src/lib/booking-ledger-confirmation-sync.ts": "R01: a confirmation's lines, beside the legacy write",
  "src/lib/booking-ledger-group-settlement-sync.ts": "R01 child charges and the M6a combined receipt",
  "src/lib/organiser-extra-receipt.ts": "M6a later-invoice receipt and reversal",
  "src/lib/booking-ledger-modification-sync.ts": "R02/R03 an edit's lines; R21 a review closure's",
  "src/lib/booking-ledger-cancellation-sync.ts": "R04: a cancellation's lines",
  "src/lib/member-merge.ts": "D4: the merged-away member's receivable balances, transferred; #4517 (M5c) its credit lots, transferred under both credit keys",
  "src/lib/booking-ledger-back-post.ts": "R26: lines a door could not post, filled in for a booking already in the journal",
  "src/lib/booking-ledger-back-post-history.ts": "#4521 (M9): a whole booking's charge history, for the trial run",
  // #4521 (M9 part 2a): history through the live doors, in a transaction that always throws its rollback.
  "src/lib/member-money-back-post-booking.ts": "R06 to R08 of an old booking, in the trial run that never saves",
  "src/lib/member-money-back-post-credit-rows.ts": "R09 to R11 and R22 of a member's old account credit, in the trial run that never saves",
  "src/lib/member-money-back-post-group.ts": "R15 of a paid group, in the trial run that never saves",
  "src/lib/member-money-back-post-refunds.ts": "R05, R12 and R14 of an old booking, in the trial run that never saves",
  // #4521 (M9 part 4a): a family's season of old subscription bills through the live doors, always rolled back.
  "src/lib/member-money-back-post-subscriptions.ts": "R18, R20 and a close for an old subscription bill, and the voided bill a newer one replaced, in the trial run that never saves; its R07, R08 and cover go through subscription-xero-receipts.ts, subscription-journal-postings.ts and subscription-void-cover-settle.ts",
  // #4628 (M3c): through `postPendingBookingJournal`, from the lines the confirmation would post.
  "src/lib/booking-ledger-pending-charge.ts": "R01 at a bank-transfer binding; R02/R04 for a charge still pending",
  // #4525 (M13): an export manifest, not a journal row, through the same door.
  "src/lib/xero-booking-invoices.ts": "M13: the primary invoice's export manifest, after its link, and its Stripe payment's capture receipt",
  "src/lib/xero-supplementary-invoices.ts": "M13: the supplementary invoice's export manifest, after its operation completes",
  "src/lib/xero-supplementary-invoice-after-send.ts": "M13: a sent supplementary invoice's Stripe payment, its capture receipt",
  "src/lib/xero-credit-notes.ts": "M13: a refund note's export manifest, after it is recorded",
  "src/lib/xero-modification-credit-notes.ts": "M13: an edit credit note's export manifest, after its operation completes or goes PARTIAL",
  "src/lib/xero-refund-note-settlement.ts": "M13: a refund note payment's export manifest, after it is sent",
  // #4525 (M13): each capture sender's receipt manifest, after it stores a Xero payment id.
  "src/lib/additional-capture-receipt-send.ts": "M13: a change capture's receipt legs, each leg's capture receipt",
  "src/lib/xero-kept-late-capture-invoice.ts": "M13: a kept late capture's payment, its capture receipt",
  "src/lib/capture-receipt-senders.ts": "M13: records capture receipts for the primary invoice's Stripe payment and a PARTIAL repair's payment; reads the primary receipt to link its payment on replay",
  "src/lib/xero-card-refund-reversal-invoice.ts": "M13: a failed-later refund reversal invoice's export manifest, after its operation completes",
  // #4525 (ALP-437): the organiser's combined group invoice.
  "src/lib/xero-group-settlement-invoices.ts": "M13: the combined group invoice's export manifest, after a kept bind, and replayed on its already-bound returns",
  "src/lib/xero-group-settlement-invoice-voids.ts": "M13: a combined group invoice's coverage released once Xero holds it void or holds no such invoice",
  "src/lib/payments-cron-runner.ts": "M13: the payments cycle's sweep releasing a combined invoice's coverage once its finished VOID ended it",
  // #4520 (M8 PR 2): R16 and R17 from the stored Stripe balance evidence, each fact in its own short transaction.
  "src/lib/stripe-provider-postings.ts": "R16 Stripe fees and R17 payouts and their returns, from the balance evidence, by the classification",
  // #4517 (M5b, M5c): the app's credit writers, through the credit doors.
  "src/lib/member-credit.ts": "R09 grants, R10 applications, give-backs and restores, an opening batch's R11 grants and their reversals, and an officer's approved R11 grant or deduction",
  "src/lib/admin-credit-deduction-cancel.ts": "M5c: a cancelled deduction's restores, as the exact reversal of the deduction rows they give back",
  "src/lib/own-money-receipt-recovery.ts": "M5c: an own-money withdrawal, as the reversal of the lot's R11 grant while the journal holds all of it",
  "src/lib/xero-applied-credit-spent-outside-app.ts": "M5c: the converge's R10 release and its R22 write-down of the note's lot",
  "src/lib/xero-credit-note-mirror.ts": "M5c: the mirror's R22 write-down, and its undo as the exact reversal of whole write-downs",
  "src/lib/xero-inbound/credit-note-repairs.ts": "M5c: a Xero-mirrored applied-credit row, as an R10 application or give-back",
  // #4519 (M7): subscriptions and joining fees. Each posts in its writer's own transaction, or a short one after a Xero read or call.
  "src/lib/subscription-journal-postings.ts": "R18 with a re-bill's replacement, and R08 with its reversal, for the billing confirm and a payment marked by hand",
  "src/lib/membership-subscription-billing.ts": "ZERO for a member the billing run exempts; its charges post through subscription-journal-postings.ts",
  "src/lib/joining-fee-charge.ts": "R19: the joining fee an approval charges, or ZERO for an exempt member",
  "src/lib/subscription-xero-receipts.ts": "R07: a Xero payment on a subscription charge's or joining fee's invoice, and its reversal once Xero deletes it",
  "src/lib/xero-inbound/joining-fee-sweep.ts": "R19 (ALP-1394): a joining fee charged while the club's journal was paused, posted from its own row",
  "src/lib/subscription-void-cover-settle.ts": "ALP-1396: a voided charge another invoice covers, taken out of the books, and brought back once that cover goes",
  "src/lib/membership-subscription-charge-close.ts": "a charge closed as already paid: its collections let go and R18 reversed exactly",
  "src/lib/membership-cancellation-journal.ts": "R20: what a cancellation lets off, by its Xero credit note or, for an app-only bill, by the approval",
  "src/lib/subscription-age-up-credit.ts": "the part of an age-up credit its season invoice took, off that charge; the rest is R11 in member-credit-age-up.ts",
  "src/lib/member-credit-age-up.ts": "R11 goodwill for an age-up credit, tagged age-up, with no person's approval",
};
/**
 * M3b (#4627): the doors' callers, which resolve the posting context BEFORE
 * their transaction (`INV-LOCK-004`) and pass it down. They post nothing and read
 * no journal delegate; each may name only the boundary's `./doors` entry and its
 * context type.
 */
const CONTEXT_RESOLVERS: readonly string[] = [
  // #4519: a membership change that makes an exempt member owe; `subscription-journal-postings.ts` takes the family's receipt back.
  "src/lib/seasonal-membership-assignments.ts",
  // #4519: the club choosing its liability rule, by a settings save or a configuration import, does the same: each
  // resolves the context, and the clear-up in `member-subscription-defaults.ts` names its type and passes it on.
  "src/lib/subscription-liability-settings-write.ts",
  "src/lib/config-transfer/apply.ts",
  "src/lib/member-subscription-defaults.ts",
  // #4516: the disputed hand-back's reduction resolves the journal; its part withdrawal posts through the hand-back journal door.
  "src/lib/manual-refund-task-dispute-reduction.ts",
  // #5197: a dispute-loss hand-back's reopen (an officer's, or a late win's) resolves the journal; its restored R05
  // posts through the hand-back journal door.
  "src/lib/manual-refund-task-reopen.ts",
  // #5535: an officer's answer to a dashboard refund, and its Undo; the answer store's journal step posts them.
  "src/lib/card-refund-dashboard-answer-officer.ts",
  // #5535: where a debt an Undo moved now stands; it reads each row's slices and their attempt keys through the doors, and posts nothing.
  "src/lib/card-refund-moved-debt.ts",
  // #5535 (`INV-PAY-185`): whether another refund still pays a debt whose own refund failed; it reads row slices through the doors, and posts nothing.
  "src/lib/card-refund-debt-still-paid.ts",
  "src/app/api/bookings/[id]/confirm-modification-payment/route.ts",
  "src/app/api/bookings/[id]/guests/[guestId]/route.ts",
  "src/lib/booking-batch-modification-service.ts",
  "src/lib/booking-date-modification-service.ts",
  "src/lib/booking-guest-removal-service.ts",
  // #4518 (M6b): the plan of an organiser's cancel resolves the journal; each joiner's debt posts through `organiser-child-refund-obligation.ts`.
  "src/lib/organiser-child-refund.ts",
  // #4518 (M6b): the step before a joiner's refund carries the journal to the reservation in `payment-transactions.ts`.
  "src/lib/organiser-child-refund-send.ts",
  // #5290: an edit's account credit passes the edit's context to the refund allocator, for an intentless row's receipt.
  "src/lib/member-credit.ts",
  "src/lib/cron-confirm-pending.ts",
  "src/app/api/payments/charge-saved-method/route.ts",
  "src/lib/group-settlement.ts",
  "src/lib/internet-banking-payment-cron.ts",
  "src/lib/member-guest-consent-service.ts",
  "src/lib/school-booking-request.ts",
  "src/lib/stored-night-price-repair-store.ts",
  // #4628 (M3c): the bank-transfer binding doors' callers, and the create input that carries the context.
  "src/app/api/bookings/route.ts",
  "src/app/api/payments/switch-to-internet-banking/route.ts",
  "src/lib/booking-create-types.ts",
  // #4659 review: an EACH_PAYS_OWN group join can pay by internet banking.
  "src/lib/group-booking.ts",
  // #4660: a $0 or credit-covered PAID posts its confirmation's R01 from the caller's context.
  "src/app/api/payments/create-payment-intent/route.ts",
  "src/lib/booking-credit-election.ts",
  "src/lib/waitlist-cross-lodge.ts",
  // #4738: the zero-price confirm doors post their confirmation's R01 likewise.
  "src/app/api/admin/bookings/[id]/confirm-pending-guests/route.ts",
  "src/app/api/admin/bookings/[id]/force-confirm/route.ts",
  // #4516 (M4c): a paid-another-way close resolves the context its R14 posts with, before its transaction.
  "src/lib/card-refund-paid-another-way.ts",
  // ALP-1347: that close passes its context here, to the answer store's journal step for what a warned Stripe refund paid; it posts nothing itself.
  "src/lib/card-refund-left-to-refunds.ts",
  // #4516 (M4d): the capacity-race shortfall passes the caller's journal into the shortfall door and posts nothing itself.
  "src/lib/capacity-race-refund-shortfall.ts",
  "src/app/api/bookings/[id]/confirm-draft/route.ts",
  "src/app/api/bookings/[id]/waitlist-confirm/route.ts",
  // ALP-1269: the approval of a waitlist stay resolves the context before the review route's transaction; its credit and $0 confirmation post through the existing doors.
  "src/lib/waitlist-review-approval.ts",
  // ALP-1431: the $0 settle of an approved stay or a free hold, and the hold's step, hand the caller's context to those same doors.
  "src/lib/released-stay-settle.ts",
  "src/lib/free-hold-settle.ts",
  "src/lib/hold-lodge-full-cancel.ts",
  // #4343: the edit-review clean-up resolves the clock in its script, before any transaction, and hands the context to the re-base's R21 and the review completion.
  "src/lib/edit-review-cleanup.ts",
  "src/lib/edit-review-cleanup-headline.ts",
  "scripts/edit-review-cleanup.ts",
  // #5005: the paid-booking import resolves the context before each booking's transaction; its settle and $0 confirmation post through the existing doors.
  "src/lib/booking-import/write.ts",
  // #5005 child D: an imported refund given as credit resolves the journal; its withdrawal posts through the hand-back journal door.
  "src/lib/booking-import/refund-credit.ts",
  // #4517 (M5b): opening credit resolves the journal before the transaction that posts the grant.
  "src/lib/opening-credit-batch.ts",
  // #4519 (M7): these resolve the journal before their transaction; what they post goes through the subscription doors above.
  "src/lib/manual-subscription-payment.ts",
  "src/lib/xero-membership-sync.ts",
  "src/lib/membership-cancellation-admin.ts",
  "src/lib/nomination.ts",
  "src/lib/subscription-other-live-invoice.ts",
  // ALP-1394: an officer's later joining fee resolves the journal before its transaction; `joining-fee-charge.ts` posts it.
  "src/lib/joining-fee-later-charge.ts",
  "src/lib/subscription-age-up-billing.ts",
  // #4517 (M5b): the one-off heal of a cancelled booking's unreversed applied credit resolves the journal before each restore.
  "src/lib/orphaned-applied-credit-backfill.ts",
];
/** Anything a context resolver may say about the journal: the `./doors` entry, the resolvers and the context type. */
const RESOLVER_VOCABULARY = /["']@\/lib\/member-money\/doors["']|\bresolveBookingMoneyPostingContext\b|\bresolveSubscriptionMoneyPostingContext\b|\bresolveBookingDoorClock\b|\bMemberMoneyPostingContext\b|\bBookingJournalContext\b/g;
const BOUNDARY = "src/lib/member-money/";
/** M3a (#4626): the one file that creates journal rows. */
const WRITER = "src/lib/member-money/internal/store.ts";
/** The command's entry points: nothing outside the boundary calls them; M3b's doors go through `./doors`. */
const POSTING_COMMAND = /\b(postMemberMoneyEvent|reverseMemberMoneyJournal|writeMemberMoneyBatch)\b/;
/** M3b's door entry points (#4627), M3c's pending charge (#4628), M4's hand-back and kept capture (#4516), M13's invoice manifests (#4525), M8's Stripe fees and payouts (#4520), M5b's and M5c's credit doors (#4517), M6b's superseded group payment (#4518), and M7's subscription doors (#4519). */
const DOOR_COMMAND = /\b(postBookingLedgerJournal|postMemberMergeTransfer|postPendingBookingJournal|postBookingReceipts|postGroupSettlementReceipt|postOrganiserExtraReceipts|postRefundObligation|withdrawRefundObligation|reserveCardRefundSlice|postCardRefundCash|postPaidAnotherWayClose|planDeadCardRefundDebtLowering|reconcileMadeRefundReservations|releaseReservationByOperator|postSupersededGroupCapture|postSupersededGroupRefund|postHandMadeSupersededGroupRefund|reverseSupersededGroupRefund|repairBookingRefundFamilies|closeKeptCaptureReturn|postHandBackObligation|postHandBackPayment|postKeptCapture|reverseKeptCapture|planPrimaryInvoiceManifest|recordPrimaryInvoiceManifest|recordPrimaryInvoiceUpdateManifest|recordSupplementaryInvoiceManifest|recordModificationCreditNoteManifest|recordRefundNoteManifest|recordRefundNotePaymentManifest|recordCaptureReceiptManifest|recordFailedLaterRefundReversalManifest|recordCombinedGroupInvoiceManifest|releaseCombinedGroupInvoiceManifest|sweepVoidedCombinedGroupInvoiceCover|postStripeProviderFact|postMemberCreditGrant|postMemberCreditApplication|postMemberCreditGiveBack|postMemberCreditRestore|postMemberCreditGrantReversal|postUnjournaledBookingCreditApplications|postMemberCreditDeduction|postMemberCreditWriteDownReversal|postMemberCreditOutsideSpend|postMemberCreditOutsideSpendUndo|postMemberCreditMergeTransfer|postSubscriptionCharge|postSubscriptionExemption|postJoiningFee|postJoiningFeeXeroReceipt|reverseJoiningFeeXeroReceipt|reverseJoiningFeeXeroReceiptsOfVoid|postSubscriptionManualReceipt|reverseSubscriptionManualReceipt|postSubscriptionXeroReceipt|reverseSubscriptionXeroReceipt|closeSubscriptionCharge|clearCoveredVoidedCharge|restoreClearedVoidedCharge|waiveSubscriptionCharge)\b/;
const DELEGATE_WRITE = /\.memberMoney\w*\s*\.\s*(create|update|upsert|delete)/;
/**
 * Every name that reaches a journal row through Prisma: each relation's
 * delegate, and the relation fields other models carry (`Booking.memberMoneyLines`).
 */
const journalRelations: readonly string[] = MEMBER_MONEY_RELATIONS;
/** Fields of other models whose TYPE is a journal relation, whatever they are named. */
function journalRelationFields(schema: string): string[] {
  return [...schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)]
    .filter(([, model]) => !journalRelations.includes(model!))
    .flatMap(([, , body]) => [...body!.matchAll(/^\s+(\w+)\s+(\w+)(?:\[\]|\?)?(?:\s|$)/gm)]
      .filter(([, , type]) => journalRelations.includes(type!))
      .map(([, field]) => field!));
}
const JOURNAL_DELEGATES = new Set([
  ...MEMBER_MONEY_RELATIONS.map((relation) => relation[0]!.toLowerCase() + relation.slice(1)),
  ...journalRelationFields(readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8")),
]);
const isJournalDelegate = (name: string) => JOURNAL_DELEGATES.has(name);
/** One `import { … } from "@/lib/member-money";` statement, on its own line(s). */
const BOUNDARY_IMPORT = /^import\s*\{[^}]*\}\s*from\s*["']@\/lib\/member-money["'];?[ \t]*$/gm;

/**
 * A journal table, enum or Prisma delegate; a relation field reaching it from
 * another model (`include: { memberMoneyLines: true }`); one of its SQL
 * functions; or an import of the boundary.
 */
const REFERENCE = [
  /\bMemberMoney[A-Z]\w*/,
  /\bmemberMoney[A-Z]\w*/,
  /\bmember_money_\w+/,
  /["'`](?:@\/lib\/|(?:\.\.?\/)+(?:src\/lib\/|lib\/)?)member-money(?:-tables)?(?:\/[\w/]*)?["'`]/,
];

/**
 * A statement that writes rows, in the forms the verifier could execute:
 * INSERT INTO, an UPDATE of a journal table (ONLY and a quoted or bare `public`
 * schema included), DELETE FROM, MERGE INTO, COPY … FROM and TRUNCATE. The
 * pinned trigger definitions in `database-shape.ts` name TRUNCATE as a trigger
 * EVENT (`BEFORE TRUNCATE ON …`, `INSERT OR TRUNCATE ON …`); a TRUNCATE
 * statement is never followed by `ON` or `OR`, so only that grammar is excluded.
 */
const WRITE_STATEMENT = new RegExp([
  String.raw`\bINSERT\s+INTO\b`,
  String.raw`\bUPDATE\s+(?:ONLY\s+)?(?:"?public"?\.)?"MemberMoney`,
  String.raw`\bDELETE\s+FROM\b`,
  String.raw`\bMERGE\s+INTO\b`,
  String.raw`\bCOPY\s+[^;]*?\bFROM\b`,
  String.raw`\bTRUNCATE\b(?!\s+(?:ON|OR)\b)`,
].join("|"), "i");

/** A raw write naming a journal table, for files that may run other raw SQL (member merge deletes a member). */
const JOURNAL_WRITE_STATEMENT = new RegExp(
  String.raw`\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE|MERGE\s+INTO|COPY|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?MemberMoney`,
  "i",
);

function referencing(): string[] {
  return productionSourceFiles(ROOT)
    .filter((file) => REFERENCE.some((pattern) => pattern.test(readFileSync(join(ROOT, file), "utf8"))));
}

describe("member money journal writer and reader boundaries (#4513, #4627)", () => {
  const found = referencing();

  it("has no reader or writer outside the boundary and its named support files", () => {
    const offenders = found.filter((file) => !file.startsWith(BOUNDARY) && !(file in ALLOWED) && !(file in READERS)
      && !(file in DOORS) && !CONTEXT_RESOLVERS.includes(file));
    expect(offenders, "a production path names the member-money journal outside the reviewed lists").toEqual([]);
  });

  it("is not vacuous: every allowed file and the boundary still match", () => {
    for (const file of [...Object.keys(ALLOWED), ...Object.keys(READERS), ...Object.keys(DOORS), ...CONTEXT_RESOLVERS]) {
      expect(found).toContain(file);
    }
    expect(found.some((file) => file.startsWith(BOUNDARY))).toBe(true);
  });

  it("only reads journal delegates outside the store: no alias, bracket, destructuring or optional-chain escape (#4626)", () => {
    const offenders = found.filter((file) => file !== WRITER).flatMap((file) =>
      delegateUsesBeyondReads(readFileSync(join(ROOT, file), "utf8"), file, isJournalDelegate)
        .map(({ line, text }) => `${file}:${line} ${text}`));
    expect(offenders, "a journal delegate is used for something other than a read").toEqual([]);
  });

  it("writes no raw SQL from the boundary, the verifier or an M2 reader", () => {
    for (const file of [...found.filter((f) => f.startsWith(BOUNDARY)), "scripts/verify-member-money-journal.ts", ...Object.keys(READERS)]) {
      expect(stripComments(readFileSync(join(ROOT, file), "utf8")), file).not.toMatch(WRITE_STATEMENT);
    }
    expect(readFileSync(join(ROOT, "scripts/verify-member-money-journal.ts"), "utf8")).toMatch(/READ ONLY/);
  });

  it("finds every escape a delegate write could take (fixture proof)", () => {
    expect([...JOURNAL_DELEGATES].sort()).toEqual(expect.arrayContaining(["memberMoneyLine", "memberMoneyLines", "memberMoneySourceLink"]));
    // By type, not by name: a relation field called anything else is still found.
    expect(journalRelationFields("model Booking {\n  ledgerRows MemberMoneyLine[]\n  title String\n}\n")).toEqual(["ledgerRows"]);
    const caught = (code: string) => delegateUsesBeyondReads(code, "fixture.ts", isJournalDelegate).length;
    for (const write of [
      "await tx.memberMoneyLine.create({ data });",
      "const lines = tx.memberMoneyLine; await lines.create({ data });",
      'await tx["memberMoneyLine"].create({ data });',
      'await tx.memberMoneyLine["createMany"]({ data });',
      "const { memberMoneyLine } = tx; await memberMoneyLine.deleteMany();",
      "const { memberMoneyLine: lines } = tx;",
      "await tx?.memberMoneyLine?.update({ where, data });",
      "await tx.memberMoneyLine.findMany.call(tx.memberMoneyLine, {});",
      'const name = "memberMoneyLine"; await tx[name].create({ data });',
      "await helper(tx.memberMoneyLine);",
      "await tx.booking.update({ where, data: { memberMoneyLines: { create: [] } } });",
      "await tx.booking.update({ where, data: { memberMoneyLines: nested } });",
      "await tx.booking.update({ where, data: { memberMoneyLines: buildNestedWrite() } });",
      "await tx.booking.update({ where, data: { memberMoneyLines: { ...nestedCreate } } });",
    ]) {
      expect(caught(write), write).toBeGreaterThan(0);
    }
    for (const read of [
      "await tx.memberMoneyLine.findMany({ where });",
      "await tx?.memberMoneyLine.count();",
      'await tx["memberMoneyObligation"].findUnique({ where });',
      "await tx.booking.findMany({ include: { memberMoneyLines: true }, where: { memberMoneyLines: { some: {} } } });",
      'type Db = Pick<Prisma.TransactionClient, "memberMoneyLine" | "memberMoneyObligation">;',
    ]) {
      expect(caught(read), read).toBe(0);
    }
  });

  it("writes no raw SQL to a journal table from a door, a context resolver or a reader (#4627)", () => {
    const outside = [...Object.keys(DOORS), ...CONTEXT_RESOLVERS, ...Object.keys(READERS)];
    for (const file of outside) {
      expect(stripComments(readFileSync(join(ROOT, file), "utf8")), file).not.toMatch(JOURNAL_WRITE_STATEMENT);
    }
    // Fixture proof: each write form naming a journal table is caught; a write elsewhere is not.
    for (const write of [
      '$executeRaw`INSERT INTO "MemberMoneyLine" (id) VALUES (1)`',
      'await tx.$executeRaw`DELETE FROM public."MemberMoneyEvent" WHERE id = ${id}`',
      'UPDATE ONLY "MemberMoneySourceLink" SET id = id',
      'TRUNCATE "MemberMoneyJournal"',
      'COPY "MemberMoneyObligation" FROM STDIN',
      'MERGE INTO "MemberMoneyApplication" USING x ON true WHEN MATCHED THEN DELETE',
    ]) {
      expect(write).toMatch(JOURNAL_WRITE_STATEMENT);
    }
    expect('DELETE FROM "Member" WHERE id = ${loserId}').not.toMatch(JOURNAL_WRITE_STATEMENT);
  });

  it("writes only through Prisma delegates in the store, never raw SQL (#4626)", () => {
    const text = stripComments(readFileSync(join(ROOT, WRITER), "utf8"));
    expect(text, "the store is the writer; if it stops writing, retire WRITER").toMatch(DELEGATE_WRITE);
    expect(text).not.toMatch(WRITE_STATEMENT);
    expect(text).not.toMatch(/\$(executeRaw|queryRaw)/);
  });

  it("has no production caller of the posting command outside the boundary (#4626)", () => {
    const callers = found.filter((file) => !file.startsWith(BOUNDARY)
      && POSTING_COMMAND.test(readFileSync(join(ROOT, file), "utf8")));
    expect(callers, "a door calls the command directly; M3b's doors go through ./doors").toEqual([]);
    // Fixture proof: an import of the command is caught.
    expect('import { postMemberMoneyEvent } from "@/lib/member-money";').toMatch(POSTING_COMMAND);
  });

  it("reaches the M4a reservation commands only inside the boundary (#4691, #4516)", () => {
    const command = /\b(reserveMemberMoneyRefund|releaseMemberMoneyRefundReservation)\b/;
    const callers = productionSourceFiles(ROOT).filter((file) => !file.startsWith(BOUNDARY) && command.test(readFileSync(join(ROOT, file), "utf8")));
    expect(callers, "a door calls the reservation engine directly; M4c's senders go through ./doors").toEqual([]);
    expect('reserveMemberMoneyRefund(tx, plan)').toMatch(command);
  }, CENSUS_TIMEOUT_MS);

  it("names every credit plan only from the posting door, outside spend included since M5c (#4517)", () => {
    const textOf = (file: string) => stripComments(readFileSync(join(ROOT, file), "utf8"));
    const names = (pattern: RegExp) => productionSourceFiles(ROOT).filter((file) => file !== `${BOUNDARY}internal/credit-plan.ts` && pattern.test(textOf(file)));
    expect(names(/\bplanCredit(?:Grant|Application|GiveBack|Restore)\b/), "M5b posts through credit-posting.ts")
      .toEqual([`${BOUNDARY}internal/credit-posting.ts`]);
    expect(names(/\bplanCredit(?:Deduction|MergeTransfer|OutsideSpend)\b/), "M5c: R11 debits, R22 and the merge transfer, only from the write-down doors")
      .toEqual([`${BOUNDARY}internal/credit-write-downs.ts`]);
    expect("await postMemberMoneyEvent(tx, context, planCreditRestore(input));").toMatch(/\bplanCreditRestore\b/);
  }, CENSUS_TIMEOUT_MS);

  it("admits exactly the M3b and M3c doors as posting callers (#4627, #4628)", () => {
    const callers = found.filter((file) => !file.startsWith(BOUNDARY)
      && DOOR_COMMAND.test(stripComments(readFileSync(join(ROOT, file), "utf8"))));
    expect(callers.sort(), "the set of production paths that post to the journal changed").toEqual(Object.keys(DOORS).sort());
    expect('await postBookingLedgerJournal(tx, journal, input);').toMatch(DOOR_COMMAND);
  });

  it("lets a context resolver name only the doors entry, its resolver and the context type (#4627)", () => {
    for (const file of CONTEXT_RESOLVERS) {
      const rest = stripComments(readFileSync(join(ROOT, file), "utf8")).replace(RESOLVER_VOCABULARY, "");
      expect(REFERENCE.filter((pattern) => pattern.test(rest)).map(String), file).toEqual([]);
    }
    // Fixture proof: the vocabulary alone passes, a delegate beside it does not.
    const vocabulary = 'import { resolveBookingMoneyPostingContext, type MemberMoneyPostingContext } from "@/lib/member-money/doors";';
    expect(REFERENCE.some((pattern) => pattern.test(vocabulary.replace(RESOLVER_VOCABULARY, "")))).toBe(false);
    expect(REFERENCE.some((pattern) => pattern.test(`${vocabulary}\nawait tx.memberMoneyLine.count();`.replace(RESOLVER_VOCABULARY, "")))).toBe(true);
  });

  it("lets an import-only reader name the journal in its boundary import and nowhere else (#4514)", () => {
    for (const [file, { importOnly }] of Object.entries(READERS)) {
      if (!importOnly) continue;
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(text.match(BOUNDARY_IMPORT), `${file} imports the boundary`).not.toBeNull();
      const rest = text.replace(BOUNDARY_IMPORT, "");
      expect(REFERENCE.filter((pattern) => pattern.test(rest)).map(String), file).toEqual([]);
    }
    // Fixture proof: a delegate beside the import is caught, the import alone is not.
    const importLine = 'import { journalRowsNamingDebtor } from "@/lib/member-money";';
    expect(REFERENCE.some((pattern) => pattern.test(importLine.replace(BOUNDARY_IMPORT, "")))).toBe(false);
    const withDelegate = `${importLine}\nawait tx.memberMoneyLine.count();`;
    expect(REFERENCE.some((pattern) => pattern.test(withDelegate.replace(BOUNDARY_IMPORT, "")))).toBe(true);
  });

  it("recognises every write statement form, and only the pinned definitions' grammar escapes it", () => {
    for (const statement of [
      'INSERT INTO "MemberMoneyLine" VALUES (1)',
      'UPDATE "MemberMoneyLine" SET id = id',
      'UPDATE public."MemberMoneyLine" SET id = id',
      'UPDATE "public"."MemberMoneyLine" SET id = id',
      'UPDATE ONLY "MemberMoneyLine" SET id = id',
      'DELETE FROM "MemberMoneyLine"',
      'MERGE INTO "MemberMoneyLine" USING x ON true WHEN MATCHED THEN DELETE',
      'COPY "MemberMoneyLine" FROM STDIN',
      'COPY public."MemberMoneyLine" (id) FROM \'/tmp/x\'',
      'TRUNCATE "MemberMoneyLine"', "truncate table public.x", "TRUNCATE ONLY x", "TRUNCATE ${table}",
    ]) {
      expect(statement).toMatch(WRITE_STATEMENT);
    }
    for (const definition of [
      'CREATE TRIGGER member_money_no_truncate BEFORE TRUNCATE ON public."MemberMoneyEvent" FOR EACH STATEMENT',
      "AFTER INSERT OR TRUNCATE ON x",
      'CREATE TRIGGER member_money_immutable BEFORE DELETE OR UPDATE ON public."MemberMoneyLine" FOR EACH ROW',
      'FOREIGN KEY ("journalId") REFERENCES "MemberMoneyJournal"(id) ON UPDATE RESTRICT ON DELETE RESTRICT',
      'CREATE CONSTRAINT TRIGGER member_money_complete AFTER INSERT ON public."MemberMoneyLine"',
      'COPY "MemberMoneyLine" TO STDOUT',
    ]) {
      expect(definition).not.toMatch(WRITE_STATEMENT);
    }
  });
});
